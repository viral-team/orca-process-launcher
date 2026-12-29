// Process Manager: spawns, tracks, stops and restarts local processes independently of the UI.
// POSIX children lead their own process group (detached) so a stop reaches the whole tree; on
// Windows taskkill /T walks the tree. The worker is the parent, so processes die with it.
import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { EffectiveSettings, FieldError, RunState, StartResult } from './protocol.ts'
import type { StoredConfig } from './model.ts'
import { buildShellLine, describeLaunch, errorMessage, makeRedactor, sanitizeBaseEnv, substituteEnvVars } from './model.ts'
import type { ConsoleManager } from './console-manager.ts'
import type { HistoryEntry, RuntimeEntry } from './persistence.ts'
import { LineSplitter } from './output.ts'

export interface ResolvedEnv {
  env: Record<string, string>
  /** Values read from `.env` files at spawn time; config `env` entries override them. */
  filesEnv?: Record<string, string>
  secrets: string[]
  warnings?: string[]
  error?: string
}

export interface ProcessManagerDeps {
  platform?: NodeJS.Platform
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  killTree?: (pid: number, signal: NodeJS.Signals) => void
  taskkill?: (pid: number, force: boolean) => void
  readStartTime?: (pid: number) => string | null
  now?: () => number
  consoles: ConsoleManager
  getConfig: (id: string) => StoredConfig | undefined
  getSettings: () => EffectiveSettings
  resolveEnv: (config: StoredConfig) => Promise<ResolvedEnv>
  onChanged: (immediate?: boolean) => void
  onHistory: (entry: HistoryEntry) => void
  onRuntimeChanged: () => void
  onTailsChanged: () => void
  onFailureNotification?: (configName: string, message: string) => void
  log?: (message: string) => void
}

interface StartOptions {
  autoRestartCount?: number
  consoleId?: string
}

interface ActiveRun {
  runId: string
  configId: string
  configName: string
  consoleId: string
  child: ChildProcess | null
  state: RunState
  pid: number | null
  startedAt: number
  endedAt: number | null
  exitCode: number | null
  signal: string | null
  stopRequested: boolean
  finalized: boolean
  spawned: boolean
  spawnFailed: boolean
  spawnError: string | null
  suppressNotify: boolean
  autoRestartCount: number
  startTimeSig: string | null
  timers: Set<NodeJS.Timeout>
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null
  splitterOut: LineSplitter | null
  splitterErr: LineSplitter | null
}

interface PendingAutoRestart {
  configId: string
  consoleId: string
  timer: NodeJS.Timeout
}

export function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function readLinuxStartTime(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close === -1) return null
    const fields = stat.slice(close + 2).split(' ')
    const field = fields[19]
    return typeof field === 'string' && /^\d+$/.test(field) ? field : null
  } catch {
    return null
  }
}

export function defaultKillTree(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
    return
  } catch {
    // Not a group leader (or already gone): fall back to the single process.
  }
  try {
    process.kill(pid, signal)
  } catch {
    // already gone
  }
}

export function defaultTaskkill(pid: number, force: boolean): void {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const exe = path.win32.join(root, 'System32', 'taskkill.exe')
  const args = ['/PID', String(pid), '/T']
  if (force) args.push('/F')
  try {
    const killer = nodeSpawn(exe, args, { stdio: 'ignore', windowsHide: true, shell: false })
    killer.on('error', () => {
      try {
        process.kill(pid)
      } catch {
        // already gone
      }
    })
  } catch {
    try {
      process.kill(pid)
    } catch {
      // already gone
    }
  }
}

export class ProcessManager {
  private readonly active = new Map<string, ActiveRun>()
  private readonly pendingAuto = new Map<string, PendingAutoRestart>()
  private readonly restartAfterStop = new Set<string>()
  private readonly startingConfigs = new Set<string>()
  private readonly deps: ProcessManagerDeps
  private readonly platform: NodeJS.Platform
  private readonly spawnChild: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  private readonly killTree: (pid: number, signal: NodeJS.Signals) => void
  private readonly taskkill: (pid: number, force: boolean) => void
  private readonly readStartTime: (pid: number) => string | null
  private readonly now: () => number

