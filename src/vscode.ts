// VS Code importer: parses `.vscode/launch.json` and `.vscode/tasks.json` (JSONC), maps the
// supported configurations/tasks to Process Launcher configurations and builds an import plan
// that avoids duplicates. Pure functions: filesystem access is injected by the worker.
import path from 'node:path'
import type { ConfigInput, ConfigSource, ImportEntry, ImportEntryStatus } from './protocol.ts'
import type { StoredConfig } from './model.ts'
import { MAX_DESCRIPTION, MAX_NAME, buildShellLine, validateConfigInput } from './model.ts'

export interface JsoncError {
  message: string
  line: number
  column: number
}

export type JsoncResult = { ok: true; value: unknown } | { ok: false; error: JsoncError }

export interface ImportVarContext {
  workspaceFolder: string
  platform: NodeJS.Platform
}

export interface ImportPlanInput extends ImportVarContext {
  launchText: string | null
  tasksText: string | null
  existing: readonly StoredConfig[]
  homeDir: string
  readEnvFile?: (absolutePath: string) => string | null
}

export interface ImportPlan {
  entries: ImportEntry[]
  notes: string[]
}

type Raw = Record<string, unknown>

function positionOf(text: string, index: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(text.length, index))
  const before = text.slice(0, clamped)
  const lines = before.split('\n')
  return { line: lines.length, column: (lines[lines.length - 1] ?? '').length + 1 }
}

/** Locates the first JSON syntax error in cleaned text (used when JSON.parse's message carries no
 *  position). Returns the character index, or -1 when the text is valid. */
function findJsonErrorIndex(s: string): number {
  let i = 0
  const fail = (): never => {
    throw i
  }
  const skipWs = (): void => {
    while (i < s.length && /\s/.test(s[i]!)) i += 1
  }
  const parseString = (): void => {
    if (s[i] !== '"') fail()
    i += 1
    while (i < s.length) {
      const c = s[i]
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '"') {
        i += 1
        return
      }
      if (c === '\n' || c === '\r') fail()
      i += 1
    }
    fail()
  }
  const parseNumber = (): void => {
    const start = i
    if (s[i] === '-') i += 1
    while (i < s.length && /[0-9.eE+-]/.test(s[i]!)) i += 1
    const slice = s.slice(start, i)
    if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(slice)) {
      i = start + 1
      fail()
    }
  }
  const parseValue = (): void => {
    skipWs()
    if (i >= s.length) fail()
    const c = s[i]
    if (c === '{') return parseObject()
    if (c === '[') return parseArray()
    if (c === '"') return parseString()
    if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) return parseNumber()
    if (s.startsWith('true', i)) {
      i += 4
      return
    }
    if (s.startsWith('false', i)) {
      i += 5
      return
    }
    if (s.startsWith('null', i)) {
      i += 4
      return
    }
    fail()
  }
  const parseObject = (): void => {
    i += 1
    skipWs()
    if (s[i] === '}') {
      i += 1
      return
    }
    for (;;) {
      skipWs()
      if (s[i] !== '"') fail()
      parseString()
      skipWs()
      if (s[i] !== ':') fail()
      i += 1
      parseValue()
      skipWs()
      if (s[i] === ',') {
        i += 1
        continue
      }
      if (s[i] === '}') {
        i += 1
        return
      }
      fail()
    }
  }
  const parseArray = (): void => {
    i += 1
    skipWs()
    if (s[i] === ']') {
      i += 1
      return
    }
    for (;;) {
      parseValue()
      skipWs()
      if (s[i] === ',') {
        i += 1
        continue
      }
      if (s[i] === ']') {
        i += 1
        return
      }
      fail()
    }
  }
  try {
    parseValue()
    skipWs()
    if (i < s.length) fail()
    return -1
  } catch (error) {
    return typeof error === 'number' ? error : i
  }
}

/** Parses JSON with comments and trailing commas, keeping character positions for error
 *  line/column reporting. Comments become spaces (newlines stay), so JSON.parse positions match. */
