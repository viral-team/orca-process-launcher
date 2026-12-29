// Integration tests through Orca's mountWorker + mockHost with real child processes.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { MockHost } from 'orca/testing'
import type { ConfigInput, ConsoleLine, Snapshot } from './protocol.ts'
import * as main from './worker.ts'
import { readLinuxStartTime } from './process-manager.ts'

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

async function waitFor(label: string, condition: () => boolean | Promise<boolean>, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await sleep(25)
  }
  throw new Error(`timeout waiting for ${label}`)
}

function configInput(overrides: Partial<ConfigInput> = {}): ConfigInput {
  return {
    name: 'Test config',
    description: '',
    group: '',
    command: process.execPath,
    args: [],
    cwd: '',
    env: [],
    mode: 'direct',
    allowMultiple: false,
    autoRestart: { mode: 'never', delayMs: 100, maxRestarts: 2 },
    enabled: true,
    ...overrides
  }
}

function nodeScript(script: string): Partial<ConfigInput> {
  return { command: process.execPath, args: ['-e', script] }
}

function fullText(lines: readonly ConsoleLine[]): string {
  return lines.map((line) => line.text).join('\n')
}

async function saveConfig(worker: Awaited<ReturnType<typeof mountWorker>>, input: ConfigInput): Promise<string> {
  const result = await worker.request('config.save', input)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.ok(result.config)
  return result.config.id
}

async function readConsole(worker: Awaited<ReturnType<typeof mountWorker>>, consoleId: string) {
  return worker.request('console.read', { consoleId, epoch: null, afterSeq: 0, maxLines: 500 })
}

test('saves, validates, duplicates, persists and deletes configurations', async () => {
  const host = mockHost({ settings: { confirmStop: false } })
  const worker = await mountWorker(main, { host })
  try {
    const invalid = await worker.request('config.save', configInput({ name: '', cwd: '/definitely/missing/dir' }))
    assert.equal(invalid.ok, false)
    assert.ok(invalid.errors?.some((e) => e.field === 'name'))
    assert.ok(invalid.errors?.some((e) => e.field === 'cwd'))

    const id = await saveConfig(worker, configInput({ name: 'Alpha', group: 'Gruppo A', description: 'desc' }))
    const duplicate = await worker.request('config.duplicate', { id })
    assert.equal(duplicate.ok, true)
    assert.equal(duplicate.config?.name, 'Alpha (copia)')

    await worker.deactivate()
    const worker2 = await mountWorker(main, { host })
    try {
      const snap: Snapshot = await worker2.request('launcher.snapshot')
      assert.equal(snap.configs.length, 2)
      assert.equal(snap.groups.length, 1)
      assert.equal(snap.groups[0]?.name, 'Gruppo A')
      assert.equal(snap.configs[0]?.id, id)
      const removed = await worker2.request('config.delete', { id })
      assert.equal(removed.ok, true)
      const snap2 = await worker2.request('launcher.snapshot')
      assert.equal(snap2.configs.length, 1)
    } finally {
      await worker2.deactivate()
    }
  } finally {
    await worker.deactivate()
  }
})

test('runs a process, captures stdout/stderr and exit code, and blocks a duplicate start', async () => {
  const host = mockHost({ settings: { stopGraceMs: 500, confirmStop: false } })
  const worker = await mountWorker(main, { host })
  try {
    const id = await saveConfig(
      worker,
      configInput({
        name: 'Quick fail',
        ...nodeScript('console.log("hello-out"); console.error("hello-err"); setTimeout(() => process.exit(3), 400)')
      })
    )
    const first = await worker.request('launcher.start', { configId: id })
    assert.equal(first.ok, true)
    assert.ok(first.consoleId)
    const duplicate = await worker.request('launcher.start', { configId: id })
    assert.equal(duplicate.ok, false)
    assert.ok(duplicate.error?.message.includes('già in esecuzione'))

    await waitFor('failed state', async () => {
      const snap = await worker.request('launcher.snapshot')
      const meta = snap.consoles.find((c) => c.consoleId === first.consoleId)
      return meta?.state === 'failed' && meta.active === false
    })
    const read = await readConsole(worker, first.consoleId!)
    const text = fullText(read.lines)
    assert.ok(read.lines.some((line) => line.k === 'out' && line.text === 'hello-out'))
    assert.ok(read.lines.some((line) => line.k === 'err' && line.text === 'hello-err'))
    assert.ok(read.lines.some((line) => line.k === 'sys' && line.text.includes('Processo avviato (PID')))
    assert.ok(text.includes('codice 3'))
    assert.equal(read.meta?.exitCode, 3)
    assert.equal(read.meta?.state, 'failed')
    assert.ok(host.callsOf('notifications.show').length >= 1)

    const cleared = await worker.request('console.clear', { consoleId: first.consoleId! })
    assert.equal(cleared.ok, true)
    const afterClear = await readConsole(worker, first.consoleId!)
    assert.equal(afterClear.lines.length, 0)
    assert.ok(afterClear.epoch > read.epoch)

    const closed = await worker.request('console.close', { consoleId: first.consoleId! })
    assert.equal(closed.ok, true)
    const snap = await worker.request('launcher.snapshot')
    assert.equal(snap.consoles.some((c) => c.consoleId === first.consoleId), false)
  } finally {
    await worker.deactivate()
  }
})

