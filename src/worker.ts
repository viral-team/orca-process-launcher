// Worker entry: composes the Configuration Manager, Process Manager, Console Manager, Output
// Stream Handler and Persistence Layer, and exposes them to the HTML panel through plugin requests.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AiContextResult,
  AiKeySource,
  AiSetKeyResult,
  AiStatus,
  AiSuggestResult,
  ConfigDTO,
  ConfigSaveResult,
  ConsoleReadResult,
  FieldError,
  GroupDTO,
  OpResult,
  ProjectDTO,
  Snapshot,
  StartFailure,
  StartResult
} from './protocol.ts'
import {
  AI_SECRET_KEY,
  buildMessages,
  buildSuggestions,
  callChatCompletion,
  isLocalEndpoint,
  parseSuggestions
} from './ai.ts'
import { ConfigurationManager } from './config-manager.ts'
import type { StoredConsoleTail } from './console-manager.ts'
import { ConsoleManager } from './console-manager.ts'
import { gatherProjectContext } from './context.ts'
import { isSensitiveVarName, parseEnvFile } from './dotenv.ts'
import type { StoredConfig } from './model.ts'
import { errorMessage, expandHome, parseSettings, secretKey, substituteEnvVars } from './model.ts'
import type { HistoryEntry } from './persistence.ts'
import {
  SaveQueue,
  loadHistory,
  loadRuntime,
  loadTails,
  saveHistory,
  saveRuntime,
  saveTails
} from './persistence.ts'
import type { ResolvedEnv } from './process-manager.ts'
import { ProcessManager, reconcileOrphans } from './process-manager.ts'
import { openOwnPanel } from './open-panel.ts'
import { WorkspaceConfigs, listLocalWorkspaces } from './workspace-configs.ts'

