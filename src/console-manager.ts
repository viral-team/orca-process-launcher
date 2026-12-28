// Console Manager: one bounded console buffer per console id. Every started process writes its
// stdout/stderr/system lines here; the panel reads snapshots and deltas by sequence number.
import type { ConsoleLine, ConsoleMeta, ConsoleReadResult, LineKind, RunState } from './protocol.ts'
import { MAX_LINES_PER_READ, isRunState, lineByteCost } from './model.ts'

export interface ConsoleLimits {
  maxLines: number
  maxBytes: number
}

export interface ConsoleSession {
  consoleId: string
  configId: string
  name: string
  epoch: number
  lines: ConsoleLine[]
  nextSeq: number
  bytes: number
  dropped: number
  active: boolean
  state: RunState
  pid: number | null
  startedAt: number | null
  endedAt: number | null
  exitCode: number | null
  signal: string | null
  runId: string | null
  lastActivity: number
}

export interface StoredConsoleTail {
  consoleId: string
  configId: string
  configName: string
  epoch: number
  nextSeq: number
  lines: ConsoleLine[]
  state: RunState
  startedAt: number | null
  endedAt: number | null
  exitCode: number | null
  signal: string | null
  dropped: number
  runId: string | null
}

export interface RunFields {
  active?: boolean
  state?: RunState
  pid?: number | null
  startedAt?: number | null
  endedAt?: number | null
  exitCode?: number | null
  signal?: string | null
  runId?: string | null
  name?: string
}

function toMeta(session: ConsoleSession): ConsoleMeta {
  return {
    consoleId: session.consoleId,
    configId: session.configId,
    name: session.name,
    epoch: session.epoch,
    nextSeq: session.nextSeq,
    active: session.active,
    state: session.state,
    pid: session.pid,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    exitCode: session.exitCode,
    signal: session.signal,
    dropped: session.dropped,
    runId: session.runId
  }
}

export class ConsoleManager {
  private sessions = new Map<string, ConsoleSession>()
  private readonly limits: () => ConsoleLimits
  private readonly now: () => number

  constructor(limits: () => ConsoleLimits, now: () => number = Date.now) {
    this.limits = limits
    this.now = now
  }

  baseId(configId: string): string {
    return `config:${configId}`
  }

  get(consoleId: string): ConsoleSession | undefined {
    return this.sessions.get(consoleId)
  }

  hasActive(consoleId: string): boolean {
    return this.sessions.get(consoleId)?.active === true
  }

  ensureBase(configId: string, name: string): ConsoleSession {
    const id = this.baseId(configId)
    const existing = this.sessions.get(id)
    if (existing) {
      existing.configId = configId
      existing.name = name
      return existing
    }
    return this.createSession(id, configId, name)
  }

  createExtra(runId: string, configId: string, name: string): ConsoleSession {
    return this.createSession(`run:${runId}`, configId, name)
  }

  ensureById(consoleId: string, configId: string, name: string): ConsoleSession {
    const existing = this.sessions.get(consoleId)
    if (existing) {
      existing.configId = configId
      existing.name = name
      return existing
    }
    return this.createSession(consoleId, configId, name)
  }

  private createSession(consoleId: string, configId: string, name: string): ConsoleSession {
    const session: ConsoleSession = {
      consoleId,
      configId,
      name,
      epoch: 1,
      lines: [],
      nextSeq: 1,
      bytes: 0,
      dropped: 0,
      active: false,
      state: 'idle',
      pid: null,
      startedAt: null,
      endedAt: null,
      exitCode: null,
      signal: null,
      runId: null,
      lastActivity: this.now()
    }
    this.sessions.set(consoleId, session)
    return session
  }

  setRun(consoleId: string, fields: RunFields): void {
    const session = this.sessions.get(consoleId)
    if (!session) return
    if (fields.active !== undefined) session.active = fields.active
    if (fields.state !== undefined) session.state = fields.state
    if (fields.pid !== undefined) session.pid = fields.pid
    if (fields.startedAt !== undefined) session.startedAt = fields.startedAt
    if (fields.endedAt !== undefined) session.endedAt = fields.endedAt
    if (fields.exitCode !== undefined) session.exitCode = fields.exitCode
    if (fields.signal !== undefined) session.signal = fields.signal
    if (fields.runId !== undefined) session.runId = fields.runId
    if (fields.name !== undefined) session.name = fields.name
    session.lastActivity = this.now()
  }

  append(consoleId: string, kind: LineKind, text: string, t: number = this.now()): ConsoleLine | null {
    const session = this.sessions.get(consoleId)
    if (!session) return null
    const line: ConsoleLine = { seq: session.nextSeq, t, k: kind, text }
    session.nextSeq += 1
    session.lines.push(line)
    session.bytes += lineByteCost(text)
    session.lastActivity = t
    const limits = this.limits()
    while (session.lines.length > 1 && (session.lines.length > limits.maxLines || session.bytes > limits.maxBytes)) {
      const removed = session.lines.shift()
      if (!removed) break
      session.bytes -= lineByteCost(removed.text)
      session.dropped += 1
    }
    return line
  }

  system(consoleId: string, text: string, t: number = this.now()): ConsoleLine | null {
    return this.append(consoleId, 'sys', text, t)
  }

  clear(consoleId: string): ConsoleMeta | null {
    const session = this.sessions.get(consoleId)
    if (!session) return null
    session.epoch += 1
    session.lines = []
    session.bytes = 0
    session.dropped = 0
    session.lastActivity = this.now()
    return toMeta(session)
  }

