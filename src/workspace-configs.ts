// Multi-workspace launcher state: resolves every local Orca workspace, reads each workspace's
// `.vscode/launch.json` and `.vscode/tasks.json` live (never copying them to storage), keeps one
// virtual configuration per entry and per-entry environment overrides. The panel works on a
// selected scope: the pinned project or, when not pinned, Orca's focused workspace. Pure local
// filesystem + host workspace calls; processes are still started by the Process Manager.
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
const MAX_WORKSPACES = 50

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

interface WorkspaceWatchers {
  root: fs.FSWatcher | null
  vscode: fs.FSWatcher | null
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

/** Worktree workspaces often carry the branch as name ("develop"); prefer the project/folder name. */
export function workspaceDisplayName(workspace: {
  name: string
  path: string
  project?: string | null
  branch?: string | null
}): string {
  const rawName = typeof workspace.name === 'string' ? workspace.name.trim() : ''
  const branch = typeof workspace.branch === 'string' ? workspace.branch.replace(/^refs\/heads\//, '').trim() : ''
  const baseName = path.basename(workspace.path) || rawName || workspace.path
  // Worktree workspaces often carry the branch as name ("develop"); use the folder name then.
  if (rawName.length > 0 && !(branch.length > 0 && rawName === branch)) return rawName
  const projectName = typeof workspace.project === 'string' ? workspace.project.trim() : ''
  return projectName.length > 0 && rawName.length === 0 ? projectName : baseName
}

export class WorkspaceConfigs {
  private readonly deps: WorkspaceConfigsDeps
  private workspaceList: ActiveWorkspace[] = []
  private focused: ActiveWorkspace | null = null
  private pinnedPath: string | null = null
  private entries = new Map<string, VirtualEntry>()
  private entriesByWorkspace = new Map<string, VirtualEntry[]>()
  private overrides = new Map<string, StoredEnv[]>()
  private signature = ''
  private workspaceSignature = ''
  private refreshing: Promise<RefreshResult> | null = null
  private watchers = new Map<string, WorkspaceWatchers>()
  private watchTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(deps: WorkspaceConfigsDeps) {
    this.deps = deps
  }

  /** Local Orca workspaces known from the last resolution. */
  get workspaces(): ActiveWorkspace[] {
    return this.workspaceList
  }

  get focusedWorkspace(): ActiveWorkspace | null {
    return this.focused
  }

  get pinned(): string | null {
    return this.pinnedPath
  }

  /** Selected scope: the pinned project when set, otherwise Orca's focused workspace. */
  get scopeWorkspace(): ActiveWorkspace | null {
    if (this.pinnedPath) {
      const pinned = this.workspaceList.find((workspace) => workspace.path === this.pinnedPath)
      if (pinned) return pinned
    }
    return this.focused
  }

  /** Backwards-compatible alias: the selected scope. */
  get activeWorkspace(): ActiveWorkspace | null {
    return this.scopeWorkspace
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
    for (const watcher of this.watchers.values()) {
      watcher.root?.close()
      watcher.vscode?.close()
    }
    this.watchers.clear()
  }

  private async resolveWorkspaces(): Promise<boolean> {
    try {
      const [listed, context] = await Promise.all([
        this.deps.host.call('workspace.list', {}),
        this.deps.host.call('workspace.readContext', {}).catch(() => null)
      ])
      const focusedId = context && typeof context.workspaceId === 'string' ? context.workspaceId : null
      const locals = listed.workspaces
        .filter((workspace) => workspace.hostId === null || workspace.hostId === 'local')
        .slice(0, MAX_WORKSPACES)
        .map((workspace) => ({
          id: workspace.id,
          name: workspaceDisplayName(workspace),
          path: path.resolve(workspace.path)
        }))
      const focusedRaw = focusedId ? (locals.find((workspace) => workspace.id === focusedId) ?? null) : null
      const byPath = new Map<string, ActiveWorkspace>()
      for (const workspace of locals) {
        const existing = byPath.get(workspace.path)
        if (!existing) byPath.set(workspace.path, workspace)
        else if (focusedRaw && workspace.id === focusedRaw.id) byPath.set(workspace.path, workspace)
      }
      const list = [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name, 'it') || a.path.localeCompare(b.path))
      const focused = focusedRaw ? (byPath.get(focusedRaw.path) ?? focusedRaw) : null
      const signature = JSON.stringify([list.map((workspace) => [workspace.id, workspace.name, workspace.path]), focused?.path ?? null])
      const changed = signature !== this.workspaceSignature
      if (changed) {
        this.workspaceSignature = signature
        this.workspaceList = list
        this.focused = focused
        if (this.pinnedPath && !list.some((workspace) => workspace.path === this.pinnedPath)) {
          this.pinnedPath = null
        }
      } else {
        // Keep the same objects but refresh focus from the latest host answer.
        this.focused = focused
      }
      return changed
    } catch (error) {
      this.deps.log(`workspace resolve failed: ${errorMessage(error)}`)
      return false
    }
  }

  /** Pins the panel to a local workspace, or `null` to follow Orca's focused workspace. */
  setPinned(rawPath: string | null): boolean {
    if (rawPath === null) {
      if (this.pinnedPath === null) return true
      this.pinnedPath = null
      this.updateWatchers()
      return true
    }
    const resolved = path.resolve(rawPath)
    if (!this.workspaceList.some((workspace) => workspace.path === resolved)) return false
    if (this.pinnedPath === resolved) return true
    this.pinnedPath = resolved
    this.updateWatchers()
    return true
  }

  /** Re-resolves workspaces and re-reads every workspace's `.vscode` files when needed. */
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
    const previousFocused = this.focused?.path ?? null
    const previousScope = this.scopeWorkspace?.path ?? null
    await this.resolveWorkspaces()
    const focusChanged =
      previousFocused !== (this.focused?.path ?? null) || previousScope !== (this.scopeWorkspace?.path ?? null)
    this.updateWatchers()
    const filesChanged = this.scanAll()
    if (focusChanged || filesChanged) this.onChanged()
    return { changed: focusChanged || filesChanged, workspaceChanged: focusChanged }
  }