test('stops a running process, restarts it with a new pid, and refuses invalid actions', async () => {
  const host = mockHost({ settings: { stopGraceMs: 400, confirmStop: false } })
  const worker = await mountWorker(main, { host })
  try {
    const disabledId = await saveConfig(worker, configInput({ name: 'Disabled', enabled: false }))
    const disabledStart = await worker.request('launcher.start', { configId: disabledId })
    assert.equal(disabledStart.ok, false)
    assert.ok(disabledStart.error?.message.includes('disabilitata'))

    const id = await saveConfig(
      worker,
      configInput({
        name: 'Long runner',
        ...nodeScript('console.log("tick"); setInterval(() => console.log("tick"), 100)')
      })
    )
    const started = await worker.request('launcher.start', { configId: id })
    assert.equal(started.ok, true)
    const consoleId = started.consoleId!
    await waitFor('running', async () => {
      const snap = await worker.request('launcher.snapshot')
      const meta = snap.consoles.find((c) => c.consoleId === consoleId)
      return meta?.active === true && meta.state === 'running' && typeof meta.pid === 'number'
    })
    const snapRunning = await worker.request('launcher.snapshot')
    const pid1 = snapRunning.consoles.find((c) => c.consoleId === consoleId)?.pid
    assert.ok(typeof pid1 === 'number')

    const deletedBusy = await worker.request('config.delete', { id })
    assert.equal(deletedBusy.ok, false)

    const restart = await worker.request('launcher.restart', { configId: id })
    assert.equal(restart.ok, true)
    await waitFor('restarted pid', async () => {
      const snap = await worker.request('launcher.snapshot')
      const meta = snap.consoles.find((c) => c.consoleId === consoleId)
      return meta?.active === true && meta.state === 'running' && typeof meta.pid === 'number' && meta.pid !== pid1
    })
    const snapRestarted = await worker.request('launcher.snapshot')
    const pid2 = snapRestarted.consoles.find((c) => c.consoleId === consoleId)?.pid
    assert.ok(typeof pid2 === 'number' && pid2 !== pid1)
    await waitFor('old pid dead', () => {
      try {
        process.kill(pid1!, 0)
        return false
      } catch {
        return true
      }
    })

    const stop = await worker.request('launcher.stop', { configId: id })
    assert.equal(stop.ok, true)
    await waitFor('stopped', async () => {
      const snap = await worker.request('launcher.snapshot')
      const meta = snap.consoles.find((c) => c.consoleId === consoleId)
      return meta?.active === false && meta.state === 'stopped'
    })
    const stopAgain = await worker.request('launcher.stop', { configId: id })
    assert.equal(stopAgain.ok, false)
    const read = await readConsole(worker, consoleId)
    assert.ok(fullText(read.lines).includes('Arresto in corso'))
  } finally {
    await worker.deactivate()
  }
})

test('keeps secret env values out of configs and console output', async () => {
  const host = mockHost({ settings: { confirmStop: false } })
  const worker = await mountWorker(main, { host })
  try {
    const secretValue = 's3cr3t-value-12345'
    const id = await saveConfig(
      worker,
      configInput({
        name: 'Secret runner',
        ...nodeScript('console.log("token=" + process.env.API_TOKEN + " end")'),
        env: [{ name: 'API_TOKEN', secret: true, value: secretValue }]
      })
    )
    const snapBefore = await worker.request('launcher.snapshot')
    const dto = snapBefore.configs.find((c) => c.id === id)
    assert.equal(dto?.env[0]?.secret, true)
    assert.equal(dto?.env[0]?.value, '')
    assert.equal(dto?.env[0]?.hasValue, true)
    const configsRaw = JSON.stringify(host.data().storage.configs)
    assert.equal(configsRaw.includes(secretValue), false)

    const started = await worker.request('launcher.start', { configId: id })
    assert.equal(started.ok, true)
    await waitFor('secret run finished', async () => {
      const snap = await worker.request('launcher.snapshot')
      const meta = snap.consoles.find((c) => c.consoleId === started.consoleId)
      return meta?.active === false
    })
    const read = await readConsole(worker, started.consoleId!)
    const text = fullText(read.lines)
    assert.equal(text.includes(secretValue), false)
    assert.ok(text.includes('token=•••• end'))
  } finally {
    await worker.deactivate()
  }
})

test('auto-restarts on failure up to the configured limit', async () => {
  const host = mockHost({ settings: { confirmStop: false } })
  const worker = await mountWorker(main, { host })
  try {
    const id = await saveConfig(
      worker,
      configInput({
        name: 'Failing loop',
        ...nodeScript('process.exit(2)'),
        autoRestart: { mode: 'on-failure', delayMs: 60, maxRestarts: 2 }
      })
    )
    const started = await worker.request('launcher.start', { configId: id })
    assert.equal(started.ok, true)
    const consoleId = started.consoleId!
    await waitFor('three attempts', async () => {
      const read = await readConsole(worker, consoleId)
      const text = fullText(read.lines)
      const starts = read.lines.filter((line) => line.k === 'sys' && line.text.startsWith('Avvio:')).length
      return starts >= 3 && text.includes('tentativo 2/2')
    })
    await waitFor('final failed state', async () => {
      const snap = await worker.request('launcher.snapshot')
      const meta = snap.consoles.find((c) => c.consoleId === consoleId)
      return meta?.active === false && meta.state === 'failed'
    })
    const read = await readConsole(worker, consoleId)
    const text = fullText(read.lines)
    const starts = read.lines.filter((line) => line.k === 'sys' && line.text.startsWith('Avvio:')).length
    assert.equal(starts, 3)
    assert.ok(text.includes('tentativo 1/2'))
    assert.ok(text.includes('tentativo 2/2'))
  } finally {
    await worker.deactivate()
  }
})

test('persists a bounded console tail across a worker restart and clears runtime state', async () => {
  const host = mockHost({ settings: { confirmStop: false, persistTailLines: 50, persistTailKiB: 8 } })
  const worker = await mountWorker(main, { host })
  let consoleId: string
  try {
    const id = await saveConfig(worker, configInput({ name: 'Tail runner', ...nodeScript('console.log("persist-me")') }))
    const started = await worker.request('launcher.start', { configId: id })
    assert.equal(started.ok, true)
    consoleId = started.consoleId!
    await waitFor('finished', async () => {
      const snap = await worker.request('launcher.snapshot')
      const meta = snap.consoles.find((c) => c.consoleId === consoleId)
      return meta?.active === false
    })
  } finally {
    await worker.deactivate()
  }
  const worker2 = await mountWorker(main, { host })
  try {
    const snap = await worker2.request('launcher.snapshot')
    const meta = snap.consoles.find((c) => c.consoleId === consoleId!)
    assert.ok(meta, 'restored console present')
    assert.equal(meta.active, false)
    const read = await readConsole(worker2, consoleId!)
    assert.ok(read.lines.length > 0)
    assert.ok(fullText(read.lines).includes('persist-me'))
    assert.deepEqual((host.data().storage.runtime as { active?: unknown[] }).active, [])
  } finally {
    await worker2.deactivate()
  }
})

