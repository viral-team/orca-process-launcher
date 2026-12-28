// Persistence Layer: versioned JSON values in the plugin's own storage, kept in separate keys
// (configs, history, runtime, consoles) with bounds and serialized writes.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { StoredConsoleTail } from './console-manager.ts'
import type { AutoRestartMode, ConsoleLine, LineKind, RunState } from './protocol.ts'
import { ENV_NAME_RE, MAX_ENV_FILE_PATH, MAX_ENV_FILES, clampInt, errorMessage, isRunState } from './model.ts'
import type { StoredConfig, StoredEnv } from './model.ts'

export const STORAGE_KEYS = {
  configs: 'configs',
  history: 'history',
  runtime: 'runtime',
  consoles: 'consoles',
  overrides: 'overrides',
  ui: 'ui'
} as const

export const MAX_HISTORY = 100
export const MAX_TAILS = 20
export const MAX_TAIL_LINES = 1000

export type PluginStorage = Pick<OrcaWorkerApi['storage'], 'get' | 'set'>

export interface HistoryEntry {
  runId: string
  configId: string
  configName: string
  startedAt: number
  endedAt: number
  state: RunState
  exitCode: number | null
  signal: string | null
  reason: 'exit' | 'stopped' | 'spawn-failed' | 'interrupted'
}

export interface RuntimeEntry {
  runId: string
  configId: string
  consoleId: string
  configName: string
  pid: number
  startedAt: number
  platform: string
  startTimeSig: string | null
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function optNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function sanitizeStoredEnv(raw: unknown): StoredEnv | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const entry = raw as Record<string, unknown>
  const name = str(entry.name)
  if (!name || !ENV_NAME_RE.test(name)) return null
  const secret = entry.secret === true
  return { name, secret, value: secret ? '' : str(entry.value) }
}

function sanitizeStoredConfig(raw: unknown): StoredConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = str(rec.id)
  const name = str(rec.name)
  const command = str(rec.command)
  if (!id || !name || !command) return null
  // Legacy imported copies (v0.2.x) are dropped: VS Code entries now come live from launch.json.
  if (typeof rec.source === 'object' && rec.source !== null && !Array.isArray(rec.source)) return null
  const args = Array.isArray(rec.args) ? rec.args.filter((item): item is string => typeof item === 'string') : []
  const envFiles = Array.isArray(rec.envFiles)
    ? rec.envFiles
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && item.length <= MAX_ENV_FILE_PATH)
        .map((item) => item.trim())
        .slice(0, MAX_ENV_FILES)
    : []
  const env: StoredEnv[] = []
  if (Array.isArray(rec.env)) {
    for (const item of rec.env) {
      const parsed = sanitizeStoredEnv(item)
      if (parsed) env.push(parsed)
    }
  }
  const ar = typeof rec.autoRestart === 'object' && rec.autoRestart !== null && !Array.isArray(rec.autoRestart)
    ? (rec.autoRestart as Record<string, unknown>)
    : {}
  const arMode: AutoRestartMode =
    ar.mode === 'always' || ar.mode === 'on-failure' || ar.mode === 'never' ? ar.mode : 'never'
  const workspacePath = str(rec.workspacePath).trim()
  return {
    id,
    name,
    description: str(rec.description),
    group: str(rec.group),
    command,
    args,
    cwd: str(rec.cwd),
    env,
    envFiles,
    mode: rec.mode === 'shell' ? 'shell' : 'direct',
    allowMultiple: rec.allowMultiple === true,
    autoRestart: {
      mode: arMode,
      delayMs: clampInt(ar.delayMs, 1000, 0, 600000),
      maxRestarts: clampInt(ar.maxRestarts, 5, 0, 100)
    },
    enabled: rec.enabled !== false,
    createdAt: num(rec.createdAt, 0),
    updatedAt: num(rec.updatedAt, 0),
    ...(workspacePath ? { workspacePath } : {})
  }
}