  private onChanged(): void {
    if (this.closed) return
    try {
      this.deps.onChange()
    } catch (error) {
      this.deps.log(`workspace change callback failed: ${errorMessage(error)}`)
    }
  }

  private updateWatchers(): void {
    if (this.closed) return
    const targets = new Set<string>()
    if (this.focused) targets.add(this.focused.path)
    const scope = this.scopeWorkspace
    if (scope) targets.add(scope.path)
    for (const [workspacePath, watcher] of [...this.watchers]) {
      if (targets.has(workspacePath)) continue
      watcher.root?.close()
      watcher.vscode?.close()
      this.watchers.delete(workspacePath)
    }
    for (const target of targets) {
      if (this.watchers.has(target)) continue
      this.armWorkspaceWatcher(target)
    }
  }

  private armWorkspaceWatcher(workspacePath: string): void {
    const watchers: WorkspaceWatchers = { root: null, vscode: null }
    this.watchers.set(workspacePath, watchers)
    try {
      const root = fs.watch(workspacePath, { persistent: false }, (_event, filename) => {
        const name = filename ? String(filename) : ''
        if (name.length > 0 && name !== '.vscode' && !name.startsWith('.vscode')) return
        this.scheduleRescan()
      })
      root.on('error', () => {})
      watchers.root = root
    } catch {
      watchers.root = null
    }
    this.armVscodeWatcher(workspacePath)
  }

  private armVscodeWatcher(workspacePath: string): void {
    const watchers = this.watchers.get(workspacePath)
    if (!watchers || watchers.vscode || this.closed) return
    const dir = path.join(workspacePath, '.vscode')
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
      watchers.vscode = watcher
    } catch {
      watchers.vscode = null
    }
  }

  private scheduleRescan(): void {
    if (this.closed || this.watchTimer) return
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null
      if (this.closed) return
      for (const workspacePath of this.watchers.keys()) this.armVscodeWatcher(workspacePath)
      if (this.scanAll()) this.onChanged()
    }, WATCH_DEBOUNCE_MS)
  }

  private scanWorkspace(workspace: ActiveWorkspace): VirtualEntry[] {
    const launch = readTextBounded(path.join(workspace.path, '.vscode', 'launch.json'), MAX_WORKSPACE_FILE)
    const tasks = readTextBounded(path.join(workspace.path, '.vscode', 'tasks.json'), MAX_WORKSPACE_FILE)
    const mapped = mapWorkspaceFiles({
      workspaceFolder: workspace.path,
      platform: this.deps.platform,
      launchText: launch.text,
      tasksText: tasks.text,
      readEnvFile: (absolutePath) => readTextBounded(absolutePath, MAX_ENV_FILE).text
    })
    const entries: VirtualEntry[] = []
    const used = new Set<string>()
    for (const entry of mapped.entries) {
      if (!entry.input) continue
      let command = entry.input.command
      if (entry.usesDefaultPython && command === 'python') {
        const found = venvPython(entry.input.cwd, workspace.path, this.deps.platform)
        if (found) command = found
      }
      let id = virtualId(workspace.path, entry.file, entry.sourceName)
      if (used.has(id)) {
        const suffix = entry.key.replace(/[^a-z0-9]+/gi, '')
        id = `${id}-${suffix}`
      }
      used.add(id)
      entries.push({
        id,
        workspacePath: workspace.path,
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
    return entries
  }

  /** Re-scans every known workspace; returns true when any virtual entry changed. */
  private scanAll(): boolean {
    const nextById = new Map<string, VirtualEntry>()
    const nextByWorkspace = new Map<string, VirtualEntry[]>()
    const signatureParts: unknown[] = []
    for (const workspace of this.workspaceList) {
      const entries = this.scanWorkspace(workspace)
      nextByWorkspace.set(workspace.path, entries)
      for (const entry of entries) nextById.set(entry.id, entry)
      signatureParts.push([workspace.path, entries.map((entry) => [entry.id, entry.input])])
    }
    const signature = JSON.stringify(signatureParts)
    if (signature === this.signature) return false
    this.signature = signature
    this.entries = nextById
    this.entriesByWorkspace = nextByWorkspace
    return true
  }

  /** Every virtual entry across all known workspaces. */
  virtualEntries(): VirtualEntry[] {
    return [...this.entries.values()]
  }

  virtualEntriesFor(workspacePath: string): VirtualEntry[] {
    return this.entriesByWorkspace.get(workspacePath) ?? []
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

  async dtosFor(workspacePath: string): Promise<ConfigDTO[]> {
    return Promise.all(this.virtualEntriesFor(workspacePath).map((entry) => this.toDTO(entry)))
  }

  /** Saves the environment overrides of a VS Code entry (layered over its JSON variables). */
  async saveOverrides(id: string, rawEnv: unknown): Promise<ConfigSaveResult> {
    const entry = this.entries.get(id)
    if (!entry) {
      return { ok: false, errors: [{ field: '_', message: 'Configurazione VS Code non trovata' }] }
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
      .slice(0, MAX_WORKSPACES)
      .map((workspace) => ({
        id: workspace.id,
        name: workspaceDisplayName(workspace),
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
