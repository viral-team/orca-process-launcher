// Contract shared between the worker (src/worker.ts) and the HTML panel (panel/main.mjs).
// The panel cannot import TypeScript types, so it uses the same request and event names as
// plain strings; both sides must stay in sync with this file.

export type ExecMode = 'direct' | 'shell'
export type AutoRestartMode = 'never' | 'on-failure' | 'always'
export type RunState = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed'
export type LineKind = 'out' | 'err' | 'sys'

export interface AutoRestartConfig {
  mode: AutoRestartMode
  delayMs: number
  maxRestarts: number
}

/** Where a VS Code configuration came from in a `.vscode` folder. */
export interface ConfigSource {
  file: 'launch.json' | 'tasks.json'
  name: string
}

/** Configuration as shown in the panel. Secret values never cross the bridge: only `hasValue`. */
export interface EnvEntryDTO {
  name: string
  secret: boolean
  value: string
  hasValue: boolean
}

export interface ConfigDTO {
  id: string
  name: string
  description: string
  group: string
  command: string
  args: string[]
  cwd: string
  /** Manual configurations: saved env entries. VS Code configurations: empty (see overrideEnv). */
  env: EnvEntryDTO[]
  /** Dotenv files read at every launch (absolute, or relative to the working directory). */
  envFiles: string[]
  /** `vscode` entries come live from `.vscode/launch.json`/`tasks.json`; `manual` are saved here. */
  origin: 'manual' | 'vscode'
  /** Workspace path the configuration belongs to; null = visible in every workspace. */
  workspacePath: string | null
  /** VS Code configurations: names of the variables declared in the JSON (read-only). */
  sourceEnvNames: string[]
  /** VS Code configurations: saved override rows layered over the JSON variables. */
  overrideEnv: EnvEntryDTO[]
  mode: ExecMode
  allowMultiple: boolean
  autoRestart: AutoRestartConfig
  enabled: boolean
  createdAt: number
  updatedAt: number
  source?: ConfigSource
}

/** What the panel sends when saving a configuration. For secret vars, value `null` keeps the
 *  stored secret, a non-empty string replaces it, and `''` or `null` leaves it unset. */
export interface ConfigInput {
  id?: string
  name: string
  description: string
  group: string
  command: string
  args: string[]
  cwd: string
  env: { name: string; secret: boolean; value: string | null }[]
  envFiles?: string[]
  mode: ExecMode
  allowMultiple: boolean
  autoRestart: AutoRestartConfig
  enabled: boolean
  workspacePath?: string
}

export interface GroupDTO {
  name: string
  count: number
}

export interface FieldError {
  field: string
  message: string
}

export interface ConsoleMeta {
  consoleId: string
  configId: string
  name: string
  epoch: number
  nextSeq: number
  active: boolean
  state: RunState
  pid: number | null
  startedAt: number | null
  endedAt: number | null
  exitCode: number | null
  signal: string | null
  dropped: number
  runId: string | null
}

export interface ConsoleLine {
  seq: number
  t: number
  k: LineKind
  text: string
}

export interface EffectiveSettings {
  maxConsoleLines: number
  maxConsoleKiB: number
  stopGraceMs: number
  confirmStop: boolean
  autoScroll: boolean
  notifyOnFailure: boolean
  persistTailLines: number
  persistTailKiB: number
  aiBaseUrl: string
  aiModel: string
  aiApiKeyEnv: string
}

export interface ActiveWorkspace {
  id: string | null
  name: string
  path: string
}

export interface ProjectConfigDTO {
  id: string
  name: string
  enabled: boolean
  running: boolean
}

/** A local Orca workspace shown in the project switcher. */
export interface ProjectDTO {
  id: string | null
  name: string
  path: string
  focused: boolean
  pinned: boolean
  configCount: number
  runningCount: number
  runningNames: string[]
  configs: ProjectConfigDTO[]
}

