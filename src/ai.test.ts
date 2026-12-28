import { assert, test } from 'orca/testing'
import {
  buildMessages,
  buildSuggestions,
  callChatCompletion,
  isLocalEndpoint,
  parseSuggestions,
  suggestionToInput
} from './ai.ts'
import type { ProjectContext } from './context.ts'
import type { StoredConfig } from './model.ts'

const workspace = process.cwd()

function storedConfig(overrides: Partial<StoredConfig> = {}): StoredConfig {
  return {
    id: 'c1',
    name: 'Dev',
    description: '',
    group: '',
    command: 'npm',
    args: ['run', 'dev'],
    cwd: workspace,
    env: [],
    mode: 'direct',
    allowMultiple: false,
    autoRestart: { mode: 'never', delayMs: 1000, maxRestarts: 5 },
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  }
}

function projectContext(): ProjectContext {
  return {
    summary: {
      workspacePath: workspace,
      files: [{ path: 'package.json', bytes: 20 }],
      existingConfigs: 1,
      totalChars: 20,
      truncated: false
    },
    promptContext: {
      workspacePath: workspace,
      tree: ['package.json', 'src/index.ts'],
      files: [{ path: 'package.json', content: '{"scripts":{"dev":"vite"}}' }],
      existingConfigs: [{ name: 'Dev', description: '', group: '', command: 'npm', args: ['run', 'dev'] }]
    }
  }
}

test('parseSuggestions accepts arrays, fences and wrapped objects and rejects junk', () => {
  assert.deepEqual(parseSuggestions('[{"name":"A"}]'), { ok: true, items: [{ name: 'A' }] })
  assert.deepEqual(parseSuggestions('```json\n[{"name":"B"}]\n```'), { ok: true, items: [{ name: 'B' }] })
  assert.deepEqual(parseSuggestions('Here you go: [{"name":"C"}] done'), { ok: true, items: [{ name: 'C' }] })
  assert.deepEqual(parseSuggestions('{"configurations":[{"name":"D"}]}'), { ok: true, items: [{ name: 'D' }] })
  const many = JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ name: `N${i}` })))
  const capped = parseSuggestions(many)
  assert.equal(capped.ok, true)
  assert.equal(capped.ok ? capped.items.length : -1, 10)
  assert.equal(parseSuggestions('not json at all').ok, false)
  assert.equal(parseSuggestions('{"foo":"bar"}').ok, false)
})

test('suggestionToInput normalizes paths, env and mode without trusting secret flags', () => {
  const input = suggestionToInput(
    {
      name: '  API  ',
      description: ' server ',
      command: ' node ',
      args: ['server.js', 3000, null],
      cwd: 'backend',
      env: [
        { name: 'PORT', value: 3000, secret: true },
        { name: 'BAD-NAME', value: 'x' },
        { name: 'MISSING' }
      ],
      mode: 'shell',
      allowMultiple: true
    },
    workspace
  )
  assert.equal(input.name, 'API')
  assert.equal(input.description, 'server')
  assert.equal(input.group, 'Suggerite AI')
  assert.equal(input.command, 'node')
  assert.deepEqual(input.args, ['server.js', '3000'])
  assert.equal(input.cwd, `${workspace}/backend`)
  assert.deepEqual(input.env, [
    { name: 'PORT', secret: false, value: '3000' },
    { name: 'BAD-NAME', secret: false, value: 'x' }
  ])
  assert.equal(input.mode, 'shell')
  assert.equal(input.allowMultiple, true)
  const emptyCwd = suggestionToInput({ name: 'X', command: 'echo' }, workspace)
  assert.equal(emptyCwd.cwd, workspace)
  assert.equal(emptyCwd.mode, 'direct')
})

