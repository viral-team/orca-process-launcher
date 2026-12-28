// Data model, limits, validation and small pure helpers shared by the worker modules.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  AutoRestartConfig,
  AutoRestartMode,
  ConfigInput,
  EffectiveSettings,
  ExecMode,
  FieldError,
  RunState
} from './protocol.ts'

export const MAX_CONFIGS = 200
export const MAX_NAME = 80
export const MAX_DESCRIPTION = 500
export const MAX_GROUP = 60
export const MAX_COMMAND = 4096
export const MAX_ARGS = 256
export const MAX_ARG = 4096
export const MAX_CWD = 4096
export const MAX_ENV = 128
export const MAX_ENV_NAME = 128
export const MAX_ENV_VALUE = 8192
export const MAX_ENV_FILES = 8
export const MAX_ENV_FILE_PATH = 4096
export const MAX_LINE_CHARS = 8192
export const MAX_LINES_PER_READ = 1000
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface StoredEnv {
  name: string
  secret: boolean
  /** Always '' for secret entries: the value lives in the plugin's secrets store. */
  value: string
}

export interface StoredConfig {
  id: string
  name: string
  description: string
  group: string
  command: string
  args: string[]
  cwd: string
  env: StoredEnv[]
  /** Dotenv files read at spawn time (VS Code `envFile`); their contents are never persisted. */
  envFiles: string[]
  mode: ExecMode
  allowMultiple: boolean
  autoRestart: AutoRestartConfig
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** Workspace path the configuration is scoped to; absent = visible in every workspace. */
  workspacePath?: string
}

export interface NormalizedEnv {
  name: string
  secret: boolean
  value: string | null
}

export interface NormalizedConfigInput {
  name: string
  description: string
  group: string
  command: string
  args: string[]
  cwd: string
  env: NormalizedEnv[]
  envFiles: string[]
  mode: ExecMode
  allowMultiple: boolean
  autoRestart: AutoRestartConfig
  enabled: boolean
  workspacePath?: string
}

export const DEFAULT_SETTINGS: EffectiveSettings = {
  maxConsoleLines: 2000,
  maxConsoleKiB: 512,
  stopGraceMs: 5000,
  confirmStop: true,
  autoScroll: true,
  notifyOnFailure: true,
  persistTailLines: 200,
  persistTailKiB: 32,
  aiBaseUrl: 'https://api.openai.com/v1',
  aiModel: 'gpt-4o-mini',
  aiApiKeyEnv: 'OPENAI_API_KEY'
}

export const MAX_AI_BASE_URL = 500
export const MAX_AI_MODEL = 120
export const MAX_AI_KEY_ENV = 128

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = Math.round(value)
  if (n < min) return min
  if (n > max) return max
  return n
}

export function parseSettings(raw: unknown): EffectiveSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ...DEFAULT_SETTINGS }
  const rec = raw as Record<string, unknown>
  const bool = (key: keyof EffectiveSettings, fallback: boolean): boolean => {
    const v = rec[key]
    return typeof v === 'boolean' ? v : fallback
  }
  const text = (key: keyof EffectiveSettings, fallback: string, max: number): string => {
    const v = rec[key]
    if (typeof v !== 'string') return fallback
    const trimmed = v.trim()
    if (trimmed.length === 0) return fallback
    return trimmed.slice(0, max)
  }
  return {
    maxConsoleLines: clampInt(rec.maxConsoleLines, DEFAULT_SETTINGS.maxConsoleLines, 100, 20000),
    maxConsoleKiB: clampInt(rec.maxConsoleKiB, DEFAULT_SETTINGS.maxConsoleKiB, 64, 8192),
    stopGraceMs: clampInt(rec.stopGraceMs, DEFAULT_SETTINGS.stopGraceMs, 500, 60000),
    confirmStop: bool('confirmStop', DEFAULT_SETTINGS.confirmStop),
    autoScroll: bool('autoScroll', DEFAULT_SETTINGS.autoScroll),
    notifyOnFailure: bool('notifyOnFailure', DEFAULT_SETTINGS.notifyOnFailure),
    persistTailLines: clampInt(rec.persistTailLines, DEFAULT_SETTINGS.persistTailLines, 0, 1000),
    persistTailKiB: clampInt(rec.persistTailKiB, DEFAULT_SETTINGS.persistTailKiB, 4, 256),
    aiBaseUrl: text('aiBaseUrl', DEFAULT_SETTINGS.aiBaseUrl, MAX_AI_BASE_URL),
    aiModel: text('aiModel', DEFAULT_SETTINGS.aiModel, MAX_AI_MODEL),
    aiApiKeyEnv: text('aiApiKeyEnv', DEFAULT_SETTINGS.aiApiKeyEnv, MAX_AI_KEY_ENV)
  }
}

