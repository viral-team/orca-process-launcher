import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseEnvFile } from './dotenv.ts'
import { buildImportPlan, parseJsonc, resolveImportVars } from './vscode.ts'
import type { StoredConfig } from './model.ts'

function tempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-vscode-'))
  fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
  return dir
}

function stored(overrides: Partial<StoredConfig>): StoredConfig {
  return {
    id: 'existing-1',
    name: 'Existing',
    description: '',
    group: '',
    command: 'node',
    args: ['old.js'],
    cwd: '',
    env: [],
    envFiles: [],
    mode: 'direct',
    allowMultiple: false,
    autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  }
}

test('parseJsonc handles comments and trailing commas and reports error positions', () => {
  const text = `{
    // line comment
    "name": "value // not a comment",
    /* block
       comment */
    "list": [1, 2,],
  }`
  const parsed = parseJsonc(text)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.ok ? parsed.value : null, { name: 'value // not a comment', list: [1, 2] })

  const broken = '{\n  "a": 1,\n  "b": }'
  const failed = parseJsonc(broken)
  assert.equal(failed.ok, false)
  if (!failed.ok) {
    assert.equal(failed.error.line, 3)
    assert.ok(failed.error.column >= 1)
  }

  const unclosed = '{\n /* never closed\n "a": 1 }'
  const unclosedResult = parseJsonc(unclosed)
  assert.equal(unclosedResult.ok, false)
  if (!unclosedResult.ok) assert.ok(unclosedResult.error.message.includes('/*'))
})

test('parseEnvFile parses dotenv syntax', () => {
  const content = [
    '# comment',
    'DATABASE_URL=postgres://localhost/db',
    'export QUOTED="hello world"',
    "SINGLE='a # b'",
    'INLINE=value # trailing comment',
    'EMPTY='
  ].join('\n')
  assert.deepEqual(parseEnvFile(content), {
    DATABASE_URL: 'postgres://localhost/db',
    QUOTED: 'hello world',
    SINGLE: 'a # b',
    INLINE: 'value',
    EMPTY: ''
  })
})

test('resolveImportVars replaces workspace variables and keeps env placeholders', () => {
  const ctx = { workspaceFolder: '/work/proj', platform: 'linux' as const }
  const result = resolveImportVars('${workspaceFolder}/bin:${env:PATH}:${pathSeparator}${file}', ctx)
  assert.equal(result.text, '/work/proj/bin:${env:PATH}:/' + '${file}')
  assert.deepEqual(result.unsupported, ['${file}'])
})

