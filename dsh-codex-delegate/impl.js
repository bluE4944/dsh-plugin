/**
 * @local/dsh-codex-delegate — bridge implementation.
 *
 * Loaded by `index.js` through a cache-busting dynamic import, so this file can
 * be reloaded in place (`POST /codex-delegate/admin/reload`) without restarting
 * the Desktop app or reinstalling the plugin.
 *
 * Contract: the bridge is stateless. Every answer derives from the durable
 * Session log (`sessionQuery.readSession`), so a plugin reload — or the app
 * restarting between a submit and a poll — never loses a task.
 */
import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

/** Statuses after which a task will not change any more. */
const TERMINAL_STATUSES = new Set([
  'completed', 'failed', 'cancelled', 'max-tokens', 'blocked', 'interrupted', 'forked', 'unknown',
])

/** Largest request body we accept, so a stray client cannot exhaust the Host. */
const MAX_BODY_BYTES = 512 * 1024
/** Default and maximum wait durations in milliseconds. */
const DEFAULT_WAIT_MS = 120_000
const MAX_WAIT_MS = 600_000

// ---------------------------------------------------------------------------
// Pure analysis: derive task state from the durable session event log.
// ---------------------------------------------------------------------------

function eventTurn(event) {
  const turn = event?.data?.turn
  return typeof turn === 'number' ? turn : undefined
}

/** Join the text blocks of one stored message. Tolerant of both shapes. */
function messageText(message) {
  if (!message) return ''
  if (typeof message === 'string') return message
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/**
 * Locate the prompt that opened the current task.
 * A Remote prompt's durable user message carries the request id as the user
 * source's `rpcId`; messages injected by plugins do not. Fall back to the last
 * user message when no marked one exists (older logs or non-RPC paths).
 */
function promptIndexOf(events) {
  let marked = -1
  let anyUser = -1
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (event?.type !== 'user/message') continue
    anyUser = i
    const source = event?.data?.source
    if (source && typeof source === 'object' && source.rpcId !== undefined && source.rpcId !== null) marked = i
  }
  if (marked >= 0) return { index: marked, source: 'rpc' }
  if (anyUser >= 0) return { index: anyUser, source: 'user' }
  return { index: -1, source: null }
}

/**
 * Locate the newest Remote prompt — including one that is still only queued.
 * The inbox insertion commits at admission and already carries the message id /
 * rpc id, while the surface `user/message` event is only appended when the turn
 * reaches its step. Preferring the insertion keeps a queued follow-up visible as
 * the current task instead of reporting the previous turn's completion.
 */
function promptReference(events) {
  let inboxIndex = -1
  let identity = null
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (event?.type !== 'agent/inbox/spliced') continue
    const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
    for (const message of inserted) {
      const rpcId = message?.source?.rpcId
      if (typeof rpcId === 'string' && rpcId !== '') {
        inboxIndex = i
        identity = {
          id: typeof message.id === 'string' ? message.id : null,
          rpcId,
        }
      }
    }
  }
  if (inboxIndex >= 0) return { kind: 'inbox', index: inboxIndex, identity, source: 'rpc' }
  const surface = promptIndexOf(events)
  return {
    kind: 'surface',
    index: surface.index,
    identity: surface.index >= 0 ? promptMessageIdentity(events[surface.index]) : null,
    source: surface.source,
  }
}

/** The durable message identity carried by a user/message event. */
function promptMessageIdentity(event) {
  const data = event?.data
  return {
    id: typeof data?.id === 'string' ? data.id : null,
    rpcId: typeof data?.source?.rpcId === 'string' ? data.source.rpcId : null,
  }
}

/**
 * Find the `agent/inbox/spliced` insertion that enqueued the prompt message.
 * The inbox insert commits before the surface `user/message` event and carries
 * the same message id / rpc id, which is how the prompt is tied to its turn.
 */
function inboxInsertionIndex(events, promptIndex, identity) {
  const matches = (event) => {
    if (event?.type !== 'agent/inbox/spliced') return false
    const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
    return inserted.some((message) => {
      if (identity.id !== null && message?.id === identity.id) return true
      if (identity.rpcId !== null && message?.source?.rpcId === identity.rpcId) return true
      return false
    })
  }
  for (let i = promptIndex; i >= 0; i -= 1) {
    if (matches(events[i])) return i
  }
  for (let i = promptIndex + 1; i < events.length; i += 1) {
    if (matches(events[i])) return i
  }
  return -1
}

/**
 * The turn that claims the prompt message.
 * The loop claims inbox work by a removal splice; the open turn at that point
 * is the turn that will process the prompt. A message admitted while another
 * turn is still running is claimed by the *next* turn, which is why this reads
 * the claim instead of assuming the open turn at admission time is the answer.
 * DSH 0.4 logs inbox changes as splice counts, not removed message lists.
 * A pure deletion (no `outcome`) is a claim. A removal carrying
 * `outcome: 'canceled'` is a queue discard and must never be reported as a
 * claim. `next-step` input (steer) is claimed by the already-open turn at a
 * later step; `next-turn` input is claimed by a turn opened after insertion.
 * The message must also surface as a `user/message` with the same identity.
 */
