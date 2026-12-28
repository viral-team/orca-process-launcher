// Worker entry: composes the Configuration Manager, Process Manager, Console Manager, Output
// Stream Handler and Persistence Layer, and exposes them to the HTML panel through plugin requests.
import os from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ConfigSaveResult, ConsoleReadResult, OpResult, Snapshot, StartResult } from './protocol.ts'
import { ConfigurationManager } from './config-manager.ts'
import { ConsoleManager } from './console-manager.ts'
import type { StoredConfig } from './model.ts'
import { errorMessage, parseSettings, secretKey } from './model.ts'
import type { HistoryEntry } from './persistence.ts'
import {
  SaveQueue,
  loadHistory,
  loadRuntime,
  loadTails,
  saveHistory,
  saveRuntime,
  saveTails
} from './persistence.ts'
import type { ResolvedEnv } from './process-manager.ts'
import { ProcessManager, reconcileOrphans } from './process-manager.ts'
import { openOwnPanel } from './open-panel.ts'

class WorkerRuntime {
  private readonly orca: OrcaWorkerApi
  private configManager!: ConfigurationManager
  private consoles!: ConsoleManager
  private pm!: ProcessManager
  private readonly queue: SaveQueue
  private settings = parseSettings(undefined)
  private history: HistoryEntry[] = []
  private revision = 0
  private configsChanged = false
  private broadcastTimer: NodeJS.Timeout | null = null
  private closed = false
  private ready: Promise<void> = Promise.resolve()
  private disposables: { dispose(): void }[] = []

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
    this.queue = new SaveQueue((message) => orca.log(message))
    this.consoles = new ConsoleManager(() => ({
      maxLines: this.settings.maxConsoleLines,
      maxBytes: this.settings.maxConsoleKiB * 1024
    }))
    this.configManager = new ConfigurationManager({
      storage: orca.storage,
      secrets: orca.secrets,
      homeDir: os.homedir(),
      isBusy: (id) => this.pm.isBusy(id),
      onChanged: () => this.markConfigsChanged()
    })
    this.pm = new ProcessManager({
      consoles: this.consoles,
      getConfig: (id) => this.configManager.get(id),
      getSettings: () => this.settings,
      resolveEnv: (config) => this.resolveEnv(config),
      onChanged: (immediate) => this.markChanged(immediate === true),
      onHistory: (entry) => this.pushHistory(entry),
      onRuntimeChanged: () => this.scheduleRuntimeSave(),
      onTailsChanged: () => this.scheduleTailSave(1500),
      onFailureNotification: (name, message) => this.notifyFailure(name, message),
      log: (message) => this.orca.log(message)
    })
    this.registerHandlers()
  }

  start(): void {
    try {
      this.disposables.push(
        this.orca.commands.register('launcher.show', async () => {
          try {
            await openOwnPanel()
            return 'Process Launcher mostrato nel pannello laterale.'
          } catch (error) {
            return `Impossibile aprire il pannello: ${errorMessage(error)}`
          }
        })
      )
    } catch (error) {
      this.orca.log(`command registration failed: ${errorMessage(error)}`)
    }
    this.ready = this.init()
  }

  private async init(): Promise<void> {
    try {
      await this.reloadSettings()
      this.disposables.push(
        this.orca.settings.onDidChange(() => {
          void this.reloadSettings()
        })
      )
      await this.configManager.load()
      this.history = await loadHistory(this.orca.storage).catch(() => [])
      const validIds = new Set(this.configManager.list().map((config) => config.id))
      const tails = await loadTails(this.orca.storage).catch(() => [])
      this.consoles.restoreTails(
        tails.filter((tail) => validIds.has(tail.configId)),
        validIds
      )
      const runtime = await loadRuntime(this.orca.storage).catch(() => [])
      if (runtime.length > 0) {
        reconcileOrphans(runtime, {
          consoles: this.consoles,
          getConfig: (id) => this.configManager.get(id),
          onHistory: (entry) => this.pushHistory(entry),
          log: (message) => this.orca.log(message)
        })
        this.queue.run('runtime', () => saveRuntime(this.orca.storage, []))
        this.scheduleTailSave(50)
        this.scheduleHistorySave(50)
      }
      this.updateStatusBar()
    } catch (error) {
      this.orca.log(`init failed: ${errorMessage(error)}`)
    }
  }

  private async reloadSettings(): Promise<void> {
    try {
      const raw = await this.orca.settings.get()
      this.settings = parseSettings(raw)
    } catch (error) {
      this.orca.log(`settings load failed: ${errorMessage(error)}`)
    }
    this.markChanged(false)
  }

  private markConfigsChanged(): void {
    if (this.closed) return
    this.configsChanged = true
    this.flushBroadcastNow()
  }

  private markChanged(immediate = false): void {
    if (this.closed) return
    if (immediate) {
      this.flushBroadcastNow()
      return
    }
    if (this.broadcastTimer !== null) return
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null
      this.flushBroadcastNow()
    }, 100)
  }

  private flushBroadcastNow(): void {
    if (this.closed) return
    clearTimeout(this.broadcastTimer)
    this.broadcastTimer = null
    this.revision += 1
    const payload = {
      revision: this.revision,
      configsChanged: this.configsChanged,
      consoles: this.consoles.allMetas()
    }
    this.configsChanged = false
    try {
      this.orca.panels.post('launcher.changed', payload)
    } catch (error) {
      this.orca.log(`broadcast failed: ${errorMessage(error)}`)
    }
    this.updateStatusBar()
  }

  private updateStatusBar(): void {
    const count = this.pm.activeCount()
    const names = this.pm.activeNames()
    const text = count > 0 ? `Launcher · ${count}` : 'Launcher'
    const tooltip =
      count > 0
        ? `${count} processi attivi: ${names.join(', ')}`.slice(0, 200)
        : 'ORCA Process Launcher — nessun processo attivo'
    void this.orca.host
      .call('statusBar.update', {
        id: 'launcher',
        text,
        tone: count > 0 ? 'success' : 'neutral',
        tooltip,
        visible: true
      })
      .catch((error) => this.orca.log(`statusBar update failed: ${errorMessage(error)}`))
  }

  private scheduleRuntimeSave(): void {
    if (this.closed) return
    this.queue.schedule('runtime', 100, async () => {
      await saveRuntime(this.orca.storage, this.pm.runtimeEntries())
    })
  }

  private scheduleTailSave(delayMs: number): void {
    if (this.closed) return
    this.queue.schedule('tails', delayMs, async () => {
      const lines = this.settings.persistTailLines
      const tails =
        lines > 0 ? this.consoles.exportTails(lines, this.settings.persistTailKiB * 1024) : []
      await saveTails(this.orca.storage, tails)
    })
  }

  private scheduleHistorySave(delayMs: number): void {
    if (this.closed) return
    this.queue.schedule('history', delayMs, async () => {
      await saveHistory(this.orca.storage, this.history.slice(0, 100))
    })
  }

  private pushHistory(entry: HistoryEntry): void {
    this.history.unshift(entry)
    if (this.history.length > 100) this.history.length = 100
    this.scheduleHistorySave(300)
  }

  private notifyFailure(configName: string, message: string): void {
    if (!this.settings.notifyOnFailure) return
    void this.orca.host
      .call('notifications.show', {
        title: `Processo fallito: ${configName}`,
        body: message.slice(0, 300)
      })
      .catch((error) => this.orca.log(`notification failed: ${errorMessage(error)}`))
  }

  private async resolveEnv(config: StoredConfig): Promise<ResolvedEnv> {
    const env: Record<string, string> = {}
    const secrets: string[] = []
    for (const entry of config.env) {
      if (!entry.secret) {
        env[entry.name] = entry.value
        continue
      }
      let value: string | null = null
      try {
        value = await this.orca.secrets.get(secretKey(config.id, entry.name))
      } catch (error) {
        return { env, secrets, error: `Impossibile leggere il segreto ${entry.name}: ${errorMessage(error)}` }
      }
      if (value === null) return { env, secrets, error: `Valore secret mancante per ${entry.name}` }
      env[entry.name] = value
      if (value.length > 0) secrets.push(value)
    }
    return { env, secrets }
  }

  private async snapshot(): Promise<Snapshot> {
    const configs = await this.configManager.allDTOs()
    return {
      configs,
      groups: this.configManager.groups(),
      consoles: this.consoles.allMetas(),
      settings: { ...this.settings },
      revision: this.revision
    }
  }

  private async saveConfig(input: unknown): Promise<ConfigSaveResult> {
    const result = await this.configManager.save(input)
    if (result.ok && result.config) {
      if (!result.config.enabled) this.pm.cancelAutoRestart(result.config.id)
      this.scheduleTailSave(200)
    }
    return result
  }

  private async deleteConfig(input: { id: string }): Promise<OpResult> {
    const result = await this.configManager.delete(input.id)
    if (result.ok) {
      this.consoles.removeForConfig(input.id)
      this.scheduleTailSave(50)
      this.flushBroadcastNow()
    }
    return result
  }

  private async startConfig(input: { configId: string }): Promise<StartResult> {
    const result = await this.pm.start(input.configId)
    if (result.ok) this.flushBroadcastNow()
    return result
  }

  private registerHandlers(): void {
    this.orca.panels.handle('launcher.snapshot', async () => {
      await this.ready
      return this.snapshot()
    })
    this.orca.panels.handle('config.save', async (input) => {
      await this.ready
      return this.saveConfig(input)
    })
    this.orca.panels.handle('config.delete', async (input) => {
      await this.ready
      return this.deleteConfig(input)
    })
    this.orca.panels.handle('config.duplicate', async (input) => {
      await this.ready
      return this.configManager.duplicate(input.id)
    })
    this.orca.panels.handle('launcher.start', async (input) => {
      await this.ready
      return this.startConfig(input)
    })
    this.orca.panels.handle('launcher.stop', async (input) => {
      await this.ready
      return this.pm.stop(input)
    })
    this.orca.panels.handle('launcher.restart', async (input) => {
      await this.ready
      return this.pm.restart(input.configId)
    })
    this.orca.panels.handle('console.read', async (input): Promise<ConsoleReadResult> => {
      await this.ready
      return this.consoles.read(input)
    })
    this.orca.panels.handle('console.clear', async (input): Promise<OpResult> => {
      await this.ready
      const meta = this.consoles.clear(input.consoleId)
      if (!meta) return { ok: false, error: { field: 'console', message: 'Console non trovata' } }
      this.scheduleTailSave(100)
      this.flushBroadcastNow()
      return { ok: true }
    })
    this.orca.panels.handle('console.close', async (input): Promise<OpResult> => {
      await this.ready
      const session = this.consoles.get(input.consoleId)
      if (!session) return { ok: true }
      if (session.active) {
        return {
          ok: false,
          error: { field: 'console', message: 'Processo in esecuzione: fermalo prima di chiudere la console' }
        }
      }
      this.consoles.close(input.consoleId)
      this.scheduleTailSave(50)
      this.flushBroadcastNow()
      return { ok: true }
    })
  }

  async shutdown(): Promise<void> {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.broadcastTimer)
    this.broadcastTimer = null
    for (const disposable of this.disposables) {
      try {
        disposable.dispose()
      } catch {
        // already disposed
      }
    }
    this.disposables = []
    await this.pm.shutdown().catch((error) => this.orca.log(`shutdown: ${errorMessage(error)}`))
    this.queue.disposeTimers()
    const lines = this.settings.persistTailLines
    const tails =
      lines > 0 ? this.consoles.exportTails(lines, this.settings.persistTailKiB * 1024) : []
    this.queue.run('runtime', () => saveRuntime(this.orca.storage, []))
    this.queue.run('tails', () => saveTails(this.orca.storage, tails))
    this.queue.run('history', () => saveHistory(this.orca.storage, this.history.slice(0, 100)))
    await this.queue.flush().catch((error) => this.orca.log(`flush failed: ${errorMessage(error)}`))
  }
}

let activeRuntime: WorkerRuntime | null = null

export default function activate(orca: OrcaWorkerApi): void {
  activeRuntime = new WorkerRuntime(orca)
  activeRuntime.start()
}

export async function deactivate(): Promise<void> {
  const runtime = activeRuntime
  activeRuntime = null
  if (runtime) await runtime.shutdown()
}