export function parseJsonc(input: string): JsoncResult {
  const text = input.replace(/^\uFEFF/, '')
  const chars = text.split('')
  let inString = false
  let escaped = false
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      continue
    }
    if (c === '/' && chars[i + 1] === '/') {
      chars[i] = ' '
      chars[i + 1] = ' '
      i += 2
      while (i < chars.length && chars[i] !== '\n' && chars[i] !== '\r') {
        chars[i] = ' '
        i += 1
      }
      i -= 1
      continue
    }
    if (c === '/' && chars[i + 1] === '*') {
      const start = i
      chars[i] = ' '
      chars[i + 1] = ' '
      i += 2
      let closed = false
      while (i < chars.length) {
        if (chars[i] === '*' && chars[i + 1] === '/') {
          chars[i] = ' '
          chars[i + 1] = ' '
          i += 2
          closed = true
          break
        }
        if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' '
        i += 1
      }
      if (!closed) {
        const pos = positionOf(text, start)
        return { ok: false, error: { message: 'Commento /* non chiuso', ...pos } }
      }
      i -= 1
    }
  }
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] !== ',') continue
    let j = i + 1
    while (j < chars.length && /\s/.test(chars[j]!)) j += 1
    if (chars[j] === '}' || chars[j] === ']') chars[i] = ' '
  }
  const cleaned = chars.join('')
  try {
    return { ok: true, value: JSON.parse(cleaned) }
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error)
    const lineColumn = /line (\d+) column (\d+)/i.exec(rawMessage)
    const positionMatch = /position (\d+)/i.exec(rawMessage)
    let pos: { line: number; column: number }
    if (lineColumn) {
      pos = { line: Number(lineColumn[1]), column: Number(lineColumn[2]) }
    } else if (positionMatch) {
      pos = positionOf(text, Number(positionMatch[1]))
    } else {
      const found = findJsonErrorIndex(cleaned)
      pos = positionOf(text, found >= 0 ? found : cleaned.length)
    }
    const message = rawMessage
      .replace(/\s*in JSON at position \d+.*$/i, '')
      .replace(/\s*\(line \d+ column \d+\)\s*$/i, '')
      .trim()
    return { ok: false, error: { message: message || 'JSON non valido', ...pos } }
  }
}

/** Minimal dotenv parser for `envFile` references. */
export function parseEnvFile(input: string): Record<string, string> {
  const out: Record<string, string> = {}
  const text = input.replace(/^\uFEFF/, '')
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = withoutExport.indexOf('=')
    if (eq <= 0) continue
    const key = withoutExport.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = withoutExport.slice(eq + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1)
    } else {
      const hash = value.indexOf(' #')
      if (hash >= 0) value = value.slice(0, hash).trimEnd()
    }
    out[key] = value
  }
  return out
}

/** Resolves import-time VS Code variables (`${workspaceFolder}`, `${workspaceRoot}`,
 *  `${pathSeparator}`); keeps `${env:NAME}` for runtime and collects unsupported placeholders. */
export function resolveImportVars(
  value: string,
  ctx: ImportVarContext
): { text: string; unsupported: string[] } {
  if (!value.includes('${')) return { text: value, unsupported: [] }
  const unsupported: string[] = []
  const text = value.replace(/\$\{([^}]+)\}/g, (match, rawName: string) => {
    const name = rawName.trim()
    if (name === 'workspaceFolder' || name === 'workspaceRoot') return ctx.workspaceFolder
    if (name === 'pathSeparator') return ctx.platform === 'win32' ? '\\' : '/'
    if (name.startsWith('env:')) return match
    if (!unsupported.includes(match)) unsupported.push(match)
    return match
  })
  return { text, unsupported }
}

