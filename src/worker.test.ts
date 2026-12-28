// Integration tests through Orca's mountWorker + mockHost with real child processes.
import { spawn } from 'node:child_process'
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