export interface Snapshot {
  configs: ConfigDTO[]
  groups: GroupDTO[]
  consoles: ConsoleMeta[]
  settings: EffectiveSettings
  /** Selected scope: the pinned project, or Orca's focused workspace when not pinned. */
  activeWorkspace: ActiveWorkspace | null
  focusedWorkspace: ActiveWorkspace | null
  scopePinned: boolean
  projects: ProjectDTO[]
  openPicker: boolean
  revision: number
}

export interface ConsoleReadResult {
  found: boolean
  consoleId: string
  epoch: number
  reset: boolean
  lines: ConsoleLine[]
  dropped: number
  meta: ConsoleMeta | null
}

export interface OpResult {
  ok: boolean
  error?: FieldError
}

export interface ConfigSaveResult {
  ok: boolean
  config?: ConfigDTO
  errors?: FieldError[]
}

export interface StartFailure {
  configId: string
  name: string
  message: string
}

export interface StartResult extends OpResult {
  consoleId?: string
  /** Configurations that failed during a project group start; others may have started. */
  failures?: StartFailure[]
}

// ---------- VS Code workspace files ----------

export interface WorkspaceChoice {
  id: string | null
  name: string
  path: string
  focused: boolean
  hostId: string | null
}

export interface WorkspaceListResult {
  ok: boolean
  workspaces: WorkspaceChoice[]
  error?: string
}

// ---------- AI suggest ----------

export type AiKeySource = 'secret' | 'env' | 'none'

export interface AiStatus {
  baseUrl: string
  model: string
  apiKeyEnv: string
  keySource: AiKeySource
  ready: boolean
  needsKey: boolean
}

export interface AiContextFile {
  path: string
  bytes: number
}

export interface AiContextSummary {
  workspacePath: string
  files: AiContextFile[]
  existingConfigs: number
  totalChars: number
  truncated: boolean
  note?: string
}

export interface AiSuggestion {
  key: string
  input: ConfigInput
  valid: boolean
  errors: FieldError[]
  warnings: string[]
  reason: string
}

export interface AiSuggestResult {
  ok: boolean
  suggestions: AiSuggestion[]
  context?: AiContextSummary
  model?: string
  error?: string
}

export interface AiContextResult {
  ok: boolean
  context?: AiContextSummary
  error?: string
}

export interface AiSetKeyResult {
  ok: boolean
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'launcher.snapshot': { output: Snapshot }
    'config.save': { input: ConfigInput; output: ConfigSaveResult }
    'config.delete': { input: { id: string }; output: OpResult }
    'config.duplicate': { input: { id: string }; output: ConfigSaveResult }
    'config.overrides': {
      input: { id: string; env: { name: string; secret: boolean; value: string | null }[] }
      output: ConfigSaveResult
    }
    'launcher.start': { input: { configId: string }; output: StartResult }
    'launcher.stop': { input: { configId?: string; runId?: string }; output: OpResult }
    'launcher.restart': { input: { configId: string }; output: OpResult }
    'launcher.selectProject': { input: { path: string | null }; output: OpResult }
    'launcher.startProject': { input: { path: string; configId?: string }; output: StartResult }
    'launcher.stopProject': { input: { path: string }; output: OpResult }
    'launcher.pickerAck': { input: Record<string, never>; output: OpResult }
    'console.read': {
      input: { consoleId: string; epoch?: number | null; afterSeq: number; maxLines?: number }
      output: ConsoleReadResult
    }
    'console.clear': { input: { consoleId: string }; output: OpResult }
    'console.close': { input: { consoleId: string }; output: OpResult }
    'workspaces.list': { input: Record<string, never>; output: WorkspaceListResult }
    'ai.status': { input: Record<string, never>; output: AiStatus }
    'ai.context': { input: { workspacePath: string }; output: AiContextResult }
    'ai.suggest': { input: { workspacePath: string }; output: AiSuggestResult }
    'ai.setKey': { input: { value: string }; output: AiSetKeyResult }
    'ai.clearKey': { input: Record<string, never>; output: AiSetKeyResult }
  }
  interface PluginPanelEvents {
    'launcher.changed': {
      revision: number
      configsChanged: boolean
      consoles: ConsoleMeta[]
      projects?: ProjectDTO[]
      openPicker?: boolean
    }
  }
}