function asRecord(value: unknown): Raw | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Raw) : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function primitiveString(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

function asArgs(value: unknown): string[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return null
  const out: string[] = []
  for (const item of value) {
    const text = primitiveString(item)
    if (text === null) return null
    out.push(text)
  }
  return out
}

interface MappedEntry {
  key: string
  file: 'launch.json' | 'tasks.json'
  name: string
  sourceName: string
  input?: ConfigInput
  warnings: string[]
  reason?: string
}

function makeInput(partial: {
  name: string
  description: string
  group: string
  command: string
  args: string[]
  cwd: string
  env: { name: string; secret: boolean; value: string | null }[]
  mode: 'direct' | 'shell'
  source: ConfigSource
}): ConfigInput {
  return {
    name: partial.name.slice(0, MAX_NAME),
    description: partial.description.slice(0, MAX_DESCRIPTION),
    group: partial.group,
    command: partial.command,
    args: partial.args,
    cwd: partial.cwd,
    env: partial.env,
    mode: partial.mode,
    allowMultiple: false,
    autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
    enabled: true,
    source: partial.source
  }
}

function buildEnvFromRecord(
  rec: Raw,
  ctx: ImportVarContext,
  readEnvFile: (absolutePath: string) => string | null,
  warnings: string[]
): { env: { name: string; secret: boolean; value: string | null }[]; unsupported: string[] } {
  const unsupported: string[] = []
  const pairs = new Map<string, string>()
  const envFileRaw = rec.envFile
  const envFiles: string[] = []
  if (typeof envFileRaw === 'string' && envFileRaw.trim().length > 0) envFiles.push(envFileRaw.trim())
  else if (Array.isArray(envFileRaw)) {
    for (const item of envFileRaw) {
      if (typeof item === 'string' && item.trim().length > 0) envFiles.push(item.trim())
      else if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const file = asString((item as Raw).envFile)
        if (file.trim().length > 0) envFiles.push(file.trim())
      }
    }
  }
  for (const fileRaw of envFiles) {
    const resolved = resolveImportVars(fileRaw, ctx)
    unsupported.push(...resolved.unsupported)
    if (resolved.unsupported.length > 0) continue
    const abs = path.isAbsolute(resolved.text) ? resolved.text : path.resolve(ctx.workspaceFolder, resolved.text)
    const content = readEnvFile(abs)
    if (content === null) {
      warnings.push(`envFile non trovato: ${fileRaw}`)
      continue
    }
    for (const [key, value] of Object.entries(parseEnvFile(content))) pairs.set(key, value)
  }
  const envRaw = asRecord(rec.env)
  if (envRaw) {
    for (const [key, value] of Object.entries(envRaw)) {
      const text = primitiveString(value)
      if (text === null) {
        warnings.push(`Variabile d'ambiente ${key} ignorata: valore non testuale`)
        continue
      }
      const resolved = resolveImportVars(text, ctx)
      unsupported.push(...resolved.unsupported)
      pairs.set(key, resolved.text)
    }
  }
  return {
    env: [...pairs.entries()].map(([name, value]) => ({ name, secret: false, value })),
    unsupported
  }
}

function toAbsoluteInWorkspace(value: string, workspaceFolder: string): string {
  if (value.length === 0) return value
  if (path.isAbsolute(value)) return value
  if (value.includes('${env:')) return value
  return path.resolve(workspaceFolder, value)
}

function debugFieldsWarning(rec: Raw, warnings: string[]): void {
  const ignored = [
    'stopOnEntry',
    'breakpoints',
    'sourceMaps',
    'skipFiles',
    'outFiles',
    'console',
    'internalConsoleOptions',
    'justMyCode',
    'django',
    'gevent',
    'pyramid',
    'jinja',
    'subProcess',
    'redirectOutput',
    'showReturnValue',
    'purpose',
    'pathMappings'
  ]
  const present = ignored.filter((key) => rec[key] !== undefined)
  if (present.length > 0) {
    warnings.push(`Opzioni di debug ignorate (${present.join(', ')}): il processo viene solo avviato`)
  }
}

function taskWarnings(rec: Raw, warnings: string[]): void {
  if (rec.preLaunchTask !== undefined) {
    const task = rec.preLaunchTask
    const name = typeof task === 'string' ? task : 'preLaunchTask'
    warnings.push(`preLaunchTask "${name}" ignorato: le dipendenze tra configurazioni non vengono eseguite`)
  }
  if (rec.postDebugTask !== undefined) {
    const task = rec.postDebugTask
    const name = typeof task === 'string' ? task : 'postDebugTask'
    warnings.push(`postDebugTask "${name}" ignorato`)
  }
}

