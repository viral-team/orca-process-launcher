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
  mode: ExecMode
  allowMultiple: boolean
  autoRestart: AutoRestartConfig
  enabled: boolean
  createdAt: number
  updatedAt: number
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
  mode: ExecMode
  allowMultiple: boolean
  autoRestart: AutoRestartConfig
  enabled: boolean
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
  }
  interface PluginPanelEvents {
    'launcher.changed': { revision: number; configsChanged: boolean; consoles: ConsoleMeta[] }
  }
}