  constructor(deps: ProcessManagerDeps) {
    this.deps = deps
    this.platform = deps.platform ?? process.platform
    this.spawnChild = deps.spawn ?? ((command, args, options) => nodeSpawn(command, [...args], options))
    this.killTree = deps.killTree ?? defaultKillTree
    this.taskkill = deps.taskkill ?? defaultTaskkill
    this.readStartTime = deps.readStartTime ?? readLinuxStartTime
    this.now = deps.now ?? Date.now
  }

  activeFor(configId: string): ActiveRun[] {
    return [...this.active.values()].filter((run) => run.configId === configId)
  }

  activeCount(): number {
    return this.active.size
  }

  /** One entry per active run (duplicates allowed for configurations started multiple times). */
  activeConfigIds(): string[] {
    return [...this.active.values()].map((run) => run.configId)
  }

  activeNames(): string[] {
    return [...new Set([...this.active.values()].map((run) => run.configName))]
  }

  activePids(): number[] {
    return [...this.active.values()].flatMap((run) => (run.pid === null ? [] : [run.pid]))
  }

  hasPendingAutoRestart(configId: string): boolean {
    for (const pending of this.pendingAuto.values()) {
      if (pending.configId === configId) return true
    }
    return false
  }

  isBusy(configId: string): boolean {
    return this.activeFor(configId).length > 0 || this.hasPendingAutoRestart(configId) || this.startingConfigs.has(configId)
  }

  cancelAutoRestart(configId: string): boolean {
    let cancelled = false
    for (const [runId, pending] of [...this.pendingAuto]) {
      if (pending.configId !== configId) continue
      clearTimeout(pending.timer)
      this.pendingAuto.delete(runId)
      this.consolesSystem(pending.consoleId, 'Riavvio automatico annullato')
      cancelled = true
    }
    if (cancelled) this.deps.onChanged()
    return cancelled
  }

  runtimeEntries(): RuntimeEntry[] {
    return [...this.active.values()].map((run) => ({
      runId: run.runId,
      configId: run.configId,
      consoleId: run.consoleId,
      configName: run.configName,
      pid: run.pid ?? 0,
      startedAt: run.startedAt,
      platform: this.platform,
      startTimeSig: run.startTimeSig
    })).filter((entry) => entry.pid > 0)
  }