function promptDisposition(events, insertionIndex, identity) {
  const queues = new Map()
  const matches = (message) => {
    if (typeof message === 'string') return message === identity?.id || message === identity?.rpcId
    if (!message || typeof message !== 'object' || identity === null) return false
    return (identity.id !== null && message.id === identity.id)
      || (identity.rpcId !== null && message.source?.rpcId === identity.rpcId)
  }
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (event?.type !== 'agent/inbox/spliced') continue
    const data = event.data ?? {}
    const target = typeof data.target === 'string' ? data.target : ''
    const queue = queues.get(target) ?? []
    const inserted = Array.isArray(data.inserted) ? data.inserted : []
    const requestedStart = typeof data.start === 'number' && Number.isFinite(data.start) ? Math.trunc(data.start) : 0
    const start = Math.min(Math.max(0, requestedStart), queue.length)
    const removedFromQueue = typeof data.removedCount === 'number' ? Math.max(0, Math.trunc(data.removedCount)) : 0
    // Splice semantics: removal happens at `start`, then inserted messages take
    // that position. DSH 0.4 records only the removed count.
    const splicedOut = removedFromQueue > 0 ? queue.slice(start, start + removedFromQueue) : []
    queue.splice(start, removedFromQueue, ...inserted)
    queues.set(target, queue)
    if (i <= insertionIndex || splicedOut.length === 0) continue
    if (identity === null || identity === undefined || !splicedOut.some(matches)) continue
    // Ordinary queue removal is cancellation, never a claim.
    if (data.outcome !== undefined && data.outcome !== null) {
      if (data.outcome === 'canceled') return { kind: 'canceled' }
      continue
    }
    const turn = openTurnBefore(events, i)
    if (turn === null) continue
    // A message is claimed by a turn opened after it was admitted. A removal
    // inside the already-open earlier turn is a queue edit/discard, not a
    // claim of this prompt (which belongs to the next turn).
    const claimStart = turnStartBeforeEnd(events, i + 1, turn)
    const steered = target === 'next-step'
    if (!steered && claimStart <= insertionIndex) continue
    let surfaced = false
    for (let j = insertionIndex + 1; j < events.length; j += 1) {
      const candidate = events[j]
      if (candidate?.type !== 'user/message') continue
      const message = candidate.data
      if ((identity.id !== null && message?.id === identity.id)
        || (identity.rpcId !== null && message?.source?.rpcId === identity.rpcId)) {
        surfaced = true
        break
      }
    }
    if (!surfaced) continue
    return { kind: 'claimed', turn }
  }
  return { kind: 'queued' }
}

/** Fold the turn that owns the current prompt into a terminal result. */
function terminalForTurn(events, taskTurn, fromIndex) {
  let endIndex = -1
  for (let i = fromIndex + 1; i < events.length; i += 1) {
    if (events[i]?.type === 'turn/end' && eventTurn(events[i]) === taskTurn) {
      endIndex = i
      break
    }
  }
  if (endIndex < 0) return null
  let text = ''
  let usage = null
  let reason = null
  const toolCalls = []
  let toolErrors = 0
  let lastTool = null
  for (let i = fromIndex; i <= endIndex; i += 1) {
    const event = events[i]
    if (!event) continue
    if (event.type === 'assistant/message' && eventTurn(event) === taskTurn) {
      const joined = messageText(event.data?.message)
      if (joined !== '') text = joined
      if (event.data?.usage) usage = event.data.usage
    } else if (event.type === 'tool/call' && eventTurn(event) === taskTurn) {
      const toolName = typeof event.data?.name === 'string' ? event.data.name : 'unknown-tool'
      toolCalls.push(toolName)
      lastTool = toolName
    } else if (event.type === 'tool/result' && eventTurn(event) === taskTurn && isToolError(event)) {
      toolErrors += 1
    } else if (event.type === 'turn/end' && eventTurn(event) === taskTurn) {
      reason = event.data?.reason ?? null
    }
  }
  const endEvent = events[endIndex]
  const startEvent = events[fromIndex]
  const startTime = typeof startEvent?.time === 'number' ? startEvent.time : null
  const endTime = typeof endEvent?.time === 'number' ? endEvent.time : null
  return {
    status: statusOfReason(reason),
    result: {
      text,
      reason,
      error: reason?.kind === 'error' ? reason.error ?? null : null,
      usage,
      toolCalls: toolCalls.slice(0, 50),
      toolCount: toolCalls.length,
      toolErrors,
      lastTool,
    },
    progress: {
      turn: taskTurn,
      step: null,
      lastEventType: endEvent?.type ?? null,
      lastEventTime: endTime,
      eventCount: events.length,
      promptTime: startTime,
      durationMs: startTime !== null && endTime !== null ? Math.max(0, endTime - startTime) : null,
    },
  }
}

/** Turn left open (started, not yet ended) at or before `boundaryIndex`. */
function openTurnBefore(events, boundaryIndex) {
  let open = null
  for (let i = 0; i <= boundaryIndex; i += 1) {
    const event = events[i]
    if (event?.type === 'turn/start') {
      open = eventTurn(event) ?? 0
    } else if (event?.type === 'turn/end') {
      const turn = eventTurn(event)
      if (open !== null && turn === open) open = null
    }
  }
  return open
}

function firstIndexAfter(events, fromIndex, predicate) {
  for (let i = fromIndex + 1; i < events.length; i += 1) {
    if (predicate(events[i], i)) return i
  }
  return -1
}

function turnStartBeforeEnd(events, endIndex, turn) {
  for (let i = endIndex - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'turn/start' && (eventTurn(event) ?? 0) === turn) return i
  }
  return -1
}

/** Fold one turn's assistant text, usage, tools, and terminal reason. */
function collectTurn(events, fromIndex, endIndex, turn) {
  let text = ''
  let usage = null
  let reason = null
  const toolCalls = []
  let toolErrors = 0
  let lastTool = null
  for (let i = fromIndex; i <= endIndex; i += 1) {
    const event = events[i]
    if (!event) continue
    if (event.type === 'assistant/message') {
      const joined = messageText(event.data?.message)
      if (joined !== '') text = joined
      if (event.data?.usage) usage = event.data.usage
    } else if (event.type === 'turn/end') {
      if (turn === undefined || (eventTurn(event) ?? 0) === turn) reason = event.data?.reason ?? null
    } else if (event.type === 'tool/call') {
      const toolName = typeof event.data?.name === 'string' ? event.data.name : 'unknown-tool'
      toolCalls.push(toolName)
      lastTool = toolName
    } else if (event.type === 'tool/result' && isToolError(event)) {
      toolErrors += 1
    }
  }
  return { text, usage, reason, toolCalls, toolErrors, lastTool }
}

