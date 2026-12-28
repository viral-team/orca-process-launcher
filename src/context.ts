// Bounded project context collection for AI configuration suggestions. Reads only a small set of
// well-known project files plus a shallow file listing; never reads environment values or secrets.
import fs from 'node:fs'
import path from 'node:path'
import type { AiContextFile, AiContextSummary } from './protocol.ts'
import type { StoredConfig } from './model.ts'

export interface ProjectContext {
  summary: AiContextSummary
  promptContext: {
    workspacePath: string
    tree: string[]
    files: { path: string; content: string }[]
    existingConfigs: { name: string; description: string; group: string; command: string; args: string[] }[]
  }
}

const MAX_TREE_ENTRIES = 200
const MAX_TREE_DEPTH = 2
const MAX_TOTAL_CHARS = 80_000
const SKIP_DIRS: Record<string, true> = {
  node_modules: true,
  '.git': true,
  dist: true,
  build: true,
  out: true,
  coverage: true,
  '.next': true,
  '.nuxt': true,
  target: true,
  vendor: true,
  __pycache__: true,
  '.venv': true,
  venv: true,
  '.idea': true,
  '.cache': true,
  '.turbo': true
}

const CONTEXT_FILES: { path: string; maxBytes: number; alternatives?: string[] }[] = [
  { path: 'package.json', maxBytes: 20_000 },
  { path: 'pyproject.toml', maxBytes: 12_000 },
  { path: 'Cargo.toml', maxBytes: 8_000 },
  { path: 'go.mod', maxBytes: 6_000 },
  { path: 'docker-compose.yml', maxBytes: 8_000, alternatives: ['docker-compose.yaml', 'compose.yml', 'compose.yaml'] },
  { path: 'Makefile', maxBytes: 5_000 },
  { path: 'README.md', maxBytes: 2_500, alternatives: ['readme.md', 'Readme.md'] },
  { path: '.vscode/launch.json', maxBytes: 30_000 },
  { path: '.vscode/tasks.json', maxBytes: 30_000 }
]

function listTree(root: string): { files: string[]; truncated: boolean } {
  const files: string[] = []
  let truncated = false
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }]
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (files.length >= MAX_TREE_ENTRIES) {
        truncated = true
        return { files, truncated }
      }
      const abs = path.join(dir, entry.name)
      const rel = path.relative(root, abs).split(path.sep).join('/')
      if (entry.isDirectory()) {
        if (Object.prototype.hasOwnProperty.call(SKIP_DIRS, entry.name)) continue
        if (entry.name.startsWith('.') && entry.name !== '.vscode') continue
        if (depth + 1 <= MAX_TREE_DEPTH) queue.push({ dir: abs, depth: depth + 1 })
        continue
      }
      if (entry.isFile()) files.push(rel)
    }
  }
  return { files, truncated }
}

function readBounded(abs: string, maxBytes: number): string | null {
  try {
    const stat = fs.statSync(abs)
    if (!stat.isFile()) return null
    const size = Math.min(stat.size, maxBytes)
    const fd = fs.openSync(abs, 'r')
    try {
      const buffer = Buffer.alloc(size)
      const read = fs.readSync(fd, buffer, 0, size, 0)
      const text = buffer.subarray(0, read).toString('utf8')
      return stat.size > read ? `${text}\n…[troncato]` : text
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

/** Collects the bounded context for one workspace. Throws nothing on unreadable files. */
export function gatherProjectContext(workspacePath: string, existing: readonly StoredConfig[]): ProjectContext {
  const tree = listTree(workspacePath)
  const included: { path: string; content: string }[] = []
  const summaryFiles: AiContextFile[] = []
  let totalChars = 0
  let truncated = tree.truncated
  for (const spec of CONTEXT_FILES) {
    if (totalChars >= MAX_TOTAL_CHARS) {
      truncated = true
      break
    }
    const candidates = [spec.path, ...(spec.alternatives ?? [])]
    let found: { rel: string; content: string } | null = null
    for (const rel of candidates) {
      const content = readBounded(path.join(workspacePath, rel), spec.maxBytes)
      if (content !== null) {
        found = { rel, content }
        break
      }
    }
    if (!found) continue
    const remaining = MAX_TOTAL_CHARS - totalChars
    const content = found.content.length > remaining ? `${found.content.slice(0, remaining)}\n…[troncato]` : found.content
    totalChars += content.length
    included.push({ path: found.rel, content })
    summaryFiles.push({ path: found.rel, bytes: content.length })
  }
  const existingConfigs = existing.map((config) => ({
    name: config.name,
    description: config.description,
    group: config.group,
    command: config.command,
    args: [...config.args]
  }))
  return {
    summary: {
      workspacePath,
      files: summaryFiles,
      existingConfigs: existingConfigs.length,
      totalChars,
      truncated,
      ...(tree.files.length >= MAX_TREE_ENTRIES ? { note: `Elenco file limitato a ${MAX_TREE_ENTRIES} voci` } : {})
    },
    promptContext: {
      workspacePath,
      tree: tree.files,
      files: included,
      existingConfigs
    }
  }
}
