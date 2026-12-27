// Offline checks for the bridge HTTP handlers, workspace selection, and the
// host route's authentication contract. Run with:
//   node plugin/test/bridge.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBridge } from '../impl.js'
import { bridgeRoute, isAuthorizedRequest, requestRejection } from '../index.js'

// ---------------------------------------------------------------------------
// Route/auth contract for DSH 0.4.x: named routes default to browser-required
// auth; this bridge must opt into anonymous transport auth and enforce its own
// loopback + bearer checks.
// ---------------------------------------------------------------------------
const route = bridgeRoute(() => {})
assert.equal(route.kind, 'prefix')
assert.equal(route.path, '/codex-delegate')
assert.equal(route.auth, 'anonymous')

const token = 'a'.repeat(64)
assert.equal(isAuthorizedRequest({ headers: { authorization: `Bearer ${token}` } }, token), true)
assert.equal(isAuthorizedRequest({ headers: { authorization: `bearer ${token}` } }, token), true)
assert.equal(isAuthorizedRequest({ headers: {} }, token), false)
assert.equal(isAuthorizedRequest({ headers: { authorization: `Bearer ${'b'.repeat(64)}` } }, token), false)
assert.equal(isAuthorizedRequest({ headers: {} }, token), false)

assert.equal(requestRejection({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), null)
assert.equal(requestRejection({ headers: { host: '127.0.0.1:62504' }, socket: { remoteAddress: '::ffff:127.0.0.1' } }), null)
assert.equal(requestRejection({ headers: { host: '[::1]:62504' }, socket: { remoteAddress: '::1' } }), null)
assert.equal(requestRejection({ headers: { host: 'evil.example:62504' }, socket: { remoteAddress: '127.0.0.1' } }), 'forbidden-host')
assert.equal(requestRejection({ headers: { host: '127.0.0.1', origin: 'https://evil.example' }, socket: { remoteAddress: '127.0.0.1' } }), 'forbidden-origin')
assert.equal(requestRejection({ headers: { host: '127.0.0.1' }, socket: { remoteAddress: '10.0.0.8' } }), 'forbidden-source')

// ---------------------------------------------------------------------------
// Bridge fixture using the DSH 0.4 workspace/environment model: a Workspace has
// no path or status() of its own; its default environment names the main
// directory. Membership is accounted by workspaceId, not inferred from cwd.
// ---------------------------------------------------------------------------
const root = mkdtempSync(join(tmpdir(), 'dsh-delegate-bridge-'))
const projectDirectory = join(root, 'project')
const looseDirectory = join(root, 'loose')
const sharedDirectory = join(root, 'shared')
for (const directory of [projectDirectory, looseDirectory, sharedDirectory]) mkdirSync(directory)
const projectPath = realpathSync.native(projectDirectory)
const loosePath = realpathSync.native(looseDirectory)
const sharedPath = realpathSync.native(sharedDirectory)
const missingPath = join(root, 'gone')

const workspace = {
  id: 'ws-project',
  title: 'Demo Project',
  defaultEnvironmentId: 'env-project',
  sessionIds: ['session-old'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
}
const missingWorkspace = {
  id: 'ws-missing',
  title: 'Missing Directory',
  defaultEnvironmentId: 'env-missing',
  sessionIds: [],
}
const sharedA = {
  id: 'ws-shared-a',
  title: 'Shared A',
  defaultEnvironmentId: 'env-shared-a',
  sessionIds: [],
}
const sharedB = {
  id: 'ws-shared-b',
  title: 'Shared B',
  defaultEnvironmentId: 'env-shared-b',
  sessionIds: [],
}
const environments = new Map([
  ['env-project', { id: 'env-project', resources: [{ kind: 'dir', path: projectPath }] }],
  ['env-missing', { id: 'env-missing', resources: [{ kind: 'dir', path: missingPath }] }],
  ['env-shared-a', {
    id: 'env-shared-a',
    resources: [{ kind: 'dir', path: sharedPath }, { kind: 'dir', path: projectPath }],
  }],
  ['env-shared-b', { id: 'env-shared-b', resources: [{ kind: 'dir', path: sharedPath }] }],
])
const workspaceById = new Map([
  [workspace.id, workspace],
  [missingWorkspace.id, missingWorkspace],
  [sharedA.id, sharedA],
  [sharedB.id, sharedB],
])
const startingByPath = new Map([
  [projectPath.toLowerCase(), [workspace]],
  [sharedPath.toLowerCase(), [sharedA, sharedB]],
])
const accounts = new Map([['session-old', workspace]])
const environmentStore = {
  get: (id) => environments.get(id),
  mainDirectory: (id) => {
    const environment = environments.get(id)
    if (!environment) throw new Error(`unknown environment ${id}`)
    return environment.resources[0].path
  },
}

let registryFailure = false
const workspaceRegistry = {
  environments: environmentStore,
  get: (id) => workspaceById.get(id),
  list: () => [workspace, missingWorkspace, sharedA, sharedB],
  findByMainDirectory: async (cwd) => {
    if (registryFailure) throw new Error('simulated registry failure')
    return startingByPath.get(String(cwd).toLowerCase()) ?? []
  },
  resolveByPath: async (cwd) => (startingByPath.get(String(cwd).toLowerCase()) ?? [])[0],
  resolveBySession: (sessionId) => accounts.get(sessionId),
}

const createRequests = []
const promptRequests = []
const failPrompts = new Set()
let createdCount = 0
const logs = new Map([
  ['session-old', {
    session: { id: 'session-old', cwd: projectPath, createdAt: 1700000000000, agentPreset: 'standard' },
    events: [],
  }],
  ['session-loose', {
    // Same cwd as a workspace directory, but unaccounted: DSH 0.4 does not
    // infer workspace membership from the directory.
    session: { id: 'session-loose', cwd: projectPath, createdAt: 1700000001000, agentPreset: 'standard' },
    events: [],
  }],
])

const sessionController = {
  async create(request) {
    createRequests.push(request)
    createdCount += 1
    const sessionId = `session-created-${createdCount}`
    const workspaceId = request.workspaceId
    const owner = workspaceId ? workspaceById.get(workspaceId) : null
    const cwd = owner ? environmentStore.mainDirectory(owner.defaultEnvironmentId) : request.cwd
    if (owner) accounts.set(sessionId, owner)
    logs.set(sessionId, {
      session: { id: sessionId, cwd, createdAt: 1700000000000, agentPreset: request.agentPreset ?? 'standard' },
      events: [],
    })
    return { sessionId, agentPreset: request.agentPreset ?? 'standard' }
  },
  async prompt(request) {
    promptRequests.push(request)
    if (failPrompts.delete(request.requestId)) {
      const error = new Error('simulated admission failure')
      error.code = 'gateway/internal'
      throw error
    }
    if (request.sessionId === 'session-missing') {
      const error = new Error('session missing')
      error.code = 'session/not-found'
      throw error
    }
    return { accepted: true }
  },
  async selectModel() { return { selected: {} } },
  async cancel(request) {
    if (request.sessionId === 'session-missing') {
      const error = new Error('session missing')
      error.code = 'session/not-found'
      throw error
    }
    return { accepted: true }
  },
  async list() {
    return {
      items: [{
        sessionId: 'session-old',
        cwd: projectPath,
        running: false,
        blank: false,
        updatedAt: 1700000000000,
        agentAvailable: true,
      }, {
        sessionId: 'session-loose',
        cwd: projectPath,
        running: false,
        blank: false,
        updatedAt: 1700000001000,
        agentAvailable: true,
      }],
    }
  },
}
const sessionQuery = {
  async readSession(sessionId) {
    const snapshot = logs.get(sessionId)
    if (!snapshot) {
      const error = new Error('not found')
      error.code = 'NOT_FOUND'
      throw error
    }
    return snapshot
  },
  async readTitle(sessionId) {
    if (sessionId === 'session-old') return { title: 'Existing task' }
    if (sessionId === 'session-loose') return { title: 'Ungrouped task' }
    return { title: 'Created task' }
  },
}
const services = {
  workspaceRegistry,
  // Deliberately kept even though it is no longer a valid new-task target:
  // createTask must never fall back to this directory.
  workingDirectory: { defaultDirectory: looseDirectory },
}
const ctx = {
  sessionController,
  sessionQuery,
  get: (name) => services[name],
}

const bridge = await createBridge({ ctx, env: { ledgerPath: join(root, 'idempotency.json') } })
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  bridge.handle(req, res, url, url.pathname).catch((error) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'test-dispatch-failed', detail: String(error) }))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: payload === null ? {} : { 'content-type': 'application/json', 'content-length': payload.length },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, headers: res.headers, body: text.trim() === '' ? null : JSON.parse(text) })
      })
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

