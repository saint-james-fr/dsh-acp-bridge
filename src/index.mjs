#!/usr/bin/env node
/**
 * dsh-acp-bridge — ACP stdio bridge that exposes DeepSeek Harness skills to
 * ACP clients such as T3 Code.
 *
 * DeepSeek Harness's shipped `dsh --profile acp` server is automation-only and
 * never sends ACP `available_commands_update`, so clients that build a skills
 * menu from that notification show an empty picker. DSH does discover skills
 * from disk and supports user invocation via `/skill-name`, though.
 *
 * This bridge proxies JSON-RPC lines between the ACP client and the real
 * `dsh --profile acp` process and:
 *   1. after `session/new` / `session/resume`, sends an
 *      `available_commands_update` with `$skill-name` entries discovered from
 *      the same filesystem roots DSH uses;
 *   2. before forwarding `session/prompt`, rewrites `$skill-name` tokens
 *      emitted by clients' skill chips into DSH's `/skill-name` gesture.
 *
 * Stdout carries only ACP JSON-RPC lines; diagnostics go to stderr.
 */

import { spawn, spawnSync } from 'node:child_process'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_SKILL_FILE_BYTES = 1024 * 1024
const EXECUTABLE_EXTS = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
const MAC_FALLBACK =
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'

function logError(error) {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`[dsh-acp-bridge] ${message}\n`)
}

function parseBoolean(value) {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  switch (value.trim().toLowerCase()) {
    case 'true':
    case 'yes':
    case 'on':
    case '1':
      return true
    case 'false':
    case 'no':
    case 'off':
    case '0':
      return false
    default:
      return undefined
  }
}

function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * Small YAML-frontmatter subset parser: enough for SKILL.md metadata
 * (`name`, `description`, `user-invocable`, `disable-model-invocation`).
 */
function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return undefined
  const lines = match[1].split(/\r?\n/)
  const result = {}
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line === undefined) break
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      i += 1
      continue
    }
    const keyMatch = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/.exec(line)
    if (!keyMatch) {
      i += 1
      continue
    }
    const key = keyMatch[1]
    const rest = (keyMatch[2] ?? '').trim()
    i += 1
    if (rest.startsWith('>') || rest.startsWith('|')) {
      const style = rest[0]
      const parts = []
      while (i < lines.length) {
        const current = lines[i]
        if (current === undefined) break
        if (current.trim() === '') {
          parts.push('')
          i += 1
          continue
        }
        const indent = /^[ \t]*/.exec(current)?.[0].length ?? 0
        if (indent === 0) break
        parts.push(current.slice(indent))
        i += 1
      }
      while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
      let value
      if (style === '>') {
        value = ''
        for (const part of parts) {
          if (part === '') value += '\n'
          else if (value === '' || value.endsWith('\n')) value += part
          else value += ` ${part}`
        }
      } else {
        value = parts.join('\n')
      }
      result[key] = value.trim()
    } else {
      result[key] = unquote(rest)
    }
  }
  return result
}

function isExecutableFile(filePath) {
  try {
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function safeRealpath(filePath) {
  try {
    return realpathSync(filePath)
  } catch {
    return path.resolve(filePath)
  }
}

function resolveRealDsh() {
  const explicit = (process.env.DSH_REAL_BIN || process.env.DSH_BIN || '').trim()
  if (explicit) return explicit

  const wrapperPath = process.env.DSH_WRAPPER_PATH
  const wrapperReal = wrapperPath ? safeRealpath(wrapperPath) : undefined
  const scriptPath = process.argv[1] ? safeRealpath(process.argv[1]) : undefined

  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const ext of EXECUTABLE_EXTS) {
      const candidate = path.join(dir, `dsh${ext}`)
      if (!isExecutableFile(candidate)) continue
      const candidateReal = safeRealpath(candidate)
      if (wrapperReal && candidateReal === wrapperReal) continue
      if (scriptPath && candidateReal === scriptPath) continue
      return candidate
    }
  }

  if (isExecutableFile(MAC_FALLBACK)) return MAC_FALLBACK
  return undefined
}

function findProjectRoot(cwd) {
  const start = path.resolve(cwd || process.cwd())
  let current = start
  for (;;) {
    if (existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) return start
    current = parent
  }
}

