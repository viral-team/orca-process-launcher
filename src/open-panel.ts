// "Process Launcher: Show panel" command. Orca has no host call to open a plugin's own panel;
// like Orca's fleet-monitor plugin, the worker asks the local `orca` CLI to show it.
import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_ID = 'process-launcher'
export const PANEL_ID = 'launcher'

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

interface ListedPlugin {
  pluginKey: string
  status: string
  isDev: boolean
  hasPanels: boolean
}

function runCli(cli: string, args: readonly string[]): Promise<CliResult> {
  const { promise, resolve } = Promise.withResolvers<CliResult>()
  try {
    execFile(
      cli,
      [...args],
      { timeout: 10_000, encoding: 'utf8', windowsHide: true, env: { ...process.env } },
      (error, stdout, stderr) => {
        const rawCode: unknown = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        const code = typeof rawCode === 'number' ? rawCode : error ? 1 : 0
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    )
  } catch (error) {
    resolve({ code: 1, stdout: '', stderr: String(error) })
  }
  return promise
}

function parseEnvelope(stdout: string): { ok: boolean; result?: unknown; message?: string } | null {
  const text = stdout.trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (typeof parsed !== 'object' || parsed === null) return null
    if (parsed.ok === false) {
      const error = parsed.error as Record<string, unknown> | undefined
      return { ok: false, message: typeof error?.message === 'string' ? error.message : 'comando orca fallito' }
    }
    return { ok: true, result: parsed.result }
  } catch {
    return null
  }
}

function cliCandidates(): string[] {
  const candidates: string[] = []
  const add = (value: string | null | undefined): void => {
    const clean = typeof value === 'string' ? value.trim().replace(/^["']|["']$/g, '') : ''
    if (clean && !candidates.includes(clean)) candidates.push(clean)
  }
  const home = os.homedir()
  add(process.env.ORCA_CLI_COMMAND)
  add('orca')
  add(path.join(home, '.orca', 'cli', 'bin', 'orca'))
  add(path.join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'))
  add(path.join(home, '.local', 'bin', 'orca'))
  add(path.join(home, '.local', 'bin', 'orca-ide'))
  const resources: unknown = 'resourcesPath' in process ? process.resourcesPath : undefined
  if (typeof resources === 'string') {
    add(path.join(resources, 'bin', 'orca'))
    add(path.join(resources, 'bin', 'orca-ide'))
  }
  add(path.join(path.dirname(process.execPath), 'bin', 'orca'))
  add(path.join(path.dirname(process.execPath), 'bin', 'orca-ide'))
  if (process.platform === 'win32') {
    for (const candidate of [...candidates]) {
      if (!candidate.toLowerCase().endsWith('.exe')) add(`${candidate}.exe`)
    }
  }
  return candidates
}

export function pluginKeyFromPath(file: string, pluginId: string): string | null {
  const parts = file.split(/[\\/]+/)
  for (let i = parts.length - 2; i >= 1; i -= 1) {
    const segment = parts[i]!
    const next = parts[i + 1] ?? ''
    if (parts[i - 1] === 'plugins' && segment.endsWith(`.${pluginId}`) && /^([0-9a-f]{16,}|current)$/i.test(next)) {
      return segment
    }
  }
  return null
}

export function chooseOwnKey(
  plugins: readonly ListedPlugin[],
  pathKey: string | null,
  pluginId: string
): string | null {
  const usable = plugins.filter(
    (plugin) => (plugin.status === 'running' || plugin.status === 'idle') && plugin.hasPanels && plugin.pluginKey.endsWith(`.${pluginId}`)
  )
  if (pathKey && usable.some((plugin) => plugin.pluginKey === pathKey)) return pathKey
  if (usable.length === 1) return usable[0]!.pluginKey
  if (!pathKey) {
    const dev = usable.find((plugin) => plugin.isDev) ?? usable.find((plugin) => plugin.pluginKey === `local.${pluginId}`)
    if (dev) return dev.pluginKey
  }
  return usable[0]?.pluginKey ?? pathKey ?? null
}

function parsePlugins(result: unknown): ListedPlugin[] {
  if (typeof result !== 'object' || result === null) return []
  const list = (result as Record<string, unknown>).plugins
  if (!Array.isArray(list)) return []
  const out: ListedPlugin[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.pluginKey !== 'string') continue
    out.push({
      pluginKey: rec.pluginKey,
      status: typeof rec.status === 'string' ? rec.status : '',
      isDev: rec.isDev === true,
      hasPanels: Array.isArray(rec.panels) ? rec.panels.length > 0 : true
    })
  }
  return out
}

/** Shows this plugin's panel in Orca's right sidebar. Throws with a readable message on failure. */
export async function openOwnPanel(): Promise<void> {
  let workerFile: string | null = null
  try {
    workerFile = fileURLToPath(import.meta.url)
  } catch {
    workerFile = null
  }
  const pathKey = workerFile ? pluginKeyFromPath(workerFile, PLUGIN_ID) : null
  let lastError = 'nessun eseguibile orca trovato'
  for (const cli of cliCandidates()) {
    const list = await runCli(cli, ['plugin', 'list', '--json'])
    const listedEnvelope = parseEnvelope(list.stdout)
    if (!listedEnvelope || !listedEnvelope.ok) {
      lastError = (list.stderr || list.stdout || `exit ${list.code}`).trim().slice(0, 200)
      continue
    }
    const key = chooseOwnKey(parsePlugins(listedEnvelope.result), pathKey, PLUGIN_ID)
    if (!key) {
      lastError = 'plugin non trovato in `orca plugin list`'
      continue
    }
    const opened = await runCli(cli, ['plugin', 'open', key, '--panel', PANEL_ID, '--json'])
    const openEnvelope = parseEnvelope(opened.stdout)
    if (opened.code === 0 && (!openEnvelope || openEnvelope.ok)) return
    throw new Error(
      openEnvelope && !openEnvelope.ok
        ? openEnvelope.message ?? 'apertura del pannello fallita'
        : (opened.stderr || opened.stdout || `exit ${opened.code}`).trim().slice(0, 200)
    )
  }
  throw new Error(lastError)
}