  async start(configId: string, options: StartOptions = {}): Promise<StartResult> {
    const config = this.deps.getConfig(configId)
    if (!config) return { ok: false, error: { field: 'config', message: 'Configurazione non trovata' } }
    if (!config.enabled) return { ok: false, error: { field: 'config', message: 'Configurazione disabilitata' } }
    const busyExisting = this.activeFor(configId).length > 0 || this.startingConfigs.has(configId)
    if (!config.allowMultiple && (busyExisting || this.hasPendingAutoRestart(configId))) {
      return { ok: false, error: { field: 'run', message: 'Processo già in esecuzione per questa configurazione' } }
    }
    this.startingConfigs.add(configId)
    try {
      for (const [runId, pending] of [...this.pendingAuto]) {
        if (pending.configId === configId) {
          clearTimeout(pending.timer)
          this.pendingAuto.delete(runId)
        }
      }
      const resolved = await this.deps.resolveEnv(config)
      if (resolved.error) {
        return { ok: false, error: { field: 'env', message: resolved.error } }
      }
      const runId = randomUUID()
      const otherActive = this.activeFor(configId).filter((run) => !run.finalized)
      let consoleId: string
      const requestedConsole = options.consoleId ? this.deps.consoles.get(options.consoleId) : undefined
      if (requestedConsole && !requestedConsole.active) {
        consoleId = requestedConsole.consoleId
        this.deps.consoles.setRun(consoleId, { name: config.name })
      } else if (otherActive.length === 0) {
        consoleId = this.deps.consoles.ensureBase(config.id, config.name).consoleId
      } else {
        consoleId = this.deps.consoles.createExtra(runId, config.id, config.name).consoleId
      }
      const redact = makeRedactor(resolved.secrets)
      const startedAt = this.now()
      this.deps.consoles.setRun(consoleId, {
        active: true,
        state: 'starting',
        pid: null,
        startedAt,
        endedAt: null,
        exitCode: null,
        signal: null,
        runId,
        name: config.name
      })
      const display = describeLaunch(config, this.platform)
      this.deps.consoles.system(consoleId, `Avvio: ${redact(display)} (${config.mode})`)
      for (const warning of resolved.warnings ?? []) this.deps.consoles.system(consoleId, warning)
      const run: ActiveRun = {
        runId,
        configId: config.id,
        configName: config.name,
        consoleId,
        child: null,
        state: 'starting',
        pid: null,
        startedAt,
        endedAt: null,
        exitCode: null,
        signal: null,
        stopRequested: false,
        finalized: false,
        spawned: false,
        spawnFailed: false,
        spawnError: null,
        suppressNotify: false,
        autoRestartCount: options.autoRestartCount ?? 0,
        startTimeSig: null,
        timers: new Set(),
        exitInfo: null,
        splitterOut: null,
        splitterErr: null
      }

      // `${env:NAME}` placeholders (from imported VS Code configs) resolve against the worker env
      // plus this configuration's own env, so no environment value is stored in the config.
      const baseEnv = sanitizeBaseEnv(process.env)
      const missingEnv = new Set<string>()
      const configEnv: Record<string, string> = {}
      for (const [key, value] of Object.entries(resolved.env)) {
        configEnv[key] = substituteEnvVars(value, baseEnv, missingEnv)
      }
      const env: Record<string, string> = { ...baseEnv, ...(resolved.filesEnv ?? {}), ...configEnv }
      const cwdText = substituteEnvVars(config.cwd, env, missingEnv)
      const command = substituteEnvVars(config.command, env, missingEnv)
      const configArgs = config.args.map((arg) => substituteEnvVars(arg, env, missingEnv))
      const cwd = cwdText || os.homedir()
      if (missingEnv.size > 0) {
        this.deps.consoles.system(
          consoleId,
          `Variabili d'ambiente non definite in ${[...missingEnv].join(', ')}: sostituite con stringa vuota`
        )
      }
      let file: string
      let args: string[]
      if (config.mode === 'shell') {
        const shellPath =
          this.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh'
        const line = buildShellLine(command, configArgs, this.platform)
        file = shellPath
        args = this.platform === 'win32' ? ['/d', '/s', '/c', line] : ['-c', line]
      } else {
        file = command
        args = configArgs
      }

      let child: ChildProcess
      try {
        child = this.spawnChild(file, args, {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: this.platform !== 'win32',
          windowsHide: true,
          shell: false
        })
      } catch (error) {
        run.spawnFailed = true
        run.spawnError = errorMessage(error)
        run.state = 'failed'
        this.finalize(run, null, null)
        return { ok: true, consoleId }
      }
      run.child = child
      this.active.set(runId, run)
      this.attach(run, child, redact)
      this.deps.onChanged()
      this.deps.onRuntimeChanged()
      return { ok: true, consoleId }
    } finally {
      this.startingConfigs.delete(configId)
    }
  }

  private consolesSystem(consoleId: string, text: string): void {
    this.deps.consoles.system(consoleId, text)
  }

