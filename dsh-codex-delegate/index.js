/**
 * @local/dsh-codex-delegate — Host bootstrap plugin.
 *
 * The Desktop app runs this plugin inside its Host process. It registers one
 * authenticated local HTTP route (`/codex-delegate`) on the Web GUI's server so
 * a trusted local program (Codex) can create Sessions in the *running* app,
 * submit prompts, and read results without a separate headless process.
 *
 * This file is deliberately small and stable:
 *   1. own the HTTP route, bearer-token auth, and request dispatch;
 *   2. publish a discovery file (`~/.dsh/codex-delegate.json`) carrying the
 *      live origin + token, removed when the plugin unloads;
 *   3. load the actual bridge implementation from `impl.js` and support a
 *      token-protected `POST /admin/reload` that re-imports it with a fresh
 *      module generation (no app restart, no reinstall).
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'codex-delegate'
export const inject = ['webServer', 'sessionController', 'sessionQuery', 'workspaceRegistry']

/** Route prefix shared with `impl.js`. */
const API_PREFIX = '/codex-delegate'
/** Discovery file the external client reads: live origin + bearer token. */
const DISCOVERY_PATH = join(homedir(), '.dsh', 'codex-delegate.json')
/** Process-wide lock shared across module generations so cleanup cannot race a newer publish. */
const DISCOVERY_LOCK = Symbol.for('@local/dsh-codex-delegate/discovery-lock')

function withDiscoveryLock(operation) {
  const previous = globalThis[DISCOVERY_LOCK] ?? Promise.resolve()
  const run = previous.catch(() => {}).then(operation)
  globalThis[DISCOVERY_LOCK] = run.then(() => undefined, () => undefined)
  return run
}

/** Send one JSON response and end the request. */
function jsonBody(res, status, payload) {
  const body = `${JSON.stringify(payload)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

/** Whether an `Origin` header names this machine's loopback. */
function isLoopbackOrigin(value) {
  if (typeof value !== 'string' || value === '') return false
  try {
    const url = new URL(value)
    return url.hostname === '127.0.0.1'
      || url.hostname === 'localhost'
      || url.hostname === '::1'
      || url.hostname === '[::1]'
  } catch {
    return false
  }
}

/** Whether a socket peer address names this machine's loopback. */
function isLoopbackAddress(value) {
  if (typeof value !== 'string' || value === '') return false
  const address = value.toLowerCase()
  return address === '::1'
    || address === '127.0.0.1'
    || address.startsWith('127.')
    || address.startsWith('::ffff:127.')
}

/** Whether a Host header names a loopback authority (guards against DNS rebinding). */
function isLoopbackHost(value) {
  if (typeof value !== 'string' || value === '') return false
  try {
    return isLoopbackOrigin(`http://${value}`)
  } catch {
    return false
  }
}

/**
 * Source checks before bearer authentication. Returns an error code for a
 * rejected request, or null when the peer, Host and Origin are all local.
 */
export function requestRejection(req) {
  const peer = req.socket?.remoteAddress
  if (peer !== undefined && peer !== null && peer !== '' && !isLoopbackAddress(peer)) return 'forbidden-source'
  const origin = req.headers?.origin
  if (origin !== undefined && origin !== null && !isLoopbackOrigin(origin)) return 'forbidden-origin'
  const host = req.headers?.host
  if (host !== undefined && host !== null && host !== '' && !isLoopbackHost(host)) return 'forbidden-host'
  return null
}

/** Bearer-only request authentication; query-string tokens are never accepted. */
export function isAuthorizedRequest(req, token) {
  const header = req.headers?.authorization
  let presented = ''
  if (typeof header === 'string' && header.length > 7 && header.slice(0, 7).toLowerCase() === 'bearer ') {
    presented = header.slice(7).trim()
  }
  if (presented === '' || presented.length !== token.length) return false
  try {
    return timingSafeEqual(Buffer.from(presented, 'utf8'), Buffer.from(token, 'utf8'))
  } catch {
    return false
  }
}

/** The named route registered on the host WebServer. */
export function bridgeRoute(handler) {
  return {
    kind: 'prefix',
    path: API_PREFIX,
    // The host's default route policy is `required` (a browser Peer or login
    // cookie). This bridge is for trusted local programs and authenticates
    // every request with its own per-activation bearer token instead, so it
    // explicitly opts out of the browser-credential gate. The host's source
    // checks still apply, and the handler repeats loopback checks itself.
    auth: 'anonymous',
    handler,
  }
}

