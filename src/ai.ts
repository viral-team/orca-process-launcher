// AI configuration suggestions through an OpenAI-compatible Chat Completions endpoint (Ollama,
// LM Studio, OpenRouter, OpenAI, ...). Orca exposes no LLM host API, so the worker calls the
// configured endpoint itself; the API key stays in secrets/env and never enters configs or logs.
import path from 'node:path'
import type { AiSuggestion, ConfigInput } from './protocol.ts'
import type { StoredConfig } from './model.ts'
import { validateConfigInput } from './model.ts'
import type { ProjectContext } from './context.ts'

export const AI_SECRET_KEY = 'ai.apiKey'
export const AI_MAX_SUGGESTIONS = 10
export const AI_TIMEOUT_MS = 30_000

export interface ChatMessage {
  role: 'system' | 'user'
  content: string
}

export interface ChatOptions {
  baseUrl: string
  model: string
  apiKey: string
  messages: ChatMessage[]
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/** Local endpoints (Ollama, LM Studio) usually run without an API key. */
export function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl)
    const host = url.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0'
  } catch {
    return false
  }
}

export function buildMessages(context: ProjectContext): ChatMessage[] {
  const system = [
    'Sei un assistente per ORCA Process Launcher: proponi configurazioni di lancio per processi locali.',
    'Rispondi SOLO con un array JSON valido, senza testo né markdown.',
    'Ogni elemento deve avere esattamente questa forma:',
    '{"name": string, "description": string, "group": string, "command": string, "args": string[], "cwd": string, "env": [{"name": string, "value": string}], "mode": "direct" | "shell", "reason": string}',
    'Regole:',
    '- "name" univoco, breve, in italiano o inglese; non duplicare le configurazioni esistenti elencate nel contesto.',
    '- "command" è l\'eseguibile (mode direct) o la riga di comando (mode shell); "args" è una lista di argomenti separati.',
    '- "cwd" è vuoto per usare la radice del workspace, oppure un percorso relativo alla radice.',
    '- "env" contiene solo variabili non segrete; non inventare credenziali né inserire valori segreti.',
    '- Puoi usare la sintassi ${env:NOME_VARIABILE} per riferirti a variabili d\'ambiente senza scriverne il valore.',
    '- "reason" spiega in una frase perché la configurazione è utile (in italiano).',
    `- Proponi al massimo ${AI_MAX_SUGGESTIONS} configurazioni, le più utili per avviare, testare o compilare il progetto.`,
    '- Se non ci sono suggerimenti sensati, rispondi con [].'
  ].join('\n')
  const user = JSON.stringify({
    workspaceRoot: context.promptContext.workspacePath,
    fileTree: context.promptContext.tree,
    files: context.promptContext.files,
    existingConfigs: context.promptContext.existingConfigs
  })
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ]
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/.exec(trimmed)
  return fenced ? fenced[1]!.trim() : trimmed
}

/** Extracts the JSON array of suggested configurations from the model reply. */
export function parseSuggestions(
  text: string
): { ok: true; items: Record<string, unknown>[] } | { ok: false; error: string } {
  const cleaned = stripCodeFences(text)
  let value: unknown
  let parseError = ''
  try {
    value = JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf('[')
    const end = cleaned.lastIndexOf(']')
    if (start >= 0 && end > start) {
      try {
        value = JSON.parse(cleaned.slice(start, end + 1))
      } catch (error) {
        parseError = error instanceof Error ? error.message : String(error)
      }
    }
  }
  if (value === undefined && cleaned.startsWith('{')) {
    try {
      value = JSON.parse(cleaned)
    } catch {
      // handled below
    }
  }
  if (value === undefined) {
    return {
      ok: false,
      error: `Risposta AI non in formato JSON: ${parseError || cleaned.slice(0, 120)}`
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>
    const list = rec.configurations ?? rec.suggestions ?? rec.configs
    if (Array.isArray(list)) value = list
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: 'Risposta AI non valida: atteso un array di configurazioni' }
  }
  const items: Record<string, unknown>[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    items.push(item as Record<string, unknown>)
    if (items.length >= AI_MAX_SUGGESTIONS) break
  }
  return { ok: true, items }
}