test('reconciles a verified orphan pid on startup and leaves an unverifiable one alone', async () => {
  const child1 = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  const child2 = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  try {
    await waitFor('children spawned', () => typeof child1.pid === 'number' && typeof child2.pid === 'number')
    const pid1 = child1.pid!
    const pid2 = child2.pid!
    const sig1 = readLinuxStartTime(pid1)
    const host = mockHost({
      settings: { confirmStop: false },
      storage: {
        configs: {
          version: 1,
          configs: [
            {
              id: 'cfg-orphan',
              name: 'Orphan config',
              description: '',
              group: '',
              command: 'node',
              args: [],
              cwd: '',
              env: [],
              mode: 'direct',
              allowMultiple: false,
              autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
              enabled: true,
              createdAt: 0,
              updatedAt: 0
            }
          ]
        },
        runtime: {
          version: 1,
          active: [
            {
              runId: 'run-verified',
              configId: 'cfg-orphan',
              consoleId: 'config:cfg-orphan',
              configName: 'Orphan config',
              pid: pid1,
              startedAt: Date.now() - 5000,
              platform: process.platform,
              startTimeSig: sig1
            },
            {
              runId: 'run-unverified',
              configId: 'cfg-orphan',
              consoleId: 'run:run-unverified',
              configName: 'Orphan config',
              pid: pid2,
              startedAt: Date.now() - 5000,
              platform: 'unknown-platform',
              startTimeSig: null
            }
          ]
        }
      }
    })
    const worker = await mountWorker(main, { host })
    try {
      await waitFor('orphan console text', async () => {
        const snap = await worker.request('launcher.snapshot')
        return snap.consoles.length >= 2
      })
      const snap = await worker.request('launcher.snapshot')
      assert.ok(snap.consoles.some((c) => c.consoleId === 'config:cfg-orphan'))
      assert.ok(snap.consoles.some((c) => c.consoleId === 'run:run-unverified'))
      const verifiedRead = await readConsole(worker, 'config:cfg-orphan')
      assert.ok(fullText(verifiedRead.lines).includes('Sessione interrotta'))
      if (sig1 !== null) {
        await waitFor('verified orphan killed', () => {
          try {
            process.kill(pid1, 0)
            return false
          } catch {
            return true
          }
        })
      }
      const unverifiedRead = await readConsole(worker, 'run:run-unverified')
      assert.ok(fullText(unverifiedRead.lines).includes('non verificabile'))
      // child2 must still be alive: it was not verified
      let alive = true
      try {
        process.kill(pid2, 0)
      } catch {
        alive = false
      }
      assert.equal(alive, true)
      assert.deepEqual((host.data().storage.runtime as { active?: unknown[] }).active, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    for (const child of [child1, child2]) {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // already dead
        }
      }
    }
  }
})

function mockWorkspace(
  host: MockHost,
  workspaces: { id: string; name: string; path: string; branch?: string | null; project?: string | null }[],
  focusedId: string | null
): void {
  host.respond('workspace.list', {
    workspaces: workspaces.map((ws) => ({
      id: ws.id,
      kind: 'worktree',
      name: ws.name,
      project: ws.project ?? null,
      projectId: null,
      path: ws.path,
      branch: ws.branch ?? null,
      hostId: 'local'
    })),
    truncated: false
  })
  host.respond(
    'workspace.readContext',
    focusedId ? { workspaceId: focusedId, branch: '', displayName: '', terminals: [] } : null
  )
}