/** Replaces `${env:NAME}` with the current value of NAME (empty string when unset) and records
 *  the names that were missing. Other `${...}` placeholders are left untouched. */
export function substituteEnvVars(
  text: string,
  env: Record<string, string>,
  missing?: Set<string>
): string {
  if (!text.includes('${env:')) return text
  return text.replace(/\$\{env:([^}]+)\}/g, (_match, name: string) => {
    const key = name.trim()
    if (Object.prototype.hasOwnProperty.call(env, key)) return env[key] ?? ''
    missing?.add(key)
    return ''
  })
}

/** Key of one secret env value inside the plugin's encrypted secrets store. */
export function secretKey(configId: string, varName: string): string {
  return `env.${configId}.${varName}`
}

/** Copy of the worker's environment with Orca/Electron markers removed, so a spawned Electron
 *  binary never runs as Node by accident. */
export function sanitizeBaseEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (/^ELECTRON_/i.test(key)) continue
    out[key] = value
  }
  return out
}

export function expandHome(input: string, home: string = os.homedir()): string {
  if (input === '~') return home
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(home, input.slice(2))
  return input
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Masks every occurrence of the given secret values. Masking happens before output is stored in
 *  the console buffer, so a secret never reaches the panel or the persisted tail. */
export function makeRedactor(secrets: readonly string[]): (text: string) => string {
  const values = [...new Set(secrets.filter((s) => s.length > 0))].sort((a, b) => b.length - a.length)
  if (values.length === 0) return (text) => text
  const re = new RegExp(values.map(escapeRegExp).join('|'), 'g')
  return (text) => text.replace(re, '••••')
}

export function lineByteCost(text: string): number {
  return Buffer.byteLength(text, 'utf8') + 64
}

function quoteArgForShell(arg: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
    return `"${escaped}"`
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** Builds the command line used in `shell` mode: the command is kept verbatim (so it can use
 *  pipes, globs and variables) and every argument is quoted for the platform shell. */
export function buildShellLine(command: string, args: readonly string[], platform: NodeJS.Platform): string {
  return [command, ...args.map((a) => quoteArgForShell(a, platform))].join(' ')
}

export function describeLaunch(config: Pick<StoredConfig, 'command' | 'args' | 'mode'>, platform: NodeJS.Platform): string {
  const line = config.mode === 'shell' ? buildShellLine(config.command, config.args, platform) : [config.command, ...config.args].join(' ')
  return line.replace(/[\r\n]+/g, ' ').trim()
}

export interface ValidateContext {
  existing: readonly StoredConfig[]
  selfId: string | null
  homeDir: string
}

/** Validates a ConfigInput coming from the panel. Returns Italian field errors for the UI. */
export function validateConfigInput(
  input: unknown,
  ctx: ValidateContext
): { errors: FieldError[]; normalized?: NormalizedConfigInput } {
  const errors: FieldError[] = []
  const fail = (field: string, message: string): void => {
    errors.push({ field, message })
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { errors: [{ field: '_', message: 'Dati configurazione non validi' }] }
  }
  const raw = input as Partial<Record<keyof ConfigInput, unknown>>

  let name = ''
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    fail('name', 'Il nome è obbligatorio')
  } else {
    name = raw.name.trim()
    if (name.length > MAX_NAME) fail('name', `Il nome supera ${MAX_NAME} caratteri`)
    const lower = name.toLocaleLowerCase()
    const duplicate = ctx.existing.some((c) => c.id !== ctx.selfId && c.name.toLocaleLowerCase() === lower)
    if (duplicate) fail('name', 'Esiste già una configurazione con questo nome')
  }

  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  if (description.length > MAX_DESCRIPTION) fail('description', `La descrizione supera ${MAX_DESCRIPTION} caratteri`)

  const group = typeof raw.group === 'string' ? raw.group.trim() : ''
  if (group.length > MAX_GROUP) fail('group', `Il gruppo supera ${MAX_GROUP} caratteri`)

  let command = ''
  if (typeof raw.command !== 'string' || raw.command.trim().length === 0) {
    fail('command', 'Il comando è obbligatorio')
  } else {
    command = raw.command.trim()
    if (command.length > MAX_COMMAND) fail('command', `Il comando supera ${MAX_COMMAND} caratteri`)
    else if (/[\r\n\0]/.test(command)) fail('command', 'Il comando non può contenere newline o NUL')
  }

  const args: string[] = []
  if (raw.args !== undefined && !Array.isArray(raw.args)) {
    fail('args', 'Gli argomenti devono essere una lista')
  } else if (Array.isArray(raw.args)) {
    if (raw.args.length > MAX_ARGS) fail('args', `Troppi argomenti (massimo ${MAX_ARGS})`)
    for (const item of raw.args) {
      if (typeof item !== 'string') {
        fail('args', 'Ogni argomento deve essere una stringa')
        break
      }
      if (item.length > MAX_ARG) {
        fail('args', `Un argomento supera ${MAX_ARG} caratteri`)
        break
      }
      if (item.includes('\0')) {
        fail('args', 'Un argomento contiene un carattere NUL')
        break
      }
      args.push(item)
    }
  }

  let cwd = ''
  if (raw.cwd !== undefined && typeof raw.cwd !== 'string') {
    fail('cwd', 'La directory di lavoro non è valida')
  } else {
    const given = typeof raw.cwd === 'string' ? raw.cwd.trim() : ''
    if (given.length > MAX_CWD) {
      fail('cwd', `Il percorso supera ${MAX_CWD} caratteri`)
    } else if (given.length > 0) {
      const expanded = expandHome(given, ctx.homeDir)
      if (!path.isAbsolute(expanded)) {
        fail('cwd', 'La directory di lavoro deve essere un percorso assoluto (o ~/…)')
      } else {
        let isDir = false
        try {
          isDir = fs.statSync(expanded).isDirectory()
        } catch {
          isDir = false
        }
        if (!isDir) fail('cwd', `La directory di lavoro non esiste o non è una cartella: ${expanded}`)
        else cwd = expanded
      }
    }
  }

  let mode: ExecMode = 'direct'
  if (raw.mode === 'direct' || raw.mode === 'shell') mode = raw.mode
  else fail('mode', 'Modalità di esecuzione non valida')

  const env: NormalizedEnv[] = []
  if (raw.env !== undefined && !Array.isArray(raw.env)) {
    fail('env', 'Le variabili d\'ambiente devono essere una lista')
  } else if (Array.isArray(raw.env)) {
    if (raw.env.length > MAX_ENV) fail('env', `Troppe variabili d'ambiente (massimo ${MAX_ENV})`)
    const seen = new Set<string>()
    raw.env.forEach((item, index) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        fail('env', `Variabile #${index + 1} non valida`)
        return
      }
      const entry = item as Record<string, unknown>
      const varName = typeof entry.name === 'string' ? entry.name.trim() : ''
      if (!ENV_NAME_RE.test(varName) || varName.length > MAX_ENV_NAME) {
        fail('env', `Nome variabile non valido: "${varName || `#${index + 1}`}" (ammessi lettere, cifre e _, senza iniziare con una cifra)`)
        return
      }
      const upper = varName.toUpperCase()
      if (seen.has(upper)) {
        fail('env', `Variabile d'ambiente duplicata: ${varName}`)
        return
      }
      seen.add(upper)
      const secret = entry.secret === true
      let value: string | null
      if (secret) {
        if (entry.value === null || entry.value === undefined) value = null
        else if (typeof entry.value === 'string') {
          if (entry.value.length > MAX_ENV_VALUE) {
            fail('env', `Valore troppo lungo per ${varName}`)
            return
          }
          value = entry.value
        } else {
          fail('env', `Valore non valido per ${varName}`)
          return
        }
      } else {
        if (entry.value === null || entry.value === undefined) value = ''
        else if (typeof entry.value === 'string') {
          if (entry.value.length > MAX_ENV_VALUE) {
            fail('env', `Valore troppo lungo per ${varName}`)
            return
          }
          value = entry.value
        } else {
          fail('env', `Valore non valido per ${varName}`)
          return
        }
      }
      env.push({ name: varName, secret, value })
    })
  }

  const autoRestartObj =
    typeof raw.autoRestart === 'object' && raw.autoRestart !== null && !Array.isArray(raw.autoRestart)
      ? (raw.autoRestart as Record<string, unknown>)
      : null
  if (raw.autoRestart !== undefined && autoRestartObj === null) fail('autoRestart', 'Riavvio automatico non valido')
  const autoRestartRaw: Record<string, unknown> = autoRestartObj ?? {}
  const arMode: AutoRestartMode =
    autoRestartRaw.mode === 'always' || autoRestartRaw.mode === 'on-failure' || autoRestartRaw.mode === 'never'
      ? autoRestartRaw.mode
      : 'never' 
  const autoRestart: AutoRestartConfig = {
    mode: arMode,
    delayMs: clampInt(autoRestartRaw.delayMs, 1000, 0, 600000),
    maxRestarts: clampInt(autoRestartRaw.maxRestarts, 5, 0, 100)
  }

  const envFiles: string[] = []
  if (raw.envFiles !== undefined && !Array.isArray(raw.envFiles)) {
    fail('envFiles', 'I file .env devono essere una lista di percorsi')
  } else if (Array.isArray(raw.envFiles)) {
    if (raw.envFiles.length > MAX_ENV_FILES) fail('envFiles', `Troppi file .env (massimo ${MAX_ENV_FILES})`)
    for (const item of raw.envFiles) {
      if (typeof item !== 'string') {
        fail('envFiles', 'Ogni percorso di file .env deve essere una stringa')
        break
      }
      const trimmed = item.trim()
      if (trimmed.length === 0) continue
      if (trimmed.length > MAX_ENV_FILE_PATH) {
        fail('envFiles', `Un percorso di file .env supera ${MAX_ENV_FILE_PATH} caratteri`)
        break
      }
      if (/[\r\n\0]/.test(trimmed)) {
        fail('envFiles', 'Un percorso di file .env contiene newline o NUL')
        break
      }
      envFiles.push(trimmed)
    }
  }

  let workspacePath: string | undefined
  if (raw.workspacePath !== undefined && raw.workspacePath !== null) {
    if (typeof raw.workspacePath !== 'string') {
      fail('workspacePath', 'Percorso del workspace non valido')
    } else {
      const trimmed = raw.workspacePath.trim()
      if (trimmed.length > 0) {
        if (trimmed.length > MAX_CWD) fail('workspacePath', `Il percorso del workspace supera ${MAX_CWD} caratteri`)
        else if (/[\r\n\0]/.test(trimmed)) fail('workspacePath', 'Il percorso del workspace contiene newline o NUL')
        else if (!path.isAbsolute(trimmed)) fail('workspacePath', 'Il percorso del workspace deve essere assoluto')
        else workspacePath = trimmed
      }
    }
  }

  const allowMultiple = raw.allowMultiple === true
  const enabled = raw.enabled !== false

  if (errors.length > 0) return { errors }
  return {
    errors,
    normalized: {
      name,
      description,
      group,
      command,
      args,
      cwd,
      env,
      envFiles,
      mode,
      allowMultiple,
      autoRestart,
      enabled,
      ...(workspacePath ? { workspacePath } : {})
    }
  }
}

export function isRunState(value: unknown): value is RunState {
  return (
    value === 'idle' ||
    value === 'starting' ||
    value === 'running' ||
    value === 'stopping' ||
    value === 'stopped' ||
    value === 'failed'
  )
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
