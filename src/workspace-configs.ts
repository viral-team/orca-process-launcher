// Workspace-scoped launcher state: resolves the focused Orca workspace, reads its
// `.vscode/launch.json` and `.vscode/tasks.json` live (never copying them to storage) and keeps
// per-entry environment overrides. Pure local filesystem + host workspace calls; processes are
// still started by the Process Manager.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ActiveWorkspace,
  ConfigDTO,
  ConfigInput,
  ConfigSaveResult,
  ConfigSource,
  EnvEntryDTO,
  WorkspaceListResult
} from './protocol.ts'
import type { StoredConfig, StoredEnv } from './model.ts'
import { errorMessage, secretKey, validateConfigInput } from './model.ts'
import type { PluginStorage, StoredOverride } from './persistence.ts'
import { loadOverrides, saveOverrides } from './persistence.ts'
import { mapWorkspaceFiles } from './vscode.ts'

const MAX_WORKSPACE_FILE = 512 * 1024
const MAX_ENV_FILE = 64 * 1024
const WATCH_DEBOUNCE_MS = 250

export interface WorkspaceConfigsDeps {
  host: OrcaWorkerApi['host']
  storage: PluginStorage
  secrets: Pick<OrcaWorkerApi['secrets'], 'get' | 'set' | 'delete'>
  platform: NodeJS.Platform
  homeDir: string
  onChange: () => void
  log: (message: string) => void
}

interface VirtualEntry {
  id: string
  workspacePath: string
  source: ConfigSource
  input: Required<Pick<ConfigInput, 'name' | 'description' | 'group' | 'command' | 'args' | 'cwd' | 'env' | 'mode'>> &
    Pick<ConfigInput, 'envFiles'>
}

export interface RefreshResult {
  changed: boolean
  workspaceChanged: boolean
}

function readTextBounded(filePath: string, maxBytes: number): { text: string | null; tooBig: boolean } {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return { text: null, tooBig: false }
    const size = Math.min(stat.size, maxBytes)
    const fd = fs.openSync(filePath, 'r')
    try {
      const buffer = Buffer.alloc(size)
      const read = fs.readSync(fd, buffer, 0, size, 0)
      return { text: buffer.subarray(0, read).toString('utf8'), tooBig: stat.size > maxBytes }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return { text: null, tooBig: false }
  }
}

