// ORCA Process Launcher panel (HTML frame). Talks only to the plugin worker through
// orca.plugin.request / orca.plugin.on; never touches processes directly.
const ICONS = {
  play: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.5v11l9-5.5-9-5.5z"/></svg>',
  stop: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1"/></svg>',
  restart:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7"/><path d="M13 2.6v2.8h-2.8"/></svg>',
  edit: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M11.2 1.8l3 3L5.8 13.2 2 14l.8-3.8L11.2 1.8z"/></svg>',
  add: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M7.2 2.2h1.6v5h5v1.6h-5v5H7.2v-5h-5V7.2h5v-5z"/></svg>',
  copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M10.5 5.5V3.2A1.2 1.2 0 0 0 9.3 2H3.2A1.2 1.2 0 0 0 2 3.2v6.1a1.2 1.2 0 0 0 1.2 1.2h2.3"/></svg>',
  clear:
    '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M6 2h4l.6 1.2H14v1.4H2V3.2h3.4L6 2zm-2 3.6h8l-.6 8.1a1 1 0 0 1-1 .9H5.6a1 1 0 0 1-1-.9L4 5.6z"/></svg>',
  autoscroll:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2v8.5"/><path d="M4.8 7.3L8 10.5l3.2-3.2"/><path d="M3 13.6h10"/></svg>',
  collapse:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>',
  expand:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>',
  lock: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1.5a3.2 3.2 0 0 0-3.2 3.2V7H4a1 1 0 0 0-1 1v5.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1h-.8V4.7A3.2 3.2 0 0 0 8 1.5zm-1.6 5.5V4.7a1.6 1.6 0 0 1 3.2 0V7H6.4z"/></svg>',
  close:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>'
}

const DEFAULT_SETTINGS = {
  maxConsoleLines: 2000,
  maxConsoleKiB: 512,
  stopGraceMs: 5000,
  confirmStop: true,
  autoScroll: true,
  notifyOnFailure: true,
  persistTailLines: 200,
  persistTailKiB: 32
}

const frame = window.orca

const $ = (id) => document.getElementById(id)
const els = {
  app: $('app'),
  main: $('main'),
  launcherView: $('launcher-view'),
  editorView: $('editor-view'),
  configSelect: $('config-select'),
  btnNew: $('btn-new'),
  btnStart: $('btn-start'),
  btnStop: $('btn-stop'),
  btnRestart: $('btn-restart'),
  btnEdit: $('btn-edit'),
  statusDot: $('status-dot'),
  statusText: $('status-text'),
  statusExtra: $('status-extra'),
  configDesc: $('config-desc'),
  message: $('message'),
  splitter: $('splitter'),
  consolePanel: $('console-panel'),
  consoleTabs: $('console-tabs'),
  consoleBody: $('console-body'),
  consoleEmpty: $('console-empty'),
  consoleLines: $('console-lines'),
  btnAuto: $('btn-autoscroll'),
  btnCopy: $('btn-copy'),
  btnClear: $('btn-clear'),
  btnCollapse: $('btn-collapse'),
  btnBottom: $('btn-bottom'),
  modal: $('modal'),
  modalTitle: $('modal-title'),
  modalText: $('modal-text'),
  modalConfirm: $('modal-confirm'),
  modalCancel: $('modal-cancel'),
  toast: $('toast')
}

const state = {
  configs: [],
  groups: [],
  consoles: [],
  settings: { ...DEFAULT_SETTINGS },
  selectedConfigId: null,
  selectedConsoleId: null,
  editing: null,
  editorBuiltFor: null,
  consoleData: new Map(),
  ui: { splitHeight: 240, collapsed: false, autoscroll: true },
  autoscrollPrefSet: false,
  message: '',
  followPaused: false,
  busy: false
}

const fetching = new Set()
const pendingFetch = new Set()
let refreshing = false
let refreshQueued = false
let toastTimer = null

// ---------- small helpers ----------

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key === 'value') node.value = value
    else if (key === 'checked') node.checked = Boolean(value)
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value)
    else if (value === true) node.setAttribute(key, '')
    else node.setAttribute(key, String(value))
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function pad(value, length = 2) {
  return String(value).padStart(length, '0')
}

function formatTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