function statusOfReason(reason) {
  switch (reason?.kind) {
    case 'completed': return 'completed'
    case 'error': return 'failed'
    case 'aborted': return 'cancelled'
    case 'max-tokens': return 'max-tokens'
    case 'blocked': return 'blocked'
    case 'interrupted': return 'interrupted'
    case 'forked': return 'forked'
    default: return 'unknown'
  }
}

function isToolError(event) {
  const data = event?.data
  return (data?.error !== undefined && data?.error !== null) || data?.message?.isError === true
}

/** Progress facts for a still-running (or not-yet-claimed) prompt. */
function progressOf(events, promptIndex) {
  let turn = null
  let step = null
  let lastType = null
  let lastTime = null
  for (let i = promptIndex + 1; i < events.length; i += 1) {
    const event = events[i]
    if (!event) continue
    if (event.type === 'turn/start') turn = eventTurn(event) ?? null
    if (event.type === 'step/start') {
      turn = eventTurn(event) ?? turn
      const nextStep = event.data?.step
      if (typeof nextStep === 'number') step = nextStep
    }
    lastType = event.type
    lastTime = typeof event.time === 'number' ? event.time : null
  }
  return { turn, step, lastEventType: lastType, lastEventTime: lastTime, eventCount: events.length }
}

function terminalResult(events, startIndex, endIndex, promptIndex) {
  const turn = eventTurn(events[startIndex]) ?? eventTurn(events[endIndex]) ?? 0
  const collected = collectTurn(events, promptIndex, endIndex, turn)
  const endEvent = events[endIndex]
  const promptEvent = events[promptIndex]
  const promptTime = typeof promptEvent?.time === 'number' ? promptEvent.time : null
  const endTime = typeof endEvent?.time === 'number' ? endEvent.time : null
  return {
    status: statusOfReason(collected.reason),
    result: {
      text: collected.text,
      reason: collected.reason,
      error: collected.reason?.kind === 'error' ? collected.reason.error ?? null : null,
      usage: collected.usage,
      toolCalls: collected.toolCalls.slice(0, 50),
      toolCount: collected.toolCalls.length,
      toolErrors: collected.toolErrors,
      lastTool: collected.lastTool,
    },
    progress: {
      turn,
      step: null,
      lastEventType: endEvent?.type ?? null,
      lastEventTime: endTime,
      eventCount: events.length,
      promptTime,
      durationMs: promptTime !== null && endTime !== null ? Math.max(0, endTime - promptTime) : null,
    },
  }
}

function emptyResult() {
  return { text: '', reason: null, error: null, usage: null, toolCalls: [], toolCount: 0, toolErrors: 0, lastTool: null }
}

/**
 * Derive one task's state from a session event log.
 *
 * Preferred path: locate the prompt message's inbox insertion, then the turn
 * that claims it (the loop claims inbox work with a removal splice). That keeps
 * "queued behind a running turn" from being mistaken for the running turn's own
 * completion. Logs without inbox splices use the turn-start fallback.
 *
 * @param events - durable session events in ascending seq order.
 * @returns status vocabulary plus result and progress facts.
 */
export function analyzeEvents(events) {
  const list = Array.isArray(events) ? events : []
  const prompt = promptReference(list)
  const promptSeq = prompt.index >= 0 ? list[prompt.index]?.seq ?? null : null
  const base = { promptSeq, promptSource: prompt.source }
  if (prompt.index < 0) {
    return {
      status: 'blank',
      result: emptyResult(),
      progress: progressOf(list, -1),
      ...base,
    }
  }

  // Preferred path: inbox splice -> claimed turn -> that turn's terminal.
  const insertionIndex = prompt.kind === 'inbox'
    ? prompt.index
    : inboxInsertionIndex(list, prompt.index, prompt.identity)
  if (insertionIndex >= 0) {
    const disposition = promptDisposition(list, insertionIndex, prompt.identity)
    if (disposition.kind === 'canceled') {
      return {
        status: 'cancelled',
        result: { ...emptyResult(), reason: { kind: 'canceled' } },
        progress: progressOf(list, insertionIndex),
        ...base,
      }
    }
    if (disposition.kind === 'claimed') {
      const taskTurn = disposition.turn
      const terminal = terminalForTurn(list, taskTurn, insertionIndex)
      if (terminal !== null) return { ...terminal, ...base }
      let step = null
      for (let i = insertionIndex; i < list.length; i += 1) {
        const event = list[i]
        if (event?.type === 'step/start' && eventTurn(event) === taskTurn) {
          const nextStep = event.data?.step
          if (typeof nextStep === 'number') step = nextStep
        }
      }
      return {
        status: 'running',
        result: emptyResult(),
        progress: { ...progressOf(list, insertionIndex), turn: taskTurn, step },
        ...base,
      }
    }
    return {
      status: 'queued',
      result: emptyResult(),
      progress: progressOf(list, insertionIndex),
      queuedBehindTurn: openTurnBefore(list, list.length - 1),
      ...base,
    }
  }

  // Fallback for logs without inbox splices: the first turn started after the
  // prompt message, or an already-open turn that closes after it.
  const openTurn = openTurnBefore(list, prompt.index)
  const startIndex = firstIndexAfter(list, prompt.index, (event) => event?.type === 'turn/start')
  if (startIndex < 0) {
    // A turn that consumed the message in place (steer semantics) may already
    // have ended after the prompt without a later turn/start.
    let lastEnd = -1
    for (let i = prompt.index + 1; i < list.length; i += 1) {
      if (list[i]?.type === 'turn/end') lastEnd = i
    }
    if (lastEnd >= 0 && openTurn === null) {
      const turn = eventTurn(list[lastEnd])
      const start = turnStartBeforeEnd(list, lastEnd, turn)
      if (start >= 0) return { ...terminalResult(list, start, lastEnd, prompt.index), ...base }
    }
    // The turn that was already open when the prompt arrived may have closed
    // after the prompt; that closing turn consumed the message in place.
    if (openTurn !== null) {
      const closing = firstIndexAfter(
        list,
        prompt.index,
        (event) => event?.type === 'turn/end' && (eventTurn(event) ?? 0) === openTurn,
      )
      if (closing >= 0) {
        const start = turnStartBeforeEnd(list, closing, openTurn)
        if (start >= 0) return { ...terminalResult(list, start, closing, prompt.index), ...base }
      }
    }
    return {
      status: openTurn !== null ? 'running' : 'queued',
      result: emptyResult(),
      progress: progressOf(list, prompt.index),
      queuedBehindTurn: openTurnBefore(list, list.length - 1),
      ...base,
    }
  }
  const turn = eventTurn(list[startIndex]) ?? 0
  const endIndex = firstIndexAfter(list, startIndex, (event) => event?.type === 'turn/end' && eventTurn(event) === turn)
  if (endIndex < 0) {
    return {
      status: 'running',
      result: emptyResult(),
      progress: { ...progressOf(list, prompt.index), turn },
      ...base,
    }
  }
  return { ...terminalResult(list, startIndex, endIndex, prompt.index), ...base }
}

