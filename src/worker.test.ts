// Integration tests through Orca's mountWorker + mockHost with real child processes.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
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

test('scans and imports .vscode launch.json/tasks.json, detects changes and conflicts', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-worker-vscode-'))
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true })
  const launchPath = path.join(workspace, '.vscode', 'launch.json')
  const tasksPath = path.join(workspace, '.vscode', 'tasks.json')
  const v1 = `{
    // commento
    "version": "0.2.0",
    "configurations": [
      { "name": "App", "type": "node", "request": "launch", "program": "\${workspaceFolder}/app.js", "args": ["--port", "3000"] },
      { "name": "Attach", "type": "node", "request": "attach" }
    ],
  }`
  fs.writeFileSync(launchPath, v1)
  fs.writeFileSync(
    tasksPath,
    JSON.stringify({ version: '2.0.0', tasks: [{ label: 'build', type: 'shell', command: 'echo', args: ['build'] }] })
  )
  const host = mockHost({ settings: { confirmStop: false } })
  const worker = await mountWorker(main, { host })
  try {
    const preview = await worker.request('vscode.scan', { workspacePath: workspace })
    assert.equal(preview.ok, true, preview.error)
    const app = preview.entries.find((entry) => entry.name === 'App')
    assert.ok(app)
    assert.equal(app.status, 'new')
    assert.equal(app.input?.cwd, workspace)
    assert.equal(preview.entries.find((entry) => entry.name === 'Attach')?.status, 'unsupported')
    const build = preview.entries.find((entry) => entry.name === 'build')
    assert.ok(build)
    assert.equal(build.status, 'new')

    const imported = await worker.request('vscode.import', { workspacePath: workspace, keys: [app.key, build.key] })
    assert.equal(imported.ok, true)
    assert.equal(imported.imported, 2)
    const snap1: Snapshot = await worker.request('launcher.snapshot')
    assert.equal(snap1.configs.length, 2)
    const savedApp = snap1.configs.find((config) => config.name === 'App')
    assert.deepEqual(savedApp?.source, { file: 'launch.json', name: 'App' })

    const preview2 = await worker.request('vscode.scan', { workspacePath: workspace })
    assert.equal(preview2.entries.find((entry) => entry.name === 'App')?.status, 'exists')
    assert.equal(preview2.entries.find((entry) => entry.name === 'build')?.status, 'exists')

    const v2 = JSON.stringify({
      configurations: [
        { name: 'App', type: 'node', request: 'launch', program: '${workspaceFolder}/app.js', args: ['--port', '4000'] },
        { name: 'New one', type: 'npm', request: 'launch', command: 'run', scriptName: 'test' }
      ]
    })
    fs.writeFileSync(launchPath, v2)
    const manual = await worker.request(
      'config.save',
      configInput({ name: 'New one', command: 'echo', args: ['manual'] })
    )
    assert.equal(manual.ok, true)
    const preview3 = await worker.request('vscode.scan', { workspacePath: workspace })
    const changed = preview3.entries.find((entry) => entry.name === 'App')
    assert.equal(changed?.status, 'changed')
    assert.equal(changed?.existingId, savedApp?.id)
    assert.equal(preview3.entries.find((entry) => entry.name === 'New one')?.status, 'conflict')

    const skip = await worker.request('vscode.import', { workspacePath: workspace, keys: [changed!.key], updateExisting: false })
    assert.equal(skip.updated, 0)
    assert.equal(skip.skipped, 1)
    const apply = await worker.request('vscode.import', { workspacePath: workspace, keys: [changed!.key], updateExisting: true })
    assert.equal(apply.updated, 1)
    const snap2: Snapshot = await worker.request('launcher.snapshot')
    assert.deepEqual(snap2.configs.find((config) => config.id === savedApp?.id)?.args, [
      path.join(workspace, 'app.js'),
      '--port',
      '4000'
    ])

    const missing = await worker.request('vscode.scan', { workspacePath: '/definitely/not/here' })
    assert.equal(missing.ok, false)
  } finally {
    await worker.deactivate()
    fs.rmSync(workspace, { recursive: true, force: true })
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