export async function loadStoredConfigs(storage: PluginStorage): Promise<StoredConfig[]> {
  const raw = await storage.get(STORAGE_KEYS.configs)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.configs)) return []
  const out: StoredConfig[] = []
  let dropped = 0
  for (const item of rec.configs) {
    const parsed = sanitizeStoredConfig(item)
    if (parsed) out.push(parsed)
    else dropped += 1
  }
  if (dropped > 0) {
    // Rewrite the store so legacy snapshots (which could contain copied env values) are erased.
    await storage.set(STORAGE_KEYS.configs, { version: 1, configs: out } as unknown as JsonValue)
  }
  return out.slice(0, 200)
}

export interface StoredOverride {
  id: string
  env: StoredEnv[]
}

function sanitizeOverrides(raw: unknown): StoredOverride[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.entries)) return []
  const out: StoredOverride[] = []
  for (const item of rec.entries) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const id = str(entry.id)
    if (!id) continue
    const env: StoredEnv[] = []
    if (Array.isArray(entry.env)) {
      for (const rawEnv of entry.env) {
        const parsed = sanitizeStoredEnv(rawEnv)
        if (parsed) env.push(parsed)
      }
    }
    if (env.length > 0) out.push({ id, env })
  }
  return out.slice(0, 500)
}

export async function loadOverrides(storage: PluginStorage): Promise<StoredOverride[]> {
  const raw = await storage.get(STORAGE_KEYS.overrides)
  return sanitizeOverrides(raw)
}

export async function saveOverrides(storage: PluginStorage, overrides: readonly StoredOverride[]): Promise<void> {
  await storage.set(STORAGE_KEYS.overrides, {
    version: 1,
    entries: overrides.slice(0, 500)
  } as unknown as JsonValue)
}

export async function saveStoredConfigs(storage: PluginStorage, configs: readonly StoredConfig[]): Promise<void> {
  await storage.set(STORAGE_KEYS.configs, { version: 1, configs } as unknown as JsonValue)
}

function sanitizeHistoryEntry(raw: unknown): HistoryEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const runId = str(rec.runId)
  const configId = str(rec.configId)
  const configName = str(rec.configName)
  if (!runId || !configId) return null
  const state: RunState = isRunState(rec.state) ? rec.state : 'stopped'
  const reason =
    rec.reason === 'stopped' || rec.reason === 'spawn-failed' || rec.reason === 'interrupted' ? rec.reason : 'exit'
  return {
    runId,
    configId,
    configName,
    startedAt: num(rec.startedAt, 0),
    endedAt: num(rec.endedAt, 0),
    state,
    exitCode: optNum(rec.exitCode),
    signal: typeof rec.signal === 'string' ? rec.signal : null,
    reason
  }
}

export async function loadHistory(storage: PluginStorage): Promise<HistoryEntry[]> {
  const raw = await storage.get(STORAGE_KEYS.history)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.entries)) return []
  const out: HistoryEntry[] = []
  for (const item of rec.entries) {
    const parsed = sanitizeHistoryEntry(item)
    if (parsed) out.push(parsed)
    if (out.length >= MAX_HISTORY) break
  }
  return out
}

export async function saveHistory(storage: PluginStorage, entries: readonly HistoryEntry[]): Promise<void> {
  await storage.set(STORAGE_KEYS.history, { version: 1, entries: entries.slice(0, MAX_HISTORY) } as unknown as JsonValue)
}

export async function loadRuntime(storage: PluginStorage): Promise<RuntimeEntry[]> {
  const raw = await storage.get(STORAGE_KEYS.runtime)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.active)) return []
  const out: RuntimeEntry[] = []
  for (const item of rec.active) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const runId = str(entry.runId)
    const configId = str(entry.configId)
    const pid = num(entry.pid, 0)
    if (!runId || !configId || pid <= 0) continue
    out.push({
      runId,
      configId,
      consoleId: str(entry.consoleId) || `config:${configId}`,
      configName: str(entry.configName),
      pid: Math.floor(pid),
      startedAt: num(entry.startedAt, 0),
      platform: str(entry.platform),
      startTimeSig: typeof entry.startTimeSig === 'string' ? entry.startTimeSig : null
    })
  }
  return out
}