function callRaw(method, path, raw) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(raw, 'utf8')
    const req = http.request({
      host: '127.0.0.1', port, path, method,
      headers: { 'content-type': 'application/json', 'content-length': payload.length },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, headers: res.headers, body: text.trim() === '' ? null : JSON.parse(text) })
      })
    })
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

try {
  // Registered workspace inventory.
  let response = await call('GET', '/workspaces')
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.count, 4)
  assert.equal(response.body.workspaces[0].id, 'ws-project')
  assert.equal(response.body.workspaces[0].title, 'Demo Project')
  assert.equal(response.body.workspaces[0].path, projectPath)
  assert.deepEqual(response.body.workspaces[0].directories, [projectPath])
  assert.equal(response.body.workspaces[0].status, 'ok')
  assert.equal(response.body.workspaces[0].sessionCount, 1)
  assert.equal(response.body.workspaces[1].status, 'missing-dir')
  assert.equal(response.body.workspaces[2].path, sharedPath)
  assert.deepEqual(response.body.workspaces[2].directories, [sharedPath, projectPath])

  // Workspace id only: the controller receives workspaceId, never cwd.
  response = await call('POST', '/tasks', { task: 'review the project', workspaceId: 'ws-project' })
  assert.equal(response.status, 200)
  assert.deepEqual(createRequests.at(-1), { workspaceId: 'ws-project' })
  assert.equal(response.body.workspaceId, 'ws-project')
  assert.equal(response.body.workspaceTitle, 'Demo Project')
  assert.equal(response.body.workspacePath, projectPath)
  assert.equal(response.body.workspaceBound, true)
  assert.equal(response.body.cwd, projectPath)
  assert.deepEqual(response.body.warnings, [])
  assert.equal(promptRequests.at(-1).content[0].text, 'review the project')

  // Registered cwd: automatically upgraded to the owning workspace id.
  response = await call('POST', '/tasks', { task: 'registered cwd', cwd: projectPath })
  assert.equal(response.status, 200)
  assert.deepEqual(createRequests.at(-1), { workspaceId: 'ws-project' })
  assert.equal(response.body.workspaceBound, true)
  assert.deepEqual(response.body.warnings, [])

  // Both named and consistent: allowed and still creates by workspace id only.
  response = await call('POST', '/tasks', { task: 'both consistent', workspaceId: 'ws-project', cwd: projectPath })
  assert.equal(response.status, 200)
  assert.deepEqual(createRequests.at(-1), { workspaceId: 'ws-project' })
  assert.equal(response.body.workspaceBound, true)

  // Both named but inconsistent: rejected before creating anything.
  let before = createRequests.length
  response = await call('POST', '/tasks', { task: 'both conflict', workspaceId: 'ws-project', cwd: loosePath })
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'workspace-cwd-mismatch')
  assert.equal(createRequests.length, before)

  // Unregistered directory is only reachable through an explicit cwd fallback.
  response = await call('POST', '/tasks', { task: 'loose directory', cwd: loosePath })
  assert.equal(response.status, 200)
  assert.deepEqual(createRequests.at(-1), { cwd: loosePath })
  assert.equal(response.body.workspaceId, null)
  assert.equal(response.body.workspaceBound, false)
  assert.equal(response.body.warnings.length, 1)
  assert.match(response.body.warnings[0], /does not start a registered DSH workspace/i)

  // DSH 0.4 allows several Workspaces to start in one directory. cwd alone is
  // then ambiguous and rejected; an explicit id chooses the intended owner.
  before = createRequests.length
  response = await call('POST', '/tasks', { task: 'ambiguous directory', cwd: sharedPath })
  assert.equal(response.status, 409)
  assert.equal(response.body.error, 'workspace-cwd-ambiguous')
  assert.match(response.body.detail, /Shared A \(ws-shared-a\)/)
  assert.match(response.body.detail, /Shared B \(ws-shared-b\)/)
  assert.equal(createRequests.length, before)
  response = await call('POST', '/tasks', { task: 'choose shared B', workspaceId: 'ws-shared-b' })
  assert.equal(response.status, 200)
  assert.deepEqual(createRequests.at(-1), { workspaceId: 'ws-shared-b' })
  assert.equal(response.body.workspaceId, 'ws-shared-b')
  assert.equal(response.body.workspacePath, sharedPath)
  assert.equal(response.body.cwd, sharedPath)
  response = await call('POST', '/tasks', {
    task: 'choose shared A with matching main directory',
    workspaceId: 'ws-shared-a',
    cwd: sharedPath,
  })
  assert.equal(response.status, 200)
  assert.deepEqual(createRequests.at(-1), { workspaceId: 'ws-shared-a' })
  assert.equal(response.body.workspacePath, sharedPath)

  // No implicit current directory / defaultDirectory fallback.
  before = createRequests.length
  response = await call('POST', '/tasks', { task: 'nowhere' })
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'missing-workspace-target')
  assert.equal(createRequests.length, before)

  // Unknown workspace id and a registered workspace with a missing directory.
  response = await call('POST', '/tasks', { task: 'bad id', workspaceId: 'ws-unknown' })
  assert.equal(response.status, 404)
  assert.equal(response.body.error, 'workspace-not-found')
  response = await call('POST', '/tasks', { task: 'missing dir', workspaceId: 'ws-missing' })
  assert.equal(response.status, 409)
  assert.equal(response.body.error, 'workspace-unavailable')
  assert.equal(createRequests.length, before)

  // Bad cwd shapes are rejected.
  response = await call('POST', '/tasks', { task: 'relative', cwd: 'relative-dir' })
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'invalid-cwd')
  response = await call('POST', '/tasks', { task: 'missing dir cwd', cwd: join(root, 'does-not-exist') })
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'invalid-cwd')

  // Session listings and statuses identify their registered workspace.
  response = await call('GET', '/sessions?limit=20')
  assert.equal(response.status, 200)
  assert.equal(response.body.sessions[0].workspaceId, 'ws-project')
  assert.equal(response.body.sessions[0].workspaceTitle, 'Demo Project')
  assert.equal(response.body.sessions[0].workspaceBound, true)
  assert.equal(response.body.sessions[1].sessionId, 'session-loose')
  assert.equal(response.body.sessions[1].workspaceId, null)
  assert.equal(response.body.sessions[1].workspaceBound, false)
  response = await call('GET', '/tasks/session-old')
  assert.equal(response.status, 200)
  assert.equal(response.body.workspaceId, 'ws-project')
  assert.equal(response.body.workspaceBound, true)
  assert.equal(response.body.title, 'Existing task')
  response = await call('GET', '/tasks/session-loose')
  assert.equal(response.status, 200)
  assert.equal(response.body.cwd, projectPath)
  assert.equal(response.body.workspaceId, null)
  assert.equal(response.body.workspaceBound, false)
  assert.equal(response.body.title, 'Ungrouped task')

  // Prompt follows up the same session; no new create call.
  before = createRequests.length
  response = await call('POST', '/tasks/session-old/prompt', { task: 'follow up' })
  assert.equal(response.status, 200)
  assert.equal(response.body.sessionId, 'session-old')
  assert.equal(createRequests.length, before)

  // DSH RemoteError codes map to stable HTTP codes instead of 500.
  response = await call('POST', '/tasks/session-missing/prompt', { task: 'hello' })
  assert.equal(response.status, 404)
  assert.equal(response.body.error, 'session-not-found')
  response = await call('POST', '/tasks/session-missing/cancel', {})
  assert.equal(response.status, 404)
  assert.equal(response.body.error, 'session-not-found')

  // Malformed input is a 4xx client error, without a stack in the response.
  response = await callRaw('POST', '/tasks', 'null')
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'invalid-body')
  assert.equal('stack' in response.body, false)
  response = await callRaw('POST', '/tasks', '{broken')
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'invalid-json')
  response = await call('GET', '/tasks/%E0%A4%A')
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'invalid-session-id')
  response = await call('POST', '/workspaces')
  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'GET')
  response = await call('POST', '/tasks', { task: 'bad model', workspaceId: 'ws-project', model: { provider: 'x' } })
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'invalid-model')
  response = await call('POST', '/tasks/session-old/prompt', { task: 'bad mode', mode: 'nonsense' })
  assert.equal(response.status, 400)
  assert.equal(response.body.error, 'invalid-mode')

  // Registry lookup failure is surfaced, never downgraded to an ungrouped
  // successful task creation.
  before = createRequests.length
  registryFailure = true
  response = await call('POST', '/tasks', { task: 'registry down', cwd: loosePath })
  registryFailure = false
  assert.equal(response.status, 500)
  assert.equal(response.body.error, 'internal-error')
  assert.equal(createRequests.length, before)

  // Idempotent retry of a caller-keyed create returns the original session and
  // does not create or prompt again.
  const idemBody = { task: 'idempotent task', workspaceId: 'ws-project', requestId: 'req-idem-1' }
  before = createRequests.length
  const promptsBefore = promptRequests.length
  response = await call('POST', '/tasks', idemBody)
  assert.equal(response.status, 200)
  assert.equal(response.body.replayed, undefined)
  const firstSession = response.body.sessionId
  assert.equal(createRequests.length, before + 1)
  assert.equal(promptRequests.length, promptsBefore + 1)
  assert.equal(promptRequests.at(-1).requestId, 'req-idem-1')
  response = await call('POST', '/tasks', idemBody)
  assert.equal(response.status, 200)
  assert.equal(response.body.replayed, true)
  assert.equal(response.body.sessionId, firstSession)
  assert.equal(createRequests.length, before + 1)
  assert.equal(promptRequests.length, promptsBefore + 1)
  response = await call('POST', '/tasks', { ...idemBody, task: 'different task' })
  assert.equal(response.status, 409)
  assert.equal(response.body.error, 'idempotency-conflict')

  // Admission failure leaves a recoverable pending record: the error carries
  // the created session/request ids, and the same requestId retries admission
  // on that same session instead of creating another one.
  const failBody = { task: 'retry admission', workspaceId: 'ws-project', requestId: 'req-fail-1' }
  before = createRequests.length
  failPrompts.add('req-fail-1')
  response = await call('POST', '/tasks', failBody)
  assert.equal(response.status, 500)
  assert.equal(response.body.created, true)
  assert.equal(response.body.admitted, false)
  assert.equal(response.body.requestId, 'req-fail-1')
  assert.ok(response.body.sessionId)
  const pendingSession = response.body.sessionId
  assert.equal(createRequests.length, before + 1)
  response = await call('POST', '/tasks', failBody)
  assert.equal(response.status, 200)
  assert.equal(response.body.replayed, true)
  assert.equal(response.body.sessionId, pendingSession)
  assert.equal(createRequests.length, before + 1)

  console.log('bridge: all checks passed')
} finally {
  await new Promise((resolve) => server.close(resolve))
  rmSync(root, { recursive: true, force: true })
}
