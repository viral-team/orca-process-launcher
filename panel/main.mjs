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
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  sparkles:
    '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M7.4 1.6l1.45 3.75L12.6 6.8 8.85 8.25 7.4 12 5.95 8.25 2.2 6.8l3.75-1.45L7.4 1.6z"/><path d="M12.4 10.1l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8z" opacity=".7"/></svg>',
  back: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>',
  chevron:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>'
}

const DEFAULT_SETTINGS = {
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

const frame = window.orca

const $ = (id) => document.getElementById(id)
const els = {
  app: $('app'),
  main: $('main'),
  launcherView: $('launcher-view'),
  editorView: $('editor-view'),
  toolView: $('tool-view'),
  configSelect: $('config-select'),
  workspaceLine: $('workspace-line'),
  btnNew: $('btn-new'),
  btnAi: $('btn-ai'),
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
  pickerLayer: $('picker-layer'),
  pickerBackdrop: $('picker-backdrop'),
  pickerClose: $('picker-close'),
  pickerList: $('picker-list'),
  toast: $('toast')
}

const state = {
  configs: [],
  groups: [],
  consoles: [],
  activeWorkspace: null,
  focusedWorkspace: null,
  scopePinned: false,
  projects: [],
  settings: { ...DEFAULT_SETTINGS },
  pickerOpen: false,
  pickerBusy: false,
  pickerActionPath: null,
  pickerActionConfigId: null,
  expandedProjects: new Set(),
  selectedConfigId: null,
  selectedConsoleId: null,
  editing: null,
  editorBuiltFor: null,
  tool: null,
  toolBuiltFor: null,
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
      if (Array.isArray(raw.expandedProjects)) {
        state.expandedProjects = new Set(raw.expandedProjects.filter((value) => typeof value === 'string'))
      }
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
        selectedConsoleId: state.selectedConsoleId,
        expandedProjects: [...state.expandedProjects]
      })
    ).catch(() => {})
  } catch {
    // ignore storage failures for panel preferences
  }
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return
  const previousScope = state.activeWorkspace ? state.activeWorkspace.path : null
  state.configs = Array.isArray(snap.configs) ? snap.configs : []
  state.groups = Array.isArray(snap.groups) ? snap.groups : []
  state.consoles = Array.isArray(snap.consoles) ? snap.consoles : []
  state.activeWorkspace = snap.activeWorkspace && typeof snap.activeWorkspace === 'object' ? snap.activeWorkspace : null
  state.focusedWorkspace =
    snap.focusedWorkspace && typeof snap.focusedWorkspace === 'object' ? snap.focusedWorkspace : null
  state.scopePinned = snap.scopePinned === true
  state.projects = Array.isArray(snap.projects) ? snap.projects : []
  if (snap.settings && typeof snap.settings === 'object') {
    state.settings = { ...DEFAULT_SETTINGS, ...snap.settings }
  }
  if (!state.autoscrollPrefSet) state.ui.autoscroll = Boolean(state.settings.autoScroll)
  const nextScope = state.activeWorkspace ? state.activeWorkspace.path : null
  if (previousScope !== null && previousScope !== nextScope) {
    state.editing = null
    state.editorBuiltFor = null
    state.tool = null
    state.toolBuiltFor = null
    state.selectedConfigId = null
    state.selectedConsoleId = null
    const activeMeta = state.consoles.find((m) => m.active)
    if (activeMeta) {
      state.selectedConfigId = activeMeta.configId
      state.selectedConsoleId = activeMeta.consoleId
      state.ui.collapsed = false
    }
  }
  ensureSelection()
  renderSelect()
  renderAll()
  void syncSelectedConsole()
  if (snap.openPicker === true) void openProjectPicker({ refresh: false })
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
  if (Array.isArray(payload.projects)) {
    state.projects = payload.projects
    if (state.pickerOpen) renderPicker()
  }
  ensureSelection()
  renderTabs()
  renderConsoleFrame()
  renderTools()
  renderStatus()
  renderLauncher()
  if (payload.configsChanged === true) {
    void refreshSnapshot()
    if (payload.openPicker === true) void openProjectPicker({ refresh: false })
    return
  }
  if (payload.openPicker === true) void openProjectPicker({ refresh: true })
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
    const activeRuns = state.consoles.filter((m) => m.configId === config.id && m.active)
    const hasActive = activeRuns.length > 0
    const optionText = config.enabled ? config.name : `${config.name} (disabilitata)`
    select.append(h('option', { value: config.id, text: optionText }))
  }
  const groupNames = new Set(state.groups.map((g) => g.name))
  for (const config of state.configs) if (config.group) groupNames.add(config.group)
  for (const name of [...groupNames].sort((a, b) => a.localeCompare(b, 'it'))) {
    const members = state.configs.filter((c) => c.group === name).sort(byName)
    if (members.length === 0) continue
    const optgroup = h('optgroup', { label: name })
    for (const config of members) {
      const optionText = config.enabled ? config.name : `${config.name} (disabilitata)`
      optgroup.append(h('option', { value: config.id, text: optionText }))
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
  els.btnAi.innerHTML = ICONS.sparkles
  els.btnAi.disabled = state.busy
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

  const ws = state.activeWorkspace
  els.workspaceLine.hidden = !ws
  if (ws) {
    els.workspaceLine.textContent = `Workspace: ${ws.name}${state.scopePinned ? ' · fisso' : ''}`
    els.workspaceLine.title = `${ws.path} — clic per cambiare progetto`
    els.workspaceLine.setAttribute('aria-label', `Progetto ${ws.name}: apri selettore progetti`)
  } else {
    els.workspaceLine.textContent = ''
  }

  if (!config) {
    els.configDesc.textContent = ws
      ? `Nessuna configurazione per "${ws.name}". Crea con +, usa AI o aggiungi .vscode/launch.json.`
      : 'Crea una configurazione con + per iniziare.'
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
  renderPicker()
  renderMessage()
}

function renderMessage() {
  els.message.textContent = state.message
  els.message.hidden = state.message.length === 0
}

// ---------- project picker ----------

let pickerOpening = false

function renderPicker() {
  const layer = els.pickerLayer
  if (!layer) return
  layer.hidden = !state.pickerOpen
  if (!state.pickerOpen) return
  const list = els.pickerList
  list.textContent = ''
  const activePath = state.activeWorkspace ? state.activeWorkspace.path : null
  const focused = state.focusedWorkspace

  const followCurrent = !state.scopePinned
  const followRow = h(
    'button',
    {
      class: `pl-picker-row${followCurrent ? ' is-current' : ''}`,
      type: 'button',
      disabled: state.pickerBusy,
      title: focused ? `Segui il workspace attivo di Orca (${focused.path})` : 'Nessun workspace locale attivo in Orca',
      onclick: () => {
        void selectProject(null)
      }
    },
    h('span', { class: 'pl-picker-dot' }),
    h(
      'span',
      { class: 'pl-picker-main' },
      h('span', { class: 'pl-picker-name', text: 'Segui workspace attivo' }),
      h('span', {
        class: 'pl-picker-sub',
        text: focused ? focused.name : "Nessun workspace locale attivo in Orca"
      })
    ),
    h(
      'span',
      { class: 'pl-picker-badges' },
      followCurrent ? h('span', { class: 'pl-picker-badge', text: 'seguito' }) : null
    )
  )
  list.append(followRow)
  list.append(h('div', { class: 'pl-picker-section', text: 'Progetti con launcher' }))

  const projects = state.projects.slice()
  if (projects.length === 0) {
    list.append(h('div', { class: 'pl-picker-empty', text: 'Nessun progetto con configurazioni o processi.' }))
  }
  for (const project of projects) {
    const running = project.runningCount > 0
    const names = Array.isArray(project.runningNames) ? project.runningNames : []
    const configs = Array.isArray(project.configs) ? project.configs : []
    const isCurrent = project.path === activePath
    const actionBusy = state.pickerActionPath === project.path
    const actionLabel = running ? `Ferma i processi di ${project.name}` : `Avvia ${project.name}`
    const expanded = state.expandedProjects.has(project.path)
    const actionBtn = h('button', {
      class: `pl-picker-action${running ? ' is-stop' : ''}`,
      type: 'button',
      disabled: state.pickerBusy || actionBusy,
      title: actionLabel,
      'aria-label': actionLabel,
      onclick: (event) => {
        event.stopPropagation()
        void toggleProject(project)
      }
    })
    actionBtn.innerHTML = running ? ICONS.stop : ICONS.play
    let expandBtn = h('span', { class: 'pl-picker-expand-spacer' })
    if (configs.length > 0) {
      expandBtn = h('button', {
        class: `pl-picker-expand${expanded ? ' is-open' : ''}`,
        type: 'button',
        disabled: state.pickerBusy,
        'aria-expanded': expanded ? 'true' : 'false',
        'aria-label': `${expanded ? 'Nascondi' : 'Mostra'} le configurazioni di ${project.name}`,
        title: `${expanded ? 'Nascondi' : 'Mostra'} configurazioni (${configs.length})`,
        onclick: (event) => {
          event.stopPropagation()
          toggleExpandedProject(project.path)
        }
      })
      expandBtn.innerHTML = ICONS.chevron
    }
    list.append(
      h(
        'div',
        { class: `pl-picker-row${isCurrent ? ' is-current' : ''}` },
        expandBtn,
        h(
          'button',
          {
            class: 'pl-picker-select',
            type: 'button',
            disabled: state.pickerBusy,
            title: `${project.name}\n${project.path}${names.length > 0 ? `\nIn esecuzione: ${names.join(', ')}` : ''}`,
            onclick: () => {
              void selectProject(project.path)
            }
          },
          h('span', { class: `pl-picker-dot${running ? ' is-running' : ''}` }),
          h(
            'span',
            { class: 'pl-picker-main' },
            h('span', { class: 'pl-picker-name', text: project.name }),
            h('span', { class: 'pl-picker-sub', text: project.path })
          ),
          h(
            'span',
            { class: 'pl-picker-badges' },
            h('span', { class: 'pl-picker-badge', text: `${project.configCount} cfg` }),
            project.pinned ? h('span', { class: 'pl-picker-badge', text: 'fisso' }) : null
          )
        ),
        actionBtn
      )
    )
    if (expanded && configs.length > 0) {
      const subList = h('div', { class: 'pl-picker-subs' })
      for (const config of configs) {
        const configBusy = state.pickerActionConfigId === config.id
        const playable = config.enabled || config.running
        const subLabel = config.running ? `Ferma ${config.name}` : `Avvia ${config.name}`
        const subBtn = h('button', {
          class: `pl-picker-sub-action${config.running ? ' is-stop' : ''}`,
          type: 'button',
          disabled: state.pickerBusy || configBusy || !playable,
          title: playable ? subLabel : `${config.name} è disabilitata`,
          'aria-label': subLabel,
          onclick: (event) => {
            event.stopPropagation()
            void toggleProjectConfig(project, config)
          }
        })
        subBtn.innerHTML = config.running ? ICONS.stop : ICONS.play
        subList.append(
          h(
            'div',
            { class: 'pl-picker-sub-row' },
            h('span', { class: `pl-picker-dot${config.running ? ' is-running' : ''}` }),
            h('span', {
              class: `pl-picker-sub-name${config.enabled || config.running ? '' : ' is-disabled'}`,
              text: config.enabled || config.running ? config.name : `${config.name} (disabilitata)`
            }),
            subBtn
          )
        )
      }
      list.append(subList)
    }
  }
}

function toggleExpandedProject(path) {
  if (state.expandedProjects.has(path)) state.expandedProjects.delete(path)
  else state.expandedProjects.add(path)
  saveUi()
  renderPicker()
}

async function openProjectPicker({ refresh = true } = {}) {
  if (state.pickerOpen || pickerOpening) return
  pickerOpening = true
  try {
    if (refresh) await refreshSnapshot()
    if (state.pickerOpen) return
    state.pickerOpen = true
    state.pickerBusy = false
    renderPicker()
    try {
      await request('launcher.pickerAck')
    } catch {
      // acknowledgement is best effort
    }
    const firstRow = els.pickerList.querySelector('button')
    if (firstRow) firstRow.focus()
  } finally {
    pickerOpening = false
  }
}

function closeProjectPicker() {
  if (!state.pickerOpen || state.pickerBusy) return
  state.pickerOpen = false
  renderPicker()
}

async function selectProject(path) {
  if (state.pickerBusy) return
  state.pickerBusy = true
  renderPicker()
  try {
    const result = await request('launcher.selectProject', { path })
    if (!result || result.ok !== true) {
      showMessage((result && result.error && result.error.message) || 'Selezione progetto fallita')
      state.pickerBusy = false
      renderPicker()
      return
    }
    state.pickerOpen = false
    state.pickerBusy = false
    clearMessage()
    renderPicker()
    await refreshSnapshot()
  } catch (error) {
    showMessage(`Selezione progetto fallita: ${describeError(error)}`)
    state.pickerBusy = false
    renderPicker()
  }
}

/** Contextual Play/Stop of a project from the picker: starts every enabled config of the
 *  project, stops every process the launcher runs for that project. The next state comes from
 *  the worker snapshot. */
async function toggleProject(project) {
  if (state.pickerBusy || state.pickerActionPath) return
  const running = project.runningCount > 0
  if (running && state.settings.confirmStop) {
    const confirmed = await confirmDialog({
      title: 'Fermare i processi',
      text: `Fermare tutti i processi del progetto "${project.name}"?`,
      confirmLabel: 'Ferma'
    })
    if (!confirmed) return
  }
  state.pickerActionPath = project.path
  renderPicker()
  try {
    const res = running
      ? await request('launcher.stopProject', { path: project.path })
      : await request('launcher.startProject', { path: project.path })
    if (!res || res.ok !== true) {
      showToast((res && res.error && res.error.message) || (running ? 'Arresto fallito' : 'Avvio fallito'))
    } else if (res.failures && res.failures.length > 0) {
      showToast(`Non avviati: ${res.failures.map((failure) => failure.name).join(', ')}`)
    }
  } catch (error) {
    showToast(`${running ? 'Arresto' : 'Avvio'} fallito: ${describeError(error)}`)
  } finally {
    state.pickerActionPath = null
    await refreshSnapshot().catch(() => {})
    renderPicker()
  }
}

/** Play/Stop of one configuration inside an expanded project row. */
async function toggleProjectConfig(project, config) {
  if (state.pickerBusy || state.pickerActionConfigId) return
  if (config.running && state.settings.confirmStop) {
    const confirmed = await confirmDialog({
      title: 'Fermare il processo',
      text: `Fermare "${config.name}" del progetto "${project.name}"?`,
      confirmLabel: 'Ferma'
    })
    if (!confirmed) return
  }
  state.pickerActionConfigId = config.id
  renderPicker()
  try {
    const res = config.running
      ? await request('launcher.stop', { configId: config.id })
      : await request('launcher.start', { configId: config.id })
    if (!res || res.ok !== true) {
      showToast((res && res.error && res.error.message) || (config.running ? 'Arresto fallito' : 'Avvio fallito'))
    }
  } catch (error) {
    showToast(`${config.running ? 'Arresto' : 'Avvio'} fallito: ${describeError(error)}`)
  } finally {
    state.pickerActionConfigId = null
    await refreshSnapshot().catch(() => {})
    renderPicker()
  }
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
  // Find matching config and select it
  const consoleMeta = state.consoles.find((m) => m.consoleId === consoleId)
  if (consoleMeta?.configId) {
    state.selectedConfigId = consoleMeta.configId
    // Also ensure the config exists in configs list
    if (!state.configs.some((c) => c.id === consoleMeta.configId)) {
      // Config might be from .vscode, mark as selected anyway
      state.selectedConfigId = consoleMeta.configId
    }
  }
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
    envFilesText: '',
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
    envFilesText: (config.envFiles ?? []).join('\n'),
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
  state.tool = null
  state.toolBuiltFor = null
  state.editing = { mode: 'new', id: null, draft: newDraft() }
  state.editorBuiltFor = null
  clearMessage()
  renderLauncher()
  renderEditorOrLauncher()
}

function draftFromVscodeConfig(config) {
  return {
    name: config.name,
    description: config.description ?? '',
    group: config.group ?? '',
    command: config.command ?? '',
    argsText: (config.args ?? []).join(' '),
    cwd: config.cwd ?? '',
    envFilesText: (config.envFiles ?? []).join('\n'),
    mode: config.mode === 'shell' ? 'shell' : 'direct',
    source: config.source ?? null,
    sourceEnvNames: config.sourceEnvNames ?? [],
    env: (config.overrideEnv ?? []).map((entry) => ({
      name: entry.name,
      secret: entry.secret === true,
      value: entry.secret === true ? '' : (entry.value ?? ''),
      hasValue: entry.hasValue === true
    }))
  }
}

function openEditorForSelected() {
  const config = selectedConfig()
  if (!config) return
  state.tool = null
  state.toolBuiltFor = null
  state.editing =
    config.origin === 'vscode'
      ? { mode: 'overrides', id: config.id, draft: draftFromVscodeConfig(config) }
      : { mode: 'edit', id: config.id, draft: draftFromConfig(config) }
  state.editorBuiltFor = null
  clearMessage()
  renderLauncher()
  renderEditorOrLauncher()
}

function createEnvListEditor(draft) {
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
  const addButton = h('button', {
    class: 'pl-btn',
    type: 'button',
    text: '+ Aggiungi variabile',
    onclick: () => {
      draft.env.push({ name: '', value: '', secret: false, hasValue: false })
      renderEnvRows()
    }
  })
  return { envList, addButton }
}

function envPayloadFromDraft(draft) {
  return draft.env
    .filter((entry) => entry.name.trim().length > 0 || entry.value.length > 0 || entry.secret)
    .map((entry) => ({
      name: entry.name.trim(),
      secret: entry.secret,
      value: entry.secret ? (entry.value.length > 0 ? entry.value : null) : entry.value
    }))
}

function buildOverridesEditor(container, editing, draft) {
  const errorBox = h('div', { class: 'pl-msg', hidden: true })
  const showErrors = (errors) => {
    errorBox.textContent = ''
    if (!errors || errors.length === 0) {
      errorBox.hidden = true
      return
    }
    errorBox.hidden = false
    for (const err of errors) {
      const prefix = err.field && err.field !== '_' ? `${err.field}: ` : ''
      errorBox.append(h('div', { text: `${prefix}${err.message}` }))
    }
  }
  const readOnlyRow = (label, value) =>
    h(
      'div',
      { class: 'pl-readonly-row' },
      h('span', { class: 'pl-readonly-key', text: label }),
      h('span', { class: 'pl-readonly-val', text: value && value.length > 0 ? value : '—' })
    )
  const commandLine = `${draft.command}${draft.argsText ? ` ${draft.argsText}` : ''}`
  const envFileList = draft.envFilesText ? draft.envFilesText.split(/\r?\n/).filter(Boolean).join(', ') : ''
  const sourceLabel = draft.source
    ? `.vscode/${draft.source.file} · ${draft.source.name}`
    : '.vscode/launch.json'
  const summary = h(
    'div',
    { class: 'pl-readonly' },
    readOnlyRow('Sorgente', sourceLabel),
    readOnlyRow('Comando', commandLine),
    readOnlyRow('Directory', draft.cwd),
    readOnlyRow('File .env', envFileList),
    readOnlyRow('Dal JSON', draft.sourceEnvNames.join(', '))
  )
  summary.title = 'Definita in .vscode: modifica il file JSON per cambiare comando, argomenti, cwd o envFile.'

  const { envList, addButton } = createEnvListEditor(draft)
  const envBlock = h(
    'div',
    { class: 'pl-field' },
    h('div', { class: 'pl-field-label', text: "Override variabili d'ambiente" }),
    envList,
    addButton,
    h('div', {
      class: 'pl-hint pl-hint-inline',
      text: 'Opzionale: queste variabili hanno precedenza su quelle di launch.json e dei file .env al prossimo avvio. Le variabili segrete sono salvate cifrate.'
    })
  )

  const saveBtn = h('button', { class: 'pl-btn pl-btn-primary', type: 'button', text: 'Salva' })
  const cancelBtn = h('button', { class: 'pl-btn', type: 'button', text: 'Annulla', onclick: () => closeEditor() })
  saveBtn.addEventListener('click', async () => {
    if (saveBtn.disabled) return
    saveBtn.disabled = true
    try {
      const res = await request('config.overrides', { id: editing.id, env: envPayloadFromDraft(draft) })
      if (!res || !res.ok) {
        showErrors(res?.errors ?? [{ field: '_', message: 'Salvataggio fallito' }])
        return
      }
      showErrors([])
      state.selectedConfigId = res.config?.id ?? editing.id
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

  const header = h(
    'div',
    { class: 'pl-editor-head' },
    h('span', { class: 'pl-editor-title', text: 'Configurazione VS Code' })
  )
  container.append(
    header,
    errorBox,
    summary,
    envBlock,
    h('div', { class: 'pl-editor-actions' }, saveBtn, cancelBtn, h('span', { class: 'pl-spacer' }))
  )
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
    els.toolView.hidden = true
    els.toolView.textContent = ''
    els.editorView.hidden = false
    if (state.editorBuiltFor !== state.editing) {
      buildEditor()
      state.editorBuiltFor = state.editing
    }
  } else if (state.tool) {
    els.launcherView.hidden = true
    els.editorView.hidden = true
    els.editorView.textContent = ''
    els.toolView.hidden = false
    if (state.toolBuiltFor !== state.tool) {
      renderToolView()
      state.toolBuiltFor = state.tool
    }
  } else {
    els.editorView.hidden = true
    els.editorView.textContent = ''
    els.toolView.hidden = true
    els.toolView.textContent = ''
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
  if (editing.mode === 'overrides') {
    buildOverridesEditor(container, editing, draft)
    return
  }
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

  const envFilesInput = register(
    'envFiles',
    h('textarea', {
      class: 'pl-textarea',
      rows: '2',
      placeholder: 'es. backend/.env (relativo alla working directory) oppure /percorso/.env',
      value: draft.envFilesText,
      spellcheck: 'false',
      oninput: (event) => {
        draft.envFilesText = event.target.value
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
  const { envList, addButton: addEnvButton } = createEnvListEditor(draft)
  register('env', envList)
  const envBlock = h(
    'div',
    { class: 'pl-field' },
    h('div', { class: 'pl-field-label', text: "Variabili d'ambiente" }),
    envList,
    addEnvButton,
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
    const env = envPayloadFromDraft(draft)
    const envFiles = draft.envFilesText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const input = {
      name: draft.name,
      description: draft.description,
      group: draft.group.trim(),
      command: draft.command,
      args,
      cwd: draft.cwd.trim(),
      env,
      envFiles,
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
    field('Gruppo', h('div', { class: 'pl-group-control' }, groupSelect, newGroupInput)),
    field('Comando', commandInput),
    commandHint,
    field('Argomenti', argsInput, 'Un argomento per riga. Le righe vuote vengono ignorate.'),
    field('Working directory', cwdInput, "Percorso assoluto o ~/…; vuoto = home dell'utente."),
    field('File .env', envFilesInput, 'Un file per riga. Vengono letti a ogni avvio (le modifiche valgono dal prossimo avvio); le variabili esplicite qui sotto hanno precedenza.'),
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

// ---------- tool views: AI suggestions ----------

function formatBytes(count) {
  if (typeof count !== 'number' || !Number.isFinite(count)) return ''
  if (count < 1024) return `${count} B`
  return `${(count / 1024).toFixed(1)} KiB`
}

function closeTool() {
  state.tool = null
  state.toolBuiltFor = null
  renderEditorOrLauncher()
}

function renderToolRefresh(tool) {
  if (state.tool !== tool) return
  renderToolView()
  state.toolBuiltFor = tool
}

function renderToolView() {
  const container = els.toolView
  container.textContent = ''
  if (!state.tool) return
  renderAiView(container, state.tool)
}

function toolHeader(container, title) {
  const back = h('button', {
    class: 'pl-icon-btn',
    type: 'button',
    title: 'Torna al launcher',
    'aria-label': 'Torna al launcher',
    onclick: () => closeTool()
  })
  back.innerHTML = ICONS.back
  container.append(h('div', { class: 'pl-tool-head' }, back, h('span', { class: 'pl-editor-title', text: title })))
}

function toolNotice(container, tool) {
  if (tool.error) {
    container.append(h('div', { class: 'pl-msg', role: 'alert', text: tool.error }))
  }
  if (tool.info) {
    container.append(h('div', { class: 'pl-ok', role: 'status', text: tool.info }))
  }
}

async function fillWorkspaces(tool) {
  try {
    const res = await request('workspaces.list')
    if (state.tool !== tool) return
    if (res && res.ok) {
      tool.workspaces = Array.isArray(res.workspaces) ? res.workspaces : []
      tool.workspacesError = ''
    } else {
      tool.workspaces = []
      tool.workspacesError = res?.error ?? 'Impossibile leggere i workspace'
    }
  } catch (error) {
    if (state.tool !== tool) return
    tool.workspaces = []
    tool.workspacesError = describeError(error)
  }
  if (!tool.workspacePath) {
    const preferredPath = state.activeWorkspace ? state.activeWorkspace.path : null
    const preferred = preferredPath ? tool.workspaces.find((w) => w.path === preferredPath) : null
    const focused = preferred ?? tool.workspaces.find((w) => w.focused) ?? tool.workspaces[0]
    if (focused) tool.workspacePath = focused.path
  }
}

function workspaceControls(tool, { actionLabel, onAction, busy }) {
  const pathInput = h('input', {
    class: 'pl-input',
    type: 'text',
    placeholder: '/percorso/del/workspace',
    value: tool.workspacePath ?? '',
    spellcheck: 'false',
    oninput: (event) => {
      tool.workspacePath = event.target.value
    }
  })
  const select = h('select', { class: 'pl-select', title: 'Workspace locali di Orca' })
  if (tool.workspaces.length === 0) {
    select.append(h('option', { value: '', text: tool.workspacesError ? 'Workspace non disponibili' : 'Nessun workspace locale' }))
    select.disabled = true
  } else {
    select.append(h('option', { value: '', text: 'Scegli un workspace…' }))
    for (const ws of tool.workspaces) {
      select.append(h('option', { value: ws.path, text: `${ws.focused ? '★ ' : ''}${ws.name}` }))
    }
    const current = tool.workspaces.find((w) => w.path === tool.workspacePath)
    select.value = current ? current.path : ''
  }
  select.addEventListener('change', () => {
    if (!select.value) return
    tool.workspacePath = select.value
    pathInput.value = select.value
  })
  const actionBtn = h('button', {
    class: 'pl-btn',
    type: 'button',
    text: actionLabel,
    disabled: Boolean(busy),
    onclick: () => onAction()
  })
  const node = h(
    'div',
    { class: 'pl-field' },
    h('div', { class: 'pl-field-label', text: 'Workspace' }),
    select,
    h('div', { class: 'pl-ws-row' }, pathInput, actionBtn)
  )
  if (tool.workspacesError) {
    node.append(
      h('div', {
        class: 'pl-hint pl-hint-inline',
        text: `Elenco workspace non disponibile (${tool.workspacesError}); indica il percorso manualmente.`
      })
    )
  }
  return node
}

// ---- AI suggestions ----

function openAiTool() {
  const tool = {
    kind: 'ai',
    workspacePath: '',
    workspaces: [],
    workspacesError: '',
    status: null,
    statusError: '',
    context: null,
    contextLoading: false,
    generating: false,
    busy: false,
    keyBusy: false,
    keyInput: '',
    suggestions: [],
    selected: new Set(),
    error: '',
    info: ''
  }
  state.editing = null
  state.editorBuiltFor = null
  state.tool = tool
  state.toolBuiltFor = null
  clearMessage()
  renderLauncher()
  renderEditorOrLauncher()
  void (async () => {
    await fillWorkspaces(tool)
    if (state.tool !== tool) return
    renderToolRefresh(tool)
    await refreshAiStatus(tool)
    if (state.tool !== tool) return
    if (tool.workspacePath) void loadAiContext(tool, false)
  })()
}

async function refreshAiStatus(tool) {
  try {
    const res = await request('ai.status')
    if (state.tool !== tool) return
    tool.status = res
    tool.statusError = ''
  } catch (error) {
    if (state.tool !== tool) return
    tool.statusError = describeError(error)
  }
  renderToolRefresh(tool)
}

async function loadAiContext(tool, announce) {
  if (state.tool !== tool || tool.contextLoading || tool.generating || tool.busy) return
  const target = (tool.workspacePath ?? '').trim()
  if (!target) {
    tool.error = 'Seleziona un workspace o indica un percorso'
    tool.info = ''
    renderToolRefresh(tool)
    return
  }
  tool.contextLoading = true
  if (announce) {
    tool.error = ''
    tool.info = ''
    tool.suggestions = []
    tool.selected = new Set()
  }
  renderToolRefresh(tool)
  try {
    const res = await request('ai.context', { workspacePath: target })
    if (state.tool !== tool) return
    if (!res || !res.ok) {
      tool.context = null
      tool.error = res?.error ?? 'Analisi contesto fallita'
    } else {
      tool.context = res.context ?? null
      tool.error = ''
    }
  } catch (error) {
    if (state.tool !== tool) return
    tool.error = `Analisi contesto fallita: ${describeError(error)}`
  } finally {
    tool.contextLoading = false
    if (state.tool === tool) renderToolRefresh(tool)
  }
}

async function generateAiSuggestions(tool) {
  if (state.tool !== tool || tool.generating || tool.busy || tool.contextLoading) return
  const target = (tool.workspacePath ?? '').trim()
  if (!target) {
    tool.error = 'Seleziona un workspace o indica un percorso'
    tool.info = ''
    renderToolRefresh(tool)
    return
  }
  tool.generating = true
  tool.error = ''
  tool.info = ''
  tool.suggestions = []
  tool.selected = new Set()
  renderToolRefresh(tool)
  try {
    const res = await request('ai.suggest', { workspacePath: target })
    if (state.tool !== tool) return
    if (res && res.context) tool.context = res.context
    if (!res || !res.ok) {
      tool.error = res?.error ?? 'Generazione fallita'
    } else {
      tool.suggestions = Array.isArray(res.suggestions) ? res.suggestions : []
      tool.selected = new Set(tool.suggestions.filter((s) => s.valid).map((s) => s.key))
      tool.info =
        tool.suggestions.length === 0
          ? 'Nessun suggerimento proposto dal modello'
          : `Suggerimenti proposti: ${tool.suggestions.length}${res.model ? ` (${res.model})` : ''}`
    }
  } catch (error) {
    if (state.tool !== tool) return
    tool.error = `Generazione fallita: ${describeError(error)}`
  } finally {
    tool.generating = false
    if (state.tool === tool) renderToolRefresh(tool)
  }
}

async function saveAiKey(tool) {
  if (tool.keyBusy) return
  const value = (tool.keyInput ?? '').trim()
  if (value.length === 0) {
    tool.error = 'Inserisci la chiave API'
    renderToolRefresh(tool)
    return
  }
  tool.keyBusy = true
  tool.error = ''
  tool.info = ''
  renderToolRefresh(tool)
  try {
    const res = await request('ai.setKey', { value })
    if (state.tool !== tool) return
    if (!res || !res.ok) tool.error = res?.error ?? 'Salvataggio chiave fallito'
    else {
      tool.keyInput = ''
      tool.info = 'Chiave API salvata cifrata'
    }
  } catch (error) {
    if (state.tool !== tool) return
    tool.error = `Salvataggio chiave fallito: ${describeError(error)}`
  } finally {
    tool.keyBusy = false
    await refreshAiStatus(tool)
  }
}

async function clearAiKey(tool) {
  if (tool.keyBusy) return
  tool.keyBusy = true
  tool.error = ''
  tool.info = ''
  renderToolRefresh(tool)
  try {
    const res = await request('ai.clearKey')
    if (state.tool !== tool) return
    if (!res || !res.ok) tool.error = res?.error ?? 'Rimozione chiave fallita'
    else {
      tool.keyInput = ''
      tool.info = 'Chiave API rimossa'
    }
  } catch (error) {
    if (state.tool !== tool) return
    tool.error = `Rimozione chiave fallita: ${describeError(error)}`
  } finally {
    tool.keyBusy = false
    await refreshAiStatus(tool)
  }
}

async function addAiSelected(tool) {
  if (state.tool !== tool || tool.busy) return
  const chosen = tool.suggestions.filter((s) => s.valid && tool.selected.has(s.key))
  if (chosen.length === 0) return
  tool.busy = true
  tool.error = ''
  tool.info = ''
  renderToolRefresh(tool)
  let added = 0
  const addedKeys = new Set()
  const errors = []
  for (const suggestion of chosen) {
    try {
      const res = await request('config.save', suggestion.input)
      if (res && res.ok) {
        added += 1
        addedKeys.add(suggestion.key)
      } else {
        const detail = (res?.errors ?? [{ message: 'Salvataggio fallito' }]).map((e) => e.message).join('; ')
        errors.push(`${suggestion.input.name || 'configurazione'}: ${detail}`)
      }
    } catch (error) {
      errors.push(`${suggestion.input.name || 'configurazione'}: ${describeError(error)}`)
    }
  }
  if (state.tool !== tool) return
  tool.suggestions = tool.suggestions.filter((s) => !addedKeys.has(s.key))
  tool.selected = new Set([...tool.selected].filter((key) => !addedKeys.has(key)))
  tool.info = `Configurazioni aggiunte: ${added}`
  tool.error = errors.join('\n')
  tool.busy = false
  if (added > 0) {
    showToast('Configurazioni aggiunte')
    await refreshSnapshot()
  }
  if (state.tool === tool) renderToolRefresh(tool)
}

function renderAiView(container, tool) {
  toolHeader(container, 'Suggerisci con AI')

  // provider status + key
  const status = tool.status
  if (!status) {
    container.append(
      h('div', { class: 'pl-hint', text: tool.statusError ? `Stato AI non disponibile: ${tool.statusError}` : 'Caricamento configurazione AI…' })
    )
  } else {
    const keyLabel =
      status.keySource === 'secret'
        ? 'salvata cifrata'
        : status.keySource === 'env'
          ? `da variabile ${status.apiKeyEnv}`
          : status.needsKey
            ? 'assente'
            : 'non necessaria (endpoint locale)'
    const summary = h('div', { class: 'pl-ai-summary' })
    summary.append(
      h('div', { text: `Endpoint: ${status.baseUrl}` }),
      h('div', { text: `Modello: ${status.model}` }),
      h('div', { text: `Chiave API: ${keyLabel}` })
    )
    container.append(h('div', { class: 'pl-tool-section' }, summary))
    container.append(
      h('div', {
        class: 'pl-hint pl-hint-inline',
        text: 'Endpoint, modello e nome della variabile si modificano in Impostazioni › Plugin › ORCA Process Launcher.'
      })
    )
    const keyInput = h('input', {
      class: 'pl-input',
      type: 'password',
      placeholder: status.needsKey ? 'Chiave API (salvata cifrata)' : 'Chiave API (facoltativa per endpoint locale)',
      value: tool.keyInput ?? '',
      autocomplete: 'off',
      spellcheck: 'false',
      disabled: tool.keyBusy,
      oninput: (event) => {
        tool.keyInput = event.target.value
      }
    })
    const saveBtn = h('button', {
      class: 'pl-btn',
      type: 'button',
      text: 'Salva chiave',
      disabled: tool.keyBusy,
      onclick: () => {
        void saveAiKey(tool)
      }
    })
    const keyRow = h('div', { class: 'pl-ws-row' }, keyInput, saveBtn)
    if (status.keySource === 'secret') {
      keyRow.append(
        h('button', {
          class: 'pl-btn',
          type: 'button',
          text: 'Rimuovi',
          disabled: tool.keyBusy,
          onclick: () => {
            void clearAiKey(tool)
          }
        })
      )
    }
    container.append(h('div', { class: 'pl-field' }, h('div', { class: 'pl-field-label', text: 'Chiave API' }), keyRow))
    if (status.needsKey && status.keySource === 'none') {
      container.append(
        h('div', {
          class: 'pl-import-warn',
          text: `Chiave API assente: salvala qui sopra oppure imposta la variabile d'ambiente ${status.apiKeyEnv} per il processo Orca.`
        })
      )
    }
  }

  container.append(
    workspaceControls(tool, {
      actionLabel: tool.contextLoading ? 'Analisi…' : 'Analizza contesto',
      busy: tool.contextLoading || tool.generating || tool.busy,
      onAction: () => {
        void loadAiContext(tool, true)
      }
    })
  )

  if (tool.context) {
    const ctx = tool.context
    const files = Array.isArray(ctx.files) ? ctx.files : []
    const ctxBox = h('div', { class: 'pl-context-box' })
    ctxBox.append(
      h('div', {
        class: 'pl-context-line',
        text: `Contesto: ${files.length} file (${formatBytes(ctx.totalChars)}), ${ctx.existingConfigs} configurazioni esistenti${ctx.truncated ? ' · elenco file troncato' : ''}`
      })
    )
    if (files.length > 0) {
      const fileList = h('div', { class: 'pl-context-files' })
      for (const file of files) {
        fileList.append(h('span', { class: 'pl-file-chip', text: `${file.path} (${formatBytes(file.bytes)})` }))
      }
      ctxBox.append(fileList)
    }
    ctxBox.append(
      h('div', {
        class: 'pl-hint pl-hint-inline',
        text: "Vengono inviati al provider solo questi file, l'elenco dei file del workspace e i nomi delle configurazioni esistenti. Variabili d'ambiente e secret non vengono mai inviati."
      })
    )
    container.append(ctxBox)
  }

  const generateBtn = h('button', {
    class: 'pl-btn pl-btn-primary',
    type: 'button',
    disabled: tool.generating || tool.contextLoading || tool.busy || tool.keyBusy || (tool.workspacePath ?? '').trim().length === 0,
    onclick: () => {
      void generateAiSuggestions(tool)
    }
  })
  generateBtn.innerHTML = `${ICONS.sparkles}<span>${tool.generating ? 'Generazione in corso…' : 'Genera suggerimenti'}</span>`
  container.append(h('div', { class: 'pl-tool-actions' }, generateBtn))

  toolNotice(container, tool)

  if (tool.suggestions.length > 0) {
    const list = h('div', { class: 'pl-import-list' })
    for (const suggestion of tool.suggestions) {
      const input = suggestion.input || {}
      const checkbox = h('input', {
        type: 'checkbox',
        checked: suggestion.valid && tool.selected.has(suggestion.key),
        disabled: !suggestion.valid || tool.busy,
        'aria-label': `Seleziona ${input.name || 'suggerimento'}`,
        onchange: (event) => {
          if (event.target.checked) tool.selected.add(suggestion.key)
          else tool.selected.delete(suggestion.key)
          renderToolRefresh(tool)
        }
      })
      const head = h(
        'div',
        { class: 'pl-import-item-head' },
        checkbox,
        h('span', { class: 'pl-import-name', text: input.name || '(senza nome)' }),
        h('span', {
          class: `pl-badge ${suggestion.valid ? 'pl-badge-new' : 'pl-badge-unsupported'}`,
          text: suggestion.valid ? 'Valida' : 'Non valida'
        }),
        input.group ? h('span', { class: 'pl-import-file', text: input.group }) : null
      )
      const item = h('div', { class: `pl-import-item ${suggestion.valid ? 'is-new' : 'is-unsupported'}` }, head)
      const cmd = [input.command, ...(Array.isArray(input.args) ? input.args : [])].join(' ')
      if (cmd) item.append(h('div', { class: 'pl-import-cmd', text: input.mode === 'shell' ? `${cmd}   [shell]` : cmd }))
      if (suggestion.reason) item.append(h('div', { class: 'pl-import-reason', text: suggestion.reason }))
      for (const warning of suggestion.warnings ?? []) item.append(h('div', { class: 'pl-import-warn', text: `⚠ ${warning}` }))
      for (const error of suggestion.errors ?? []) {
        item.append(h('div', { class: 'pl-import-err', text: `${error.field && error.field !== '_' ? `${error.field}: ` : ''}${error.message}` }))
      }
      list.append(item)
    }
    container.append(list)
    const addBtn = h('button', {
      class: 'pl-btn pl-btn-primary',
      type: 'button',
      text: tool.busy ? 'Aggiunta…' : `Aggiungi selezionati (${tool.selected.size})`,
      disabled: tool.busy || tool.selected.size === 0,
      onclick: () => {
        void addAiSelected(tool)
      }
    })
    container.append(h('div', { class: 'pl-tool-actions' }, addBtn))
  }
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
  els.pickerClose.innerHTML = ICONS.close
  els.workspaceLine.addEventListener('click', () => {
    void openProjectPicker({ refresh: true })
  })
  els.pickerClose.addEventListener('click', () => {
    closeProjectPicker()
  })
  els.pickerBackdrop.addEventListener('click', () => {
    closeProjectPicker()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.pickerOpen && els.modal.hidden) {
      event.preventDefault()
      closeProjectPicker()
    }
  })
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
  els.btnAi.addEventListener('click', () => {
    if (!state.busy) openAiTool()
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