test('lists live .vscode configs for the focused workspace, applies overrides and hides manual configs elsewhere', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-ws1-'))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-ws2-'))
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true })
  fs.mkdirSync(path.join(workspace, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(workspace, '.env'), 'FROM_FILE=first\n')
  const launchPath = path.join(workspace, '.vscode', 'launch.json')
  const script = 'console.log("cwd=" + process.cwd() + ";file=" + process.env.FROM_FILE + ";json=" + process.env.FROM_JSON + ";override=" + (process.env.FROM_OVERRIDE || "") + ";extra=" + (process.env.EXTRA || ""))'
  const launchFor = (extraArg: string): string =>
    JSON.stringify({
      version: '0.2.0',
      configurations: [
        {
          name: 'App',
          type: 'node',
          request: 'launch',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['-e', script],
          args: extraArg ? ['--extra', extraArg] : [],
          cwd: '${workspaceFolder}/sub',
          envFile: '${workspaceFolder}/.env',
          env: { FROM_JSON: 'json-value' }
        }
      ]
    })
  fs.writeFileSync(launchPath, launchFor(''))
  const host = mockHost({ settings: { confirmStop: false, stopGraceMs: 400 } })
  mockWorkspace(
    host,
    [
      { id: 'w1', name: 'Proj', path: workspace },
      { id: 'w2', name: 'Empty', path: other }
    ],
    'w1'
  )
  const worker = await mountWorker(main, { host })
  try {
    const snap1: Snapshot = await worker.request('launcher.snapshot')
    assert.equal(snap1.activeWorkspace?.path, workspace)
    assert.equal(snap1.configs.length, 1)
    const app = snap1.configs[0]!
    assert.equal(app.origin, 'vscode')
    assert.equal(app.name, 'App')
    assert.equal(app.cwd, path.join(workspace, 'sub'))
    assert.deepEqual(app.source, { file: 'launch.json', name: 'App' })
    assert.deepEqual(app.sourceEnvNames, ['FROM_JSON'])
    assert.deepEqual(app.envFiles, [path.join(workspace, '.env')])
    assert.deepEqual(app.overrideEnv, [])
    assert.equal(JSON.stringify(host.data().storage.configs ?? {}).includes('FROM_JSON'), false)

    const runAndRead = async (): Promise<string> => {
      const started = await worker.request('launcher.start', { configId: app.id })
      assert.equal(started.ok, true, started.error?.message)
      await waitFor('workspace run finished', async () => {
        const snap: Snapshot = await worker.request('launcher.snapshot')
        return snap.consoles.find((c) => c.consoleId === started.consoleId)?.active === false
      })
      const read = await readConsole(worker, started.consoleId!)
      return fullText(read.lines)
    }
    const first = await runAndRead()
    assert.ok(first.includes(`cwd=${path.join(workspace, 'sub')}`))
    assert.ok(first.includes('file=first'))
    assert.ok(first.includes('json=json-value'))

    fs.writeFileSync(path.join(workspace, '.env'), 'FROM_FILE=second\n')
    const second = await runAndRead()
    assert.ok(second.includes('file=second'))

    const override = await worker.request('config.overrides', {
      id: app.id,
      env: [
        { name: 'FROM_JSON', secret: false, value: 'ov-json' },
        { name: 'FROM_OVERRIDE', secret: true, value: 'secret-override-123' }
      ]
    })
    assert.equal(override.ok, true, JSON.stringify(override.errors))
    assert.deepEqual(
      override.config?.overrideEnv.map((entry) => [entry.name, entry.secret, entry.value, entry.hasValue]),
      [
        ['FROM_JSON', false, 'ov-json', false],
        ['FROM_OVERRIDE', true, '', true]
      ]
    )
    const third = await runAndRead()
    assert.ok(third.includes('json=ov-json'))
    assert.ok(third.includes('override=••••'))
    assert.equal(third.includes('secret-override-123'), false)

    fs.writeFileSync(launchPath, launchFor('two'))
    const snap2: Snapshot = await worker.request('launcher.snapshot')
    const updated = snap2.configs.find((config) => config.name === 'App')
    assert.deepEqual(updated?.args?.slice(-2), ['--extra', 'two'])
    const fourth = await runAndRead()
    assert.ok(fourth.includes('extra='))

    mockWorkspace(
      host,
      [
        { id: 'w1', name: 'Proj', path: workspace },
        { id: 'w2', name: 'Empty', path: other }
      ],
      'w2'
    )
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'w2', branch: '', displayName: 'Empty', terminals: [] }
    })
    await waitFor('empty workspace snapshot', async () => {
      const snap: Snapshot = await worker.request('launcher.snapshot')
      return snap.activeWorkspace?.path === other && snap.configs.length === 0
    })
    const manual = await worker.request('config.save', configInput({ name: 'Manual W2', command: 'echo', args: ['ok'] }))
    assert.equal(manual.ok, true)
    assert.equal(manual.config?.workspacePath, other)
    const snap3: Snapshot = await worker.request('launcher.snapshot')
    assert.deepEqual(snap3.configs.map((config) => config.name), ['Manual W2'])
    assert.equal(snap3.configs[0]?.origin, 'manual')

    mockWorkspace(
      host,
      [
        { id: 'w1', name: 'Proj', path: workspace },
        { id: 'w2', name: 'Empty', path: other }
      ],
      'w1'
    )
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'w1', branch: '', displayName: 'Proj', terminals: [] }
    })
    await waitFor('back to project workspace', async () => {
      const snap: Snapshot = await worker.request('launcher.snapshot')
      return snap.activeWorkspace?.path === workspace && snap.configs.length === 1 && snap.configs[0]?.origin === 'vscode'
    })
  } finally {
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test('pins a project without stealing focus, keeps background processes controllable and lists projects with launchers', async () => {
  const release = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-release-'))
  const testing = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-testing-'))
  const third = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-third-'))
  for (const dir of [release, testing]) fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true })
  const script = 'console.log("tick"); setInterval(() => {}, 1000)'
  fs.writeFileSync(
    path.join(release, '.vscode', 'launch.json'),
    JSON.stringify({
      configurations: [{ name: 'Backend', type: 'node', request: 'launch', runtimeExecutable: process.execPath, runtimeArgs: ['-e', script] }]
    })
  )
  fs.writeFileSync(
    path.join(testing, '.vscode', 'launch.json'),
    JSON.stringify({
      configurations: [{ name: 'Controller', type: 'node', request: 'launch', runtimeExecutable: process.execPath, runtimeArgs: ['-e', script] }]
    })
  )
  const host = mockHost({ settings: { confirmStop: false, stopGraceMs: 300 } })
  mockWorkspace(
    host,
    [
      { id: 'w1', name: 'Release', path: release },
      { id: 'w2', name: 'Testing', path: testing },
      { id: 'w3', name: 'Other', path: third }
    ],
    'w1'
  )
  const worker = await mountWorker(main, { host })
  try {
    const snap1: Snapshot = await worker.request('launcher.snapshot')
    assert.equal(snap1.activeWorkspace?.path, release)
    assert.equal(snap1.scopePinned, false)
    assert.equal(snap1.focusedWorkspace?.path, release)
    assert.deepEqual(snap1.projects.map((project) => [project.name, project.configCount, project.runningCount]), [
      ['Release', 1, 0],
      ['Testing', 1, 0]
    ])
    const backendId = snap1.configs.find((config) => config.name === 'Backend')!.id
    const started = await worker.request('launcher.start', { configId: backendId })
    assert.equal(started.ok, true, started.error?.message)
    const backendConsoleId = started.consoleId!
    await waitFor('release backend running', async () => {
      const snap: Snapshot = await worker.request('launcher.snapshot')
      return snap.consoles.find((console) => console.consoleId === backendConsoleId)?.state === 'running'
    })

    const selected = await worker.request('launcher.selectProject', { path: testing })
    assert.equal(selected.ok, true)
    let snap: Snapshot = await worker.request('launcher.snapshot')
    assert.equal(snap.activeWorkspace?.path, testing)
    assert.equal(snap.scopePinned, true)
    assert.equal(snap.focusedWorkspace?.path, release)
    assert.deepEqual(snap.configs.map((config) => config.name), ['Controller'])
    assert.equal(snap.consoles.some((console) => console.configId === backendId), false)
    const releaseProject = snap.projects.find((project) => project.path === release)
    assert.equal(releaseProject?.runningCount, 1)
    assert.deepEqual(releaseProject?.runningNames, ['Backend'])
    assert.equal(snap.projects.find((project) => project.path === testing)?.pinned, true)

    // A pinned scope keeps a new manual configuration in that project.
    const manual = await worker.request('config.save', configInput({ name: 'Testing manual', command: 'echo', args: ['ok'] }))
    assert.equal(manual.ok, true)
    assert.equal(manual.config?.workspacePath, testing)

    // Orca focus changes do not move a pinned panel.
    mockWorkspace(
      host,
      [
        { id: 'w1', name: 'Release', path: release },
        { id: 'w2', name: 'Testing', path: testing },
        { id: 'w3', name: 'develop', path: third, branch: 'develop' }
      ],
      'w3'
    )
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'w3', branch: '', displayName: 'Other', terminals: [] }
    })
    await waitFor('focused workspace updates while pinned', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.focusedWorkspace?.path === third
    })
    snap = await worker.request('launcher.snapshot')
    assert.equal(snap.activeWorkspace?.path, testing)
    assert.equal(snap.scopePinned, true)
    assert.equal(snap.focusedWorkspace?.path, third)

    // A background process of another project can still be stopped while pinned elsewhere.
    const stopped = await worker.request('launcher.stop', { configId: backendId })
    assert.equal(stopped.ok, true, stopped.error?.message)
    await waitFor('background process stops', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.projects.find((project) => project.path === release)?.runningCount === 0
    })
    const restarted = await worker.request('launcher.restart', { configId: backendId })
    assert.equal(restarted.ok, true, restarted.error?.message)
    await waitFor('background process restarts from another pinned project', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.projects.find((project) => project.path === release)?.runningCount === 1
    })
    const stoppedAgain = await worker.request('launcher.stop', { configId: backendId })
    assert.equal(stoppedAgain.ok, true, stoppedAgain.error?.message)
    await waitFor('restarted background process stops', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.projects.find((project) => project.path === release)?.runningCount === 0
    })

    // Following the active workspace again moves the scope back to Orca's focused workspace.
    await worker.request('launcher.selectProject', { path: null })
    snap = await worker.request('launcher.snapshot')
    assert.equal(snap.activeWorkspace?.path, third)
    assert.equal(snap.activeWorkspace?.name, path.basename(third))
    assert.equal(snap.scopePinned, false)
    assert.deepEqual(snap.configs.map((config) => config.name), [])

    const missing = await worker.request('launcher.selectProject', { path: path.join(testing, 'nope') })
    assert.equal(missing.ok, false)

    const ack = await worker.request('launcher.pickerAck')
    assert.equal(ack.ok, true)
    const afterAck: Snapshot = await worker.request('launcher.snapshot')
    assert.equal(afterAck.openPicker, false)
  } finally {
    await worker.deactivate()
    fs.rmSync(release, { recursive: true, force: true })
    fs.rmSync(testing, { recursive: true, force: true })
    fs.rmSync(third, { recursive: true, force: true })
  }
})