function mapLaunchConfig(
  rec: Raw,
  index: number,
  ctx: ImportVarContext,
  readEnvFile: (absolutePath: string) => string | null
): MappedEntry {
  const warnings: string[] = []
  const unsupported: string[] = []
  const rawName = asString(rec.name).trim()
  const withContext = (value: string): string => {
    const resolved = resolveImportVars(value, ctx)
    unsupported.push(...resolved.unsupported)
    return resolved.text
  }
  const argsOf = (value: unknown, field: string): string[] => {
    const list = asArgs(value)
    if (list === null) {
      warnings.push(`Campo ${field} ignorato: deve essere una lista di stringhe`)
      return []
    }
    return list.map((item) => withContext(item))
  }
  const base = {
    key: `launch.json#${index}`,
    file: 'launch.json' as const,
    name: rawName || `launch #${index + 1}`,
    sourceName: rawName || `launch #${index + 1}`,
    warnings
  }
  const fail = (reason: string): MappedEntry => ({ ...base, warnings, reason })
  if (rawName.length === 0) return fail('name mancante nella configurazione')
  const request = asString(rec.request).toLowerCase()
  if (request === 'attach') return fail('request "attach": connessione a un processo esistente non supportata')
  const type = asString(rec.type).trim().toLowerCase()
  if (type.length === 0) return fail('type mancante')
  debugFieldsWarning(rec, warnings)
  taskWarnings(rec, warnings)

  const envResult = buildEnvFromRecord(rec, ctx, readEnvFile, warnings)
  unsupported.push(...envResult.unsupported)

  const cwdTextRaw = asString(rec.cwd)
  const cwd = cwdTextRaw.trim().length > 0 ? toAbsoluteInWorkspace(withContext(cwdTextRaw.trim()), ctx.workspaceFolder) : ctx.workspaceFolder

  const pythonBinary = (): string => {
    const pythonPath = asString(rec.pythonPath).trim()
    let candidate = pythonPath
    if (candidate.length === 0) {
      const pythonField = rec.python
      if (typeof pythonField === 'string') candidate = pythonField.trim()
      else if (Array.isArray(pythonField) && pythonField.length > 0 && typeof pythonField[0] === 'string') {
        candidate = pythonField[0].trim()
      }
    }
    return candidate.length > 0 ? withContext(candidate) : 'python'
  }

  let command = ''
  let args: string[] = []

  if (type === 'node' || type === 'pwa-node' || type === 'node-terminal') {
    const runtimeExecutable = asString(rec.runtimeExecutable).trim()
    const runtimeArgs = argsOf(rec.runtimeArgs, 'runtimeArgs')
    const program = asString(rec.program).trim()
    const programArgs = argsOf(rec.args, 'args')
    command = runtimeExecutable.length > 0 ? withContext(runtimeExecutable) : 'node'
    const programResolved = program.length > 0 ? toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder) : ''
    args = [...runtimeArgs, ...(programResolved ? [programResolved] : []), ...programArgs]
  } else if (type === 'npm') {
    const npmCommand = asString(rec.command).trim().toLowerCase() || 'run'
    const scriptName = asString(rec.scriptName).trim()
    command = 'npm'
    if (npmCommand === 'run') {
      if (scriptName.length === 0) return fail('configurazione npm senza scriptName')
      args = ['run', withContext(scriptName)]
    } else if (['start', 'test', 'install', 'ci'].includes(npmCommand)) {
      args = [npmCommand]
    } else {
      return fail(`comando npm "${npmCommand}" non supportato`)
    }
  } else if (type === 'python' || type === 'debugpy') {
    // Debugpy/python debug configurations describe a normal Python process: run it directly.
    command = pythonBinary()
    const moduleName = asString(rec.module).trim()
    const program = asString(rec.program).trim()
    const pyArgs = argsOf(rec.args, 'args')
    if (moduleName.length > 0) args = ['-m', withContext(moduleName), ...pyArgs]
    else if (program.length > 0) {
      args = [toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder), ...pyArgs]
    } else return fail(`configurazione ${type} senza program né module: nessun processo avviabile`)
  } else if (type === 'php' || type === 'phpdbg') {
    const program = asString(rec.program).trim()
    if (program.length === 0) return fail(`configurazione ${type} senza program`)
    command = 'php'
    args = [toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder), ...argsOf(rec.args, 'args')]
  } else if (type === 'ruby' || type === 'rdbg') {
    const program = asString(rec.program).trim()
    if (program.length === 0) return fail(`configurazione ${type} senza program`)
    command = 'ruby'
    args = [toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder), ...argsOf(rec.args, 'args')]
  } else if (type === 'perl' || type === 'perl5db') {
    const program = asString(rec.program).trim()
    if (program.length === 0) return fail(`configurazione ${type} senza program`)
    command = 'perl'
    args = [toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder), ...argsOf(rec.args, 'args')]
  } else if (type === 'rust' || type === 'gdb') {
    const program = asString(rec.program).trim()
    if (program.length === 0) return fail(`configurazione ${type} senza program`)
    command = toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder)
    args = [...argsOf(rec.args, 'args')]
  } else if (type === 'go') {
    command = 'go'
    const program = asString(rec.program).trim()
    const goArgs = argsOf(rec.args, 'args')
    args = ['run', program.length > 0 ? toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder) : '.', ...goArgs]
  } else if (type === 'coreclr' || type === 'dotnet') {
    const program = asString(rec.program).trim()
    if (program.length === 0) return fail('configurazione .NET senza program')
    command = 'dotnet'
    args = [toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder), ...argsOf(rec.args, 'args')]
  } else if (type === 'cppdbg' || type === 'lldb' || type === 'swift') {
    const program = asString(rec.program).trim()
    if (program.length === 0) return fail(`configurazione ${type} senza program`)
    command = toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder)
    args = argsOf(rec.args, 'args')
  } else if (type === 'bash' || type === 'sh') {
    const program = asString(rec.program).trim()
    if (program.length === 0) return fail(`configurazione ${type} senza program`)
    command = type
    args = [toAbsoluteInWorkspace(withContext(program), ctx.workspaceFolder), ...argsOf(rec.args, 'args')]
  } else if (['pwa-chrome', 'chrome', 'msedge', 'pwa-msedge', 'firefox', 'pwa-firefox', 'safari'].includes(type)) {
    return fail(
      `Tipo "${type}" non supportato: è un debugger del browser senza comando di avvio. Avvia il dev server (es. npm run dev) con una configurazione dedicata o con "Suggerisci con AI".`
    )
  } else {
    return fail(`Tipo "${type}" non supportato: non descrive un processo avviabile (program/module/command)`)
  }

  if (unsupported.length > 0) {
    return fail(`Variabili non supportate: ${[...new Set(unsupported)].join(', ')}`)
  }
  const debuggerBypassed = type !== 'npm' && type !== 'bash' && type !== 'sh'
  const source: ConfigSource = { file: 'launch.json', name: rawName }
  return {
    ...base,
    input: makeInput({
      name: rawName,
      description: `Importato da .vscode/launch.json (tipo ${type}${debuggerBypassed ? ', debugger aggirato' : ''})`,
      group: 'VS Code',
      command,
      args,
      cwd,
      env: envResult.env,
      mode: 'direct',
      source
    })
  }
}