function formatClock(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function formatUptime(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`
  if (minutes > 0) return `${minutes}m ${pad(seconds)}s`
  return `${seconds}s`
}

function stateLabel(value) {
  if (!value) return 'Idle'
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function describeError(error) {
  if (!error) return 'errore sconosciuto'
  if (typeof error === 'string') return error
  const code = error.code ? `${error.code}: ` : ''
  return `${code}${error.message ?? String(error)}`
}

function showToast(text) {
  els.toast.textContent = text
  els.toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    els.toast.hidden = true
  }, 1600)
}

async function request(name, input = {}) {
  if (!frame || !frame.plugin || typeof frame.plugin.request !== 'function') {
    throw new Error('bridge del plugin non disponibile')
  }
  return frame.plugin.request(name, input)
}

function showMessage(text) {
  state.message = text || ''
  els.message.textContent = state.message
  els.message.hidden = state.message.length === 0
}

function clearMessage() {
  showMessage('')
}

function selectedConfig() {
  return state.configs.find((c) => c.id === state.selectedConfigId) ?? null
}

function findConsole(consoleId) {
  return state.consoles.find((m) => m.consoleId === consoleId) ?? null
}

function getConsoleData(consoleId) {
  let local = state.consoleData.get(consoleId)
  if (!local) {
    local = { epoch: null, nextSeq: 1, lines: [], dropped: 0, loaded: false, meta: null }
    state.consoleData.set(consoleId, local)
  }
  return local
}

function latestConsole(list) {
  return list.slice().sort((a, b) => (b.startedAt ?? b.endedAt ?? 0) - (a.startedAt ?? a.endedAt ?? 0))[0] ?? null
}

function chooseDefaultConsoleFor(configId) {
  const ofConfig = state.consoles.filter((m) => m.configId === configId)
  const active = ofConfig.find((m) => m.active) ?? state.consoles.find((m) => m.active)
  if (active) return active.consoleId
  const pick = latestConsole(ofConfig) ?? latestConsole(state.consoles)
  return pick ? pick.consoleId : null
}

function chooseDefaultConsole() {
  return chooseDefaultConsoleFor(state.selectedConfigId)
}

function ensureSelection() {
  if (state.selectedConfigId && !state.configs.some((c) => c.id === state.selectedConfigId)) {
    state.selectedConfigId = state.configs[0]?.id ?? null
  }
  if (!state.selectedConfigId && state.configs.length > 0) state.selectedConfigId = state.configs[0].id
  if (state.selectedConsoleId && !state.consoles.some((m) => m.consoleId === state.selectedConsoleId)) {
    state.selectedConsoleId = null
  }
  if (!state.selectedConsoleId) state.selectedConsoleId = chooseDefaultConsole()
}

// ---------- bridge & snapshot ----------

async function loadUiPrefs() {
  try {
    const raw = await frame.storage.get('ui')
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      if (typeof raw.splitHeight === 'number' && Number.isFinite(raw.splitHeight)) {
        state.ui.splitHeight = Math.min(1200, Math.max(60, Math.round(raw.splitHeight)))
      }
      if (typeof raw.collapsed === 'boolean') state.ui.collapsed = raw.collapsed
      if (typeof raw.autoscroll === 'boolean') {
        state.ui.autoscroll = raw.autoscroll
        state.autoscrollPrefSet = true
      }
      if (typeof raw.selectedConfigId === 'string') state.selectedConfigId = raw.selectedConfigId
      if (typeof raw.selectedConsoleId === 'string') state.selectedConsoleId = raw.selectedConsoleId
    }
  } catch {
    // preferences are optional
  }
}

function saveUi() {
  if (!frame || !frame.storage) return
  try {
    void Promise.resolve(
      frame.storage.set('ui', {
        splitHeight: state.ui.splitHeight,
        collapsed: state.ui.collapsed,
        autoscroll: state.ui.autoscroll,
        selectedConfigId: state.selectedConfigId,
        selectedConsoleId: state.selectedConsoleId
      })
    ).catch(() => {})
  } catch {
    // ignore storage failures for panel preferences
  }
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return
  state.configs = Array.isArray(snap.configs) ? snap.configs : []
  state.groups = Array.isArray(snap.groups) ? snap.groups : []
  state.consoles = Array.isArray(snap.consoles) ? snap.consoles : []
  if (snap.settings && typeof snap.settings === 'object') {
    state.settings = { ...DEFAULT_SETTINGS, ...snap.settings }
  }
  if (!state.autoscrollPrefSet) state.ui.autoscroll = Boolean(state.settings.autoScroll)
  ensureSelection()
  renderSelect()
  renderAll()
  void syncSelectedConsole()
}

async function refreshSnapshot() {
  if (refreshing) {
    refreshQueued = true
    return
  }
  refreshing = true
  try {
    do {
      refreshQueued = false
      const snap = await request('launcher.snapshot')
      applySnapshot(snap)
    } while (refreshQueued)
  } catch (error) {
    showMessage(`Aggiornamento fallito: ${describeError(error)}`)
  } finally {
    refreshing = false
  }
}

function onChanged(payload) {
  if (!payload || typeof payload !== 'object') return
  if (Array.isArray(payload.consoles)) state.consoles = payload.consoles
  ensureSelection()
  renderTabs()
  renderConsoleFrame()
  renderTools()
  renderStatus()
  renderLauncher()
  if (payload.configsChanged === true) {
    void refreshSnapshot()
    return
  }
  void syncSelectedConsole()
}

function syncSelectedConsole() {
  const id = state.selectedConsoleId
  if (!id) return
  const meta = findConsole(id)
  if (!meta) return
  const local = getConsoleData(id)
  if (!local.loaded || local.epoch !== meta.epoch || local.nextSeq < meta.nextSeq) {
    void fetchDeltas(id)
  }
}

// ---------- console data ----------

function mergeConsoleMeta(meta) {
  if (!meta) return
  const index = state.consoles.findIndex((m) => m.consoleId === meta.consoleId)
  if (index >= 0) state.consoles[index] = meta
}

async function fetchDeltas(consoleId) {
  if (fetching.has(consoleId)) {
    pendingFetch.add(consoleId)
    return
  }
  fetching.add(consoleId)
  try {
    const local = getConsoleData(consoleId)
    for (let round = 0; round < 60; round += 1) {
      const metaBefore = findConsole(consoleId)
      if (!metaBefore) {
        local.loaded = false
        break
      }
      const epochArg = local.loaded ? local.epoch : null
      const afterSeq = local.loaded ? Math.max(0, local.nextSeq - 1) : 0
      const res = await request('console.read', { consoleId, epoch: epochArg, afterSeq, maxLines: 1000 })
      if (!res || res.found === false) {
        local.loaded = false
        break
      }
      const prevDropped = local.dropped
      local.meta = res.meta ?? local.meta
      const selected = state.selectedConsoleId === consoleId
      if (res.reset) {
        const incoming = Array.isArray(res.lines) ? res.lines : []
        local.epoch = res.epoch
        local.lines = incoming.slice()
        local.dropped = res.dropped ?? 0
        local.nextSeq = incoming.length > 0 ? incoming[incoming.length - 1].seq + 1 : 1
        local.loaded = true
        if (selected) rebuildLines()
      } else {
        const incoming = Array.isArray(res.lines) ? res.lines : []
        local.epoch = res.epoch
        local.dropped = res.dropped ?? local.dropped
        if (incoming.length > 0) {
          local.lines.push(...incoming)
          local.nextSeq = incoming[incoming.length - 1].seq + 1
        }
        if (!local.loaded) local.nextSeq = Math.max(1, local.nextSeq)
        local.loaded = true
        const cap = Math.max(500, Number(state.settings.maxConsoleLines) + 200)
        let trimmed = false
        if (local.lines.length > cap) {
          local.lines = local.lines.slice(-cap)
          trimmed = true
        }
        if (selected) {
          if (local.dropped !== prevDropped || trimmed) rebuildLines()
          else if (incoming.length > 0) appendLinesToDom(incoming)
        }
      }
      mergeConsoleMeta(res.meta)
      updateEmptyState()
      const targetNext = res.meta ? res.meta.nextSeq : local.nextSeq
      if (local.nextSeq >= targetNext) break
      if (Array.isArray(res.lines) && res.lines.length === 0) break
    }
  } catch (error) {
    showMessage(`Lettura console fallita: ${describeError(error)}`)
  } finally {
    fetching.delete(consoleId)
    if (pendingFetch.has(consoleId)) {
      pendingFetch.delete(consoleId)
      void fetchDeltas(consoleId)
    }
  }
}

function lineElement(line) {
  const row = h('div', { class: `pl-line pl-${line.k || 'out'}` })
  row.append(h('span', { class: 'pl-ts', text: formatTime(line.t) }), h('span', { class: 'pl-txt', text: String(line.text ?? '') }))
  return row
}

function markerElement(text) {
  const row = h('div', { class: 'pl-line pl-sys pl-marker' })
  row.append(h('span', { class: 'pl-ts', text: '' }), h('span', { class: 'pl-txt', text }))
  return row
}

function localLineCap() {
  return Math.max(500, Number(state.settings.maxConsoleLines) + 200)
}

function rebuildLines() {
  const consoleId = state.selectedConsoleId
  els.consoleLines.textContent = ''
  if (!consoleId) {
    updateEmptyState()
    return
  }
  const local = getConsoleData(consoleId)
  const fragment = document.createDocumentFragment()
  if (local.dropped > 0) fragment.append(markerElement(`… ${local.dropped} righe precedenti scartate (limite buffer)`))
  const cap = localLineCap()
  const shown = local.lines.length > cap ? local.lines.slice(-cap) : local.lines
  if (local.lines.length > shown.length) {
    fragment.append(markerElement(`… ${local.lines.length - shown.length} righe precedenti non visualizzate`))
  }
  for (const line of shown) fragment.append(lineElement(line))
  els.consoleLines.append(fragment)
  updateEmptyState()
  if (state.ui.autoscroll && !state.followPaused) scrollToBottom()
}

function appendLinesToDom(lines) {
  const fragment = document.createDocumentFragment()
  for (const line of lines) fragment.append(lineElement(line))
  els.consoleLines.append(fragment)
  if (els.consoleLines.childElementCount > localLineCap() + 8) {
    rebuildLines()
    return
  }
  updateEmptyState()
  if (state.ui.autoscroll && !state.followPaused) scrollToBottom()
}

function updateEmptyState() {
  const count = els.consoleLines.childElementCount
  let text = ''
  if (state.consoles.length === 0) text = 'Nessun processo avviato.'
  else if (!state.selectedConsoleId) text = 'Seleziona una console.'
  else {
    const local = state.consoleData.get(state.selectedConsoleId)
    text = local && local.loaded ? 'Console vuota.' : 'Caricamento console…'
  }
  els.consoleEmpty.textContent = text
  els.consoleEmpty.hidden = count > 0
}

function scrollToBottom() {
  els.consoleLines.scrollTop = els.consoleLines.scrollHeight
}

// ---------- launcher view ----------

function configStatus(config) {
  if (!config) return { state: 'idle', active: 0, meta: null }
  const list = state.consoles.filter((m) => m.configId === config.id)
  const active = list.filter((m) => m.active)
  if (active.length > 0) {
    const meta = active[0]
    return { state: meta.state, active: active.length, meta }
  }
  const meta = latestConsole(list)
  return { state: meta ? meta.state : 'idle', active: 0, meta }
}

function renderStatus() {
  const config = selectedConfig()
  const st = configStatus(config)
  els.statusDot.className = `pl-dot is-${st.state}`
  els.statusText.textContent = stateLabel(st.state)
  let extra = ''
  if (st.active > 0 && st.meta) {
    if (st.meta.pid) extra += `PID ${st.meta.pid}`
    if (st.meta.startedAt) {
      extra += `${extra ? ' · ' : ''}${formatUptime(Date.now() - st.meta.startedAt)}`
    }
    if (st.active > 1) extra += ` · ${st.active} istanze`
  } else if (st.meta && (st.meta.state === 'stopped' || st.meta.state === 'failed')) {
    if (st.meta.exitCode !== null && st.meta.exitCode !== undefined) extra += `exit ${st.meta.exitCode}`
    else if (st.meta.signal) extra += `signal ${st.meta.signal}`
    if (st.meta.endedAt) extra += `${extra ? ' · ' : ''}${formatClock(st.meta.endedAt)}`
  } else if (config && !config.enabled) {
    extra = 'disabilitata'
  }
  els.statusExtra.textContent = extra
}

function renderSelect() {
  const select = els.configSelect
  select.textContent = ''
  if (state.configs.length === 0) {
    select.append(h('option', { value: '', text: 'Nessuna configurazione' }))
    select.disabled = true
    select.value = ''
    return
  }
  select.disabled = false
  const byName = (a, b) => a.name.localeCompare(b.name, 'it')
  const ungrouped = state.configs.filter((c) => !c.group).sort(byName)
  for (const config of ungrouped) {
    select.append(h('option', { value: config.id, text: config.enabled ? config.name : `${config.name} (disabilitata)` }))
  }
  const groupNames = new Set(state.groups.map((g) => g.name))
  for (const config of state.configs) if (config.group) groupNames.add(config.group)
  for (const name of [...groupNames].sort((a, b) => a.localeCompare(b, 'it'))) {
    const members = state.configs.filter((c) => c.group === name).sort(byName)
    if (members.length === 0) continue
    const optgroup = h('optgroup', { label: name })
    for (const config of members) {
      optgroup.append(h('option', { value: config.id, text: config.enabled ? config.name : `${config.name} (disabilitata)` }))
    }
    select.append(optgroup)
  }
  select.value = state.selectedConfigId ?? ''
}

function renderLauncher() {
  const config = selectedConfig()
  const st = configStatus(config)
  const activeRuns = config ? state.consoles.filter((m) => m.configId === config.id && m.active) : []
  const stopping = activeRuns.some((m) => m.state === 'stopping')

  els.btnNew.innerHTML = ICONS.add
  els.btnNew.disabled = state.busy || state.configs.length >= 200
  els.btnEdit.innerHTML = ICONS.edit
  els.btnEdit.disabled = state.busy || !config || Boolean(state.editing)

  const canStart =
    Boolean(config) && config.enabled && !state.busy && (config.allowMultiple ? true : activeRuns.length === 0)
  els.btnStart.innerHTML = `${ICONS.play}<span>${config && config.allowMultiple && activeRuns.length > 0 ? 'Avvia istanza' : 'Avvia'}</span>`
  els.btnStart.disabled = !canStart
  els.btnStart.title = !config
    ? 'Nessuna configurazione selezionata'
    : !config.enabled
      ? 'Configurazione disabilitata: abilitala per avviarla'
      : activeRuns.length > 0 && !config.allowMultiple
        ? 'Processo già in esecuzione (esecuzione multipla non consentita)'
        : 'Avvia il processo'

  els.btnStop.innerHTML = `${ICONS.stop}<span>Ferma</span>`
  els.btnStop.disabled = state.busy || activeRuns.length === 0 || stopping
  els.btnStop.title = activeRuns.length === 0 ? 'Nessun processo attivo' : 'Ferma il processo'

  els.btnRestart.innerHTML = `${ICONS.restart}<span>Riavvia</span>`
  els.btnRestart.disabled = state.busy || !config || !config.enabled
  els.btnRestart.title = !config ? 'Nessuna configurazione selezionata' : 'Riavvia il processo'

  renderStatus()

  if (!config) {
    els.configDesc.textContent = 'Crea una configurazione con + per iniziare.'
  } else {
    const parts = []
    if (config.group) parts.push(`[${config.group}]`)
    parts.push(`${config.command}${config.args && config.args.length > 0 ? ' ' + config.args.join(' ') : ''}`)
    if (config.description) parts.push(config.description)
    els.configDesc.textContent = parts.join(' · ')
    els.configDesc.title = els.configDesc.textContent
  }
}

function renderAll() {
  renderLauncher()
  renderEditorOrLauncher()
  renderTabs()
  renderConsoleFrame()
  renderTools()
  renderMessage()
}

function renderMessage() {
  els.message.textContent = state.message
  els.message.hidden = state.message.length === 0
}

// ---------- actions ----------

function setBusy(value) {
  state.busy = value
  renderLauncher()
}

async function startSelected() {
  const config = selectedConfig()
  if (!config || state.busy) return
  setBusy(true)
  try {
    const res = await request('launcher.start', { configId: config.id })
    if (!res.ok) {
      showMessage(res.error?.message ?? 'Avvio fallito')
      return
    }
    clearMessage()
    if (res.consoleId) {
      state.selectedConsoleId = res.consoleId
      state.ui.collapsed = false
      saveUi()
      await refreshSnapshot()
      selectConsole(res.consoleId)
    }
  } catch (error) {
    showMessage(`Avvio fallito: ${describeError(error)}`)
  } finally {
    setBusy(false)
  }
}

async function stopSelected() {
  const config = selectedConfig()
  if (!config || state.busy) return
  if (state.settings.confirmStop) {
    const confirmed = await confirmDialog({
      title: 'Fermare il processo',
      text: `Fermare il processo della configurazione "${config.name}"?`,
      confirmLabel: 'Ferma'
    })
    if (!confirmed) return
  }
  setBusy(true)
  try {
    const res = await request('launcher.stop', { configId: config.id })
    if (!res.ok) showMessage(res.error?.message ?? 'Arresto fallito')
    else clearMessage()
  } catch (error) {
    showMessage(`Arresto fallito: ${describeError(error)}`)
  } finally {
    setBusy(false)
  }
}

async function restartSelected() {
  const config = selectedConfig()
  if (!config || state.busy) return
  if (state.settings.confirmStop) {
    const confirmed = await confirmDialog({
      title: 'Riavviare il processo',
      text: `Riavviare il processo della configurazione "${config.name}"?`,
      confirmLabel: 'Riavvia'
    })
    if (!confirmed) return
  }
  setBusy(true)
  try {
    const res = await request('launcher.restart', { configId: config.id })
    if (!res.ok) showMessage(res.error?.message ?? 'Riavvio fallito')
    else clearMessage()
  } catch (error) {
    showMessage(`Riavvio fallito: ${describeError(error)}`)
  } finally {
    setBusy(false)
  }
}

async function closeConsole(consoleId) {
  const meta = findConsole(consoleId)
  if (!meta) return
  if (meta.active) {
    showMessage('Ferma il processo prima di chiudere questa console.')
    return
  }
  try {
    const res = await request('console.close', { consoleId })
    if (!res.ok) {
      showMessage(res.error?.message ?? 'Chiusura console fallita')
      return
    }
    state.consoles = state.consoles.filter((m) => m.consoleId !== consoleId)
    state.consoleData.delete(consoleId)
    if (state.selectedConsoleId === consoleId) {
      state.selectedConsoleId = chooseDefaultConsole()
      els.consoleLines.textContent = ''
      if (state.selectedConsoleId) {
        selectConsole(state.selectedConsoleId)
      } else {
        renderTabs()
        renderConsoleFrame()
        renderTools()
        updateEmptyState()
      }
    } else {
      renderTabs()
      renderConsoleFrame()
      renderTools()
    }
    renderLauncher()
  } catch (error) {
    showMessage(`Chiusura console fallita: ${describeError(error)}`)
  }
}

async function clearSelectedConsole() {
  const consoleId = state.selectedConsoleId
  if (!consoleId) return
  try {
    const res = await request('console.clear', { consoleId })
    if (!res.ok) {
      showMessage(res.error?.message ?? 'Pulizia console fallita')
      return
    }
    const local = getConsoleData(consoleId)
    local.epoch = null
    local.nextSeq = 1
    local.lines = []
    local.dropped = 0
    local.loaded = false
    els.consoleLines.textContent = ''
    updateEmptyState()
    await fetchDeltas(consoleId)
  } catch (error) {
    showMessage(`Pulizia console fallita: ${describeError(error)}`)
  }
}

async function copySelectedConsole() {
  const consoleId = state.selectedConsoleId
  if (!consoleId) {
    showToast('Nessuna console selezionata')
    return
  }
  const local = state.consoleData.get(consoleId)
  if (!local || local.lines.length === 0) {
    showToast('Console vuota')
    return
  }
  const text = local.lines
    .map((line) => `${formatTime(line.t)} ${line.k === 'err' ? '[err] ' : ''}${line.text}`)
    .join('\n')
  try {
    await navigator.clipboard.writeText(text)
    showToast('Console copiata')
    return
  } catch {
    // fall back to a temporary textarea (clipboard API may be unavailable in the frame)
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    showToast(ok ? 'Console copiata' : 'Copia non riuscita')
  } catch {
    showToast('Copia non riuscita')
  }
}

// ---------- console view ----------

function renderTabs() {
  const tabs = els.consoleTabs
  tabs.textContent = ''
  if (state.consoles.length === 0) {
    tabs.append(h('span', { class: 'pl-console-title', text: 'Console' }))
    return
  }
  for (const meta of state.consoles) {
    const active = meta.consoleId === state.selectedConsoleId
    const tab = h(
      'button',
      {
        class: `pl-tab${active ? ' active' : ''}`,
        type: 'button',
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        title: `${meta.name} · ${stateLabel(meta.state)}${meta.pid ? ` · PID ${meta.pid}` : ''}`,
        onclick: () => selectConsole(meta.consoleId)
      },
      h('span', { class: `pl-dot is-${meta.state}` }),
      h('span', { class: 'pl-tab-name', text: meta.name })
    )
    if (!meta.active) {
      tab.append(
        h('span', {
          class: 'pl-tab-close',
          role: 'button',
          'aria-label': `Chiudi console ${meta.name}`,
          title: 'Chiudi console',
          text: '×',
          onclick: (event) => {
            event.stopPropagation()
            void closeConsole(meta.consoleId)
          }
        })
      )
    }
    tabs.append(tab)
  }
}

function selectConsole(consoleId) {
  if (!consoleId) return
  state.selectedConsoleId = consoleId
  state.followPaused = false
  els.btnBottom.hidden = true
  if (state.ui.collapsed) {
    state.ui.collapsed = false
    saveUi()
  }
  saveUi()
  renderTabs()
  renderConsoleFrame()
  renderTools()
  const local = getConsoleData(consoleId)
  if (local.loaded) rebuildLines()
  else {
    els.consoleLines.textContent = ''
    updateEmptyState()
  }
  void fetchDeltas(consoleId)
}

function isConsoleCollapsed() {
  return state.consoles.length === 0 || state.ui.collapsed
}

function renderConsoleFrame() {
  const collapsed = isConsoleCollapsed()
  els.consolePanel.classList.toggle('collapsed', collapsed)
  els.consolePanel.style.height = collapsed ? '' : `${state.ui.splitHeight}px`
  els.splitter.hidden = collapsed
  els.consoleBody.hidden = collapsed
  if (!collapsed) updateEmptyState()
}

function renderTools() {
  const hasConsoles = state.consoles.length > 0
  els.btnAuto.hidden = !hasConsoles
  els.btnCopy.hidden = !hasConsoles
  els.btnClear.hidden = !hasConsoles
  els.btnCollapse.hidden = !hasConsoles
  els.btnAuto.innerHTML = ICONS.autoscroll
  els.btnAuto.classList.toggle('active', state.ui.autoscroll)
  els.btnAuto.setAttribute('aria-pressed', state.ui.autoscroll ? 'true' : 'false')
  els.btnAuto.title = `Scorrimento automatico: ${state.ui.autoscroll ? 'attivo' : 'disattivo'}`
  els.btnCopy.innerHTML = ICONS.copy
  els.btnCopy.disabled = !state.selectedConsoleId
  els.btnClear.innerHTML = ICONS.clear
  els.btnClear.disabled = !state.selectedConsoleId
  els.btnCollapse.innerHTML = isConsoleCollapsed() ? ICONS.expand : ICONS.collapse
  els.btnCollapse.title = isConsoleCollapsed() ? 'Espandi console' : 'Comprimi console'
  els.btnBottom.textContent = '↓ Ultime righe'
}

function confirmDialog({ title, text, confirmLabel = 'Conferma' }) {
  const { promise, resolve } = Promise.withResolvers()
  els.modalTitle.textContent = title
  els.modalText.textContent = text
  els.modalConfirm.textContent = confirmLabel
  els.modal.hidden = false
  const finish = (value) => {
    els.modal.hidden = true
    els.modalConfirm.removeEventListener('click', onConfirm)
    els.modalCancel.removeEventListener('click', onCancel)
    els.modal.removeEventListener('keydown', onKey)
    resolve(value)
  }
  const onConfirm = () => finish(true)
  const onCancel = () => finish(false)
  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      finish(false)
    }
  }
  els.modalConfirm.addEventListener('click', onConfirm)
  els.modalCancel.addEventListener('click', onCancel)
  els.modal.addEventListener('keydown', onKey)
  els.modalConfirm.focus()
  return promise
}

// ---------- editor view ----------

function newDraft() {
  return {
    name: '',
    description: '',
    group: '',
    command: '',
    argsText: '',
    cwd: '',
    env: [],
    mode: 'direct',
    allowMultiple: false,
    autoRestartMode: 'never',
    autoRestartDelay: '1000',
    autoRestartMax: '5',
    enabled: true
  }
}

function draftFromConfig(config) {
  return {
    name: config.name,
    description: config.description ?? '',
    group: config.group ?? '',
    command: config.command,
    argsText: (config.args ?? []).join('\n'),
    cwd: config.cwd ?? '',
    env: (config.env ?? []).map((entry) => ({
      name: entry.name,
      secret: entry.secret === true,
      value: entry.secret === true ? '' : (entry.value ?? ''),
      hasValue: entry.hasValue === true
    })),
    mode: config.mode === 'shell' ? 'shell' : 'direct',
    allowMultiple: config.allowMultiple === true,
    autoRestartMode: config.autoRestart?.mode ?? 'never',
    autoRestartDelay: String(config.autoRestart?.delayMs ?? 1000),
    autoRestartMax: String(config.autoRestart?.maxRestarts ?? 5),
    enabled: config.enabled !== false
  }
}

function openEditorForNew() {
  state.editing = { mode: 'new', id: null, draft: newDraft() }
  state.editorBuiltFor = null
  clearMessage()
  renderLauncher()
  renderEditorOrLauncher()
}

function openEditorForSelected() {
  const config = selectedConfig()
  if (!config) return
  state.editing = { mode: 'edit', id: config.id, draft: draftFromConfig(config) }
  state.editorBuiltFor = null
  clearMessage()
  renderLauncher()
  renderEditorOrLauncher()
}

function closeEditor() {
  state.editing = null
  state.editorBuiltFor = null
  renderLauncher()
  renderEditorOrLauncher()
}

function renderEditorOrLauncher() {
  if (state.editing) {
    els.launcherView.hidden = true
    els.editorView.hidden = false
    if (state.editorBuiltFor !== state.editing) {
      buildEditor()
      state.editorBuiltFor = state.editing
    }
  } else {
    els.editorView.hidden = true
    els.editorView.textContent = ''
    els.launcherView.hidden = false
  }
}

function toInt(value, fallback) {
  const parsed = Number.parseInt(String(value), 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function buildEditor() {
  const editing = state.editing
  const draft = editing.draft
  const container = els.editorView
  container.textContent = ''
  const fieldNodes = new Map()
  const register = (field, node) => {
    const list = fieldNodes.get(field) ?? []
    list.push(node)
    fieldNodes.set(field, list)
    return node
  }
  const errorBox = h('div', { class: 'pl-msg', hidden: true })
  const showErrors = (errors) => {
    for (const nodes of fieldNodes.values()) for (const node of nodes) node.classList.remove('invalid')
    errorBox.textContent = ''
    if (!errors || errors.length === 0) {
      errorBox.hidden = true
      return
    }
    errorBox.hidden = false
    for (const err of errors) {
      const prefix = err.field && err.field !== '_' ? `${err.field}: ` : ''
      errorBox.append(h('div', { text: `${prefix}${err.message}` }))
      for (const node of fieldNodes.get(err.field) ?? []) node.classList.add('invalid')
    }
  }
  const field = (label, control, hint) => {
    const wrapper = h('div', { class: 'pl-field' }, h('label', { class: 'pl-field-label', text: label }), control)
    if (hint) wrapper.append(h('div', { class: 'pl-hint pl-hint-inline', text: hint }))
    return wrapper
  }

  const modeHintText = (mode) =>
    mode === 'shell'
      ? 'Riga di comando eseguita dalla shell di sistema (pipe, variabili e glob consentiti); gli argomenti vengono aggiunti quotati.'
      : 'Eseguibile o comando avviato direttamente, senza shell; gli argomenti vanno nel campo Argomenti.'

  const saveBtn = h('button', { class: 'pl-btn pl-btn-primary', type: 'button', text: 'Salva' })

  // fields
  const nameInput = register(
    'name',
    h('input', {
      class: 'pl-input',
      type: 'text',
      value: draft.name,
      placeholder: 'es. Dev Server',
      oninput: (event) => {
        draft.name = event.target.value
      }
    })
  )

  const descInput = register(
    'description',
    h('textarea', {
      class: 'pl-textarea',
      rows: '2',
      placeholder: 'Descrizione facoltativa',
      value: draft.description,
      oninput: (event) => {
        draft.description = event.target.value
      }
    })
  )

  // group
  const groupNames = state.groups.map((g) => g.name)
  for (const config of state.configs) if (config.group && !groupNames.includes(config.group)) groupNames.push(config.group)
  const inGroups = draft.group && groupNames.includes(draft.group)
  const newGroupInput = h('input', {
    class: 'pl-input',
    type: 'text',
    placeholder: 'Nome del nuovo gruppo',
    value: inGroups ? '' : draft.group,
    oninput: (event) => {
      draft.group = event.target.value
    }
  })
  newGroupInput.hidden = inGroups || !draft.group
  const groupSelect = h('select', { class: 'pl-select' })
  groupSelect.append(h('option', { value: '', text: 'Nessun gruppo' }))
  for (const name of groupNames) groupSelect.append(h('option', { value: name, text: name }))
  groupSelect.append(h('option', { value: '__new__', text: 'Nuovo gruppo…' }))
  groupSelect.value = inGroups ? draft.group : draft.group ? '__new__' : ''
  groupSelect.addEventListener('change', () => {
    const value = groupSelect.value
    if (value === '__new__') {
      newGroupInput.hidden = false
      if (groupNames.includes(draft.group)) draft.group = ''
      newGroupInput.value = draft.group
      draft.group = newGroupInput.value
      newGroupInput.focus()
    } else {
      newGroupInput.hidden = true
      draft.group = value
    }
  })

  const commandInput = register(
    'command',
    h('input', {
      class: 'pl-input',
      type: 'text',
      value: draft.command,
      placeholder: 'es. node oppure npm run dev',
      spellcheck: 'false',
      oninput: (event) => {
        draft.command = event.target.value
      }
    })
  )
  const commandHint = h('div', { class: 'pl-hint pl-hint-inline', text: modeHintText(draft.mode) })

  const argsInput = register(
    'args',
    h('textarea', {
      class: 'pl-textarea',
      rows: '2',
      placeholder: 'Un argomento per riga (facoltativo)',
      value: draft.argsText,
      spellcheck: 'false',
      oninput: (event) => {
        draft.argsText = event.target.value
      }
    })
  )

  const cwdInput = register(
    'cwd',
    h('input', {
      class: 'pl-input',
      type: 'text',
      value: draft.cwd,
      placeholder: '~ o /percorso/assoluto (vuoto = home)',
      spellcheck: 'false',
      oninput: (event) => {
        draft.cwd = event.target.value
      }
    })
  )

  const modeSelect = h('select', { class: 'pl-select' })
  modeSelect.append(h('option', { value: 'direct', text: 'direct — eseguibile + argomenti (senza shell)' }))
  modeSelect.append(h('option', { value: 'shell', text: 'shell — riga di comando tramite shell' }))
  modeSelect.value = draft.mode
  modeSelect.addEventListener('change', () => {
    draft.mode = modeSelect.value
    commandHint.textContent = modeHintText(draft.mode)
  })
  register('mode', modeSelect)

  // env
  const envList = h('div', { class: 'pl-env-list' })
  const renderEnvRows = () => {
    envList.textContent = ''
    if (draft.env.length === 0) {
      envList.append(h('div', { class: 'pl-hint', text: 'Nessuna variabile.' }))
    }
    draft.env.forEach((entry, index) => {
      const nameEl = h('input', {
        class: 'pl-input',
        type: 'text',
        placeholder: 'NOME',
        value: entry.name,
        spellcheck: 'false',
        autocomplete: 'off',
        oninput: (event) => {
          entry.name = event.target.value
        }
      })
      const valueEl = h('input', {
        class: 'pl-input',
        type: entry.secret ? 'password' : 'text',
        placeholder: entry.secret ? (entry.hasValue ? '•••••• (invariato)' : 'Valore segreto') : 'Valore',
        value: entry.value,
        spellcheck: 'false',
        autocomplete: 'off',
        oninput: (event) => {
          entry.value = event.target.value
        }
      })
      const secretBtn = h('button', {
        class: `pl-icon-btn${entry.secret ? ' active' : ''}`,
        type: 'button',
        title: 'Variabile segreta (salvata cifrata)',
        'aria-label': 'Variabile segreta',
        'aria-pressed': entry.secret ? 'true' : 'false',
        onclick: () => {
          entry.secret = !entry.secret
          if (!entry.secret) {
            entry.value = ''
            entry.hasValue = false
          }
          renderEnvRows()
        }
      })
      secretBtn.innerHTML = ICONS.lock
      const removeBtn = h('button', {
        class: 'pl-icon-btn',
        type: 'button',
        title: 'Rimuovi variabile',
        'aria-label': 'Rimuovi variabile',
        onclick: () => {
          draft.env.splice(index, 1)
          renderEnvRows()
        }
      })
      removeBtn.innerHTML = ICONS.close
      envList.append(h('div', { class: 'pl-env-row' }, nameEl, valueEl, secretBtn, removeBtn))
    })
  }
  renderEnvRows()
  const envBlock = h(
    'div',
    { class: 'pl-field' },
    h('div', { class: 'pl-field-label', text: "Variabili d'ambiente" }),
    envList,
    h('button', {
      class: 'pl-btn',
      type: 'button',
      text: '+ Aggiungi variabile',
      onclick: () => {
        draft.env.push({ name: '', value: '', secret: false, hasValue: false })
        renderEnvRows()
      }
    }),
    h('div', {
      class: 'pl-hint pl-hint-inline',
      text: 'Le variabili segrete sono salvate cifrate e non vengono mostrate. Lascia vuoto per mantenere il valore esistente; rimuovi la riga per eliminarlo.'
    })
  )

  const allowMultipleInput = h('input', {
    type: 'checkbox',
    checked: draft.allowMultiple,
    onchange: (event) => {
      draft.allowMultiple = event.target.checked
    }
  })

  const autoModeSelect = h('select', { class: 'pl-select' })
  autoModeSelect.append(h('option', { value: 'never', text: 'Mai' }))
  autoModeSelect.append(h('option', { value: 'on-failure', text: 'Solo su errore' }))
  autoModeSelect.append(h('option', { value: 'always', text: 'Sempre (uscita inattesa)' }))
  autoModeSelect.value = draft.autoRestartMode
  const autoDelayInput = h('input', {
    class: 'pl-input',
    type: 'text',
    value: draft.autoRestartDelay,
    inputmode: 'numeric',
    oninput: (event) => {
      draft.autoRestartDelay = event.target.value
    }
  })
  const autoMaxInput = h('input', {
    class: 'pl-input',
    type: 'text',
    value: draft.autoRestartMax,
    inputmode: 'numeric',
    oninput: (event) => {
      draft.autoRestartMax = event.target.value
    }
  })
  const autoNumbers = h(
    'div',
    { class: 'pl-inline-row', hidden: draft.autoRestartMode === 'never' },
    field('Ritardo (ms)', autoDelayInput),
    field('Max riavvii', autoMaxInput)
  )
  autoModeSelect.addEventListener('change', () => {
    draft.autoRestartMode = autoModeSelect.value
    autoNumbers.hidden = draft.autoRestartMode === 'never'
  })
  register('autoRestart', autoModeSelect)

  const enabledInput = h('input', {
    type: 'checkbox',
    checked: draft.enabled,
    onchange: (event) => {
      draft.enabled = event.target.checked
    }
  })

  // actions
  const cancelBtn = h('button', { class: 'pl-btn', type: 'button', text: 'Annulla', onclick: () => closeEditor() })
  const buildInput = () => {
    const args = draft.argsText
      .split(/\r?\n/)
      .map((line) => line.replace(/\r$/, ''))
      .filter((line) => line.length > 0)
    const env = draft.env
      .filter((entry) => entry.name.trim().length > 0 || entry.value.length > 0 || entry.secret)
      .map((entry) => ({
        name: entry.name.trim(),
        secret: entry.secret,
        value: entry.secret ? (entry.value.length > 0 ? entry.value : null) : entry.value
      }))
    const input = {
      name: draft.name,
      description: draft.description,
      group: draft.group.trim(),
      command: draft.command,
      args,
      cwd: draft.cwd.trim(),
      env,
      mode: draft.mode,
      allowMultiple: draft.allowMultiple,
      autoRestart: {
        mode: draft.autoRestartMode,
        delayMs: toInt(draft.autoRestartDelay, 1000),
        maxRestarts: toInt(draft.autoRestartMax, 5)
      },
      enabled: draft.enabled
    }
    if (editing.id) input.id = editing.id
    return input
  }

  saveBtn.addEventListener('click', async () => {
    if (saveBtn.disabled) return
    saveBtn.disabled = true
    try {
      const res = await request('config.save', buildInput())
      if (!res || !res.ok) {
        showErrors(res?.errors ?? [{ field: '_', message: 'Salvataggio fallito' }])
        return
      }
      showErrors([])
      state.selectedConfigId = res.config.id
      state.editing = null
      state.editorBuiltFor = null
      clearMessage()
      await refreshSnapshot()
      renderEditorOrLauncher()
      saveUi()
    } catch (error) {
      showErrors([{ field: '_', message: describeError(error) }])
    } finally {
      saveBtn.disabled = false
    }
  })

  const actions = h('div', { class: 'pl-editor-actions' }, saveBtn, cancelBtn, h('span', { class: 'pl-spacer' }))

  if (editing.mode === 'edit' && editing.id) {
    const duplicateBtn = h('button', { class: 'pl-btn', type: 'button', text: 'Duplica' })
    const deleteBtn = h('button', { class: 'pl-btn pl-btn-danger', type: 'button', text: 'Elimina' })
    duplicateBtn.addEventListener('click', async () => {
      duplicateBtn.disabled = true
      try {
        const res = await request('config.duplicate', { id: editing.id })
        if (!res || !res.ok) {
          showErrors(res?.errors ?? [{ field: '_', message: 'Duplicazione fallita' }])
          return
        }
        showErrors([])
        state.selectedConfigId = res.config.id
        state.editing = { mode: 'edit', id: res.config.id, draft: draftFromConfig(res.config) }
        state.editorBuiltFor = null
        await refreshSnapshot()
        renderEditorOrLauncher()
        saveUi()
      } catch (error) {
        showErrors([{ field: '_', message: describeError(error) }])
      } finally {
        duplicateBtn.disabled = false
      }
    })
    deleteBtn.addEventListener('click', async () => {
      const confirmed = await confirmDialog({
        title: 'Eliminare la configurazione',
        text: `Eliminare "${draft.name || 'configurazione'}"? L'operazione non può essere annullata.`,
        confirmLabel: 'Elimina'
      })
      if (!confirmed) return
      deleteBtn.disabled = true
      try {
        const res = await request('config.delete', { id: editing.id })
        if (!res || !res.ok) {
          showErrors([{ field: '_', message: res?.error?.message ?? 'Eliminazione fallita' }])
          return
        }
        showErrors([])
        state.editing = null
        state.editorBuiltFor = null
        state.selectedConfigId = null
        await refreshSnapshot()
        renderEditorOrLauncher()
        saveUi()
      } catch (error) {
        showErrors([{ field: '_', message: describeError(error) }])
      } finally {
        deleteBtn.disabled = false
      }
    })
    actions.append(duplicateBtn, deleteBtn)
  }

  const header = h(
    'div',
    { class: 'pl-editor-head' },
    h('span', { class: 'pl-editor-title', text: editing.mode === 'new' ? 'Nuova configurazione' : 'Modifica configurazione' })
  )

  container.append(
    header,
    errorBox,
    field('Nome', nameInput),
    field('Descrizione', descInput),
    field('Gruppo', h('div', { class: 'pl-field' }, groupSelect, newGroupInput)),
    field('Comando', commandInput),
    commandHint,
    field('Argomenti', argsInput, 'Un argomento per riga. Le righe vuote vengono ignorate.'),
    field('Working directory', cwdInput, "Percorso assoluto o ~/…; vuoto = home dell'utente."),
    field('Execution mode', modeSelect),
    envBlock,
    h('label', { class: 'pl-check-row' }, allowMultipleInput, 'Consenti esecuzione multipla (istanze parallele)'),
    field('Auto restart', autoModeSelect),
    autoNumbers,
    h('label', { class: 'pl-check-row' }, enabledInput, 'Abilitata (disponibile nel launcher)'),
    actions
  )

  // expose for tests / error updates handled in closure
  container._showErrors = showErrors
}