test('a project group start runs every enabled configuration and stops all of them', async () => {
  const alpha = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-proj-a-'))
  const beta = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-proj-b-'))
  for (const dir of [alpha, beta]) fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true })
  const script = 'console.log("up"); setInterval(() => {}, 1000)'
  fs.writeFileSync(
    path.join(alpha, '.vscode', 'launch.json'),
    JSON.stringify({
      configurations: [
        { name: 'Alpha one', type: 'node', request: 'launch', runtimeExecutable: process.execPath, runtimeArgs: ['-e', script] },
        { name: 'Alpha two', type: 'node', request: 'launch', runtimeExecutable: process.execPath, runtimeArgs: ['-e', script] }
      ]
    })
  )
  fs.writeFileSync(
    path.join(beta, '.vscode', 'launch.json'),
    JSON.stringify({
      configurations: [
        { name: 'Beta', type: 'node', request: 'launch', runtimeExecutable: process.execPath, runtimeArgs: ['-e', script] }
      ]
    })
  )
  const host = mockHost({ settings: { confirmStop: false, stopGraceMs: 300 } })
  mockWorkspace(
    host,
    [
      { id: 'w1', name: 'Alpha', path: alpha },
      { id: 'w2', name: 'Beta', path: beta }
    ],
    'w1'
  )
  const worker = await mountWorker(main, { host })
  try {
    const disabledId = await saveConfig(
      worker,
      configInput({ name: 'Alpha tests', enabled: false, ...nodeScript(script) })
    )
    const empty = await worker.request('launcher.stopProject', { path: alpha })
    assert.equal(empty.ok, false)
    const missing = await worker.request('launcher.startProject', { path: '' })
    assert.equal(missing.ok, false)

    let snap: Snapshot = await worker.request('launcher.snapshot')
    const alphaProject = snap.projects.find((project) => project.path === alpha)
    assert.ok(alphaProject)
    assert.equal(alphaProject.configCount, 3)
    assert.deepEqual(
      alphaProject.configs.map((config) => [config.name, config.enabled, config.running]),
      [
        ['Alpha one', true, false],
        ['Alpha two', true, false],
        ['Alpha tests', false, false]
      ]
    )

    const disabledOnly = await worker.request('launcher.startProject', { path: alpha, configId: disabledId })
    assert.equal(disabledOnly.ok, false)

    // Group start runs all enabled configurations; disabled ones stay untouched.
    const started = await worker.request('launcher.startProject', { path: alpha })
    assert.equal(started.ok, true, started.error?.message)
    await waitFor('all enabled project configs running', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.projects.find((project) => project.path === alpha)?.runningCount === 2
    })
    snap = await worker.request('launcher.snapshot')
    const reloaded = snap.projects.find((project) => project.path === alpha)
    assert.deepEqual([...(reloaded?.runningNames ?? [])].sort(), ['Alpha one', 'Alpha two'])
    assert.deepEqual(
      reloaded?.configs.map((config) => [config.name, config.running]),
      [
        ['Alpha one', true],
        ['Alpha two', true],
        ['Alpha tests', false]
      ]
    )

    // A second group start with everything busy reports it instead of duplicating processes.
    const busy = await worker.request('launcher.startProject', { path: alpha })
    assert.equal(busy.ok, false)

    // A single configId targets just that configuration.
    const secondId = reloaded!.configs.find((config) => config.name === 'Alpha two')!.id
    const stoppedOne = await worker.request('launcher.stop', { configId: secondId })
    assert.equal(stoppedOne.ok, true)
    await waitFor('one project config stopped', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.projects.find((project) => project.path === alpha)?.runningCount === 1
    })
    const single = await worker.request('launcher.startProject', { path: alpha, configId: secondId })
    assert.equal(single.ok, true, single.error?.message)
    await waitFor('single project config running again', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.projects.find((project) => project.path === alpha)?.runningCount === 2
    })

    // Pinned to another project, Stop still reaches every process of the target project.
    const pinned = await worker.request('launcher.selectProject', { path: beta })
    assert.equal(pinned.ok, true)
    const stopped = await worker.request('launcher.stopProject', { path: alpha })
    assert.equal(stopped.ok, true, stopped.error?.message)
    await waitFor('project processes stop', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.projects.find((project) => project.path === alpha)?.runningCount === 0
    })
    const again = await worker.request('launcher.stopProject', { path: alpha })
    assert.equal(again.ok, false)
  } finally {
    await worker.deactivate()
    fs.rmSync(alpha, { recursive: true, force: true })
    fs.rmSync(beta, { recursive: true, force: true })
  }
})