test('buildSuggestions validates output and flags duplicates and similar commands', () => {
  const suggestions = buildSuggestions(
    [
      { name: 'Dev', command: 'npm', args: ['run', 'dev'], cwd: '', reason: 'duplicato' },
      { name: 'Test', command: 'npm', args: ['run', 'dev'], cwd: '', reason: 'simile' },
      { name: 'No command', command: '', reason: 'invalido' },
      { name: 'Test', command: 'npm', args: ['run', 'test'], cwd: '', reason: 'nome doppio' }
    ],
    { workspacePath: workspace, existing: [storedConfig()], homeDir: '/home/tester' }
  )
  assert.equal(suggestions.length, 4)
  assert.equal(suggestions[0]?.valid, false)
  assert.ok(suggestions[0]?.errors.some((error) => error.field === 'name'))
  assert.equal(suggestions[1]?.valid, true)
  assert.ok(suggestions[1]?.warnings.some((warning) => warning.includes('"Dev"')))
  assert.equal(suggestions[2]?.valid, false)
  assert.ok(suggestions[2]?.errors.some((error) => error.field === 'command'))
  assert.equal(suggestions[3]?.valid, false)
  assert.ok(suggestions[3]?.errors.some((error) => error.message.includes('duplicato')))
})

test('buildMessages includes project context but no environment values', () => {
  const messages = buildMessages(projectContext())
  assert.equal(messages.length, 2)
  assert.equal(messages[0]?.role, 'system')
  assert.ok(messages[0]?.content.includes('SOLO con un array JSON'))
  assert.equal(messages[1]?.role, 'user')
  const payload = JSON.parse(messages[1]!.content) as {
    fileTree: string[]
    files: { path: string; content: string }[]
    existingConfigs: unknown[]
  }
  assert.ok(payload.files[0]?.content.includes('"dev":"vite"'))
  assert.ok(payload.fileTree.includes('src/index.ts'))
  assert.equal(payload.existingConfigs.length, 1)
})

test('isLocalEndpoint recognizes loopback hosts', () => {
  assert.equal(isLocalEndpoint('http://127.0.0.1:11434/v1'), true)
  assert.equal(isLocalEndpoint('http://localhost:1234/v1'), true)
  assert.equal(isLocalEndpoint('https://api.openai.com/v1'), false)
  assert.equal(isLocalEndpoint('not a url'), false)
})

test('callChatCompletion posts to /chat/completions and reports provider errors', async () => {
  const seen: { url: string; init?: RequestInit }[] = []
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), init })
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '[{"name":"ok"}]' } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }) as typeof fetch
  const content = await callChatCompletion({
    baseUrl: 'http://127.0.0.1:11434/v1/',
    model: 'llama3',
    apiKey: 'k-123',
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: fakeFetch
  })
  assert.equal(content, '[{"name":"ok"}]')
  assert.equal(seen[0]?.url, 'http://127.0.0.1:11434/v1/chat/completions')
  const headers = seen[0]?.init?.headers as Record<string, string>
  assert.equal(headers.authorization, 'Bearer k-123')
  const body = JSON.parse(String(seen[0]?.init?.body))
  assert.equal(body.model, 'llama3')
  assert.equal(body.stream, false)

  const errorFetch = (async () =>
    new Response('server exploded', { status: 500 })) as unknown as typeof fetch
  let message = ''
  try {
    await callChatCompletion({
      baseUrl: 'https://api.example.com/v1',
      model: 'm',
      apiKey: '',
      messages: [{ role: 'user', content: 'x' }],
      fetchImpl: errorFetch
    })
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  assert.ok(message.includes('500'))
  assert.ok(message.includes('server exploded'))

  const emptyFetch = (async () =>
    new Response(JSON.stringify({ choices: [] }), { status: 200 })) as unknown as typeof fetch
  let emptyError = ''
  try {
    await callChatCompletion({
      baseUrl: 'https://api.example.com/v1',
      model: 'm',
      apiKey: '',
      messages: [{ role: 'user', content: 'x' }],
      fetchImpl: emptyFetch
    })
  } catch (error) {
    emptyError = error instanceof Error ? error.message : String(error)
  }
  assert.ok(emptyError.includes('senza contenuto'))
})