function applyOsOverride(rec: Raw, platform: NodeJS.Platform): Raw {
  const key = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'osx' : 'linux'
  const override = asRecord(rec[key])
  if (!override) return rec
  const merged: Raw = { ...rec }
  if (override.command !== undefined) merged.command = override.command
  if (override.args !== undefined) merged.args = override.args
  if (override.options !== undefined) merged.options = override.options
  return merged
}

function mapTask(
  raw: Raw,
  index: number,
  ctx: ImportVarContext,
  readEnvFile: (absolutePath: string) => string | null
): MappedEntry {
  const rec = applyOsOverride(raw, ctx.platform)
  const warnings: string[] = []
  const unsupported: string[] = []
  const rawLabel = asString(rec.label).trim()
  const base = {
    key: `tasks.json#${index}`,
    file: 'tasks.json' as const,
    name: rawLabel || `task #${index + 1}`,
    sourceName: rawLabel || `task #${index + 1}`,
    warnings
  }
  const fail = (reason: string): MappedEntry => ({ ...base, warnings, reason })
  if (rawLabel.length === 0) return fail('label mancante nel task')
  const withContext = (value: string): string => {
    const resolved = resolveImportVars(value, ctx)
    unsupported.push(...resolved.unsupported)
    return resolved.text
  }
  const type = asString(rec.type).trim().toLowerCase()
  if (rec.dependsOn !== undefined) {
    warnings.push('dependsOn ignorato: le dipendenze tra task non vengono eseguite')
  }
  if (rec.isBackground === true) {
    warnings.push('isBackground ignorato: il task viene trattato come processo normale')
  }
  const options = asRecord(rec.options)
  const cwdRaw = asString(options?.cwd).trim()
  const cwd = cwdRaw.length > 0 ? toAbsoluteInWorkspace(withContext(cwdRaw), ctx.workspaceFolder) : ctx.workspaceFolder
  const envResult = buildEnvFromRecord(options ? { env: options.env } : {}, ctx, readEnvFile, warnings)
  unsupported.push(...envResult.unsupported)

  let command = ''
  let args: string[] = []
  let mode: 'direct' | 'shell' = 'direct'
  if (type === 'process') {
    command = withContext(asString(rec.command))
    if (command.length === 0) return fail('task process senza command')
    const list = asArgs(rec.args)
    if (list === null) return fail('argomenti del task non validi')
    args = list.map((item) => withContext(item))
    mode = 'direct'
  } else if (type === 'shell') {
    command = withContext(asString(rec.command))
    if (command.length === 0) return fail('task shell senza command')
    const list = asArgs(rec.args)
    if (list === null) return fail('argomenti del task non validi')
    args = list.map((item) => withContext(item))
    mode = 'shell'
  } else if (type === 'npm') {
    const script = asString(rec.script).trim()
    if (script.length === 0) return fail('task npm senza script')
    command = 'npm'
    args = ['run', withContext(script)]
    mode = 'shell'
  } else {
    return fail(`Tipo di task "${type || 'mancante'}" non supportato (process, shell, npm)`)
  }
  if (unsupported.length > 0) {
    return fail(`Variabili non supportate: ${[...new Set(unsupported)].join(', ')}`)
  }
  let taskCwd = cwd
  const pathField = asString(rec.path).trim()
  if (type === 'npm' && pathField.length > 0) {
    taskCwd = toAbsoluteInWorkspace(withContext(pathField), ctx.workspaceFolder)
  }
  const source: ConfigSource = { file: 'tasks.json', name: rawLabel }
  return {
    ...base,
    input: makeInput({
      name: rawLabel,
      description: `Importato da .vscode/tasks.json (tipo ${type})`,
      group: 'VS Code tasks',
      command,
      args,
      cwd: taskCwd,
      env: envResult.env,
      mode,
      source
    })
  }
}