test('launcher.show opens the panel and requests the project picker until the panel acknowledges it', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-fake-orca-'))
  const fakeCli = path.join(binDir, 'orca')
  fs.writeFileSync(
    fakeCli,
    '#!/bin/sh\ncase "$*" in\n  *"plugin list"*) printf \'{"ok":true,"result":{"plugins":[{"pluginKey":"viral-team.process-launcher","status":"running","isDev":true,"hasPanels":true}]}}\\n\' ;;\n  *"plugin open"*) printf \'{"ok":true,"result":{}}\\n\' ;;\n  *) exit 1 ;;\nesac\n'
  )
  fs.chmodSync(fakeCli, 0o755)
  const previous = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = fakeCli
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  try {
    const result = await worker.command('launcher.show')
    assert.ok(typeof result === 'string' && result.includes('mostrato'))
    const snap: Snapshot = await worker.request('launcher.snapshot')
    assert.equal(snap.openPicker, true)
    const ack = await worker.request('launcher.pickerAck')
    assert.equal(ack.ok, true)
    const after: Snapshot = await worker.request('launcher.snapshot')
    assert.equal(after.openPicker, false)
  } finally {
    if (previous === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = previous
    await worker.deactivate()
    fs.rmSync(binDir, { recursive: true, force: true })
  }
})

