import { assert, test } from 'orca/testing'
import { LineSplitter } from './output.ts'
import { makeRedactor } from './model.ts'

test('splits lines across chunks, strips CR and flushes the tail', () => {
  const lines: string[] = []
  const splitter = new LineSplitter((line) => lines.push(line), { maxChars: 8 })
  splitter.push(Buffer.from('hel'))
  splitter.push(Buffer.from('lo\r\nwor'))
  splitter.push(Buffer.from('ld\nlast'))
  assert.deepEqual(lines, ['hello', 'world'])
  splitter.flush()
  assert.deepEqual(lines, ['hello', 'world', 'last'])
})

test('decodes multi-byte UTF-8 split across chunks', () => {
  const lines: string[] = []
  const splitter = new LineSplitter((line) => lines.push(line))
  const bytes = Buffer.from('caffè\n', 'utf8')
  splitter.push(bytes.subarray(0, 4))
  splitter.push(bytes.subarray(4))
  assert.deepEqual(lines, ['caffè'])
})

test('splits overlong lines into bounded pieces', () => {
  const lines: string[] = []
  const splitter = new LineSplitter((line) => lines.push(line), { maxChars: 256 })
  splitter.push('x'.repeat(600) + '\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[0]!.length, 256)
  assert.equal(lines[1]!.length, 256)
  assert.equal(lines[2]!.length, 88)
})

test('redacts secret values before a line reaches the callback', () => {
  const lines: string[] = []
  const redact = makeRedactor(['super-secret-value', 'short'])
  const splitter = new LineSplitter((line) => lines.push(line), { redact })
  splitter.push('token=super-secret-value ok\n')
  splitter.push('value short and super-secret-value\n')
  assert.deepEqual(lines, ['token=•••• ok', 'value •••• and ••••'])
})
