import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const bridgePath = path.join(repoDir, 'src', 'index.mjs')
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-bridge-test-'))

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

function makeFixture() {
  const project = mkdtempSync(path.join(tempRoot, 'project-'))
  const home = mkdtempSync(path.join(tempRoot, 'home-'))
  const dshHome = path.join(home, '.dsh')
  const agentsHome = path.join(home, '.agents')
  const skillDir = path.join(project, '.agents', 'skills', 'test-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: test-skill',
      'description: >-',
      '  A test skill for the bridge.',
      '  Use when testing.',
      '---',
      '# Test skill',
    ].join('\n'),
  )
  const hiddenDir = path.join(project, '.agents', 'skills', 'hidden-skill')
  mkdirSync(hiddenDir, { recursive: true })
  writeFileSync(
    path.join(hiddenDir, 'SKILL.md'),
    ['---', 'name: hidden-skill', 'description: hidden', 'user-invocable: false', '---'].join('\n'),
  )
  const fakeDsh = path.join(home, 'fake-dsh.mjs')
  writeFileSync(
    fakeDsh,
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '0' }, agentCapabilities: {}, authMethods: [] } })
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess-1', configOptions: [] } })
  } else if (m.method === 'session/resume') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId } })
  } else if (m.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(path.join(project, 'prompt.json'))}, JSON.stringify(m.params))
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
  }
})
rl.on('close', () => process.exit(0))
`,
  )
  chmodSync(fakeDsh, 0o755)
  return { project, home, dshHome, agentsHome, fakeDsh }
}

function startBridge(fixture) {
  const child = spawn(process.execPath, [bridgePath, '--profile', 'acp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: fixture.project,
    env: {
      ...process.env,
      DSH_REAL_BIN: fixture.fakeDsh,
      DSH_HOME: fixture.dshHome,
      DSH_AGENTS_HOME: fixture.agentsHome,
    },
  })
  let buffer = ''
  let stderr = ''
  const messages = []
  const waiters = []
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index === -1) break
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      const message = JSON.parse(line)
      messages.push(message)
      for (const waiter of [...waiters]) {
        if (waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1)
          waiter.resolve(message)
        }
      }
    }
  })
  const waitFor = (predicate) =>
    new Promise((resolve, reject) => {
      const existing = messages.find(predicate)
      if (existing) {
        resolve(existing)
        return
      }
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for ACP message; stderr: ${stderr}`)),
        3000,
      )
      waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
      })
    })
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      child.once('exit', resolve)
      child.kill('SIGTERM')
    })
  return { child, messages, waitFor, send, stop }
}

test('injects available_commands_update with discovered skills after session/new', async () => {
  const fixture = makeFixture()
  const bridge = startBridge(fixture)
  try {
    bridge.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'test', version: '0' },
      },
    })
    await bridge.waitFor((m) => m.id === 1)
    bridge.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: fixture.project, mcpServers: [] },
    })
    const response = await bridge.waitFor((m) => m.id === 2)
    assert.equal(response.result.sessionId, 'sess-1')
    const update = await bridge.waitFor(
      (m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'available_commands_update',
    )
    const commands = update.params.update.availableCommands
    assert.deepEqual(
      commands.map((c) => c.name),
      ['$test-skill'],
    )
    assert.equal(commands[0].description, 'A test skill for the bridge. Use when testing.')
  } finally {
    await bridge.stop()
  }
})

test('rewrites $skill-name prompt tokens to /skill-name', async () => {
  const fixture = makeFixture()
  const bridge = startBridge(fixture)
  try {
    bridge.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'test', version: '0' },
      },
    })
    await bridge.waitFor((m) => m.id === 1)
    bridge.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: fixture.project, mcpServers: [] },
    })
    await bridge.waitFor((m) => m.id === 2)
    await bridge.waitFor(
      (m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'available_commands_update',
    )
    bridge.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-1',
        prompt: [{ type: 'text', text: 'use $test-skill please' }],
      },
    })
    await bridge.waitFor((m) => m.id === 3)
    const prompt = JSON.parse(
      await import('node:fs/promises').then((fs) =>
        fs.readFile(path.join(fixture.project, 'prompt.json'), 'utf8'),
      ),
    )
    assert.equal(prompt.prompt[0].text, 'use /test-skill please')
  } finally {
    await bridge.stop()
  }
})