function skillRoots(cwd) {
  const projectRoot = findProjectRoot(cwd)
  const home = os.homedir()
  const dshHome = process.env.DSH_HOME?.trim() || path.join(home, '.dsh')
  const agentsHome = process.env.DSH_AGENTS_HOME?.trim() || path.join(home, '.agents')
  const roots = [
    { directory: path.join(projectRoot, '.dsh', 'skills'), skipSystem: false },
    { directory: path.join(projectRoot, '.agents', 'skills'), skipSystem: false },
    { directory: path.join(dshHome, 'skills'), skipSystem: true },
    { directory: path.join(agentsHome, 'skills'), skipSystem: false },
  ]
  const bundled = process.env.DSH_BUNDLED_SKILL_DIR?.trim()
  if (bundled) roots.push({ directory: bundled, skipSystem: false })
  return roots
}

function readSkillFile(filePath) {
  let text
  try {
    const info = statSync(filePath)
    if (!info.isFile() || info.size > MAX_SKILL_FILE_BYTES) return undefined
    text = readFileSync(filePath, 'utf8')
  } catch {
    return undefined
  }
  const frontmatter = parseFrontmatter(text)
  if (!frontmatter) return undefined
  const name = (frontmatter.name ?? '').trim()
  const description = (frontmatter.description ?? '').trim()
  if (!SKILL_NAME_RE.test(name) || description === '') return undefined
  if (parseBoolean(frontmatter['user-invocable']) === false) return undefined
  return { name, description }
}

function scanRoot({ directory, skipSystem }) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of sorted) {
    if (skipSystem && entry.name === '.system') continue
    const fullPath = path.join(directory, entry.name)
    let isDirectory = entry.isDirectory()
    let isFile = entry.isFile()
    if (entry.isSymbolicLink()) {
      try {
        const info = statSync(fullPath)
        isDirectory = info.isDirectory()
        isFile = info.isFile()
      } catch {
        continue
      }
    }
    if (isDirectory) {
      const skillPath = path.join(fullPath, 'SKILL.md')
      try {
        if (!statSync(skillPath).isFile()) continue
      } catch {
        continue
      }
      const skill = readSkillFile(skillPath)
      if (skill) found.push(skill)
    } else if (isFile && entry.name.endsWith('.md')) {
      const skill = readSkillFile(fullPath)
      if (skill) found.push(skill)
    }
  }
  return found
}

function discoverSkills(cwd) {
  const byName = new Map()
  for (const root of skillRoots(cwd)) {
    for (const skill of scanRoot(root)) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill)
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function rewriteSkillTokens(text, skillNames) {
  if (skillNames.size === 0) return text
  return text.replace(/\$([a-z0-9][a-z0-9-]*)/g, (match, name, offset, source) => {
    if (!skillNames.has(name)) return match
    const before = offset > 0 ? source[offset - 1] : ''
    const afterIndex = offset + match.length
    const after = afterIndex < source.length ? source[afterIndex] : ''
    // DSH's `/name` gesture requires whitespace boundaries; add them if the
    // client's inline chip is adjacent to prose or punctuation.
    let replacement = `/${name}`
    if (before && !/\s/.test(before)) replacement = ` ${replacement}`
    if (after && !/\s/.test(after)) replacement = `${replacement} `
    return replacement
  })
}

function makeCommandsUpdate(sessionId, skills) {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: skills.map((skill) => ({
          name: `$${skill.name}`,
          description: skill.description,
        })),
      },
    },
  }
}

function wantsAcpProfile(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--profile=acp') return true
    if (arg === '--profile' && args[i + 1] === 'acp') return true
  }
  return false
}