  private attach(run: ActiveRun, child: ChildProcess, redact: (text: string) => string): void {
    const out = new LineSplitter(
      (text) => {
        this.deps.consoles.append(run.consoleId, 'out', text)
        this.deps.onChanged()
      },
      { redact }
    )
    const err = new LineSplitter(
      (text) => {
        this.deps.consoles.append(run.consoleId, 'err', text)
        this.deps.onChanged()
      },
      { redact }
    )
    run.splitterOut = out
    run.splitterErr = err
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk))
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})

    child.on('spawn', () => {
      if (run.finalized) return
      run.spawned = true
      run.pid = child.pid ?? null
      if (run.pid !== null) run.startTimeSig = safeReadStartTime(this.readStartTime, run.pid)
      const state: RunState = run.stopRequested ? 'stopping' : 'running'
      run.state = state
      this.deps.consoles.setRun(run.consoleId, { state, pid: run.pid })
      if (run.stopRequested) {
        this.deps.consoles.system(run.consoleId, `Processo avviato (PID ${run.pid ?? '—'}) durante l'arresto`)
        this.sendStopSignal(run, false)
      } else {
        this.deps.consoles.system(run.consoleId, `Processo avviato (PID ${run.pid ?? '—'})`)
      }
      this.deps.onChanged(true)
      this.deps.onRuntimeChanged()
      this.deps.onTailsChanged()
    })

    child.on('error', (error) => {
      if (run.finalized) return
      if (!run.spawned) {
        run.spawnFailed = true
        run.spawnError = errorMessage(error)
        this.finalize(run, null, null)
        return
      }
      this.deps.consoles.system(run.consoleId, `Errore del processo: ${redact(errorMessage(error))}`)
      this.deps.log?.(`process error ${run.configName}: ${errorMessage(error)}`)
      this.deps.onChanged()
    })

    child.on('exit', (code, signal) => {
      run.exitInfo = { code, signal }
      const timer = setTimeout(() => {
        run.timers.delete(timer)
        if (!run.finalized) this.finalize(run, code, signal)
      }, 1500)
      run.timers.add(timer)
    })

    child.on('close', (code, signal) => {
      const info = run.exitInfo
      this.finalize(run, info?.code ?? code, info?.signal ?? signal)
    })
  }


  private sendStopSignal(run: ActiveRun, force: boolean): void {
    if (run.pid === null) return
    if (this.platform === 'win32') {
      this.taskkill(run.pid, force)
      return
    }
    this.killTree(run.pid, force ? 'SIGKILL' : 'SIGTERM')
  }

  private requestStop(run: ActiveRun): void {
    if (run.finalized || run.state === 'stopping') return
    run.stopRequested = true
    run.state = 'stopping'
    this.deps.consoles.setRun(run.consoleId, { state: 'stopping' })
    this.deps.consoles.system(run.consoleId, 'Arresto in corso…')
    this.deps.onChanged(true)
    this.sendStopSignal(run, false)
    const grace = Math.max(0, this.deps.getSettings().stopGraceMs)
    const graceTimer = setTimeout(() => {
      run.timers.delete(graceTimer)
      if (run.finalized) return
      this.sendStopSignal(run, true)
      const fallback = setTimeout(() => {
        run.timers.delete(fallback)
        if (!run.finalized) this.finalize(run, null, 'SIGKILL')
      }, 1500)
      run.timers.add(fallback)
    }, grace)
    run.timers.add(graceTimer)
  }

  private finalize(run: ActiveRun, code: number | null, signal: NodeJS.Signals | string | null): void {
    if (run.finalized) return
    run.finalized = true
    for (const timer of run.timers) clearTimeout(timer)
    run.timers.clear()
    run.splitterOut?.flush()
    run.splitterErr?.flush()
    try {
      run.child?.stdout?.destroy()
      run.child?.stderr?.destroy()
    } catch {
      // streams already closed
    }
    const endedAt = this.now()
    run.endedAt = endedAt
    run.exitCode = code
    run.signal = signal === null ? null : String(signal)
    this.active.delete(run.runId)

    let finalState: RunState
    if (run.stopRequested) finalState = 'stopped'
    else if (run.spawnFailed) finalState = 'failed'
    else if (signal !== null) finalState = 'failed'
    else if (code === 0) finalState = 'stopped'
    else finalState = 'failed'
    run.state = finalState

    const seconds = Math.max(0, (endedAt - run.startedAt) / 1000).toFixed(1)
    const outcome = run.spawnError
      ? `Avvio fallito: ${run.spawnError}`
      : `Processo terminato: codice ${code === null ? '—' : code}${signal ? `, segnale ${String(signal)}` : ''}`
    this.deps.consoles.setRun(run.consoleId, {
      active: false,
      state: finalState,
      pid: null,
      endedAt,
      exitCode: code,
      signal: signal === null ? null : String(signal),
      runId: run.runId
    })
    this.deps.consoles.system(run.consoleId, `${outcome} · ${finalState === 'stopped' ? 'Stopped' : 'Failed'} · ${seconds}s`)
    this.deps.onHistory({
      runId: run.runId,
      configId: run.configId,
      configName: run.configName,
      startedAt: run.startedAt,
      endedAt,
      state: finalState,
      exitCode: code,
      signal: signal === null ? null : String(signal),
      reason: run.spawnFailed ? 'spawn-failed' : run.stopRequested ? 'stopped' : 'exit'
    })
    this.deps.onRuntimeChanged()
    this.deps.onTailsChanged()
    if (finalState === 'failed' && !run.suppressNotify) {
      this.deps.onFailureNotification?.(run.configName, run.spawnError ?? outcome)
    }

    const stillActive = this.activeFor(run.configId).length > 0
    if (this.restartAfterStop.has(run.configId) && !stillActive) {
      this.restartAfterStop.delete(run.configId)
      void this.start(run.configId).then((result) => {
        if (!result.ok) {
          this.deps.consoles.system(run.consoleId, `Riavvio fallito: ${result.error?.message ?? 'errore'}`)
          this.deps.onChanged()
        }
      })
      this.deps.onChanged()
      return
    }

    if (!run.stopRequested && !this.restartAfterStop.has(run.configId)) {
      const config = this.deps.getConfig(run.configId)
      if (
        config &&
        config.enabled &&
        config.autoRestart.mode !== 'never' &&
        (config.autoRestart.mode === 'always' || finalState === 'failed') &&
        run.autoRestartCount < config.autoRestart.maxRestarts
      ) {
        const attempt = run.autoRestartCount + 1
        const delay = Math.max(0, config.autoRestart.delayMs)
        this.deps.consoles.system(
          run.consoleId,
          `Riavvio automatico tra ${delay} ms (tentativo ${attempt}/${config.autoRestart.maxRestarts})`
        )
        const timer = setTimeout(() => {
          this.pendingAuto.delete(run.runId)
          const current = this.deps.getConfig(run.configId)
          if (!current || !current.enabled) {
            this.deps.consoles.system(run.consoleId, 'Riavvio automatico annullato: configurazione mancante o disabilitata')
            this.deps.onChanged()
            return
          }
          if (!current.allowMultiple && this.activeFor(run.configId).length > 0) return
          void this.start(run.configId, { autoRestartCount: attempt, consoleId: run.consoleId }).then((result) => {
            if (!result.ok) {
              this.deps.consoles.system(run.consoleId, `Riavvio automatico fallito: ${result.error?.message ?? 'errore'}`)
              this.deps.onChanged()
            }
          })
        }, delay)
        this.pendingAuto.set(run.runId, { configId: run.configId, consoleId: run.consoleId, timer })
      }
    }
    this.deps.onChanged()
  }

  async stop(input: { configId?: string; runId?: string }): Promise<{ ok: boolean; error?: FieldError }> {
    if (input.runId) {
      const run = this.active.get(input.runId)
      if (!run) return { ok: false, error: { field: 'run', message: 'Nessun processo attivo per questo run' } }
      this.restartAfterStop.delete(run.configId)
      this.requestStop(run)
      return { ok: true }
    }
    const configId = input.configId
    if (!configId) return { ok: false, error: { field: 'config', message: 'configId mancante' } }
    const config = this.deps.getConfig(configId)
    if (!config) return { ok: false, error: { field: 'config', message: 'Configurazione non trovata' } }
    this.cancelAutoRestart(configId)
    this.restartAfterStop.delete(configId)
    const runs = this.activeFor(configId)
    if (runs.length === 0) {
      return { ok: false, error: { field: 'run', message: 'Nessun processo attivo per questa configurazione' } }
    }
    for (const run of runs) this.requestStop(run)
    return { ok: true }
  }

  async restart(configId: string): Promise<{ ok: boolean; error?: FieldError }> {
    const config = this.deps.getConfig(configId)
    if (!config) return { ok: false, error: { field: 'config', message: 'Configurazione non trovata' } }
    if (!config.enabled) return { ok: false, error: { field: 'config', message: 'Configurazione disabilitata' } }
    this.cancelAutoRestart(configId)
    const runs = this.activeFor(configId)
    if (runs.length === 0) {
      const result = await this.start(configId)
      return result.ok ? { ok: true } : { ok: false, error: result.error }
    }
    this.restartAfterStop.add(configId)
    for (const run of runs) this.requestStop(run)
    return { ok: true }
  }

  /** Stops every child and waits briefly, so disabling/reloading the plugin leaves no orphans. */
  async shutdown(): Promise<void> {
    for (const pending of this.pendingAuto.values()) clearTimeout(pending.timer)
    this.pendingAuto.clear()
    this.restartAfterStop.clear()
    const runs = [...this.active.values()]
    if (runs.length === 0) return
    for (const run of runs) {
      run.stopRequested = true
      run.suppressNotify = true
      run.state = 'stopping'
      this.sendStopSignal(run, false)
    }
    const deadline = this.now() + 450
    while (this.active.size > 0 && this.now() < deadline) {
      await sleep(20)
    }
    for (const run of [...this.active.values()]) {
      this.sendStopSignal(run, true)
    }
    const hardDeadline = this.now() + 350
    while (this.active.size > 0 && this.now() < hardDeadline) {
      await sleep(20)
    }
    for (const run of [...this.active.values()]) {
      this.finalize(run, null, 'SIGKILL')
    }
  }
}

