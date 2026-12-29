// Configuration Manager: CRUD, duplicate, validation, groups and secret handling for launch
// configurations. Secret env values live only in the plugin's encrypted secrets store.
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ConfigDTO, ConfigInput, ConfigSaveResult, EnvEntryDTO, GroupDTO, OpResult } from './protocol.ts'
import type { NormalizedConfigInput, StoredConfig, StoredEnv } from './model.ts'
import { MAX_CONFIGS, errorMessage, secretKey, validateConfigInput } from './model.ts'
import type { PluginStorage } from './persistence.ts'
import { loadStoredConfigs, saveStoredConfigs } from './persistence.ts'

export interface ConfigManagerDeps {
  storage: PluginStorage
  secrets: Pick<OrcaWorkerApi['secrets'], 'get' | 'set' | 'delete'>
  homeDir: string
  isBusy: (configId: string) => boolean
  onChanged: () => void
}

function uniqueCopyName(base: string, existing: readonly StoredConfig[]): string {
  const names = new Set(existing.map((c) => c.name.toLocaleLowerCase()))
  const root = base.replace(/\s*\(copia(?:\s+\d+)?\)\s*$/i, '').slice(0, 70)
  const first = `${root} (copia)`
  if (!names.has(first.toLocaleLowerCase())) return first
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${root} (copia ${i})`
    if (!names.has(candidate.toLocaleLowerCase())) return candidate
  }
  return `${root} (copia ${Date.now()})`
}

export class ConfigurationManager {
  private configs: StoredConfig[] = []
  private readonly deps: ConfigManagerDeps

  constructor(deps: ConfigManagerDeps) {
    this.deps = deps
  }

  async load(): Promise<void> {
    this.configs = await loadStoredConfigs(this.deps.storage)
  }

  list(): readonly StoredConfig[] {
    return this.configs
  }

  get(id: string): StoredConfig | undefined {
    return this.configs.find((config) => config.id === id)
  }

  groups(): GroupDTO[] {
    const counts = new Map<string, number>()
    for (const config of this.configs) {
      if (!config.group) continue
      counts.set(config.group, (counts.get(config.group) ?? 0) + 1)
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, 'it'))
  }

  async toDTO(config: StoredConfig): Promise<ConfigDTO> {
    const env: EnvEntryDTO[] = []
    for (const entry of config.env) {
      if (!entry.secret) {
        env.push({ name: entry.name, secret: false, value: entry.value, hasValue: entry.value.length > 0 })
        continue
      }
      let hasValue = false
      try {
        hasValue = (await this.deps.secrets.get(secretKey(config.id, entry.name))) !== null
      } catch {
        hasValue = false
      }
      env.push({ name: entry.name, secret: true, value: '', hasValue })
    }
    return {
      id: config.id,
      name: config.name,
      description: config.description,
      group: config.group,
      command: config.command,
      args: [...config.args],
      cwd: config.cwd,
      env,
      envFiles: [...config.envFiles],
      origin: 'manual',
      workspacePath: config.workspacePath ?? null,
      sourceEnvNames: [],
      overrideEnv: [],
      mode: config.mode,
      allowMultiple: config.allowMultiple,
      autoRestart: { ...config.autoRestart },
      enabled: config.enabled,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt
    }
  }

  async allDTOs(): Promise<ConfigDTO[]> {
    return Promise.all(this.configs.map((config) => this.toDTO(config)))
  }

  async save(input: unknown): Promise<ConfigSaveResult> {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { ok: false, errors: [{ field: '_', message: 'Dati configurazione non validi' }] }
    }
    const record = input as Partial<ConfigInput>
    const requestedId = typeof record.id === 'string' && record.id.trim().length > 0 ? record.id.trim() : null
    const existing = requestedId ? this.get(requestedId) : undefined
    if (requestedId && !existing) {
      return { ok: false, errors: [{ field: '_', message: 'Configurazione non trovata' }] }
    }
    if (!existing && this.configs.length >= MAX_CONFIGS) {
      return { ok: false, errors: [{ field: '_', message: `Limite di ${MAX_CONFIGS} configurazioni raggiunto` }] }
    }
    const validation = validateConfigInput(input, {
      existing: this.configs,
      selfId: existing?.id ?? null,
      homeDir: this.deps.homeDir
    })
    if (validation.errors.length > 0 || !validation.normalized) {
      return { ok: false, errors: validation.errors.length > 0 ? validation.errors : [{ field: '_', message: 'Dati non validi' }] }
    }
    const norm: NormalizedConfigInput = validation.normalized
    const id = existing?.id ?? randomUUID()
    const now = Date.now()

    // New/updated secret values first: if the OS key store is unavailable we report it before
    // touching the stored configuration.
    for (const entry of norm.env) {
      if (!entry.secret) continue
      if (typeof entry.value === 'string' && entry.value.length > 0) {
        try {
          await this.deps.secrets.set(secretKey(id, entry.name), entry.value)
        } catch (error) {
          return {
            ok: false,
            errors: [
              {
                field: 'env',
                message: `Impossibile salvare il segreto ${entry.name}: ${errorMessage(error)}. Il portachiavi di sistema potrebbe non essere disponibile.`
              }
            ]
          }
        }
      }
    }
    // Secret values of removed or de-secreted variables are deleted only after a successful set.
    const nextSecretNames = new Set(norm.env.filter((entry) => entry.secret).map((entry) => entry.name))
    if (existing) {
      for (const entry of existing.env) {
        if (!entry.secret || nextSecretNames.has(entry.name)) continue
        try {
          await this.deps.secrets.delete(secretKey(id, entry.name))
        } catch {
          // The next save can retry; a stale secret is never exposed to the panel.
        }
      }
    }

    const env: StoredEnv[] = norm.env.map((entry) => ({
      name: entry.name,
      secret: entry.secret,
      value: entry.secret ? '' : (entry.value ?? '')
    }))
    const saved: StoredConfig = {
      id,
      name: norm.name,
      description: norm.description,
      group: norm.group,
      command: norm.command,
      args: norm.args,
      cwd: norm.cwd,
      env,
      envFiles: norm.envFiles,
      mode: norm.mode,
      allowMultiple: norm.allowMultiple,
      autoRestart: norm.autoRestart,
      enabled: norm.enabled,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.workspacePath || norm.workspacePath
        ? { workspacePath: existing?.workspacePath ?? norm.workspacePath }
        : {})
    }
    const nextConfigs = existing
      ? this.configs.map((config) => (config.id === id ? saved : config))
      : [...this.configs, saved]
    try {
      await saveStoredConfigs(this.deps.storage, nextConfigs)
    } catch (error) {
      return { ok: false, errors: [{ field: '_', message: `Salvataggio fallito: ${errorMessage(error)}` }] }
    }
    this.configs = nextConfigs
    this.deps.onChanged()
    return { ok: true, config: await this.toDTO(saved) }
  }

  async delete(id: string): Promise<OpResult> {
    const existing = this.get(id)
    if (!existing) return { ok: false, error: { field: '_', message: 'Configurazione non trovata' } }
    if (this.deps.isBusy(id)) {
      return {
        ok: false,
        error: { field: '_', message: 'Processo in esecuzione o riavvio automatico in corso: fermalo prima di eliminare la configurazione.' }
      }
    }
    const nextConfigs = this.configs.filter((config) => config.id !== id)
    try {
      await saveStoredConfigs(this.deps.storage, nextConfigs)
    } catch (error) {
      return { ok: false, error: { field: '_', message: `Eliminazione fallita: ${errorMessage(error)}` } }
    }
    this.configs = nextConfigs
    for (const entry of existing.env) {
      if (!entry.secret) continue
      try {
        await this.deps.secrets.delete(secretKey(id, entry.name))
      } catch {
        // Best effort: the configuration is gone and the stale secret is unreachable.
      }
    }
    this.deps.onChanged()
    return { ok: true }
  }

  async duplicate(id: string): Promise<ConfigSaveResult> {
    const source = this.get(id)
    if (!source) return { ok: false, errors: [{ field: '_', message: 'Configurazione non trovata' }] }
    if (this.configs.length >= MAX_CONFIGS) {
      return { ok: false, errors: [{ field: '_', message: `Limite di ${MAX_CONFIGS} configurazioni raggiunto` }] }
    }
    const newId = randomUUID()
    const now = Date.now()
    const env: StoredEnv[] = source.env.map((entry) => ({ ...entry }))
    for (const entry of source.env) {
      if (!entry.secret) continue
      let value: string | null = null
      try {
        value = await this.deps.secrets.get(secretKey(source.id, entry.name))
      } catch (error) {
        return {
          ok: false,
          errors: [{ field: 'env', message: `Lettura del segreto ${entry.name} fallita: ${errorMessage(error)}` }]
        }
      }
      if (value === null) continue
      try {
        await this.deps.secrets.set(secretKey(newId, entry.name), value)
      } catch (error) {
        return {
          ok: false,
          errors: [
            {
              field: 'env',
              message: `Impossibile copiare il segreto ${entry.name}: ${errorMessage(error)}. Il portachiavi di sistema potrebbe non essere disponibile.`
            }
          ]
        }
      }
    }
    const copy: StoredConfig = {
      ...source,
      id: newId,
      name: uniqueCopyName(source.name, this.configs),
      env,
      createdAt: now,
      updatedAt: now
    }
    const nextConfigs = [...this.configs, copy]
    try {
      await saveStoredConfigs(this.deps.storage, nextConfigs)
    } catch (error) {
      return { ok: false, errors: [{ field: '_', message: `Salvataggio fallito: ${errorMessage(error)}` }] }
    }
    this.configs = nextConfigs
    this.deps.onChanged()
    return { ok: true, config: await this.toDTO(copy) }
  }
}