  read(input: {
    consoleId: string
    epoch?: number | null
    afterSeq: number
    maxLines?: number
  }): ConsoleReadResult {
    const session = this.sessions.get(input.consoleId)
    if (!session) {
      return {
        found: false,
        consoleId: input.consoleId,
        epoch: 0,
        reset: true,
        lines: [],
        dropped: 0,
        meta: null
      }
    }
    const epoch = typeof input.epoch === 'number' && Number.isFinite(input.epoch) ? input.epoch : null
    const afterSeq =
      typeof input.afterSeq === 'number' && Number.isFinite(input.afterSeq) ? Math.max(0, Math.floor(input.afterSeq)) : 0
    const maxLinesRaw = typeof input.maxLines === 'number' ? Math.floor(input.maxLines) : MAX_LINES_PER_READ
    const maxLines = Math.min(2000, Math.max(1, maxLinesRaw))
    const firstSeq = session.lines.length > 0 ? session.lines[0]!.seq : session.nextSeq
    let reset = false
    if (epoch === null || epoch !== session.epoch) reset = true
    else if (afterSeq > session.nextSeq - 1) reset = true
    else if (afterSeq > 0 && afterSeq < firstSeq - 1) reset = true
    const source = reset || afterSeq === 0 ? session.lines : session.lines.filter((line) => line.seq > afterSeq)
    const lines: ConsoleLine[] = []
    let bytes = 0
    for (const line of source) {
      const cost = lineByteCost(line.text)
      if (lines.length >= maxLines) break
      if (lines.length > 0 && bytes + cost > 600_000) break
      lines.push(line)
      bytes += cost
    }
    return {
      found: true,
      consoleId: session.consoleId,
      epoch: session.epoch,
      reset,
      lines,
      dropped: session.dropped,
      meta: toMeta(session)
    }
  }

  meta(consoleId: string): ConsoleMeta | null {
    const session = this.sessions.get(consoleId)
    return session ? toMeta(session) : null
  }

  allMetas(): ConsoleMeta[] {
    return [...this.sessions.values()].map(toMeta)
  }

  close(consoleId: string): boolean {
    const session = this.sessions.get(consoleId)
    if (!session || session.active) return false
    this.sessions.delete(consoleId)
    return true
  }

  removeForConfig(configId: string): void {
    for (const [id, session] of this.sessions) {
      if (session.configId === configId && !session.active) this.sessions.delete(id)
    }
  }

  /** Bounded tails for persistence: newest consoles first, each capped by lines and bytes. */
  exportTails(maxLines: number, maxBytes: number, maxConsoles = 20): StoredConsoleTail[] {
    if (maxLines <= 0 || maxBytes <= 0) return []
    const list = [...this.sessions.values()]
      .filter((session) => session.lines.length > 0)
      .sort((a, b) => b.lastActivity - a.lastActivity)
      .slice(0, maxConsoles)
    const tails: StoredConsoleTail[] = []
    for (const session of list) {
      const picked: ConsoleLine[] = []
      let bytes = 0
      for (let i = session.lines.length - 1; i >= 0; i -= 1) {
        const line = session.lines[i]!
        const cost = lineByteCost(line.text)
        if (picked.length >= maxLines || (picked.length > 0 && bytes + cost > maxBytes)) break
        picked.push(line)
        bytes += cost
      }
      picked.reverse()
      tails.push({
        consoleId: session.consoleId,
        configId: session.configId,
        configName: session.name,
        epoch: session.epoch,
        nextSeq: session.nextSeq,
        lines: picked,
        state: session.state,
        startedAt: session.startedAt,
        endedAt: session.endedAt,
        exitCode: session.exitCode,
        signal: session.signal,
        dropped: session.dropped,
        runId: session.runId
      })
    }
    return tails
  }

  /** Rebuilds idle consoles from persisted tails after a worker restart. */
  restoreTails(tails: readonly StoredConsoleTail[], validConfigIds: ReadonlySet<string>): void {
    for (const tail of tails) {
      if (!validConfigIds.has(tail.configId)) continue
      if (this.sessions.has(tail.consoleId)) continue
      const lines = [...tail.lines]
        .filter((line) => Number.isFinite(line.seq) && typeof line.text === 'string')
        .sort((a, b) => a.seq - b.seq)
      let bytes = 0
      for (const line of lines) bytes += lineByteCost(line.text)
      const maxSeq = lines.reduce((max, line) => Math.max(max, line.seq), 0)
      const state: RunState = isRunState(tail.state) ? tail.state : 'stopped'
      const finalState: RunState = state === 'starting' || state === 'running' || state === 'stopping' ? 'failed' : state
      const session: ConsoleSession = {
        consoleId: tail.consoleId,
        configId: tail.configId,
        name: tail.configName,
        epoch: tail.epoch,
        lines,
        nextSeq: Math.max(tail.nextSeq, maxSeq + 1, 1),
        bytes,
        dropped: Math.max(0, tail.dropped),
        active: false,
        state: finalState,
        pid: null,
        startedAt: tail.startedAt,
        endedAt: tail.endedAt,
        exitCode: tail.exitCode,
        signal: tail.signal,
        runId: tail.runId,
        lastActivity: tail.endedAt ?? tail.startedAt ?? 0
      }
      this.sessions.set(session.consoleId, session)
    }
  }
}