function safeReadStartTime(reader: (pid: number) => string | null, pid: number): string | null {
  try {
    return reader(pid)
  } catch {
    return null
  }
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

export interface ReconcileDeps {
  consoles: ConsoleManager
  getConfig: (id: string) => StoredConfig | undefined
  onHistory: (entry: HistoryEntry) => void
  log?: (message: string) => void
}

export interface ReconcileIO {
  platform?: NodeJS.Platform
  isAlive?: (pid: number) => boolean
  killTree?: (pid: number, signal: NodeJS.Signals) => void
  taskkill?: (pid: number, force: boolean) => void
  readStartTime?: (pid: number) => string | null
  now?: () => number
}

/** Reconciles runs recorded in storage before a worker restart: if the recorded PID is still
 *  alive and its identity can be verified (same platform and start time), it is killed; otherwise
 *  it is left alone and only reported. */
export function reconcileOrphans(entries: readonly RuntimeEntry[], deps: ReconcileDeps, io: ReconcileIO = {}): void {
  const platform = io.platform ?? process.platform
  const isAlive = io.isAlive ?? defaultIsAlive
  const killTree = io.killTree ?? defaultKillTree
  const taskkill = io.taskkill ?? defaultTaskkill
  const readStartTime = io.readStartTime ?? readLinuxStartTime
  const now = io.now ?? Date.now
  for (const entry of entries) {
    const config = deps.getConfig(entry.configId)
    const name = config?.name ?? (entry.configName || 'Processo')
    const consoleId = entry.consoleId || deps.consoles.baseId(entry.configId)
    deps.consoles.ensureById(consoleId, entry.configId, name)
    const alive = isAlive(entry.pid)
    let detail: string
    if (alive) {
      const verified =
        entry.platform === platform &&
        typeof entry.startTimeSig === 'string' &&
        entry.startTimeSig.length > 0 &&
        safeReadStartTime(readStartTime, entry.pid) === entry.startTimeSig
      if (verified) {
        if (platform === 'win32') taskkill(entry.pid, true)
        else killTree(entry.pid, 'SIGKILL')
        detail = `processo orfano terminato (PID ${entry.pid})`
      } else {
        detail = `processo ancora attivo (PID ${entry.pid}) non verificabile: lasciato in esecuzione`
      }
    } else {
      detail = `processo non più attivo (PID ${entry.pid})`
    }
    const endedAt = now()
    deps.consoles.setRun(consoleId, {
      active: false,
      state: 'failed',
      pid: null,
      endedAt,
      exitCode: null,
      signal: null,
      runId: entry.runId
    })
    deps.consoles.system(consoleId, `Sessione interrotta: il worker è stato riavviato durante l'esecuzione · ${detail}`)
    deps.onHistory({
      runId: entry.runId,
      configId: entry.configId,
      configName: name,
      startedAt: entry.startedAt,
      endedAt,
      state: 'failed',
      exitCode: null,
      signal: null,
      reason: 'interrupted'
    })
    deps.log?.(`orphan ${entry.runId}: ${detail}`)
  }
}