// ---------- layout & resize ----------

function applySplitterHeight(height, persist = false) {
  const appHeight = els.app.getBoundingClientRect().height || 600
  const maxHeight = Math.max(80, appHeight - 110)
  state.ui.splitHeight = Math.round(Math.min(maxHeight, Math.max(60, height)))
  if (!isConsoleCollapsed()) els.consolePanel.style.height = `${state.ui.splitHeight}px`
  if (persist) saveUi()
}

function wireSplitter() {
  els.splitter.addEventListener('pointerdown', (event) => {
    if (isConsoleCollapsed()) return
    event.preventDefault()
    try {
      els.splitter.setPointerCapture(event.pointerId)
    } catch {
      // capture unavailable
    }
    const startY = event.clientY
    const startHeight = state.ui.splitHeight
    const onMove = (moveEvent) => {
      applySplitterHeight(startHeight - (moveEvent.clientY - startY))
    }
    const onUp = () => {
      els.splitter.removeEventListener('pointermove', onMove)
      els.splitter.removeEventListener('pointerup', onUp)
      els.splitter.removeEventListener('pointercancel', onUp)
      saveUi()
    }
    els.splitter.addEventListener('pointermove', onMove)
    els.splitter.addEventListener('pointerup', onUp)
    els.splitter.addEventListener('pointercancel', onUp)
  })
  els.splitter.addEventListener('keydown', (event) => {
    if (isConsoleCollapsed()) return
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      applySplitterHeight(state.ui.splitHeight + 20, true)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      applySplitterHeight(state.ui.splitHeight - 20, true)
    }
  })
}