function runProxy(realDsh) {
  const child = spawn(realDsh, process.argv.slice(2), {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  })
  let childClosed = false
  let outputClosed = false
  let exitCode = 0

  child.on('error', (error) => {
    logError(error)
    process.exitCode = 1
  })
  child.on('close', (code, signal) => {
    childClosed = true
    exitCode = code ?? (signal ? 1 : 0)
    process.exitCode = exitCode
    process.stdin.destroy()
    if (outputClosed) process.exit(exitCode)
  })
  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk)
  })
  process.on('SIGTERM', () => {
    if (!child.killed) child.kill('SIGTERM')
  })
  process.on('SIGINT', () => {
    if (!child.killed) child.kill('SIGINT')
  })

  /** @type {Map<string, { cwd: string, sessionId?: string, kind: 'new' | 'resume' }>} */
  const pendingSessions = new Map()
  /** @type {Map<string, { cwd: string, skillNames: Set<string> }>} */
  const sessions = new Map()

  const writeClient = (message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  }
  const writeChild = (message) => {
    if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  const rewritePrompt = (message) => {
    const params = message.params
    if (!params || !Array.isArray(params.prompt)) return message
    const session = sessions.get(String(params.sessionId))
    if (!session || session.skillNames.size === 0) return message
    let changed = false
    const prompt = params.prompt.map((block) => {
      if (
        block &&
        typeof block === 'object' &&
        block.type === 'text' &&
        typeof block.text === 'string'
      ) {
        const next = rewriteSkillTokens(block.text, session.skillNames)
        if (next !== block.text) {
          changed = true
          return { ...block, text: next }
        }
      }
      return block
    })
    if (!changed) return message
    return { ...message, params: { ...params, prompt } }
  }

  const injectCatalog = (sessionId, cwd, message) => {
    const skills = discoverSkills(cwd)
    sessions.set(sessionId, {
      cwd,
      skillNames: new Set(skills.map((skill) => skill.name)),
    })
    writeClient(message)
    if (skills.length > 0) {
      writeClient(makeCommandsUpdate(sessionId, skills))
    }
  }

  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.on('line', (line) => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      if (!child.stdin.destroyed) child.stdin.write(`${line}\n`)
      return
    }
    if (message && typeof message === 'object' && typeof message.method === 'string') {
      if (message.method === 'session/new') {
        const cwd =
          typeof message.params?.cwd === 'string' ? message.params.cwd : process.cwd()
        pendingSessions.set(String(message.id), { cwd, kind: 'new' })
        writeChild(message)
        return
      }
      if (message.method === 'session/resume') {
        const cwd =
          typeof message.params?.cwd === 'string' ? message.params.cwd : process.cwd()
        const sessionId =
          typeof message.params?.sessionId === 'string' ? message.params.sessionId : undefined
        pendingSessions.set(String(message.id), { cwd, sessionId, kind: 'resume' })
        writeChild(message)
        return
      }
      if (message.method === 'session/prompt') {
        writeChild(rewritePrompt(message))
        return
      }
    }
    writeChild(message)
  })
  input.on('close', () => {
    child.stdin.end()
  })

  const output = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  output.on('line', (line) => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      process.stdout.write(`${line}\n`)
      return
    }
    if (message && typeof message === 'object' && message.id !== undefined && !message.method) {
      const pending = pendingSessions.get(String(message.id))
      if (pending) {
        pendingSessions.delete(String(message.id))
        const sessionId =
          (typeof message.result?.sessionId === 'string' && message.result.sessionId) ||
          pending.sessionId
        if (!message.error && sessionId) {
          const existing = sessions.get(sessionId)
          const cwd =
            pending.kind === 'resume'
              ? pending.cwd || existing?.cwd || process.cwd()
              : pending.cwd
          injectCatalog(sessionId, cwd, message)
          return
        }
      }
    }
    writeClient(message)
  })
  output.on('close', () => {
    outputClosed = true
    process.stdout.end()
    if (childClosed) process.exit(exitCode)
  })
}

function main() {
  const realDsh = resolveRealDsh()
  if (!realDsh) {
    logError(
      'could not find the real `dsh` executable. Set DSH_REAL_BIN=/path/to/dsh or put dsh on PATH.',
    )
    process.exit(1)
  }
  if (!wantsAcpProfile(process.argv.slice(2))) {
    const result = spawnSync(realDsh, process.argv.slice(2), {
      stdio: 'inherit',
      env: process.env,
    })
    if (result.error) {
      logError(result.error)
      process.exit(1)
    }
    process.exit(result.status ?? 1)
  }
  runProxy(realDsh)
}

main()