function mappedEntriesFor(
  text: string | null,
  kind: 'launch.json' | 'tasks.json',
  ctx: ImportVarContext,
  readEnvFile: (absolutePath: string) => string | null,
  notes: string[]
): MappedEntry[] {
  if (text === null) return []
  const parsed = parseJsonc(text)
  if (!parsed.ok) {
    const { line, column, message } = parsed.error
    return [
      {
        key: `${kind}#parse`,
        file: kind,
        name: `.vscode/${kind}`,
        sourceName: '',
        warnings: [],
        reason: `Errore di sintassi in .vscode/${kind} (${line}:${column}): ${message}`
      }
    ]
  }
  const root = asRecord(parsed.value)
  if (!root) {
    return [
      {
        key: `${kind}#root`,
        file: kind,
        name: `.vscode/${kind}`,
        sourceName: '',
        warnings: [],
        reason: `.vscode/${kind} non contiene un oggetto JSON`
      }
    ]
  }
  if (kind === 'launch.json') {
    const list = root.configurations
    if (!Array.isArray(list)) {
      notes.push('launch.json senza lista "configurations"')
      return []
    }
    if (Array.isArray(root.compounds) && root.compounds.length > 0) {
      notes.push(`${root.compounds.length} compound ignorati: l'esecuzione multipla non è gestita in v1`)
    }
    return list.map((item, index) => {
      const rec = asRecord(item)
      if (!rec) {
        return {
          key: `launch.json#${index}`,
          file: 'launch.json' as const,
          name: `launch #${index + 1}`,
          sourceName: '',
          warnings: [],
          reason: 'configurazione non valida (oggetto atteso)'
        }
      }
      return mapLaunchConfig(rec, index, ctx, readEnvFile)
    })
  }
  const tasks = root.tasks
  if (!Array.isArray(tasks)) {
    notes.push('tasks.json senza lista "tasks"')
    return []
  }
  return tasks.map((item, index) => {
    const rec = asRecord(item)
    if (!rec) {
      return {
        key: `tasks.json#${index}`,
        file: 'tasks.json' as const,
        name: `task #${index + 1}`,
        sourceName: '',
        warnings: [],
        reason: 'task non valido (oggetto atteso)'
      }
    }
    return mapTask(rec, index, ctx, readEnvFile)
  })
}