/** Whether a task status is final. */
export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(status)
}

// ---------------------------------------------------------------------------
// HTTP bridge bound to the live Host context.
// ---------------------------------------------------------------------------

function httpError(httpStatus, code, message) {
  const error = new Error(message)
  error.httpStatus = httpStatus
  error.httpCode = code
  return error
}

/** Map DSH RemoteError codes onto the bridge's stable HTTP/JSON boundary. */
function mapDshError(error) {
  if (typeof error?.httpStatus === 'number') return error
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = String(error?.message ?? error)
  switch (code) {
    case 'session/not-found': return httpError(404, 'session-not-found', message)
    case 'gateway/bad-request': return httpError(400, 'bad-request', message)
    case 'session/agent-busy': return httpError(409, 'session-agent-busy', message)
    case 'session/writer-held': return httpError(409, 'session-writer-held', message)
    case 'gateway/cancelled': return httpError(503, 'gateway-cancelled', message)
    default: return error
  }
}

function normalizeMode(value) {
  if (value === undefined || value === null || value === 'queue') return 'queue'
  if (value === 'steer') return 'steer'
  throw httpError(400, 'invalid-mode', 'mode must be "queue" or "steer"')
}

function normalizeRequestId(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value.trim())) {
    throw httpError(400, 'invalid-request-id', 'requestId must be 1-200 characters of letters, digits, dot, underscore, colon or hyphen')
  }
  return value.trim()
}

function normalizeModel(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)
    || typeof value.provider !== 'string' || value.provider.trim() === ''
    || typeof value.model !== 'string' || value.model.trim() === ''
    || (value.reasoningEffort !== undefined && value.reasoningEffort !== null && typeof value.reasoningEffort !== 'string')) {
    throw httpError(400, 'invalid-model', 'model must contain non-empty provider and model strings, with optional reasoningEffort')
  }
  return {
    provider: value.provider,
    model: value.model,
    ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort !== '' ? { reasoningEffort: value.reasoningEffort } : {}),
  }
}

function sendJson(res, status, payload) {
  if (res.headersSent) return
  const body = `${JSON.stringify(payload)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function preview(value, limit = 240) {
  if (typeof value !== 'string') return ''
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function formatEvent(event) {
  const out = { seq: event?.seq ?? null, type: event?.type ?? null, time: event?.time ?? null }
  if (!event) return out
  if (event.type === 'user/message') {
    out.text = preview(messageText(event.data))
    out.rpcId = event.data?.source?.rpcId ?? null
    out.messageId = event.data?.id ?? null
  } else if (event.type === 'assistant/message') {
    out.text = preview(messageText(event.data?.message))
  } else if (event.type === 'agent/inbox/spliced') {
    out.inbox = {
      target: event.data?.target ?? null,
      start: event.data?.start ?? null,
      inserted: Array.isArray(event.data?.inserted) ? event.data.inserted.length : 0,
      removed: typeof event.data?.removedCount === 'number'
        ? event.data.removedCount
        : (Array.isArray(event.data?.removed) ? event.data.removed.length : 0),
    }
  } else if (event.type === 'tool/call') {
    out.tool = event.data?.name ?? null
    out.arguments = preview(event.data?.arguments)
  } else if (event.type === 'tool/result') {
    out.isError = event.data?.message?.isError === true || event.data?.error !== undefined
    if (event.data?.error) out.error = preview(`${event.data.error.name ?? ''} ${event.data.error.code ?? ''} ${event.data.error.reason ?? ''}`.trim())
  } else if (event.type === 'turn/end') {
    out.reason = event.data?.reason ?? null
  } else if (event.type === 'step/start' || event.type === 'step/end') {
    out.turn = event.data?.turn ?? null
    out.step = event.data?.step ?? null
  }
  return out
}

function clamp(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function delay(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve(true)
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      cleanup()
      resolve(false)
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

async function readRequestBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'body-too-large', `request body exceeds ${MAX_BODY_BYTES} bytes`)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw httpError(400, 'invalid-json', `request body is not valid JSON: ${String(error?.message ?? error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'invalid-body', 'request body must be a JSON object')
  }
  return parsed
}

/**
 * Build the bridge bound to one Host context.
 * @param options - the live plugin context plus stable identity from index.js.
 * @returns the `handle`/`dispose` pair index.js dispatches to.
 */
