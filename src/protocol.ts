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

/** Where an imported configuration came from in a `.vscode` folder. */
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
  env: EnvEntryDTO[]
  /** Dotenv files read at every launch (absolute, or relative to the working directory). */
  envFiles: string[]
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
  source?: ConfigSource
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

export interface Snapshot {
  configs: ConfigDTO[]
  groups: GroupDTO[]
  consoles: ConsoleMeta[]
  settings: EffectiveSettings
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

export interface StartResult extends OpResult {
  consoleId?: string
}

// ---------- VS Code import ----------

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

export type ImportEntryStatus = 'new' | 'exists' | 'changed' | 'conflict' | 'unsupported'

export interface ImportEntry {
  key: string
  file: 'launch.json' | 'tasks.json'
  name: string
  status: ImportEntryStatus
  reason?: string
  warnings: string[]
  errors: FieldError[]
  input?: ConfigInput
  existingId?: string | null
  commandPreview?: string
}

export interface ImportPreview {
  ok: boolean
  workspacePath: string
  entries: ImportEntry[]
  notes: string[]
  error?: string
}

export interface ImportResult {
  ok: boolean
  imported: number
  updated: number
  skipped: number
  errors: FieldError[]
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
    'launcher.start': { input: { configId: string }; output: StartResult }
    'launcher.stop': { input: { configId?: string; runId?: string }; output: OpResult }
    'launcher.restart': { input: { configId: string }; output: OpResult }
    'console.read': {
      input: { consoleId: string; epoch?: number | null; afterSeq: number; maxLines?: number }
      output: ConsoleReadResult
    }
    'console.clear': { input: { consoleId: string }; output: OpResult }
    'console.close': { input: { consoleId: string }; output: OpResult }
    'workspaces.list': { input: Record<string, never>; output: WorkspaceListResult }
    'vscode.scan': { input: { workspacePath: string }; output: ImportPreview }
    'vscode.import': {
      input: { workspacePath: string; keys: string[]; updateExisting?: boolean }
      output: ImportResult
    }
    'ai.status': { input: Record<string, never>; output: AiStatus }
    'ai.context': { input: { workspacePath: string }; output: AiContextResult }
    'ai.suggest': { input: { workspacePath: string }; output: AiSuggestResult }
    'ai.setKey': { input: { value: string }; output: AiSetKeyResult }
    'ai.clearKey': { input: Record<string, never>; output: AiSetKeyResult }
  }
  interface PluginPanelEvents {
    'launcher.changed': { revision: number; configsChanged: boolean; consoles: ConsoleMeta[] }
  }
}