test('picks the workspace .venv python when a debugpy entry does not declare an interpreter', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-venv-'))
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true })
  fs.mkdirSync(path.join(workspace, '.venv', 'bin'), { recursive: true })
  const fakePython = path.join(workspace, '.venv', 'bin', 'python')
  fs.writeFileSync(fakePython, '#!/bin/sh\n')
  fs.writeFileSync(
    path.join(workspace, '.vscode', 'launch.json'),
    JSON.stringify({
      configurations: [
        { name: 'Py default', type: 'debugpy', request: 'launch', module: 'uvicorn', args: ['app:app'] },
        { name: 'Py explicit', type: 'debugpy', request: 'launch', python: '/opt/py/bin/python3', program: 'x.py' }
      ]
    })
  )
  const host = mockHost()
  mockWorkspace(host, [{ id: 'w1', name: 'Proj', path: workspace }], 'w1')
  const worker = await mountWorker(main, { host })
  try {
    const snap: Snapshot = await worker.request('launcher.snapshot')
    assert.equal(snap.configs.find((config) => config.name === 'Py default')?.command, fakePython)
    assert.equal(snap.configs.find((config) => config.name === 'Py explicit')?.command, '/opt/py/bin/python3')
  } finally {
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('drops legacy imported snapshots on load and keeps manual global configs', async () => {
  const host = mockHost({
    storage: {
      configs: {
        version: 1,
        configs: [
          {
            id: 'manual-1',
            name: 'Global manual',
            description: '',
            group: '',
            command: 'echo',
            args: ['hi'],
            cwd: '',
            env: [],
            envFiles: [],
            mode: 'direct',
            allowMultiple: false,
            autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
            enabled: true,
            createdAt: 1,
            updatedAt: 1
          },
          {
            id: 'legacy-1',
            name: 'Legacy imported',
            description: 'Importato',
            group: 'VS Code',
            command: 'node',
            args: ['a.js'],
            cwd: '/tmp',
            env: [{ name: 'SECRET_KEY', secret: false, value: 'plain-old-secret' }],
            envFiles: [],
            mode: 'direct',
            allowMultiple: false,
            autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
            enabled: true,
            createdAt: 1,
            updatedAt: 1,
            source: { file: 'launch.json', name: 'Legacy imported' }
          }
        ]
      }
    }
  })
  mockWorkspace(host, [], null)
  const worker = await mountWorker(main, { host })
  try {
    const snap: Snapshot = await worker.request('launcher.snapshot')
    assert.deepEqual(snap.configs.map((config) => config.name), ['Global manual'])
    assert.equal(snap.activeWorkspace, null)
    const stored = JSON.stringify(host.data().storage.configs)
    assert.equal(stored.includes('Legacy imported'), false)
    assert.equal(stored.includes('plain-old-secret'), false)
  } finally {
    await worker.deactivate()
  }
})

test('resolves ${env:...} placeholders at spawn time and warns on missing variables', async () => {
  const host = mockHost({ settings: { confirmStop: false, stopGraceMs: 400 } })
  const previous = process.env.PL_TEST_EXTRA
  process.env.PL_TEST_EXTRA = 'extra-value'
  const worker = await mountWorker(main, { host })
  try {
    const script =
      'console.log("arg=" + process.argv[1] + ";missing=" + JSON.stringify(process.argv[2]) + ";cfg=" + process.env.FROM_ENV)'
    const id = await saveConfig(
      worker,
      configInput({
        name: 'Env placeholder',
        command: process.execPath,
        args: ['-e', script, '${env:PL_TEST_EXTRA}', '${env:PL_TEST_MISSING}'],
        env: [
          { name: 'FROM_ENV', secret: false, value: '${env:PL_TEST_EXTRA}-cfg' },
          { name: 'SECOND', secret: false, value: 'plain' }
        ]
      })
    )
    const storedRaw = JSON.stringify(host.data().storage.configs)
    assert.equal(storedRaw.includes('extra-value'), false)
    const started = await worker.request('launcher.start', { configId: id })
    assert.equal(started.ok, true)
    await waitFor('env run finished', async () => {
      const snap: Snapshot = await worker.request('launcher.snapshot')
      return snap.consoles.find((c) => c.consoleId === started.consoleId)?.active === false
    })
    const read = await readConsole(worker, started.consoleId!)
    const text = fullText(read.lines)
    assert.ok(text.includes('arg=extra-value;missing="";cfg=extra-value-cfg'))
    assert.ok(read.lines.some((line) => line.k === 'sys' && line.text.includes('PL_TEST_MISSING')))
  } finally {
    await worker.deactivate()
    if (previous === undefined) delete process.env.PL_TEST_EXTRA
    else process.env.PL_TEST_EXTRA = previous
  }
})

test('reads envFiles at spawn time, keeps values out of storage and masks credentials', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-envfile-'))
  const envPath = path.join(workspace, '.env')
  fs.writeFileSync(envPath, 'FROM_FILE=first-value\nSECURE_API_TOKEN=hidden-token-123456\nOVERRIDDEN=from-file\n')
  const host = mockHost({ settings: { confirmStop: false, stopGraceMs: 400 } })
  const worker = await mountWorker(main, { host })
  try {
    const id = await saveConfig(
      worker,
      configInput({
        name: 'Env file',
        ...nodeScript(
          'console.log("file=" + process.env.FROM_FILE + ";secret=" + process.env.SECURE_API_TOKEN + ";over=" + process.env.OVERRIDDEN)'
        ),
        cwd: workspace,
        envFiles: ['.env'],
        env: [{ name: 'OVERRIDDEN', secret: false, value: 'from-config' }]
      })
    )
    const storedRaw = JSON.stringify(host.data().storage.configs)
    assert.equal(storedRaw.includes('hidden-token'), false)
    assert.equal(storedRaw.includes('first-value'), false)
    assert.ok(storedRaw.includes('.env'))

    const started = await worker.request('launcher.start', { configId: id })
    assert.equal(started.ok, true)
    await waitFor('first envFile run finished', async () => {
      const snap: Snapshot = await worker.request('launcher.snapshot')
      return snap.consoles.find((c) => c.consoleId === started.consoleId)?.active === false
    })
    const first = fullText((await readConsole(worker, started.consoleId!)).lines)
    assert.ok(first.includes('file=first-value'))
    assert.ok(first.includes('over=from-config'))
    assert.ok(first.includes('secret=••••'))
    assert.equal(first.includes('hidden-token-123456'), false)

    fs.writeFileSync(envPath, 'FROM_FILE=second-value\nSECURE_API_TOKEN=other-token-654321\nOVERRIDDEN=from-file\n')
    const again = await worker.request('launcher.start', { configId: id })
    assert.equal(again.ok, true)
    await waitFor('second envFile run finished', async () => {
      const snap: Snapshot = await worker.request('launcher.snapshot')
      return snap.consoles.find((c) => c.consoleId === again.consoleId)?.active === false
    })
    const second = fullText((await readConsole(worker, again.consoleId!)).lines)
    assert.ok(second.includes('file=second-value'))
    assert.ok(second.includes('over=from-config'))
    assert.equal(second.includes('other-token-654321'), false)
  } finally {
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('passes launch.json env entries with secret-looking names to the process and masks them in the console', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-jsonenv-'))
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true })
  const outFile = path.join(workspace, 'seen.txt')
  const secretValue = '/home/abstract/fake-credentials.json'
  fs.writeFileSync(
    path.join(workspace, '.vscode', 'launch.json'),
    JSON.stringify({
      configurations: [
        {
          name: 'App',
          type: 'node',
          request: 'launch',
          runtimeExecutable: process.execPath,
          runtimeArgs: [
            '-e',
            `require('node:fs').writeFileSync(${JSON.stringify(outFile)}, String(process.env.GOOGLE_APPLICATION_CREDENTIALS)); console.log('cred=' + process.env.GOOGLE_APPLICATION_CREDENTIALS)`
          ],
          env: { GOOGLE_APPLICATION_CREDENTIALS: secretValue }
        }
      ]
    })
  )
  const host = mockHost({ settings: { confirmStop: false, stopGraceMs: 300 } })
  mockWorkspace(host, [{ id: 'w1', name: 'Proj', path: workspace }], 'w1')
  const worker = await mountWorker(main, { host })
  try {
    const snap: Snapshot = await worker.request('launcher.snapshot')
    assert.deepEqual(snap.configs[0]?.sourceEnvNames, ['GOOGLE_APPLICATION_CREDENTIALS'])
    const started = await worker.request('launcher.start', { configId: snap.configs[0]!.id })
    assert.equal(started.ok, true, started.error?.message)
    await waitFor('json env run finished', async () => {
      const current: Snapshot = await worker.request('launcher.snapshot')
      return current.consoles.find((console) => console.consoleId === started.consoleId)?.active === false
    })
    assert.equal(fs.readFileSync(outFile, 'utf8'), secretValue)
    const text = fullText((await readConsole(worker, started.consoleId!)).lines)
    assert.ok(text.includes('cred=••••'))
    assert.equal(text.includes(secretValue), false)
  } finally {
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('maps node-terminal launch configurations to their command line', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-nodeterm-'))
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true })
  fs.writeFileSync(
    path.join(workspace, '.vscode', 'launch.json'),
    JSON.stringify({
      configurations: [
        {
          name: 'Vite',
          type: 'node-terminal',
          request: 'launch',
          command: 'npm run dev -- --host 127.0.0.1',
          cwd: '${workspaceFolder}/frontend',
          env: { BROWSER: 'none' }
        }
      ]
    })
  )
  const host = mockHost()
  mockWorkspace(host, [{ id: 'w1', name: 'Proj', path: workspace }], 'w1')
  const worker = await mountWorker(main, { host })
  try {
    const snap: Snapshot = await worker.request('launcher.snapshot')
    const config = snap.configs[0]
    assert.equal(config?.command, 'npm run dev -- --host 127.0.0.1')
    assert.equal(config?.mode, 'shell')
    assert.deepEqual(config?.sourceEnvNames, ['BROWSER'])
    assert.equal(config?.cwd, path.join(workspace, 'frontend'))
  } finally {
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('warns in the console when an envFile is missing at launch', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-envmissing-'))
  const host = mockHost({ settings: { confirmStop: false, stopGraceMs: 400 } })
  const worker = await mountWorker(main, { host })
  try {
    const id = await saveConfig(
      worker,
      configInput({
        name: 'Missing env file',
        ...nodeScript('console.log("started-ok")'),
        cwd: workspace,
        envFiles: ['nope.env']
      })
    )
    const started = await worker.request('launcher.start', { configId: id })
    assert.equal(started.ok, true)
    await waitFor('missing envFile run finished', async () => {
      const snap: Snapshot = await worker.request('launcher.snapshot')
      return snap.consoles.find((c) => c.consoleId === started.consoleId)?.active === false
    })
    const read = await readConsole(worker, started.consoleId!)
    const text = fullText(read.lines)
    assert.ok(text.includes('started-ok'))
    assert.ok(
      read.lines.some(
        (line) => line.k === 'sys' && line.text.includes('File .env non trovato') && line.text.includes(path.join(workspace, 'nope.env'))
      )
    )
  } finally {
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('AI suggest validates provider output, uses the env key and never sends secrets', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-ai-'))
  fs.writeFileSync(
    path.join(workspace, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { dev: 'vite' }, dependencies: { vite: '^5.0.0' } })
  )
  const host = mockHost({
    settings: {
      confirmStop: false,
      aiBaseUrl: 'https://api.example.test/v1',
      aiModel: 'test-model',
      aiApiKeyEnv: 'PL_AI_KEY'
    }
  })
  const previousFetch = globalThis.fetch
  const previousKey = process.env.PL_AI_KEY
  process.env.PL_AI_KEY = 'sk-test-secret-key'
  let captured: { url: string; headers: Record<string, string>; body: string } | null = null
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured = {
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body ?? '')
    }
    const content = JSON.stringify([
      {
        name: 'Dev server',
        description: 'Avvia Vite',
        command: 'npm',
        args: ['run', 'dev'],
        cwd: '',
        env: [{ name: 'PORT', value: '5173' }],
        mode: 'direct',
        reason: 'script dev in package.json'
      },
      { name: 'Missing command', command: '', reason: 'invalido' },
      { name: 'Existing', command: 'echo', args: ['x'], reason: 'duplicato' }
    ])
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch
  const worker = await mountWorker(main, { host })
  try {
    const existingId = await saveConfig(
      worker,
      configInput({
        name: 'Existing',
        command: 'echo',
        args: ['x'],
        env: [{ name: 'SECRET_ENV', secret: true, value: 'TOP-SECRET-VALUE' }]
      })
    )
    assert.ok(existingId)
    const status = await worker.request('ai.status')
    assert.equal(status.keySource, 'env')
    assert.equal(status.ready, true)

    const result = await worker.request('ai.suggest', { workspacePath: workspace })
    assert.equal(result.ok, true, result.error)
    assert.ok(captured)
    assert.equal(captured!.url, 'https://api.example.test/v1/chat/completions')
    assert.equal(captured!.headers.authorization, 'Bearer sk-test-secret-key')
    const requestBody = JSON.parse(captured!.body) as { messages: { role: string; content: string }[] }
    const userPayload = JSON.parse(requestBody.messages[1]!.content) as {
      fileTree: string[]
      files: { path: string; content: string }[]
    }
    assert.ok(userPayload.files.some((file) => file.path === 'package.json' && file.content.includes('"dev":"vite"')))
    assert.ok(userPayload.fileTree.includes('package.json'))
    assert.ok(captured!.body.includes('package.json'))
    assert.equal(captured!.body.includes('TOP-SECRET-VALUE'), false)
    assert.equal(captured!.body.includes('sk-test-secret-key'), false)
    assert.ok(result.context?.files.some((file: { path: string }) => file.path === 'package.json'))
    assert.equal(result.suggestions.length, 3)
    const dev = result.suggestions.find((suggestion: { input: ConfigInput }) => suggestion.input.name === 'Dev server')
    assert.equal(dev?.valid, true)
    assert.equal(dev?.input.cwd, workspace)
    assert.equal(
      result.suggestions.find((suggestion: { input: ConfigInput }) => suggestion.input.name === 'Missing command')?.valid,
      false
    )
    assert.equal(
      result.suggestions.find((suggestion: { input: ConfigInput }) => suggestion.input.name === 'Existing')?.valid,
      false
    )
    const save = await worker.request('config.save', dev!.input)
    assert.equal(save.ok, true)

    const setKey = await worker.request('ai.setKey', { value: 'stored-key-999' })
    assert.equal(setKey.ok, true)
    assert.equal((await worker.request('ai.status')).keySource, 'secret')
    const clearKey = await worker.request('ai.clearKey', {})
    assert.equal(clearKey.ok, true)
    assert.equal((await worker.request('ai.status')).keySource, 'env')

    globalThis.fetch = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch
    const failed = await worker.request('ai.suggest', { workspacePath: workspace })
    assert.equal(failed.ok, false)
    assert.ok(failed.error.includes('503'))
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.PL_AI_KEY
    else process.env.PL_AI_KEY = previousKey
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('AI suggest reports a missing key and an invalid endpoint clearly', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-ai2-'))
  const host = mockHost({
    settings: {
      confirmStop: false,
      aiBaseUrl: 'https://api.example.test/v1',
      aiModel: 'test-model',
      aiApiKeyEnv: 'PL_UNSET_AI_KEY'
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const missingKey = await worker.request('ai.suggest', { workspacePath: workspace })
    assert.equal(missingKey.ok, false)
    assert.ok(missingKey.error.includes('Chiave API mancante'))
    assert.ok(missingKey.error.includes('PL_UNSET_AI_KEY'))
  } finally {
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
  const badHost = mockHost({
    settings: {
      confirmStop: false,
      aiBaseUrl: 'ftp://example.test/v1',
      aiModel: 'test-model',
      aiApiKeyEnv: 'PL_UNSET_AI_KEY'
    }
  })
  const worker2 = await mountWorker(main, { host: badHost })
  const workspace2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-ai3-'))
  try {
    const invalid = await worker2.request('ai.suggest', { workspacePath: workspace2 })
    assert.equal(invalid.ok, false)
    assert.ok(invalid.error.includes('Endpoint AI non valido'))
  } finally {
    await worker2.deactivate()
    fs.rmSync(workspace2, { recursive: true, force: true })
  }
})