function venvPython(cwd: string, workspacePath: string, platform: NodeJS.Platform): string | null {
  const binary = platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python')
  for (const base of [cwd, workspacePath]) {
    if (!base) continue
    const candidate = path.join(base, '.venv', binary)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

function virtualId(workspacePath: string, file: ConfigSource['file'], name: string): string {
  const hash = createHash('sha1').update(`${workspacePath}\u0000${file}\u0000${name}`).digest('hex')
  return `vscode:${hash.slice(0, 16)}`
}

export class WorkspaceConfigs {
  private readonly deps: WorkspaceConfigsDeps
  private active: ActiveWorkspace | null = null
  private entries = new Map<string, VirtualEntry>()
  private overrides = new Map<string, StoredEnv[]>()
  private signature = ''
  private refreshing: Promise<RefreshResult> | null = null
  private rootWatcher: fs.FSWatcher | null = null
  private vscodeWatcher: fs.FSWatcher | null = null
  private watchTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(deps: WorkspaceConfigsDeps) {
    this.deps = deps
  }

  get activeWorkspace(): ActiveWorkspace | null {
    return this.active
  }

  async init(): Promise<void> {
    this.overrides = new Map()
    try {
      const stored = await loadOverrides(this.deps.storage)
      for (const item of stored) this.overrides.set(item.id, item.env)
    } catch (error) {
      this.deps.log(`overrides load failed: ${errorMessage(error)}`)
    }
    await this.refresh()
  }

  deactivate(): void {
    this.closed = true
    clearTimeout(this.watchTimer)
    this.watchTimer = null
    this.closeWatchers()
  }

  private closeWatchers(): void {
    this.rootWatcher?.close()
    this.vscodeWatcher?.close()
    this.rootWatcher = null
    this.vscodeWatcher = null
  }

  private async resolveActive(): Promise<ActiveWorkspace | null> {
    try {
      const [listed, context] = await Promise.all([
        this.deps.host.call('workspace.list', {}),
        this.deps.host.call('workspace.readContext', {})
      ])
      const focusedId = context && typeof context.workspaceId === 'string' ? context.workspaceId : null
      if (!focusedId) return null
      const ws = listed.workspaces.find((w) => w.id === focusedId)
      if (!ws) return null
      if (ws.hostId !== null && ws.hostId !== 'local') return null
      const resolved = path.resolve(ws.path)
      return { id: ws.id, name: ws.name, path: resolved }
    } catch (error) {
      this.deps.log(`workspace resolve failed: ${errorMessage(error)}`)
      return null
    }
  }

  /** Resolves the focused workspace and re-reads its `.vscode` files when needed. */
  async refresh(): Promise<RefreshResult> {
    if (this.refreshing) return this.refreshing
    const running = this.doRefresh().finally(() => {
      this.refreshing = null
    })
    this.refreshing = running
    return running
  }

  private async doRefresh(): Promise<RefreshResult> {
    if (this.closed) return { changed: false, workspaceChanged: false }
    const next = await this.resolveActive()
    const workspaceChanged =
      (next?.path ?? null) !== (this.active?.path ?? null) || (next?.id ?? null) !== (this.active?.id ?? null)
    if (workspaceChanged) {
      this.active = next
      this.closeWatchers()
      this.armWatchers()
      this.scanNow()
      this.onChanged()
      return { changed: true, workspaceChanged: true }
    }
    const filesChanged = this.scanNow()
    if (filesChanged) this.onChanged()
    return { changed: filesChanged, workspaceChanged: false }
  }

  private onChanged(): void {
    if (this.closed) return
    try {
      this.deps.onChange()
    } catch (error) {
      this.deps.log(`workspace change callback failed: ${errorMessage(error)}`)
    }
  }

  private armWatchers(): void {
    const active = this.active
    if (!active || this.closed) return
    try {
      const rootWatcher = fs.watch(active.path, { persistent: false }, (_event, filename) => {
        const name = filename ? String(filename) : ''
        if (name.length > 0 && name !== '.vscode' && !name.startsWith('.vscode')) return
        this.scheduleRescan()
      })
      rootWatcher.on('error', () => {})
      this.rootWatcher = rootWatcher
    } catch {
      this.rootWatcher = null
    }
    this.armVscodeWatcher()
  }

  private armVscodeWatcher(): void {
    if (this.vscodeWatcher || this.closed || !this.active) return
    const dir = path.join(this.active.path, '.vscode')
    try {
      if (!fs.statSync(dir).isDirectory()) return
    } catch {
      return
    }
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
        const name = filename ? String(filename) : ''
        if (name.length > 0 && name !== 'launch.json' && name !== 'tasks.json') return
        this.scheduleRescan()
      })
      watcher.on('error', () => {})
      this.vscodeWatcher = watcher
    } catch {
      this.vscodeWatcher = null
    }
  }

  private scheduleRescan(): void {
    if (this.closed || this.watchTimer) return
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null
      if (this.closed) return
      this.armVscodeWatcher()
      if (this.scanNow()) this.onChanged()
    }, WATCH_DEBOUNCE_MS)
  }

  private scanNow(): boolean {
    const active = this.active
    let nextEntries: VirtualEntry[] = []
    let nextSignature = ''
    if (active) {
      const launch = readTextBounded(path.join(active.path, '.vscode', 'launch.json'), MAX_WORKSPACE_FILE)
      const tasks = readTextBounded(path.join(active.path, '.vscode', 'tasks.json'), MAX_WORKSPACE_FILE)
      const mapped = mapWorkspaceFiles({
        workspaceFolder: active.path,
        platform: this.deps.platform,
        launchText: launch.text,
        tasksText: tasks.text,
        readEnvFile: (absolutePath) => readTextBounded(absolutePath, MAX_ENV_FILE).text
      })
      const used = new Set<string>()
      for (const entry of mapped.entries) {
        if (!entry.input) continue
        let command = entry.input.command
        if (entry.usesDefaultPython && command === 'python') {
          const found = venvPython(entry.input.cwd, active.path, this.deps.platform)
          if (found) command = found
        }
        let id = virtualId(active.path, entry.file, entry.sourceName)
        if (used.has(id)) {
          const suffix = entry.key.replace(/[^a-z0-9]+/gi, '')
          id = `${id}-${suffix}`
        }
        used.add(id)
        nextEntries.push({
          id,
          workspacePath: active.path,
          source: { file: entry.file, name: entry.sourceName },
          input: {
            name: entry.input.name,
            description: entry.input.description,
            group: entry.input.group,
            command,
            args: [...entry.input.args],
            cwd: entry.input.cwd,
            env: entry.input.env.map((item) => ({ ...item })),
            envFiles: [...(entry.input.envFiles ?? [])],
            mode: entry.input.mode
          }
        })
      }
      nextSignature = JSON.stringify({
        path: active.path,
        entries: nextEntries.map((entry) => [entry.id, entry.input])
      })
    }
    if (nextSignature === this.signature) {
      // Keep Map identity stable when nothing changed (workspace switch with same content still
      // differs because the signature embeds the path and ids).
      return false
    }
    this.signature = nextSignature
    this.entries = new Map(nextEntries.map((entry) => [entry.id, entry]))
    return true
  }

  virtualEntries(): VirtualEntry[] {
    return [...this.entries.values()]
  }

  getEntry(id: string): VirtualEntry | undefined {
    return this.entries.get(id)
  }

  private mergeEnv(entry: VirtualEntry): StoredEnv[] {
    const merged = new Map<string, StoredEnv>()
    for (const item of entry.input.env) {
      merged.set(item.name.toUpperCase(), { name: item.name, secret: false, value: item.value ?? '' })
    }
    for (const item of this.overrides.get(entry.id) ?? []) {
      const key = item.name.toUpperCase()
      const previous = merged.get(key)
      merged.set(key, {
        name: previous?.name ?? item.name,
        secret: item.secret,
        value: item.secret ? '' : item.value
      })
    }
    return [...merged.values()]
  }

  /** Materializes a virtual entry as a StoredConfig the Process Manager can run. */
  getConfig(id: string): StoredConfig | undefined {
    const entry = this.entries.get(id)
    if (!entry) return undefined
    return {
      id: entry.id,
      name: entry.input.name,
      description: entry.input.description,
      group: entry.input.group,
      command: entry.input.command,
      args: [...entry.input.args],
      cwd: entry.input.cwd,
      env: this.mergeEnv(entry),
      envFiles: [...(entry.input.envFiles ?? [])],
      mode: entry.input.mode,
      allowMultiple: false,
      autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
      workspacePath: entry.workspacePath
    }
  }

  async toDTO(entry: VirtualEntry): Promise<ConfigDTO> {
    const overrideEnv: EnvEntryDTO[] = []
    for (const item of this.overrides.get(entry.id) ?? []) {
      if (!item.secret) {
        overrideEnv.push({ name: item.name, secret: false, value: item.value, hasValue: false })
        continue
      }
      let hasValue = false
      try {
        hasValue = (await this.deps.secrets.get(secretKey(entry.id, item.name))) !== null
      } catch {
        hasValue = false
      }
      overrideEnv.push({ name: item.name, secret: true, value: '', hasValue })
    }
    return {
      id: entry.id,
      name: entry.input.name,
      description: entry.input.description,
      group: entry.input.group,
      command: entry.input.command,
      args: [...entry.input.args],
      cwd: entry.input.cwd,
      env: [],
      envFiles: [...(entry.input.envFiles ?? [])],
      origin: 'vscode',
      workspacePath: entry.workspacePath,
      sourceEnvNames: entry.input.env.map((item) => item.name),
      overrideEnv,
      mode: entry.input.mode,
      allowMultiple: false,
      autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
      source: { ...entry.source }
    }
  }

  async dtos(): Promise<ConfigDTO[]> {
    return Promise.all(this.virtualEntries().map((entry) => this.toDTO(entry)))
  }

  /** Saves the environment overrides of a VS Code entry (layered over its JSON variables). */
  async saveOverrides(id: string, rawEnv: unknown): Promise<ConfigSaveResult> {
    const entry = this.entries.get(id)
    if (!entry) {
      return { ok: false, errors: [{ field: '_', message: 'Configurazione VS Code non trovata nel workspace attivo' }] }
    }
    if (rawEnv !== undefined && !Array.isArray(rawEnv)) {
      return { ok: false, errors: [{ field: 'env', message: "Le variabili d'ambiente devono essere una lista" }] }
    }
    const base = entry.input
    const candidate = {
      name: base.name,
      description: base.description,
      group: base.group,
      command: base.command,
      args: base.args,
      cwd: base.cwd,
      env: rawEnv ?? [],
      envFiles: base.envFiles,
      mode: base.mode,
      allowMultiple: false,
      autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
      enabled: true
    }
    const validation = validateConfigInput(candidate, {
      existing: [],
      selfId: null,
      homeDir: this.deps.homeDir
    })
    if (validation.errors.length > 0 || !validation.normalized) {
      return {
        ok: false,
        errors: validation.errors.length > 0 ? validation.errors : [{ field: '_', message: 'Dati non validi' }]
      }
    }
    const normalizedEnv = validation.normalized.env
    for (const item of normalizedEnv) {
      if (!item.secret) continue
      if (typeof item.value === 'string' && item.value.length > 0) {
        try {
          await this.deps.secrets.set(secretKey(id, item.name), item.value)
        } catch (error) {
          return {
            ok: false,
            errors: [
              {
                field: 'env',
                message: `Impossibile salvare il segreto ${item.name}: ${errorMessage(error)}. Il portachiavi di sistema potrebbe non essere disponibile.`
              }
            ]
          }
        }
      }
    }
    const previous = this.overrides.get(id) ?? []
    const nextSecretNames = new Set(normalizedEnv.filter((item) => item.secret).map((item) => item.name))
    for (const old of previous) {
      if (!old.secret || nextSecretNames.has(old.name)) continue
      try {
        await this.deps.secrets.delete(secretKey(id, old.name))
      } catch {
        // A stale override secret is unreachable once the override is gone.
      }
    }
    const storedEnv: StoredEnv[] = normalizedEnv.map((item) => ({
      name: item.name,
      secret: item.secret,
      value: item.secret ? '' : (item.value ?? '')
    }))
    if (storedEnv.length > 0) this.overrides.set(id, storedEnv)
    else this.overrides.delete(id)
    const all: StoredOverride[] = [...this.overrides.entries()].map(([entryId, env]) => ({ id: entryId, env }))
    try {
      await saveOverrides(this.deps.storage, all)
    } catch (error) {
      return { ok: false, errors: [{ field: '_', message: `Salvataggio override fallito: ${errorMessage(error)}` }] }
    }
    this.onChanged()
    return { ok: true, config: await this.toDTO(entry) }
  }
}

export async function listLocalWorkspaces(orca: OrcaWorkerApi): Promise<WorkspaceListResult> {
  try {
    const [listed, context] = await Promise.all([
      orca.host.call('workspace.list', {}),
      orca.host.call('workspace.readContext', {}).catch(() => null)
    ])
    const focusedId = context && typeof context.workspaceId === 'string' ? context.workspaceId : null
    const workspaces = listed.workspaces
      .filter((workspace) => workspace.hostId === 'local' || workspace.hostId === null)
      .slice(0, 50)
      .map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        path: workspace.path,
        focused: focusedId !== null && workspace.id === focusedId,
        hostId: workspace.hostId
      }))
      .sort((a, b) => Number(b.focused) - Number(a.focused) || a.name.localeCompare(b.name, 'it'))
    return { ok: true, workspaces }
  } catch (error) {
    return { ok: false, workspaces: [], error: errorMessage(error) }
  }
}
