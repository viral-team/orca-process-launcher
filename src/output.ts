// Output Stream Handler: decodes stdout/stderr chunks into lines, redacts secrets and hands every
// complete line to a callback. A partial line is kept until its newline or flush().
import { StringDecoder } from 'node:string_decoder'
import { MAX_LINE_CHARS } from './model.ts'

export interface LineSplitterOptions {
  maxChars?: number
  redact?: (text: string) => string
}

export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8')
  private readonly maxChars: number
  private readonly redact: (text: string) => string
  private readonly onLine: (text: string) => void
  private rest = ''

  constructor(onLine: (text: string) => void, options: LineSplitterOptions = {}) {
    this.onLine = onLine
    this.maxChars = Math.max(256, options.maxChars ?? MAX_LINE_CHARS)
    this.redact = options.redact ?? ((text) => text)
  }

  push(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    if (text.length === 0) return
    let buffer = this.rest + text
    this.rest = ''
    let start = 0
    for (;;) {
      const nl = buffer.indexOf('\n', start)
      if (nl === -1) break
      let line = buffer.slice(start, nl)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      this.emit(line)
      start = nl + 1
    }
    buffer = buffer.slice(start)
    while (buffer.length > this.maxChars) {
      this.emit(buffer.slice(0, this.maxChars))
      buffer = buffer.slice(this.maxChars)
    }
    this.rest = buffer
  }

  /** Flushes a trailing partial line at process end. */
  flush(): void {
    const tail = this.rest + this.decoder.end()
    this.rest = ''
    if (tail.length === 0) return
    const clean = tail.endsWith('\r') ? tail.slice(0, -1) : tail
    for (let i = 0; i < clean.length; i += this.maxChars) {
      this.emit(clean.slice(i, i + this.maxChars))
    }
  }

  private emit(line: string): void {
    if (line.length <= this.maxChars) {
      this.onLine(this.redact(line))
      return
    }
    for (let i = 0; i < line.length; i += this.maxChars) {
      this.onLine(this.redact(line.slice(i, i + this.maxChars)))
    }
  }
}