/** Atomically publish a file so concurrent readers never observe a partial write. */
async function writeFileAtomic(path, content) {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await fsp.writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 })
    await fsp.rename(temporary, path)
    try {
      await fsp.chmod(path, 0o600)
    } catch {
      /* Windows profiles use their own ACLs; the mode is best-effort there. */
    }
  } catch (error) {
    try {
      await fsp.unlink(temporary)
    } catch {
      /* the temporary file was never created */
    }
    throw error
  }
}

/**
 * Mount the bridge: route, discovery file, implementation loader.
 * @param ctx - plugin context carrying the web server and session services.
 * @param config - reserved; this plugin currently takes no configuration.
 */
export function apply(ctx, config = {}) {
  const token = randomBytes(32).toString('hex')
  const instanceId = randomBytes(8).toString('hex')
  const startedAt = new Date().toISOString()
  const state = {
    generation: 0,
    bridge: undefined,
    error: 'bridge not loaded yet',
    loadedAt: null,
    stopping: false,
    discovered: false,
    discoveryError: null,
    lastReloadError: null,
  }
  let reloadChain = Promise.resolve()

  /** Publish the discovery file once `getOrigin()` is available. */
  const discover = async () => {
    let origin
    try {
      origin = ctx.webServer.getOrigin()
    } catch {
      state.discoveryError = 'origin-not-ready'
      return false
    }
    const payload = {
      schema: 1,
      kind: 'dsh-codex-delegate',
      apiBase: `${origin}${API_PREFIX}`,
      apiPrefix: API_PREFIX,
      origin,
      token,
      instanceId,
      pid: process.pid,
      profile: process.env.DSH_PROFILE ?? null,
      startedAt,
      moduleUrl: import.meta.url,
      discoveryPath: DISCOVERY_PATH,
    }
    await withDiscoveryLock(async () => {
      if (state.stopping) return
      await fsp.mkdir(join(homedir(), '.dsh'), { recursive: true })
      await writeFileAtomic(DISCOVERY_PATH, `${JSON.stringify(payload, null, 2)}\n`)
    })
    if (state.stopping) return false
    state.discoveryError = null
    return true
  }

  /** Retry discovery until it succeeds, logging a changed failure once. */
  const tryDiscover = () => {
    discover().then((ok) => {
      if (ok) state.discovered = true
    }).catch((error) => {
      const text = String(error?.message ?? error)
      if (state.discoveryError !== text) {
        state.discoveryError = text
        console.warn('[codex-delegate] discovery file write failed:', text)
      }
    })
  }

  /** Remove the discovery file only while it still carries this instance's token. */
  const removeDiscovery = async () => {
    await withDiscoveryLock(async () => {
      try {
        const raw = await fsp.readFile(DISCOVERY_PATH, 'utf8')
        const parsed = JSON.parse(raw)
        if (parsed?.token !== token) return
        await fsp.unlink(DISCOVERY_PATH)
      } catch {
        /* already gone or unreadable: nothing to clean up */
      }
    })
  }

  /**
   * Import (or re-import) the bridge implementation.
   * The query string is the cache-busting generation: a successful reload never
   * restarts the app and never needs a reinstall.
   */
  const loadImplOnce = async () => {
    state.generation += 1
    const url = new URL('./impl.js', import.meta.url)
    url.searchParams.set('generation', String(state.generation))
    url.searchParams.set('at', String(Date.now()))
    try {
      const mod = await import(url.href)
      if (typeof mod.createBridge !== 'function') {
        throw new Error('impl.js does not export createBridge()')
      }
      const bridge = await mod.createBridge({
        ctx,
        env: {
          instanceId,
          ledgerPath: join(homedir(), '.dsh', 'codex-delegate-idempotency.json'),
        },
      })
      const previous = state.bridge
      state.bridge = bridge
      state.error = null
      state.lastReloadError = null
      state.loadedAt = new Date().toISOString()
      if (previous?.dispose) {
        try {
          await previous.dispose()
        } catch {
          /* a failing old generation must not block the new one */
        }
      }
      return { ok: true, generation: state.generation, loadedAt: state.loadedAt }
    } catch (error) {
      const detail = String(error?.stack ?? error)
      state.lastReloadError = detail
      if (state.bridge === undefined) state.error = detail
      return { ok: false, generation: state.generation, error: detail }
    }
  }

  /** Reloads run strictly one at a time, so an older import cannot overwrite a newer one. */
  const loadImpl = () => {
    const run = reloadChain.catch(() => {}).then(() => loadImplOnce())
    reloadChain = run.then(() => undefined, () => undefined)
    return run
  }

  const health = async () => {
    let diskError = null
    let fileInstanceId = null
    try {
      const raw = await fsp.readFile(DISCOVERY_PATH, 'utf8')
      const parsed = JSON.parse(raw)
      fileInstanceId = typeof parsed?.instanceId === 'string' ? parsed.instanceId : null
      if (parsed?.kind !== 'dsh-codex-delegate' || parsed?.schema !== 1) {
        diskError = 'discovery-invalid'
      } else if (parsed.token !== token || fileInstanceId !== instanceId) {
        diskError = 'discovery-stale'
      }
    } catch (error) {
      diskError = error?.code === 'ENOENT' ? 'discovery-missing' : 'discovery-unreadable'
    }
    const published = diskError === null
    const ready = state.bridge !== undefined
      && state.error === null
      && state.discoveryError === null
      && published
      && !state.stopping
    return {
      ok: ready,
      kind: 'dsh-codex-delegate',
      app: 'deepseek-harness-desktop',
      instanceId,
      origin: (() => {
        try {
          return ctx.webServer.getOrigin()
        } catch {
          return null
        }
      })(),
      apiBase: (() => {
        try {
          return `${ctx.webServer.getOrigin()}${API_PREFIX}`
        } catch {
          return null
        }
      })(),
      pid: process.pid,
      profile: process.env.DSH_PROFILE ?? null,
      startedAt,
      discoveryPath: DISCOVERY_PATH,
      impl: {
        loaded: state.bridge !== undefined,
        ready,
        generation: state.generation,
        loadedAt: state.loadedAt,
        error: state.error,
        reloadError: state.lastReloadError,
      },
      discovery: {
        path: DISCOVERY_PATH,
        published,
        instanceId: fileInstanceId,
        error: diskError ?? state.discoveryError,
      },
    }
  }

  const methodNotAllowed = (res, allowed) => jsonBody(res, 405, { ok: false, error: 'method-not-allowed', allowed })

  /** Authenticated dispatch for everything below the route prefix. */
  const handle = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const rejection = requestRejection(req)
    if (rejection !== null) {
      jsonBody(res, 403, { ok: false, error: rejection })
      return
    }
    if (!isAuthorizedRequest(req, token)) {
      jsonBody(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const sub = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname
    if (sub === '' || sub === '/' || sub === '/health' || sub === '/health/') {
      if (req.method !== 'GET') {
        methodNotAllowed(res, ['GET'])
        return
      }
      jsonBody(res, 200, await health())
      return
    }
    if (sub === '/admin/reload' || sub === '/admin/reload/') {
      if (req.method !== 'POST') {
        methodNotAllowed(res, ['POST'])
        return
      }
      const result = await loadImpl()
      jsonBody(res, result.ok ? 200 : 500, result)
      return
    }
    if (state.bridge === undefined) {
      jsonBody(res, 503, {
        ok: false,
        error: 'bridge-not-loaded',
        detail: state.error,
        generation: state.generation,
      })
      return
    }
    await state.bridge.handle(req, res, url, sub)
  }

  // Retry discovery until the listener publishes its origin (usually instant).
  const discoveryTimer = setInterval(() => {
    if (state.stopping || state.discovered) {
      clearInterval(discoveryTimer)
      return
    }
    tryDiscover()
  }, 400)
  discoveryTimer.unref?.()
  tryDiscover()

  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register(bridgeRoute((req, res) => {
      handle(req, res).catch((error) => {
        if (res.headersSent) {
          try {
            res.destroy()
          } catch {
            /* socket already gone */
          }
          return
        }
        jsonBody(res, 500, { ok: false, error: 'internal-error', detail: String(error?.stack ?? error) })
      })
    }))
    void loadImpl().then((result) => {
      if (!result.ok) console.warn('[codex-delegate] implementation load failed:', result.error)
    })
    return () => {
      state.stopping = true
      clearInterval(discoveryTimer)
      disposeRoute()
      const bridge = state.bridge
      state.bridge = undefined
      void (async () => {
        try {
          await bridge?.dispose?.()
        } catch {
          /* best-effort teardown */
        }
        await removeDiscovery()
      })()
    }
  }, 'codex-delegate: local HTTP bridge')
}