export async function saveRuntime(storage: PluginStorage, entries: readonly RuntimeEntry[]): Promise<void> {
  await storage.set(STORAGE_KEYS.runtime, { version: 1, active: entries } as unknown as JsonValue)
}

function sanitizeTailLine(raw: unknown): ConsoleLine | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const seq = num(rec.seq, 0)
  const t = num(rec.t, 0)
  const k: LineKind = rec.k === 'out' || rec.k === 'err' ? rec.k : 'sys'
  const text = str(rec.text)
  if (seq <= 0) return null
  return { seq: Math.floor(seq), t, k, text }
}

function sanitizeTail(raw: unknown): StoredConsoleTail | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const consoleId = str(rec.consoleId)
  const configId = str(rec.configId)
  const configName = str(rec.configName)
  if (!consoleId || !configId) return null
  const lines: ConsoleLine[] = []
  if (Array.isArray(rec.lines)) {
    for (const item of rec.lines) {
      const parsed = sanitizeTailLine(item)
      if (parsed) lines.push(parsed)
      if (lines.length >= MAX_TAIL_LINES) break
    }
  }
  const state: RunState = isRunState(rec.state) ? rec.state : 'stopped'
  return {
    consoleId,
    configId,
    configName,
    epoch: Math.max(1, Math.floor(num(rec.epoch, 1))),
    nextSeq: Math.max(1, Math.floor(num(rec.nextSeq, 1))),
    lines,
    state,
    startedAt: optNum(rec.startedAt),
    endedAt: optNum(rec.endedAt),
    exitCode: optNum(rec.exitCode),
    signal: typeof rec.signal === 'string' ? rec.signal : null,
    dropped: Math.max(0, Math.floor(num(rec.dropped, 0))),
    runId: typeof rec.runId === 'string' ? rec.runId : null
  }
}

export async function loadTails(storage: PluginStorage): Promise<StoredConsoleTail[]> {
  const raw = await storage.get(STORAGE_KEYS.consoles)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.tails)) return []
  const out: StoredConsoleTail[] = []
  for (const item of rec.tails) {
    const parsed = sanitizeTail(item)
    if (parsed) out.push(parsed)
    if (out.length >= MAX_TAILS) break
  }
  return out
}

export async function saveTails(storage: PluginStorage, tails: readonly StoredConsoleTail[]): Promise<void> {
  await storage.set(STORAGE_KEYS.consoles, { version: 1, tails: tails.slice(0, MAX_TAILS) } as unknown as JsonValue)
}

/** Serializes writes per key and debounces scheduled saves; a failed write is logged, never thrown
 *  into callers that are handling a process event. */
export class SaveQueue {
  private chains = new Map<string, Promise<void>>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private scheduled = new Map<string, () => Promise<void>>()
  private readonly onError: (message: string) => void

  constructor(onError: (message: string) => void = () => {}) {
    this.onError = onError
  }

  run(key: string, task: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(key) ?? Promise.resolve()
    const next = previous
      .catch(() => {})
      .then(task)
      .catch((error: unknown) => {
        this.onError(`save ${key} failed: ${errorMessage(error)}`)
      })
    this.chains.set(key, next)
    return next
  }

  schedule(key: string, delayMs: number, task: () => Promise<void>): void {
    this.scheduled.set(key, task)
    clearTimeout(this.timers.get(key))
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key)
        const fn = this.scheduled.get(key)
        this.scheduled.delete(key)
        if (fn) void this.run(key, fn)
      }, Math.max(0, delayMs))
    )
  }

  cancelScheduled(key: string): void {
    clearTimeout(this.timers.get(key))
    this.timers.delete(key)
    this.scheduled.delete(key)
  }

  /** Runs any pending debounced task now and waits for all queued writes. */
  async flush(): Promise<void> {
    for (const [key, timer] of [...this.timers]) {
      clearTimeout(timer)
      this.timers.delete(key)
      const fn = this.scheduled.get(key)
      this.scheduled.delete(key)
      if (fn) void this.run(key, fn)
    }
    await Promise.all([...this.chains.values()])
  }

  disposeTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.scheduled.clear()
  }
}