function comparableInput(input: ConfigInput): string {
  return JSON.stringify({
    name: input.name,
    description: input.description,
    group: input.group,
    command: input.command,
    args: input.args,
    cwd: input.cwd,
    env: input.env.map((entry) => [entry.name, entry.secret === true, entry.value ?? '']),
    mode: input.mode,
    allowMultiple: input.allowMultiple === true,
    autoRestart: input.autoRestart,
    enabled: input.enabled !== false
  })
}

function comparableStored(config: StoredConfig): string {
  return JSON.stringify({
    name: config.name,
    description: config.description,
    group: config.group,
    command: config.command,
    args: config.args,
    cwd: config.cwd,
    env: config.env.map((entry) => [entry.name, entry.secret, entry.value]),
    mode: config.mode,
    allowMultiple: config.allowMultiple,
    autoRestart: config.autoRestart,
    enabled: config.enabled
  })
}

function planEntry(mapped: MappedEntry, input: ImportPlanInput): ImportEntry {
  if (!mapped.input) {
    return {
      key: mapped.key,
      file: mapped.file,
      name: mapped.name,
      status: 'unsupported',
      reason: mapped.reason ?? 'configurazione non supportata',
      warnings: mapped.warnings,
      errors: []
    }
  }
  const candidate = mapped.input
  const sourceMatch = input.existing.find(
    (config) =>
      config.source && config.source.file === mapped.file && config.source.name === mapped.sourceName
  )
  const nameMatch = input.existing.find(
    (config) => config.name.toLocaleLowerCase() === candidate.name.toLocaleLowerCase()
  )
  const commandPreview =
    candidate.mode === 'shell'
      ? buildShellLine(candidate.command, candidate.args, input.platform)
      : [candidate.command, ...candidate.args].join(' ')
  let status: ImportEntryStatus
  let reason: string | undefined
  let errors: ImportEntry['errors'] = []
  if (sourceMatch) {
    const validation = validateConfigInput(candidate, {
      existing: input.existing,
      selfId: sourceMatch.id,
      homeDir: input.homeDir
    })
    if (validation.errors.length > 0 || !validation.normalized) {
      status = 'unsupported'
      errors = validation.errors
      reason = validation.errors.map((e) => `${e.field === '_' ? '' : `${e.field}: `}${e.message}`).join('; ')
    } else {
      status = comparableStored(sourceMatch) === comparableInput(candidate) ? 'exists' : 'changed'
    }
  } else if (nameMatch) {
    status = 'conflict'
    reason = `Nome già usato dalla configurazione esistente "${nameMatch.name}" (non importata da VS Code)`
  } else {
    const validation = validateConfigInput(candidate, { existing: input.existing, selfId: null, homeDir: input.homeDir })
    if (validation.errors.length > 0 || !validation.normalized) {
      status = 'unsupported'
      errors = validation.errors
      reason = validation.errors.map((e) => `${e.field === '_' ? '' : `${e.field}: `}${e.message}`).join('; ')
    } else {
      status = 'new'
    }
  }
  return {
    key: mapped.key,
    file: mapped.file,
    name: mapped.name,
    status,
    ...(reason ? { reason } : {}),
    warnings: mapped.warnings,
    errors,
    input: candidate,
    existingId: sourceMatch?.id ?? nameMatch?.id ?? null,
    commandPreview
  }
}

/** Builds the import preview: one entry per launch configuration/task with its status against
 *  the existing launcher configurations (`new`, `exists`, `changed`, `conflict`, `unsupported`). */
export function buildImportPlan(input: ImportPlanInput): ImportPlan {
  const notes: string[] = []
  const readEnvFile =
    input.readEnvFile ??
    (() => null)
  const ctx: ImportVarContext = { workspaceFolder: input.workspaceFolder, platform: input.platform }
  if (input.launchText === null && input.tasksText === null) {
    notes.push('Nessun file .vscode/launch.json o .vscode/tasks.json trovato in questa cartella')
    return { entries: [], notes }
  }
  const mapped: MappedEntry[] = [
    ...mappedEntriesFor(input.launchText, 'launch.json', ctx, readEnvFile, notes),
    ...mappedEntriesFor(input.tasksText, 'tasks.json', ctx, readEnvFile, notes)
  ]
  return { entries: mapped.map((entry) => planEntry(entry, input)), notes }
}