class WorkerRuntime {
  private readonly orca: OrcaWorkerApi
  private configManager!: ConfigurationManager
  private consoles!: ConsoleManager
  private workspaceConfigs!: WorkspaceConfigs
  private pm!: ProcessManager
  private readonly queue: SaveQueue
  private settings = parseSettings(undefined)
  private history: HistoryEntry[] = []
  private allTails: StoredConsoleTail[] = []
  private revision = 0
  private configsChanged = false
  private pendingPicker = false
  private broadcastTimer: NodeJS.Timeout | null = null
  private closed = false
  private ready: Promise<void> = Promise.resolve()
  private disposables: { dispose(): void }[] = []

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
    this.queue = new SaveQueue((message) => orca.log(message))
    this.consoles = new ConsoleManager(() => ({
      maxLines: this.settings.maxConsoleLines,
      maxBytes: this.settings.maxConsoleKiB * 1024
    }))
    this.configManager = new ConfigurationManager({
      storage: orca.storage,
      secrets: orca.secrets,
      homeDir: os.homedir(),
      isBusy: (id) => this.pm.isBusy(id),
      onChanged: () => this.markConfigsChanged()
    })
    this.workspaceConfigs = new WorkspaceConfigs({
      host: orca.host,
      storage: orca.storage,
      secrets: orca.secrets,
      platform: process.platform,
      homeDir: os.homedir(),
      onChange: () => this.markConfigsChanged(),
      log: (message) => this.orca.log(message)
    })
    this.pm = new ProcessManager({
      consoles: this.consoles,
      getConfig: (id) => this.resolveConfig(id),
      getSettings: () => this.settings,
      resolveEnv: (config) => this.resolveEnv(config),
      onChanged: (immediate) => this.markChanged(immediate === true),
      onHistory: (entry) => this.pushHistory(entry),
      onRuntimeChanged: () => this.scheduleRuntimeSave(),
      onTailsChanged: () => this.scheduleTailSave(1500),
      onFailureNotification: (name, message) => this.notifyFailure(name, message),
      log: (message) => this.orca.log(message)
    })
    this.registerHandlers()
  }

  start(): void {
    try {
      this.disposables.push(
        this.orca.commands.register('launcher.show', async () => {
          this.pendingPicker = true
          try {
            await openOwnPanel()
            this.flushBroadcastNow()
            return 'Process Launcher mostrato nel pannello laterale.'
          } catch (error) {
            this.pendingPicker = false
            return `Impossibile aprire il pannello: ${errorMessage(error)}`
          }
        })
      )
    } catch (error) {
      this.orca.log(`command registration failed: ${errorMessage(error)}`)
    }
    try {
      this.disposables.push(
        this.orca.events.on('workspace.changed', () => {
          void this.handleWorkspaceEvent()
        })
      )
    } catch (error) {
      this.orca.log(`workspace event subscription failed: ${errorMessage(error)}`)
    }
    this.ready = this.init()
  }

  private async init(): Promise<void> {
    try {
      await this.reloadSettings()
      this.disposables.push(
        this.orca.settings.onDidChange(() => {
          void this.reloadSettings()
        })
      )
      await this.configManager.load()
      this.history = await loadHistory(this.orca.storage).catch(() => [])
      await this.workspaceConfigs.init().catch((error) => this.orca.log(`workspace init failed: ${errorMessage(error)}`))
      this.allTails = await loadTails(this.orca.storage).catch(() => [])
      this.restoreAllTails()
      const runtime = await loadRuntime(this.orca.storage).catch(() => [])
      if (runtime.length > 0) {
        reconcileOrphans(runtime, {
          consoles: this.consoles,
          getConfig: (id) => this.resolveConfig(id),
          onHistory: (entry) => this.pushHistory(entry),
          log: (message) => this.orca.log(message)
        })
        this.queue.run('runtime', () => saveRuntime(this.orca.storage, []))
        this.scheduleTailSave(50)
        this.scheduleHistorySave(50)
      }
      this.updateStatusBar()
    } catch (error) {
      this.orca.log(`init failed: ${errorMessage(error)}`)
    }
  }

  private async reloadSettings(): Promise<void> {
    try {
      const raw = await this.orca.settings.get()
      this.settings = parseSettings(raw)
    } catch (error) {
      this.orca.log(`settings load failed: ${errorMessage(error)}`)
    }
    this.markChanged(false)
  }

  private markConfigsChanged(): void {
    if (this.closed) return
    this.configsChanged = true
    this.flushBroadcastNow()
  }

  private markChanged(immediate = false): void {
    if (this.closed) return
    if (immediate) {
      this.flushBroadcastNow()
      return
    }
    if (this.broadcastTimer !== null) return
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null
      this.flushBroadcastNow()
    }, 100)
  }

  private flushBroadcastNow(): void {
    if (this.closed) return
    clearTimeout(this.broadcastTimer)
    this.broadcastTimer = null
    this.revision += 1
    const visibleIds = this.visibleConfigIds()
    const payload = {
      revision: this.revision,
      configsChanged: this.configsChanged,
      consoles: this.consoles.allMetas().filter((meta) => visibleIds.has(meta.configId)),
      projects: this.buildProjects(),
      openPicker: this.pendingPicker
    }
    this.configsChanged = false
    try {
      this.orca.panels.post('launcher.changed', payload)
    } catch (error) {
      this.orca.log(`broadcast failed: ${errorMessage(error)}`)
    }
    this.updateStatusBar()
  }

  private updateStatusBar(): void {
    const count = this.pm.activeCount()
    const names = this.pm.activeNames()
    const text = count > 0 ? `Launcher · ${count}` : 'Launcher'
    const tooltip =
      count > 0
        ? `${count} processi attivi: ${names.join(', ')}`.slice(0, 200)
        : 'ORCA Process Launcher — nessun processo attivo'
    void this.orca.host
      .call('statusBar.update', {
        id: 'launcher',
        text,
        tone: count > 0 ? 'success' : 'neutral',
        tooltip,
        visible: true
      })
      .catch((error) => this.orca.log(`statusBar update failed: ${errorMessage(error)}`))
  }

  private scheduleRuntimeSave(): void {
    if (this.closed) return
    this.queue.schedule('runtime', 100, async () => {
      await saveRuntime(this.orca.storage, this.pm.runtimeEntries())
    })
  }

  private scheduleTailSave(delayMs: number): void {
    if (this.closed) return
    this.queue.schedule('tails', delayMs, async () => {
      const lines = this.settings.persistTailLines
      const tails =
        lines > 0 ? this.consoles.exportTails(lines, this.settings.persistTailKiB * 1024) : []
      await saveTails(this.orca.storage, tails)
    })
  }

  private scheduleHistorySave(delayMs: number): void {
    if (this.closed) return
    this.queue.schedule('history', delayMs, async () => {
      await saveHistory(this.orca.storage, this.history.slice(0, 100))
    })
  }

  private pushHistory(entry: HistoryEntry): void {
    this.history.unshift(entry)
    if (this.history.length > 100) this.history.length = 100
    this.scheduleHistorySave(300)
  }

  private notifyFailure(configName: string, message: string): void {
    if (!this.settings.notifyOnFailure) return
    void this.orca.host
      .call('notifications.show', {
        title: `Processo fallito: ${configName}`,
        body: message.slice(0, 300)
      })
      .catch((error) => this.orca.log(`notification failed: ${errorMessage(error)}`))
  }

  private async resolveEnv(config: StoredConfig): Promise<ResolvedEnv> {
    const env: Record<string, string> = {}
    const filesEnv: Record<string, string> = {}
    const secrets: string[] = []
    const warnings: string[] = []
    const processEnv = process.env as Record<string, string>
    for (const rawPath of config.envFiles ?? []) {
      let filePath = substituteEnvVars(rawPath, processEnv)
      filePath = expandHome(filePath, os.homedir())
      if (!path.isAbsolute(filePath)) filePath = path.resolve(config.cwd || os.homedir(), filePath)
      let content: string
      try {
        content = fs.readFileSync(filePath, 'utf8')
      } catch {
        warnings.push(`File .env non trovato o non leggibile: ${filePath}`)
        continue
      }
      if (content.length > 512 * 1024) {
        content = content.slice(0, 512 * 1024)
        warnings.push(`File .env troncato a 512 KiB: ${filePath}`)
      }
      for (const [key, value] of Object.entries(parseEnvFile(content))) {
        filesEnv[key] = value
        // Env-file values are read live and never stored; credential-looking values are masked.
        if (isSensitiveVarName(key) && value.length >= 6 && !secrets.includes(value)) secrets.push(value)
      }
    }
    for (const entry of config.env) {
      if (!entry.secret) {
        env[entry.name] = entry.value
        if (isSensitiveVarName(entry.name) && entry.value.length >= 6 && !secrets.includes(entry.value)) {
          secrets.push(entry.value)
        }
        continue
      }
      let value: string | null = null
      try {
        value = await this.orca.secrets.get(secretKey(config.id, entry.name))
      } catch (error) {
        return { env, secrets, error: `Impossibile leggere il segreto ${entry.name}: ${errorMessage(error)}` }
      }
      if (value === null) return { env, secrets, error: `Valore secret mancante per ${entry.name}` }
      env[entry.name] = value
      if (value.length > 0 && !secrets.includes(value)) secrets.push(value)
    }
    return { env, filesEnv, secrets, ...(warnings.length > 0 ? { warnings } : {}) }
  }

  private async snapshot(): Promise<Snapshot> {
    try {
      await this.workspaceConfigs.refresh()
    } catch (error) {
      this.orca.log(`workspace refresh failed: ${errorMessage(error)}`)
    }
    const scope = this.workspaceConfigs.scopeWorkspace
    const focused = this.workspaceConfigs.focusedWorkspace
    const visibleManual = this.configManager
      .list()
      .filter((config) => !config.workspacePath || (scope !== null && config.workspacePath === scope.path))
    const manualDTOs = await Promise.all(visibleManual.map((config) => this.configManager.toDTO(config)))
    const virtualDTOs = scope ? await this.workspaceConfigs.dtosFor(scope.path) : []
    const configs: ConfigDTO[] = [...virtualDTOs, ...manualDTOs]
    const groups = this.computeGroups(configs)
    const visibleIds = new Set(configs.map((config) => config.id))
    const projects = this.buildProjects()
    return {
      configs,
      groups,
      consoles: this.consoles.allMetas().filter((meta) => visibleIds.has(meta.configId)),
      settings: { ...this.settings },
      activeWorkspace: scope ? { id: scope.id, name: scope.name, path: scope.path } : null,
      focusedWorkspace: focused ? { id: focused.id, name: focused.name, path: focused.path } : null,
      scopePinned: this.workspaceConfigs.pinned !== null,
      projects,
      openPicker: this.pendingPicker,
      revision: this.revision
    }
  }

  private buildProjects(): ProjectDTO[] {
    const scope = this.workspaceConfigs.scopeWorkspace
    const focused = this.workspaceConfigs.focusedWorkspace
    const pinnedPath = this.workspaceConfigs.pinned
    const runningByPath = new Map<string, { count: number; names: Set<string> }>()
    for (const configId of this.pm.activeConfigIds()) {
      const config = this.resolveConfig(configId)
      const workspacePath = config?.workspacePath ?? scope?.path ?? null
      if (!workspacePath) continue
      let bucket = runningByPath.get(workspacePath)
      if (!bucket) {
        bucket = { count: 0, names: new Set() }
        runningByPath.set(workspacePath, bucket)
      }
      bucket.count += 1
      bucket.names.add(config?.name ?? configId)
    }
    const projects: ProjectDTO[] = []
    for (const workspace of this.workspaceConfigs.workspaces) {
      const configs = this.projectConfigs(workspace.path)
      const running = runningByPath.get(workspace.path)
      const configCount = configs.length
      const runningCount = running?.count ?? 0
      if (configCount === 0 && runningCount === 0 && pinnedPath !== workspace.path) continue
      projects.push({
        id: workspace.id,
        name: workspace.name,
        path: workspace.path,
        focused: workspace.path === focused?.path,
        pinned: pinnedPath === workspace.path,
        configCount,
        runningCount,
        runningNames: running ? [...running.names] : [],
        configs: configs.map((config) => ({
          id: config.id,
          name: config.name,
          enabled: config.enabled,
          running: this.pm.activeFor(config.id).length > 0
        }))
      })
    }
    projects.sort(
      (a, b) =>
        Number(b.runningCount > 0) - Number(a.runningCount > 0) ||
        Number(b.pinned) - Number(a.pinned) ||
        Number(b.focused) - Number(a.focused) ||
        a.name.localeCompare(b.name, 'it')
    )
    return projects
  }

  private async selectProject(input: { path?: string | null }): Promise<OpResult> {
    try {
      await this.workspaceConfigs.refresh()
    } catch (error) {
      this.orca.log(`workspace refresh failed: ${errorMessage(error)}`)
    }
    const rawPath = input && typeof input === 'object' ? input.path : null
    if (rawPath !== null && rawPath !== undefined) {
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
        return { ok: false, error: { field: 'workspace', message: 'Percorso del progetto non valido' } }
      }
      if (!this.workspaceConfigs.setPinned(rawPath)) {
        return { ok: false, error: { field: 'workspace', message: 'Workspace locale non trovato' } }
      }
    } else {
      this.workspaceConfigs.setPinned(null)
    }
    this.restoreAllTails()
    this.markConfigsChanged()
    return { ok: true }
  }

  /** Configurations of a project, in the same order the panel shows them. */
  private projectConfigs(projectPath: string): StoredConfig[] {
    const configs: StoredConfig[] = []
    for (const entry of this.workspaceConfigs.virtualEntriesFor(projectPath)) {
      const config = this.workspaceConfigs.getConfig(entry.id)
      if (config) configs.push(config)
    }
    for (const config of this.configManager.list()) {
      if (config.workspacePath === projectPath) configs.push(config)
    }
    if (this.workspaceConfigs.focusedWorkspace?.path === projectPath) {
      for (const config of this.configManager.list()) {
        if (!config.workspacePath) configs.push(config)
      }
    }
    return configs
  }

  private configProjectPath(config: StoredConfig | undefined): string | null {
    if (!config) return null
    return config.workspacePath ?? this.workspaceConfigs.scopeWorkspace?.path ?? null
  }

  /** Starts every enabled configuration of a project, or only the given one. Busy configurations
   *  are skipped; a failing configuration does not stop the others. */
  private async startProject(input: { path?: string; configId?: string }): Promise<StartResult> {
    const projectPath = typeof input?.path === 'string' ? input.path : ''
    if (projectPath.length === 0) {
      return { ok: false, error: { field: 'workspace', message: 'Percorso del progetto mancante' } }
    }
    await this.workspaceConfigs.refresh().catch(() => undefined)
    const single = typeof input?.configId === 'string'
    const enabled = this.projectConfigs(projectPath).filter((item) => item.enabled)
    const requested = single ? enabled.find((item) => item.id === input.configId) : undefined
    if (single && !requested) {
      return { ok: false, error: { field: 'config', message: 'Configurazione del progetto non trovata' } }
    }
    const targets = requested ? [requested] : enabled
    if (targets.length === 0) {
      return { ok: false, error: { field: 'config', message: 'Nessuna configurazione avviabile per questo progetto' } }
    }
    const started: StartResult[] = []
    const failures: StartFailure[] = []
    for (const config of targets) {
      if (!requested && this.pm.isBusy(config.id)) continue
      const result = await this.pm.start(config.id)
      if (result.ok) started.push(result)
      else failures.push({ configId: config.id, name: config.name, message: result.error?.message ?? 'Avvio fallito' })
    }
    if (started.length > 0) this.flushBroadcastNow()
    if (started.length === 0 && failures.length === 0) {
      return { ok: false, error: { field: 'run', message: 'Tutti i processi del progetto sono già in esecuzione' } }
    }
    if (started.length === 0) {
      return { ok: false, error: { field: 'run', message: failures[0].message }, failures }
    }
    return { ok: true, consoleId: started.find((result) => result.consoleId)?.consoleId, failures }
  }

  /** Stops every process the launcher manages for one project. */
  private async stopProject(input: { path?: string }): Promise<OpResult> {
    const projectPath = typeof input?.path === 'string' ? input.path : ''
    if (projectPath.length === 0) {
      return { ok: false, error: { field: 'workspace', message: 'Percorso del progetto mancante' } }
    }
    await this.workspaceConfigs.refresh().catch(() => undefined)
    const configIds = [...new Set(this.pm.activeConfigIds())].filter(
      (id) => this.configProjectPath(this.resolveConfig(id)) === projectPath
    )
    let stopped = 0
    for (const configId of configIds) {
      const result = await this.pm.stop({ configId })
      if (result.ok) stopped += 1
    }
    if (stopped > 0) this.flushBroadcastNow()
    if (stopped === 0) {
      return { ok: false, error: { field: 'run', message: 'Nessun processo attivo per questo progetto' } }
    }
    return { ok: true }
  }

  private computeGroups(configs: readonly ConfigDTO[]): GroupDTO[] {
    const counts = new Map<string, number>()
    for (const config of configs) {
      if (!config.group) continue
      counts.set(config.group, (counts.get(config.group) ?? 0) + 1)
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, 'it'))
  }

  private async saveConfig(input: unknown): Promise<ConfigSaveResult> {
    let effective = input
    if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
      const rec = input as Record<string, unknown>
      const hasId = typeof rec.id === 'string' && rec.id.trim().length > 0
      const scope = this.workspaceConfigs.scopeWorkspace
      if (!hasId && scope && rec.workspacePath === undefined && rec.workspacePath !== null) {
        effective = { ...rec, workspacePath: scope.path }
      }
    }
    const result = await this.configManager.save(effective)
    if (result.ok && result.config) {
      if (!result.config.enabled) this.pm.cancelAutoRestart(result.config.id)
      this.scheduleTailSave(200)
    }
    return result
  }

  private async deleteConfig(input: { id: string }): Promise<OpResult> {
    if (this.workspaceConfigs.getEntry(input.id)) {
      return {
        ok: false,
        error: {
          field: 'config',
          message: 'Configurazione derivata da .vscode: modifica launch.json/tasks.json per rimuoverla.'
        }
      }
    }
    const result = await this.configManager.delete(input.id)
    if (result.ok) {
      this.consoles.removeForConfig(input.id)
      this.scheduleTailSave(50)
      this.flushBroadcastNow()
    }
    return result
  }

  private async saveOverrides(input: { id: string; env: unknown }): Promise<ConfigSaveResult> {
    const result = await this.workspaceConfigs.saveOverrides(input.id, input.env)
    if (result.ok) this.flushBroadcastNow()
    return result
  }

  private async startConfig(input: { configId: string }): Promise<StartResult> {
    await this.workspaceConfigs.refresh().catch(() => undefined)
    const result = await this.pm.start(input.configId)
    if (result.ok) this.flushBroadcastNow()
    return result
  }

  private async restartConfig(configId: string): Promise<OpResult> {
    await this.workspaceConfigs.refresh().catch(() => undefined)
    return this.pm.restart(configId)
  }

  private checkWorkspacePath(raw: unknown): { ok: true; dir: string } | { ok: false; error: string } {
    const input = typeof raw === 'string' ? raw.trim() : ''
    if (input.length === 0) return { ok: false, error: 'Percorso del workspace mancante' }
    if (!path.isAbsolute(input)) return { ok: false, error: 'Indica un percorso assoluto della cartella del workspace' }
    const dir = path.resolve(input)
    try {
      if (!fs.statSync(dir).isDirectory()) return { ok: false, error: 'Il percorso indicato non è una cartella' }
    } catch {
      return { ok: false, error: `Cartella non trovata: ${dir}` }
    }
    return { ok: true, dir }
  }

  private resolveConfig(id: string): StoredConfig | undefined {
    return this.configManager.get(id) ?? this.workspaceConfigs.getConfig(id)
  }

  private visibleConfigIds(): Set<string> {
    const scope = this.workspaceConfigs.scopeWorkspace
    const ids = new Set<string>()
    for (const config of this.configManager.list()) {
      if (!config.workspacePath || (scope !== null && config.workspacePath === scope.path)) ids.add(config.id)
    }
    if (scope) {
      for (const entry of this.workspaceConfigs.virtualEntriesFor(scope.path)) ids.add(entry.id)
    }
    return ids
  }

  /** Restores persisted console tails for every known configuration (across projects). */
  private restoreAllTails(): void {
    const validIds = new Set<string>()
    for (const config of this.configManager.list()) validIds.add(config.id)
    for (const entry of this.workspaceConfigs.virtualEntries()) validIds.add(entry.id)
    this.consoles.restoreTails(this.allTails, validIds)
  }

  private async handleWorkspaceEvent(): Promise<void> {
    try {
      const result = await this.workspaceConfigs.refresh()
      if (result.changed) {
        this.restoreAllTails()
        this.markConfigsChanged()
      }
    } catch (error) {
      this.orca.log(`workspace refresh failed: ${errorMessage(error)}`)
    }
  }

  private async aiKey(): Promise<{ key: string; source: AiKeySource }> {
    try {
      const stored = await this.orca.secrets.get(AI_SECRET_KEY)
      if (typeof stored === 'string' && stored.length > 0) return { key: stored, source: 'secret' }
    } catch (error) {
      this.orca.log(`ai key read failed: ${errorMessage(error)}`)
    }
    const fromEnv = process.env[this.settings.aiApiKeyEnv]
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return { key: fromEnv, source: 'env' }
    return { key: '', source: 'none' }
  }

  private async aiStatus(): Promise<AiStatus> {
    const { source } = await this.aiKey()
    let validUrl = false
    try {
      const url = new URL(this.settings.aiBaseUrl)
      validUrl = url.protocol === 'http:' || url.protocol === 'https:'
    } catch {
      validUrl = false
    }
    const needsKey = !isLocalEndpoint(this.settings.aiBaseUrl)
    const ready = validUrl && this.settings.aiModel.length > 0 && (!needsKey || source !== 'none')
    return {
      baseUrl: this.settings.aiBaseUrl,
      model: this.settings.aiModel,
      apiKeyEnv: this.settings.aiApiKeyEnv,
      keySource: source,
      ready,
      needsKey
    }
  }

  private async aiContext(rawPath: unknown): Promise<AiContextResult> {
    const checked = this.checkWorkspacePath(rawPath)
    if (!checked.ok) return { ok: false, error: checked.error }
    try {
      const project = gatherProjectContext(checked.dir, this.configManager.list())
      return { ok: true, context: project.summary }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  private async aiSuggest(rawPath: unknown): Promise<AiSuggestResult> {
    const checked = this.checkWorkspacePath(rawPath)
    if (!checked.ok) return { ok: false, suggestions: [], error: checked.error }
    const dir = checked.dir
    const status = await this.aiStatus()
    const project = gatherProjectContext(dir, this.configManager.list())
    if (!status.ready) {
      let error = 'Configurazione AI incompleta: controlla base URL e modello nelle impostazioni del plugin'
      try {
        const url = new URL(status.baseUrl)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol')
      } catch {
        error = `Endpoint AI non valido: "${status.baseUrl}" (imposta un URL http:// o https:// nelle impostazioni del plugin)`
      }
      if (error.startsWith('Configurazione AI') && status.needsKey && status.keySource === 'none') {
        error = `Chiave API mancante: salvala nel pannello oppure imposta la variabile d'ambiente ${status.apiKeyEnv}`
      }
      return { ok: false, suggestions: [], context: project.summary, error }
    }
    const { key } = await this.aiKey()
    const messages = buildMessages(project)
    let content: string
    try {
      content = await callChatCompletion({
        baseUrl: this.settings.aiBaseUrl,
        model: this.settings.aiModel,
        apiKey: key,
        messages
      })
    } catch (error) {
      return { ok: false, suggestions: [], context: project.summary, error: errorMessage(error) }
    }
    const parsed = parseSuggestions(content)
    if (!parsed.ok) {
      return { ok: false, suggestions: [], context: project.summary, error: parsed.error }
    }
    const suggestions = buildSuggestions(parsed.items, {
      workspacePath: dir,
      existing: this.configManager.list(),
      homeDir: os.homedir()
    })
    return { ok: true, suggestions, context: project.summary, model: status.model }
  }

  private async setAiKey(input: { value: string }): Promise<AiSetKeyResult> {
    const value = typeof input?.value === 'string' ? input.value.trim() : ''
    if (value.length === 0) return { ok: false, error: 'Chiave API vuota' }
    if (value.length > 4096) return { ok: false, error: 'Chiave API troppo lunga' }
    try {
      await this.orca.secrets.set(AI_SECRET_KEY, value)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: `Impossibile salvare la chiave cifrata (${errorMessage(error)}). Su Linux senza portachiavi usa la variabile d'ambiente ${this.settings.aiApiKeyEnv}.`
      }
    }
  }

  private async clearAiKey(): Promise<AiSetKeyResult> {
    try {
      await this.orca.secrets.delete(AI_SECRET_KEY)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: `Impossibile rimuovere la chiave: ${errorMessage(error)}` }
    }
  }

  private registerHandlers(): void {
    this.orca.panels.handle('launcher.snapshot', async () => {
      await this.ready
      return this.snapshot()
    })
    this.orca.panels.handle('config.save', async (input) => {
      await this.ready
      return this.saveConfig(input)
    })
    this.orca.panels.handle('config.delete', async (input) => {
      await this.ready
      return this.deleteConfig(input)
    })
    this.orca.panels.handle('config.duplicate', async (input) => {
      await this.ready
      return this.configManager.duplicate(input.id)
    })
    this.orca.panels.handle('config.overrides', async (input) => {
      await this.ready
      return this.saveOverrides(input)
    })
    this.orca.panels.handle('workspaces.list', async () => {
      await this.ready
      return listLocalWorkspaces(this.orca)
    })
    this.orca.panels.handle('ai.status', async () => {
      await this.ready
      return this.aiStatus()
    })
    this.orca.panels.handle('ai.context', async (input) => {
      await this.ready
      return this.aiContext(input?.workspacePath)
    })
    this.orca.panels.handle('ai.suggest', async (input) => {
      await this.ready
      return this.aiSuggest(input?.workspacePath)
    })
    this.orca.panels.handle('ai.setKey', async (input) => {
      await this.ready
      return this.setAiKey(input)
    })
    this.orca.panels.handle('ai.clearKey', async () => {
      await this.ready
      return this.clearAiKey()
    })
    this.orca.panels.handle('launcher.start', async (input) => {
      await this.ready
      return this.startConfig(input)
    })
    this.orca.panels.handle('launcher.stop', async (input) => {
      await this.ready
      return this.pm.stop(input)
    })
    this.orca.panels.handle('launcher.restart', async (input) => {
      await this.ready
      return this.restartConfig(input.configId)
    })
    this.orca.panels.handle('launcher.selectProject', async (input) => {
      await this.ready
      return this.selectProject(input)
    })
    this.orca.panels.handle('launcher.startProject', async (input) => {
      await this.ready
      return this.startProject(input)
    })
    this.orca.panels.handle('launcher.stopProject', async (input) => {
      await this.ready
      return this.stopProject(input)
    })
    this.orca.panels.handle('launcher.pickerAck', async () => {
      this.pendingPicker = false
      return { ok: true }
    })
    this.orca.panels.handle('console.read', async (input): Promise<ConsoleReadResult> => {
      await this.ready
      return this.consoles.read(input)
    })
    this.orca.panels.handle('console.clear', async (input): Promise<OpResult> => {
      await this.ready
      const meta = this.consoles.clear(input.consoleId)
      if (!meta) return { ok: false, error: { field: 'console', message: 'Console non trovata' } }
      this.scheduleTailSave(100)
      this.flushBroadcastNow()
      return { ok: true }
    })
    this.orca.panels.handle('console.close', async (input): Promise<OpResult> => {
      await this.ready
      const session = this.consoles.get(input.consoleId)
      if (!session) return { ok: true }
      if (session.active) {
        return {
          ok: false,
          error: { field: 'console', message: 'Processo in esecuzione: fermalo prima di chiudere la console' }
        }
      }
      this.consoles.close(input.consoleId)
      this.scheduleTailSave(50)
      this.flushBroadcastNow()
      return { ok: true }
    })
  }

  async shutdown(): Promise<void> {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.broadcastTimer)
    this.broadcastTimer = null
    for (const disposable of this.disposables) {
      try {
        disposable.dispose()
      } catch {
        // already disposed
      }
    }
    this.disposables = []
    this.workspaceConfigs.deactivate()
    await this.pm.shutdown().catch((error) => this.orca.log(`shutdown: ${errorMessage(error)}`))
    this.queue.disposeTimers()
    const lines = this.settings.persistTailLines
    const tails =
      lines > 0 ? this.consoles.exportTails(lines, this.settings.persistTailKiB * 1024) : []
    this.queue.run('runtime', () => saveRuntime(this.orca.storage, []))
    this.queue.run('tails', () => saveTails(this.orca.storage, tails))
    this.queue.run('history', () => saveHistory(this.orca.storage, this.history.slice(0, 100)))
    await this.queue.flush().catch((error) => this.orca.log(`flush failed: ${errorMessage(error)}`))
  }
}

let activeRuntime: WorkerRuntime | null = null

export default function activate(orca: OrcaWorkerApi): void {
  activeRuntime = new WorkerRuntime(orca)
  activeRuntime.start()
}

export async function deactivate(): Promise<void> {
  const runtime = activeRuntime
  activeRuntime = null
  if (runtime) await runtime.shutdown()
}
