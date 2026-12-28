// Dotenv parsing shared by VS Code import validation and runtime env-file loading.

/** Minimal dotenv parser: `KEY=value`, `export KEY=…`, quotes, escapes and inline ` #` comments. */
export function parseEnvFile(input: string): Record<string, string> {
  const out: Record<string, string> = {}
  const text = input.replace(/^\uFEFF/, '')
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = withoutExport.indexOf('=')
    if (eq <= 0) continue
    const key = withoutExport.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = withoutExport.slice(eq + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1)
    } else {
      const hash = value.indexOf(' #')
      if (hash >= 0) value = value.slice(0, hash).trimEnd()
    }
    out[key] = value
  }
  return out
}

const SENSITIVE_NAME_TOKENS =
  /(?:^|_)(SECRET|TOKEN|PASS|PASSWORD|PASSWD|PWD|KEY|CREDENTIALS?|AUTH|COOKIE|DSN|PRIVATE|CONNECTION|DATABASE_URL)(?:_|$)/i

/** True when an env variable name looks like it holds a credential or connection string. */
export function isSensitiveVarName(name: string): boolean {
  return SENSITIVE_NAME_TOKENS.test(name)
}
