import { assert, test } from 'orca/testing'
import {
  DEFAULT_SETTINGS,
  buildShellLine,
  expandHome,
  makeRedactor,
  parseSettings,
  sanitizeBaseEnv,
  substituteEnvVars,
  validateConfigInput
} from './model.ts'

const base = {
  name: 'Dev Server',
  description: 'local server',
  group: 'Sviluppo',
  command: 'node',
  args: ['server.js', '--port', '3000'],
  cwd: '',
  env: [{ name: 'PORT', secret: false, value: '3000' }],
  mode: 'direct',
  allowMultiple: false,
  autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
  enabled: true
}

test('parseSettings clamps and defaults values', () => {
  const defaults = parseSettings(undefined)
  assert.deepEqual(defaults, DEFAULT_SETTINGS)
  const parsed = parseSettings({ maxConsoleLines: 5, stopGraceMs: 999999, confirmStop: false, persistTailLines: -3 })
  assert.equal(parsed.maxConsoleLines, 100)
  assert.equal(parsed.stopGraceMs, 60000)
  assert.equal(parsed.confirmStop, false)
  assert.equal(parsed.persistTailLines, 0)
})

test('validates a complete configuration and normalizes fields', () => {
  const home = process.cwd()
  const result = validateConfigInput(
    { ...base, name: '  Dev Server  ', cwd: '~', env: [{ name: 'API_TOKEN', secret: true, value: null }] },
    { existing: [], selfId: null, homeDir: home }
  )
  assert.deepEqual(result.errors, [])
  assert.ok(result.normalized)
  assert.equal(result.normalized.name, 'Dev Server')
  assert.equal(result.normalized.cwd, home)
  assert.deepEqual(result.normalized.env, [
    { name: 'API_TOKEN', secret: true, value: null }
  ])
})

test('reports field errors for invalid name, command, cwd and env', () => {
  const result = validateConfigInput(
    {
      ...base,
      name: '',
      command: 'npm\nrun dev',
      cwd: '/definitely/not/here',
      env: [
        { name: '1BAD', secret: false, value: 'x' },
        { name: 'DUP', secret: false, value: 'a' },
        { name: 'dup', secret: false, value: 'b' }
      ]
    },
    { existing: [], selfId: null, homeDir: '/home/tester' }
  )
  const fields = result.errors.map((e) => e.field)
  assert.ok(fields.includes('name'))
  assert.ok(fields.includes('command'))
  assert.ok(fields.includes('cwd'))
  assert.ok(fields.includes('env'))
  assert.equal(result.normalized, undefined)
})

test('rejects duplicate names except for the configuration being edited', () => {
  const existing = [
    {
      id: 'other',
      name: 'Dev Server',
      description: '',
      group: '',
      command: 'node',
      args: [],
      cwd: '',
      env: [],
      mode: 'direct' as const,
      allowMultiple: false,
      autoRestart: { mode: 'never' as const, delayMs: 1000, maxRestarts: 5 },
      enabled: true,
      createdAt: 0,
      updatedAt: 0
    }
  ]
  const duplicate = validateConfigInput(base, { existing, selfId: null, homeDir: '/tmp' })
  assert.ok(duplicate.errors.some((e) => e.field === 'name'))
  const self = validateConfigInput(base, { existing, selfId: 'other', homeDir: '/tmp' })
  assert.deepEqual(self.errors, [])
})

test('builds shell lines with quoted arguments', () => {
  assert.equal(buildShellLine('npm run dev', ['a b', "it's"], 'linux'), `npm run dev 'a b' 'it'\\''s'`)
  assert.equal(buildShellLine('cmd', ['simple', 'a b'], 'win32'), 'cmd "simple" "a b"')
})

test('expands ~ paths and sanitizes Electron variables', () => {
  assert.equal(expandHome('~', '/home/x'), '/home/x')
  assert.equal(expandHome('~/proj', '/home/x'), '/home/x/proj')
  const env = sanitizeBaseEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', HOME: '/home/x' })
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/x' })
})

test('redactor masks every secret and leaves text without secrets untouched', () => {
  const redact = makeRedactor(['abc123', 'longer-secret'])
  assert.equal(redact('x abc123 y longer-secret z'), 'x •••• y •••• z')
  assert.equal(redact('nothing here'), 'nothing here')
  assert.equal(makeRedactor([])('same'), 'same')
})

test('parseSettings trims AI strings and falls back on empty values', () => {
  const parsed = parseSettings({ aiBaseUrl: '  http://127.0.0.1:11434/v1  ', aiModel: '  llama3.1  ', aiApiKeyEnv: '   ' })
  assert.equal(parsed.aiBaseUrl, 'http://127.0.0.1:11434/v1')
  assert.equal(parsed.aiModel, 'llama3.1')
  assert.equal(parsed.aiApiKeyEnv, DEFAULT_SETTINGS.aiApiKeyEnv)
})

test('substituteEnvVars resolves ${env:NAME} and records missing names', () => {
  const missing = new Set<string>()
  const text = substituteEnvVars('${env:HOME}/bin:${env:MISSING_VAR}:${workspaceFolder}', { HOME: '/home/x' }, missing)
  assert.equal(text, '/home/x/bin::${workspaceFolder}')
  assert.deepEqual([...missing], ['MISSING_VAR'])
  assert.equal(substituteEnvVars('no placeholders', {}, missing), 'no placeholders')
})