function wireEvents() {
  els.configSelect.addEventListener('change', () => {
    const value = els.configSelect.value
    if (!value) return
    state.selectedConfigId = value
    saveUi()
    const hasConsole = state.consoles.some((m) => m.configId === value)
    if (hasConsole) {
      const target = chooseDefaultConsoleFor(value)
      if (target) {
        selectConsole(target)
        return
      }
    }
    renderLauncher()
  })
  els.btnNew.addEventListener('click', () => {
    if (!state.busy) openEditorForNew()
  })
  els.btnEdit.addEventListener('click', () => {
    if (!state.busy) openEditorForSelected()
  })
  els.btnStart.addEventListener('click', () => {
    void startSelected()
  })
  els.btnStop.addEventListener('click', () => {
    void stopSelected()
  })
  els.btnRestart.addEventListener('click', () => {
    void restartSelected()
  })

  els.btnAuto.addEventListener('click', () => {
    state.ui.autoscroll = !state.ui.autoscroll
    state.followPaused = false
    els.btnBottom.hidden = true
    saveUi()
    renderTools()
    if (state.ui.autoscroll) scrollToBottom()
  })
  els.btnCopy.addEventListener('click', () => {
    void copySelectedConsole()
  })
  els.btnClear.addEventListener('click', () => {
    void clearSelectedConsole()
  })
  els.btnCollapse.addEventListener('click', () => {
    if (state.consoles.length === 0) return
    state.ui.collapsed = !state.ui.collapsed
    saveUi()
    renderConsoleFrame()
    renderTools()
  })
  els.btnBottom.addEventListener('click', () => {
    state.followPaused = false
    els.btnBottom.hidden = true
    scrollToBottom()
  })
  els.consoleLines.addEventListener('scroll', () => {
    if (!state.ui.autoscroll) {
      els.btnBottom.hidden = true
      return
    }
    const nearBottom =
      els.consoleLines.scrollHeight - els.consoleLines.scrollTop - els.consoleLines.clientHeight < 24
    if (nearBottom) {
      state.followPaused = false
      els.btnBottom.hidden = true
    } else {
      state.followPaused = true
      els.btnBottom.hidden = false
    }
  })
  wireSplitter()
}

// ---------- boot ----------

function tick() {
  renderStatus()
}

async function boot() {
  wireEvents()
  renderAll()
  if (!frame) {
    showMessage('API del frame Orca non disponibile.')
    return
  }
  await loadUiPrefs()
  try {
    const snapshot = await request('launcher.snapshot')
    applySnapshot(snapshot)
    clearMessage()
  } catch (error) {
    showMessage(`Impossibile caricare lo stato: ${describeError(error)}`)
  }
  try {
    frame.plugin.on('launcher.changed', (payload) => {
      onChanged(payload)
    })
  } catch (error) {
    showMessage(`Bridge eventi non disponibile: ${describeError(error)}`)
  }
  setInterval(tick, 1000)
}

void boot()