function primitiveString(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

/** Converts one raw model suggestion into a ConfigInput without trusting it. Secret flags and
 *  unknown fields are ignored: anything the model suggests is stored as a plain configuration. */
export function suggestionToInput(raw: Record<string, unknown>, workspacePath: string): ConfigInput {
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  const group = typeof raw.group === 'string' && raw.group.trim().length > 0 ? raw.group.trim() : 'Suggerite AI'
  const command = typeof raw.command === 'string' ? raw.command.trim() : ''
  const args: string[] = []
  if (Array.isArray(raw.args)) {
    for (const item of raw.args) {
      const text = primitiveString(item)
      if (text !== null) args.push(text)
    }
  }
  let cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : ''
  if (cwd.length === 0) cwd = workspacePath
  else if (!path.isAbsolute(cwd) && !cwd.includes('${env:')) cwd = path.resolve(workspacePath, cwd)
  const env: ConfigInput['env'] = []
  if (Array.isArray(raw.env)) {
    for (const item of raw.env) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const varName = typeof rec.name === 'string' ? rec.name.trim() : ''
      const value = primitiveString(rec.value)
      if (varName.length === 0 || value === null) continue
      env.push({ name: varName, secret: false, value })
    }
  } else if (typeof raw.env === 'object' && raw.env !== null) {
    for (const [varName, rawValue] of Object.entries(raw.env as Record<string, unknown>)) {
      const value = primitiveString(rawValue)
      if (value !== null) env.push({ name: varName, secret: false, value })
    }
  }
  return {
    name,
    description,
    group,
    command,
    args,
    cwd,
    env,
    envFiles: [],
    mode: raw.mode === 'shell' ? 'shell' : 'direct',
    allowMultiple: raw.allowMultiple === true,
    autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
    enabled: raw.enabled !== false
  }
}

/** Validates raw suggestions with the same validator the editor uses, flagging duplicates and
 *  near-duplicates of existing configurations. */
export function buildSuggestions(
  rawItems: readonly Record<string, unknown>[],
  opts: { workspacePath: string; existing: readonly StoredConfig[]; homeDir: string }
): AiSuggestion[] {
  const signatures = new Map<string, string>()
  for (const config of opts.existing) {
    signatures.set(`${config.command}\u0000${config.args.join('\u0000')}`.toLowerCase(), config.name)
  }
  const seenInBatch = new Set<string>()
  return rawItems.map((raw, index) => {
    const input = suggestionToInput(raw, opts.workspacePath)
    const reason = typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 500) : ''
    const validation = validateConfigInput(input, {
      existing: opts.existing,
      selfId: null,
      homeDir: opts.homeDir
    })
    const errors = [...validation.errors]
    const warnings: string[] = []
    const signature = `${input.command}\u0000${input.args.join('\u0000')}`.toLowerCase()
    const similar = signatures.get(signature)
    if (similar) warnings.push(`Comando identico alla configurazione esistente "${similar}"`)
    if (seenInBatch.has(input.name.toLocaleLowerCase())) {
      errors.push({ field: 'name', message: 'Nome duplicato tra i suggerimenti proposti' })
    }
    seenInBatch.add(input.name.toLocaleLowerCase())
    return {
      key: `ai#${index}`,
      input,
      valid: errors.length === 0,
      errors,
      warnings,
      reason
    }
  })
}

function responseContent(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  const rec = payload as Record<string, unknown>
  const choices = rec.choices
  if (!Array.isArray(choices) || choices.length === 0) return null
  const first = choices[0] as Record<string, unknown>
  const message = first.message as Record<string, unknown> | undefined
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string') {
        parts.push(String((part as Record<string, unknown>).text))
      }
    }
    return parts.length > 0 ? parts.join('') : null
  }
  if (typeof first.text === 'string') return first.text
  return null
}

/** Calls `<baseUrl>/chat/completions` and returns the assistant message content. */
export async function callChatCompletion(options: ChatOptions): Promise<string> {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(options.baseUrl)
  } catch {
    throw new Error('Endpoint AI non valido: imposta un URL http:// o https:// nelle impostazioni del plugin')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Endpoint AI non valido: sono ammessi solo http:// e https://')
  }
  const base = options.baseUrl.replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch non disponibile in questo ambiente')
  }
  const controller = new AbortController()
  const timeoutMs = Math.max(1000, options.timeoutMs ?? AI_TIMEOUT_MS)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (options.apiKey.length > 0) headers.authorization = `Bearer ${options.apiKey}`
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: options.model,
        messages: options.messages,
        stream: false,
        temperature: 0.2
      }),
      signal: controller.signal
    })
  } catch (error) {
    const err = error as Error & { name?: string; cause?: unknown }
    if (err?.name === 'AbortError') {
      throw new Error(`Il provider AI non ha risposto entro ${Math.round(timeoutMs / 1000)} s (${url})`)
    }
    const cause = err?.cause instanceof Error ? `: ${err.cause.message}` : ''
    throw new Error(`Impossibile contattare il provider AI (${url})${cause ? cause : `: ${err?.message ?? String(error)}`}`)
  } finally {
    clearTimeout(timer)
  }
  const bodyText = await response.text()
  if (!response.ok) {
    const excerpt = bodyText.replace(/\s+/g, ' ').trim().slice(0, 300)
    throw new Error(`Il provider AI ha risposto ${response.status}${excerpt ? `: ${excerpt}` : ''}`)
  }
  let payload: unknown
  try {
    payload = JSON.parse(bodyText)
  } catch {
    throw new Error('Risposta del provider AI non in formato JSON')
  }
  const content = responseContent(payload)
  if (content === null) {
    throw new Error('Risposta del provider AI senza contenuto (choices[0].message.content)')
  }
  return content
}