test('maps launch.json node, npm, python and reports unsupported entries', () => {
  const workspace = tempWorkspace()
  const launchText = `{
    // demo
    "version": "0.2.0",
    "configurations": [
      {
        "name": "Node App",
        "type": "node",
        "request": "launch",
        "program": "\${workspaceFolder}/server.js",
        "args": ["--port", "3000"],
        "cwd": "\${workspaceFolder}",
        "env": { "NODE_ENV": "development", "API_TOKEN": "\${env:API_TOKEN}" },
        "envFile": "\${workspaceFolder}/.env",
        "preLaunchTask": "build",
        "stopOnEntry": true
      },
      {
        "name": "npm dev",
        "type": "node",
        "request": "launch",
        "runtimeExecutable": "npm",
        "runtimeArgs": ["run", "dev"]
      },
      {
        "name": "py module",
        "type": "python",
        "request": "launch",
        "pythonPath": "python3",
        "module": "app",
        "args": ["serve"]
      },
      { "name": "Attach", "type": "node", "request": "attach", "processId": "123" },
      { "name": "Chrome", "type": "pwa-chrome", "request": "launch", "url": "http://localhost:3000" },
      { "name": "Bad var", "type": "node", "request": "launch", "program": "\${file}" }
    ],
    "compounds": [{ "name": "all", "configurations": ["Node App"] }]
  }`
  const plan = buildImportPlan({
    workspaceFolder: workspace,
    platform: 'linux',
    launchText,
    tasksText: null,
    existing: [],
    homeDir: os.homedir(),
    readEnvFile: (abs) => (abs.endsWith('.env') ? 'DB_URL=postgres://db\nNODE_ENV=from-file\n' : null)
  })
  assert.ok(plan.notes.some((note) => note.includes('compound')))
  const byName = new Map(plan.entries.map((entry) => [entry.name, entry]))
  const node = byName.get('Node App')
  assert.ok(node)
  assert.equal(node.status, 'new')
  assert.equal(node.input?.command, 'node')
  assert.deepEqual(node.input?.args, [path.join(workspace, 'server.js'), '--port', '3000'])
  assert.equal(node.input?.cwd, workspace)
  assert.deepEqual(node.input?.env, [
    { name: 'NODE_ENV', secret: false, value: 'development' },
    { name: 'API_TOKEN', secret: false, value: '${env:API_TOKEN}' }
  ])
  assert.deepEqual(node.input?.envFiles, [path.join(workspace, '.env')])
  assert.deepEqual(node.input?.source, { file: 'launch.json', name: 'Node App' })
  assert.equal(node.input?.group, 'VS Code')
  assert.ok(node.warnings.some((warning) => warning.includes('preLaunchTask "build"')))
  assert.ok(node.warnings.some((warning) => warning.includes('debug')))
  assert.equal(node.commandPreview, `node ${path.join(workspace, 'server.js')} --port 3000`)

  const npm = byName.get('npm dev')
  assert.equal(npm?.input?.command, 'npm')
  assert.deepEqual(npm?.input?.args, ['run', 'dev'])

  const py = byName.get('py module')
  assert.equal(py?.input?.command, 'python3')
  assert.deepEqual(py?.input?.args, ['-m', 'app', 'serve'])

  const attach = byName.get('Attach')
  assert.equal(attach?.status, 'unsupported')
  assert.ok(attach?.reason?.includes('attach'))

  const chrome = byName.get('Chrome')
  assert.equal(chrome?.status, 'unsupported')
  assert.ok(chrome?.reason?.includes('pwa-chrome'))

  const badVar = byName.get('Bad var')
  assert.equal(badVar?.status, 'unsupported')
  assert.ok(badVar?.reason?.includes('${file}'))
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('maps debugger-backed launch configurations by running the process directly', () => {
  const workspace = tempWorkspace()
  const launchText = JSON.stringify({
    configurations: [
      {
        name: 'Uvicorn debug',
        type: 'debugpy',
        request: 'launch',
        module: 'uvicorn',
        args: ['main:app', '--reload'],
        justMyCode: true,
        env: { PYTHONUNBUFFERED: '1' }
      },
      {
        name: 'Debugpy program',
        type: 'debugpy',
        request: 'launch',
        python: ['/opt/py/bin/python3'],
        program: '${workspaceFolder}/manage.py',
        args: ['runserver', '0.0.0.0:8000']
      },
      { name: 'PHP debug', type: 'phpdbg', request: 'launch', program: '${workspaceFolder}/index.php', args: ['--x'] },
      { name: 'Rust debug', type: 'rust', request: 'launch', program: '${workspaceFolder}/target/debug/app', args: ['--serve'] },
      { name: 'Ruby debug', type: 'rdbg', request: 'launch', program: '${workspaceFolder}/app.rb' },
      { name: 'Attach debugpy', type: 'debugpy', request: 'attach', connect: { host: 'localhost', port: 5678 } }
    ]
  })
  const plan = buildImportPlan({
    workspaceFolder: workspace,
    platform: 'linux',
    launchText,
    tasksText: null,
    existing: [],
    homeDir: os.homedir()
  })
  const byName = new Map(plan.entries.map((entry) => [entry.name, entry]))
  const uvicorn = byName.get('Uvicorn debug')
  assert.equal(uvicorn?.status, 'new')
  assert.equal(uvicorn?.input?.command, 'python')
  assert.deepEqual(uvicorn?.input?.args, ['-m', 'uvicorn', 'main:app', '--reload'])
  assert.ok(uvicorn?.input?.description?.includes('debugger aggirato'))
  assert.deepEqual(uvicorn?.input?.env, [{ name: 'PYTHONUNBUFFERED', secret: false, value: '1' }])
  assert.ok(uvicorn?.warnings.some((warning) => warning.includes('justMyCode')))

  const debugpy = byName.get('Debugpy program')
  assert.equal(debugpy?.status, 'new')
  assert.equal(debugpy?.input?.command, '/opt/py/bin/python3')
  assert.deepEqual(debugpy?.input?.args, [path.join(workspace, 'manage.py'), 'runserver', '0.0.0.0:8000'])

  const php = byName.get('PHP debug')
  assert.equal(php?.input?.command, 'php')
  assert.deepEqual(php?.input?.args, [path.join(workspace, 'index.php'), '--x'])

  const rust = byName.get('Rust debug')
  assert.equal(rust?.input?.command, path.join(workspace, 'target/debug/app'))
  assert.deepEqual(rust?.input?.args, ['--serve'])

  const ruby = byName.get('Ruby debug')
  assert.equal(ruby?.input?.command, 'ruby')
  assert.deepEqual(ruby?.input?.args, [path.join(workspace, 'app.rb')])

  const attach = byName.get('Attach debugpy')
  assert.equal(attach?.status, 'unsupported')
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('maps tasks.json process, shell, npm and applies platform overrides', () => {
  const workspace = tempWorkspace()
  const tasksText = `{
    "version": "2.0.0",
    "tasks": [
      {
        "label": "build",
        "type": "shell",
        "command": "make",
        "args": ["build"],
        "options": { "cwd": "\${workspaceFolder}/sub", "env": { "CI": "1" } },
        "dependsOn": ["clean"]
      },
      {
        "label": "run node",
        "type": "process",
        "command": "node",
        "args": ["index.js"],
        "windows": { "command": "node.exe", "args": ["index.js"] }
      },
      { "label": "test", "type": "npm", "script": "test", "path": "sub" },
      { "label": "weird", "type": "typescript" }
    ]
  }`
  const linuxPlan = buildImportPlan({
    workspaceFolder: workspace,
    platform: 'linux',
    launchText: null,
    tasksText,
    existing: [],
    homeDir: os.homedir()
  })
  const linuxByName = new Map(linuxPlan.entries.map((entry) => [entry.name, entry]))
  const build = linuxByName.get('build')
  assert.equal(build?.status, 'new')
  assert.equal(build?.input?.mode, 'shell')
  assert.equal(build?.input?.command, 'make')
  assert.deepEqual(build?.input?.args, ['build'])
  assert.equal(build?.input?.cwd, path.join(workspace, 'sub'))
  assert.deepEqual(build?.input?.env, [{ name: 'CI', secret: false, value: '1' }])
  assert.ok(build?.warnings.some((warning) => warning.includes('dependsOn')))
  assert.equal(build?.input?.group, 'VS Code tasks')
  assert.deepEqual(build?.input?.source, { file: 'tasks.json', name: 'build' })

  const runNode = linuxByName.get('run node')
  assert.equal(runNode?.input?.mode, 'direct')
  assert.equal(runNode?.input?.command, 'node')

  const testTask = linuxByName.get('test')
  assert.equal(testTask?.input?.mode, 'shell')
  assert.equal(testTask?.input?.command, 'npm')
  assert.deepEqual(testTask?.input?.args, ['run', 'test'])
  assert.equal(testTask?.input?.cwd, path.join(workspace, 'sub'))

  const weird = linuxByName.get('weird')
  assert.equal(weird?.status, 'unsupported')
  assert.ok(weird?.reason?.includes('typescript'))

  const winPlan = buildImportPlan({
    workspaceFolder: workspace,
    platform: 'win32',
    launchText: null,
    tasksText,
    existing: [],
    homeDir: os.homedir()
  })
  const winNode = winPlan.entries.find((entry) => entry.name === 'run node')
  assert.equal(winNode?.input?.command, 'node.exe')
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('import plan detects exists, changed and name conflicts', () => {
  const workspace = tempWorkspace()
  const launchText = JSON.stringify({
    configurations: [
      { name: 'App', type: 'node', request: 'launch', program: '${workspaceFolder}/a.js' },
      { name: 'Other', type: 'node', request: 'launch', program: '${workspaceFolder}/b.js' }
    ]
  })
  const existing: StoredConfig[] = [
    stored({
      id: 'cfg-app',
      name: 'App',
      command: 'node',
      args: [path.join(workspace, 'changed.js')],
      cwd: workspace,
      description: 'old',
      group: 'VS Code',
      source: { file: 'launch.json', name: 'App' }
    }),
    stored({ id: 'cfg-other-manual', name: 'Other', command: 'echo', args: [] })
  ]
  const plan = buildImportPlan({
    workspaceFolder: workspace,
    platform: 'linux',
    launchText,
    tasksText: null,
    existing,
    homeDir: os.homedir()
  })
  const app = plan.entries.find((entry) => entry.name === 'App')
  assert.equal(app?.status, 'changed')
  assert.equal(app?.existingId, 'cfg-app')
  const other = plan.entries.find((entry) => entry.name === 'Other')
  assert.equal(other?.status, 'conflict')
  assert.ok(other?.reason?.includes('esistente'))
  assert.ok(other?.reason?.includes('"Other"'))
  fs.rmSync(workspace, { recursive: true, force: true })
})

test('envFile entries stay references; missing files warn and old snapshots count as changed', () => {
  const workspace = tempWorkspace()
  const launchText = JSON.stringify({
    configurations: [
      {
        name: 'Multi env',
        type: 'node',
        request: 'launch',
        program: 'app.js',
        envFile: ['${workspaceFolder}/.env', 'missing.env', { envFile: '${workspaceFolder}/extra.env' }],
        env: { DIRECT: 'yes' }
      }
    ]
  })
  const plan = buildImportPlan({
    workspaceFolder: workspace,
    platform: 'linux',
    launchText,
    tasksText: null,
    existing: [],
    homeDir: os.homedir(),
    readEnvFile: (abs) => (abs.endsWith('missing.env') ? null : 'ANYTHING=1\n')
  })
  const entry = plan.entries[0]
  assert.equal(entry?.status, 'new')
  assert.deepEqual(entry?.input?.env, [{ name: 'DIRECT', secret: false, value: 'yes' }])
  assert.deepEqual(entry?.input?.envFiles, [path.join(workspace, '.env'), path.join(workspace, 'missing.env'), path.join(workspace, 'extra.env')])
  assert.ok(entry?.warnings.some((warning) => warning.includes('envFile non trovato') && warning.includes('missing.env')))

  const legacy = stored({
    id: 'cfg-legacy',
    name: 'Multi env',
    description: 'Importato da .vscode/launch.json (tipo node)',
    group: 'VS Code',
    command: 'node',
    args: [path.join(workspace, 'app.js')],
    cwd: workspace,
    env: [
      { name: 'ANYTHING', secret: false, value: '1' },
      { name: 'DIRECT', secret: false, value: 'yes' }
    ],
    envFiles: [],
    source: { file: 'launch.json', name: 'Multi env' }
  })
  const replan = buildImportPlan({
    workspaceFolder: workspace,
    platform: 'linux',
    launchText,
    tasksText: null,
    existing: [legacy],
    homeDir: os.homedir(),
    readEnvFile: (abs) => (abs.endsWith('missing.env') ? null : 'ANYTHING=1\n')
  })
  assert.equal(replan.entries[0]?.status, 'changed')
  fs.rmSync(workspace, { recursive: true, force: true })
})