export async function createBridge({ ctx, env }) {
  const sessionController = ctx.sessionController
  const sessionQuery = ctx.sessionQuery
  const workspaceRegistry = ctx.get('workspaceRegistry')
  const fsService = ctx.get('fs')
  const clientTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const ledgerPath = typeof env?.ledgerPath === 'string' && env.ledgerPath !== ''
    ? env.ledgerPath
    : join(homedir(), '.dsh', 'codex-delegate-idempotency.json')
  const LEDGER_TTL_MS = 7 * 24 * 60 * 60 * 1000
  const LEDGER_MAX_ENTRIES = 500
  let ledgerChain = Promise.resolve()

  /** Serialize idempotent task creation and ledger writes in this process. */
  const withLedgerLock = (operation) => {
    const run = ledgerChain.catch(() => {}).then(operation)
    ledgerChain = run.then(() => undefined, () => undefined)
    return run
  }

  const readLedger = async () => {
    try {
      const raw = await fsp.readFile(ledgerPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
        throw new Error('invalid ledger structure')
      }
      return parsed
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, entries: {} }
      throw httpError(500, 'idempotency-store-unreadable', `idempotency ledger is unreadable: ${String(error?.message ?? error)}`)
    }
  }

  const writeLedger = async (ledger) => {
    const now = Date.now()
    const kept = Object.entries(ledger.entries)
      .filter(([, entry]) => entry && typeof entry === 'object' && now - Number(entry.updatedAt ?? 0) <= LEDGER_TTL_MS)
      .sort(([, left], [, right]) => Number(right.updatedAt ?? 0) - Number(left.updatedAt ?? 0))
      .slice(0, LEDGER_MAX_ENTRIES)
    const next = { version: 1, entries: Object.fromEntries(kept) }
    const temporary = `${ledgerPath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await fsp.mkdir(dirname(ledgerPath), { recursive: true })
      await fsp.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await fsp.rename(temporary, ledgerPath)
      try {
        await fsp.chmod(ledgerPath, 0o600)
      } catch {
        /* best effort on Windows */
      }
    } catch (error) {
      await fsp.unlink(temporary).catch(() => {})
      throw httpError(500, 'idempotency-store-failed', `cannot persist idempotency ledger: ${String(error?.message ?? error)}`)
    }
  }

  const logHasRequest = async (sessionId, requestId) => {
    try {
      const snapshot = await readLog(sessionId)
      const events = Array.isArray(snapshot.events) ? snapshot.events : []
      return events.some((event) => {
        if (event?.type === 'user/message') return event.data?.source?.rpcId === requestId
        if (event?.type !== 'agent/inbox/spliced') return false
        const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
        return inserted.some((message) => message?.source?.rpcId === requestId)
      })
    } catch {
      return false
    }
  }

  /** Read one full durable session log, mapping absence to a 404. */
  const readLog = async (sessionId) => {
    try {
      return await sessionQuery.readSession(sessionId)
    } catch (error) {
      const code = String(error?.code ?? '')
      const message = String(error?.message ?? error)
      if (/NOT_FOUND|not-found|not found/i.test(code) || /not found|does not exist/i.test(message)) {
        throw httpError(404, 'session-not-found', `session "${sessionId}" does not exist`)
      }
      throw error
    }
  }

  /**
   * Canonicalize and validate a directory. There is deliberately no implicit
   * default: every new task must name a registered workspace or an explicit
   * fallback cwd.
   */
  const canonicalDirectory = async (requested, code = 'invalid-cwd', label = 'cwd', httpStatus = 400) => {
    if (typeof requested !== 'string' || requested.trim() === '') {
      throw httpError(httpStatus, code, `${label} must be a non-empty absolute path`)
    }
    if (!isAbsolute(requested)) throw httpError(httpStatus, code, `${label} must be an absolute path`)
    let directory = requested
    if (fsService?.resolve && fsService?.processPath) {
      try {
        directory = fsService.processPath(await fsService.resolve(directory))
      } catch (error) {
        throw httpError(httpStatus, code, `${label} is not accessible: ${String(error?.message ?? error)}`)
      }
    } else {
      try {
        directory = await fsp.realpath(requested)
      } catch (error) {
        throw httpError(httpStatus, code, `${label} is not accessible: ${String(error?.message ?? error)}`)
      }
    }
    const stat = await fsp.stat(directory).catch(() => null)
    if (!stat?.isDirectory()) throw httpError(httpStatus, code, `${label} is not a directory: ${directory}`)
    return directory
  }

  const samePath = (left, right) => (
    process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
  )

  const workspaceRegistryError = () => httpError(
    503,
    'workspace-registry-unavailable',
    'the DSH workspace registry is not available in this profile',
  )

  const requireWorkspace = (requested) => {
    if (typeof requested !== 'string' || requested.trim() === '') {
      throw httpError(400, 'invalid-workspace-id', 'workspaceId must be a non-empty registered workspace id')
    }
    if (!workspaceRegistry) throw workspaceRegistryError()
    const workspace = workspaceRegistry.get(requested.trim())
    if (!workspace) {
      throw httpError(404, 'workspace-not-found', `workspace "${requested.trim()}" is not registered`)
    }
    return workspace
  }

  /**
   * DSH 0.4: a Workspace has no directory of its own. New Sessions start in
   * the main directory of the environment named by `defaultEnvironmentId`.
   */
  const workspaceDirectoryOf = (workspace) => {
    if (!workspace) return null
    try {
      const environments = workspaceRegistry?.environments
      if (environments?.mainDirectory && typeof workspace.defaultEnvironmentId === 'string') {
        const directory = environments.mainDirectory(workspace.defaultEnvironmentId)
        if (typeof directory === 'string' && directory !== '') return directory
      }
    } catch {
      /* unavailable environment: report the workspace as unusable below */
    }
    return null
  }

  const workspaceDirectoriesOf = (workspace) => {
    const directories = []
    try {
      const environment = workspaceRegistry?.environments?.get?.(workspace?.defaultEnvironmentId)
      if (Array.isArray(environment?.resources)) {
        for (const resource of environment.resources) {
          if (resource?.kind === 'dir' && typeof resource.path === 'string' && resource.path !== '') {
            directories.push(resource.path)
          }
        }
      }
    } catch {
      /* fall back to the main directory */
    }
    if (directories.length === 0) {
      const main = workspaceDirectoryOf(workspace)
      if (main !== null) directories.push(main)
    }
    return directories
  }

  const directoryStatus = async (directory) => {
    if (typeof directory !== 'string' || directory === '') return 'error'
    const stat = await fsp.stat(directory).catch(() => null)
    return stat?.isDirectory() ? 'ok' : 'missing-dir'
  }

  const workspaceView = (workspace, bound) => ({
    workspaceId: workspace?.id ?? null,
    workspaceTitle: workspace?.title ?? null,
    workspacePath: workspaceDirectoryOf(workspace),
    workspaceBound: bound === true,
  })

  /**
   * A Session belongs to the Workspace that accounts it (`resolveBySession`),
   * not merely to any workspace whose directory happens to match its cwd.
   */
  const workspaceForSession = (sessionId) => {
    if (!workspaceRegistry) throw workspaceRegistryError()
    if (typeof workspaceRegistry.resolveBySession !== 'function') {
      throw httpError(503, 'workspace-registry-incompatible', 'this DSH workspace registry has no resolveBySession API')
    }
    return workspaceRegistry.resolveBySession(sessionId) ?? null
  }

  /**
   * DSH 0.4 lets several Workspaces start in the same directory. A cwd-only
   * request can be attached only when exactly one workspace starts there;
   * ambiguity requires an explicit workspaceId.
   */
  const workspacesStartingAt = async (cwd) => {
    if (!workspaceRegistry) throw workspaceRegistryError()
    if (typeof workspaceRegistry.findByMainDirectory !== 'function') {
      throw httpError(503, 'workspace-registry-incompatible', 'this DSH workspace registry has no findByMainDirectory API')
    }
    return await workspaceRegistry.findByMainDirectory(cwd) ?? []
  }

  const titleOf = async (sessionId) => {
    try {
      const folded = await sessionQuery.readTitle(sessionId)
      return folded?.title ?? null
    } catch {
      return null
    }
  }

  const listWorkspaces = async () => {
    if (!workspaceRegistry) throw workspaceRegistryError()
    const rows = []
    for (const workspace of workspaceRegistry.list()) {
      const directory = workspaceDirectoryOf(workspace)
      const status = await directoryStatus(directory)
      rows.push({
        id: workspace.id,
        title: workspace.title ?? null,
        path: directory,
        directories: workspaceDirectoriesOf(workspace),
        status,
        sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
        createdAt: workspace.createdAt ?? null,
        updatedAt: workspace.updatedAt ?? null,
      })
    }
    return { ok: true, workspaces: rows, count: rows.length }
  }

  /** Submit one prompt into a Session (creating the Session first when needed). */
  const admitPrompt = async (sessionId, task, mode, requestId = randomUUID()) => {
    // `sessionController.prompt` is a Remote method: its trailing signal
    // parameter is normally injected by the Gateway and must be supplied when
    // the Host calls the method directly.
    const signal = new AbortController().signal
    await sessionController.prompt({
      requestId,
      sessionId,
      mode: mode === 'steer' ? 'steer' : 'queue',
      content: [{ type: 'text', text: task }],
      clientTimeZone,
    }, signal)
    return requestId
  }

  /** Derive one task's state; every read comes from the durable session log. */
  const statusOf = async (sessionId, { includeTitle = true } = {}) => {
    const snapshot = await readLog(sessionId)
    const events = Array.isArray(snapshot.events) ? snapshot.events : []
    const header = snapshot.session ?? snapshot.header ?? {}
    const cwd = header.cwd ?? null
    let title = null
    let workspaceFields = workspaceView(null, false)
    if (includeTitle) {
      title = await titleOf(sessionId)
      const workspace = workspaceForSession(sessionId)
      workspaceFields = workspaceView(workspace, workspace !== null)
    }
    const analysis = analyzeEvents(events)
    return {
      ok: true,
      sessionId,
      title,
      cwd,
      ...workspaceFields,
      agentPreset: header.agentPreset ?? null,
      createdAt: header.createdAt ?? null,
      eventCount: events.length,
      lastSeq: events.length > 0 ? events[events.length - 1]?.seq ?? null : null,
      lastUpdate: events.length > 0 ? events[events.length - 1]?.time ?? null : null,
      ...analysis,
    }
  }

  /** Poll until the task settles or the caller's deadline passes. */
  const waitOf = async (sessionId, timeoutMs, signal) => {
    const started = Date.now()
    const budget = clamp(timeoutMs ?? DEFAULT_WAIT_MS, 1_000, MAX_WAIT_MS)
    const deadline = started + budget
    let last = null
    let pollMs = 250
    while (!signal?.aborted) {
      // Polling only folds the log; reading the title and workspace are
      // settled once at the end instead of once per tick.
      last = await statusOf(sessionId, { includeTitle: false })
      if (isTerminalStatus(last.status)) {
        const final = await statusOf(sessionId)
        return { ...final, timedOut: false, waitedMs: Date.now() - started }
      }
      if (Date.now() >= deadline) {
        const final = await statusOf(sessionId)
        return { ...final, timedOut: true, waitedMs: Date.now() - started }
      }
      const remaining = Math.max(100, Math.min(pollMs, deadline - Date.now()))
      if (!await delay(remaining, signal)) {
        return { ...(last ?? { ok: true, sessionId }), timedOut: true, aborted: true, waitedMs: Date.now() - started }
      }
      pollMs = Math.min(1_500, Math.round(pollMs * 1.5))
    }
    const final = last ?? await statusOf(sessionId, { includeTitle: false })
    return { ...final, timedOut: true, aborted: signal?.aborted === true, waitedMs: Date.now() - started }
  }

  const createTaskLocked = async (body) => {
    if (typeof body.task !== 'string' || body.task.trim() === '') {
      throw httpError(400, 'missing-task', 'task must be a non-empty string')
    }
    const mode = normalizeMode(body.mode)
    const suppliedRequestId = normalizeRequestId(body.requestId)
    const model = normalizeModel(body.model)
    const agentPreset = typeof body.agentPreset === 'string' && body.agentPreset !== '' ? body.agentPreset : null
    const hasWorkspace = body.workspaceId !== undefined && body.workspaceId !== null
    const hasCwd = body.cwd !== undefined && body.cwd !== null
    if (!hasWorkspace && !hasCwd) {
      throw httpError(
        400,
        'missing-workspace-target',
        'pass workspaceId for a registered DSH workspace (preferred), or cwd for a directory that is not registered',
      )
    }
    const warnings = []
    let workspace = null
    let bound = false
    let cwd
    if (hasWorkspace) {
      workspace = requireWorkspace(body.workspaceId)
      const workspaceDirectory = workspaceDirectoryOf(workspace)
      const status = await directoryStatus(workspaceDirectory)
      if (status === 'missing-dir') {
        throw httpError(409, 'workspace-unavailable', `workspace "${workspace.id}" has a missing main directory: ${workspaceDirectory ?? '(unresolved)'}`)
      }
      if (status !== 'ok') {
        throw httpError(409, 'workspace-unavailable', `workspace "${workspace.id}" has no usable main directory`)
      }
      const resolvedWorkspaceDirectory = await canonicalDirectory(
        workspaceDirectory,
        'workspace-unavailable',
        'workspace directory',
        409,
      )
      if (hasCwd) {
        const requestedCwd = await canonicalDirectory(body.cwd)
        if (!samePath(requestedCwd, resolvedWorkspaceDirectory)) {
          throw httpError(
            400,
            'workspace-cwd-mismatch',
            `workspace "${workspace.id}" starts at ${resolvedWorkspaceDirectory}, but cwd is ${requestedCwd}`,
          )
        }
      }
      cwd = resolvedWorkspaceDirectory
      bound = true
    } else {
      cwd = await canonicalDirectory(body.cwd)
      const candidates = await workspacesStartingAt(cwd)
      if (candidates.length > 1) {
        const choices = candidates.map((candidate) => `${candidate.title ?? '(untitled)'} (${candidate.id})`).join(', ')
        throw httpError(
          409,
          'workspace-cwd-ambiguous',
          `multiple workspaces start at ${cwd}: ${choices}. Pass workspaceId to choose one explicitly.`,
        )
      }
      workspace = candidates[0] ?? null
      bound = workspace !== null
      if (!bound) warnings.push(`cwd does not start a registered DSH workspace; this session will be ungrouped: ${cwd}`)
    }
    const workspaceFields = workspaceView(workspace, bound)
    const fingerprint = JSON.stringify({
      task: body.task,
      mode,
      agentPreset,
      model,
      workspaceId: workspaceFields.workspaceId,
      cwd,
    })
    let ledger = null
    if (suppliedRequestId !== undefined) {
      ledger = await readLedger()
      const existing = ledger.entries[suppliedRequestId]
      if (existing && Date.now() - Number(existing.updatedAt ?? 0) > LEDGER_TTL_MS) {
        delete ledger.entries[suppliedRequestId]
      }
      if (existing && Date.now() - Number(existing.updatedAt ?? 0) <= LEDGER_TTL_MS) {
        if (existing.fingerprint !== fingerprint) {
          throw httpError(409, 'idempotency-conflict', `requestId "${suppliedRequestId}" was already used for a different task or target`)
        }
        if (existing.status === 'created') {
          const alreadyAdmitted = await logHasRequest(existing.sessionId, existing.requestId)
          if (!alreadyAdmitted) {
            try {
              await admitPrompt(existing.sessionId, body.task, mode, existing.requestId)
            } catch (error) {
              await writeLedger(ledger).catch(() => {})
              const mapped = mapDshError(error)
              mapped.bridgeData = {
                sessionId: existing.sessionId,
                requestId: existing.requestId,
                created: true,
                admitted: false,
              }
              throw mapped
            }
          }
          existing.status = 'accepted'
          existing.updatedAt = Date.now()
          await writeLedger(ledger)
          return { ...existing.response, replayed: true }
        }
        return { ...existing.response, replayed: true }
      }
    }
    const promptRequestId = suppliedRequestId ?? randomUUID()
    // The controller refuses `workspaceId` together with `cwd`; a workspace
    // already names the directory, so pass exactly one of them.
    const createRequest = bound ? { workspaceId: workspace.id } : { cwd }
    if (agentPreset !== null) createRequest.agentPreset = agentPreset
    const created = await sessionController.create(createRequest)
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session create returned no sessionId')
    const response = {
      ok: true,
      sessionId,
      requestId: promptRequestId,
      cwd,
      ...workspaceFields,
      agentPreset: created?.agentPreset ?? null,
      status: 'queued',
      warnings,
    }
    if (suppliedRequestId !== undefined) {
      ledger = ledger ?? await readLedger()
      // Another process may have filled the entry while this request was
      // resolving its target; never overwrite a committed idempotency record.
      if (ledger.entries[suppliedRequestId]) {
        throw httpError(409, 'idempotency-conflict', `requestId "${suppliedRequestId}" is already reserved`)
      }
      ledger.entries[suppliedRequestId] = {
        sessionId,
        requestId: promptRequestId,
        fingerprint,
        status: 'created',
        response: { ...response, warnings: [] },
        updatedAt: Date.now(),
      }
      try {
        await writeLedger(ledger)
      } catch (error) {
        error.bridgeData = { sessionId, requestId: promptRequestId, created: true, admitted: false }
        throw error
      }
    }
    if (model !== null) {
      try {
        await sessionController.selectModel({ sessionId, ...model })
      } catch (error) {
        warnings.push(`model selection failed: ${String(error?.message ?? error)}`)
      }
    }
    try {
      await admitPrompt(sessionId, body.task, mode, promptRequestId)
    } catch (error) {
      if (!await logHasRequest(sessionId, promptRequestId)) {
        const mapped = mapDshError(error)
        mapped.bridgeData = {
          sessionId,
          requestId: promptRequestId,
          created: true,
          admitted: false,
        }
        throw mapped
      }
    }
    if (suppliedRequestId !== undefined && ledger?.entries[suppliedRequestId]) {
      ledger.entries[suppliedRequestId].status = 'accepted'
      ledger.entries[suppliedRequestId].response = { ...response, warnings: [...warnings] }
      ledger.entries[suppliedRequestId].updatedAt = Date.now()
      try {
        await writeLedger(ledger)
      } catch (error) {
        warnings.push(`idempotency record update failed: ${String(error?.message ?? error)}`)
      }
    }
    return { ...response, warnings: [...warnings] }
  }

  const createTask = async (body) => {
    const key = normalizeRequestId(body?.requestId)
    return key === undefined ? createTaskLocked(body) : withLedgerLock(() => createTaskLocked(body))
  }

  const promptTask = async (sessionId, body) => {
    if (typeof body.task !== 'string' || body.task.trim() === '') {
      throw httpError(400, 'missing-task', 'task must be a non-empty string')
    }
    const mode = normalizeMode(body.mode)
    const requestId = await admitPrompt(sessionId, body.task, mode, normalizeRequestId(body.requestId))
    return { ok: true, sessionId, requestId, mode }
  }

  const cancelTask = async (sessionId) => {
    const result = await sessionController.cancel({ sessionId })
    return { ok: true, sessionId, accepted: result?.accepted === true }
  }

  const listSessions = async (limit) => {
    const controller = new AbortController()
    const listed = await sessionController.list({}, controller.signal)
    const all = Array.isArray(listed?.items) ? listed.items : []
    // Subagent descendants are noise for delegation bookkeeping; list the
    // top-level sessions a user sees in the sidebar.
    const visible = all.filter((item) => item?.origin !== 'subagent' && item?.parentSessionId === undefined)
    const items = visible.slice(0, limit)
    const sessions = await Promise.all(items.map(async (item) => {
      const title = await titleOf(item.sessionId)
      const workspace = workspaceForSession(item.sessionId)
      return {
        sessionId: item.sessionId,
        title,
        cwd: item.cwd ?? null,
        ...workspaceView(workspace, workspace !== null),
        running: item.running === true,
        blank: item.blank === true,
        updatedAt: item.updatedAt ?? null,
        agentAvailable: item.agentAvailable === true,
        parentSessionId: item.parentSessionId ?? null,
        origin: item.origin ?? null,
      }
    }))
    return {
      ok: true,
      sessions,
      count: sessions.length,
      total: visible.length,
      allCount: all.length,
    }
  }

  const eventsOf = async (sessionId, limit, raw) => {
    const snapshot = await readLog(sessionId)
    const events = Array.isArray(snapshot.events) ? snapshot.events : []
    const slice = events.slice(-limit)
    return {
      ok: true,
      sessionId,
      eventCount: events.length,
      events: raw ? slice : slice.map(formatEvent),
    }
  }

  const handle = async (req, res, url, sub) => {
    const route = sub.replace(/\/+$/, '') || '/'
    const method = req.method ?? 'GET'
    const allow = (methods) => {
      if (methods.includes(method)) return true
      res.setHeader?.('allow', methods.join(', '))
      sendJson(res, 405, { ok: false, error: 'method-not-allowed', allowed: methods })
      return false
    }

    if (route === '/workspaces') {
      if (!allow(['GET'])) return
      sendJson(res, 200, await listWorkspaces())
      return
    }

    if (route === '/sessions') {
      if (!allow(['GET'])) return
      const limit = clamp(url.searchParams.get('limit') ?? 20, 1, 100)
      sendJson(res, 200, await listSessions(limit))
      return
    }

    if (route === '/tasks') {
      if (!allow(['POST'])) return
      const body = await readRequestBody(req)
      sendJson(res, 200, await createTask(body))
      return
    }

    const match = /^\/tasks\/([^/]+)(?:\/(wait|prompt|cancel|events))?$/.exec(route)
    if (match === null) {
      sendJson(res, 404, { ok: false, error: 'not-found', path: route })
      return
    }
    let sessionId
    try {
      sessionId = decodeURIComponent(match[1])
    } catch {
      throw httpError(400, 'invalid-session-id', 'session id in the route is not valid percent-encoding')
    }
    const action = match[2] ?? 'status'

    if (action === 'status') {
      if (!allow(['GET'])) return
      sendJson(res, 200, await statusOf(sessionId))
      return
    }
    if (action === 'wait') {
      if (!allow(['GET'])) return
      const budget = clamp(url.searchParams.get('timeoutMs') ?? DEFAULT_WAIT_MS, 1_000, MAX_WAIT_MS)
      const controller = new AbortController()
      const onClose = () => controller.abort()
      res.once('close', onClose)
      try {
        sendJson(res, 200, await waitOf(sessionId, budget, controller.signal))
      } finally {
        res.removeListener('close', onClose)
      }
      return
    }
    if (action === 'prompt') {
      if (!allow(['POST'])) return
      const body = await readRequestBody(req)
      sendJson(res, 200, await promptTask(sessionId, body))
      return
    }
    if (action === 'cancel') {
      if (!allow(['POST'])) return
      sendJson(res, 200, await cancelTask(sessionId))
      return
    }
    if (action === 'events') {
      if (!allow(['GET'])) return
      const limit = clamp(url.searchParams.get('limit') ?? 40, 1, 200)
      const raw = url.searchParams.get('raw') === '1'
      sendJson(res, 200, await eventsOf(sessionId, limit, raw))
      return
    }
    sendJson(res, 404, { ok: false, error: 'not-found', path: route })
  }

  /**
   * Dispatch one authenticated request.
   * Route errors map onto JSON at the stable 4xx/5xx boundary.
   */
  const dispatch = async (req, res, url, sub) => {
    try {
      await handle(req, res, url, sub)
    } catch (error) {
      const mapped = mapDshError(error)
      const status = typeof mapped?.httpStatus === 'number' ? mapped.httpStatus : 500
      const code = typeof mapped?.httpCode === 'string' ? mapped.httpCode : 'internal-error'
      if (status >= 500) console.error('[codex-delegate] request failed:', String(mapped?.stack ?? mapped))
      sendJson(res, status, {
        ok: false,
        error: code,
        detail: String(mapped?.message ?? mapped),
        ...(mapped?.bridgeData ?? {}),
      })
    }
  }

  return {
    handle: dispatch,
    async dispose() {},
  }
}
