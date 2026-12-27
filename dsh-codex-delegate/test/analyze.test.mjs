// Offline checks for impl.js's pure status analysis. Run with:
//   node plugin/test/analyze.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { analyzeEvents, isTerminalStatus } from '../impl.js'

let seq = 0
const ev = (type, data, extra = {}) => ({ type, seq: seq++, time: 1_000 + seq, data, ...extra })
const reset = () => { seq = 0 }

function prompt(text, rpcId = 'req-1') {
  return ev('user/message', { role: 'user', content: [{ type: 'text', text }], source: rpcId ? { kind: 'user', rpcId } : { kind: 'model-selection' } })
}
function assistant(text) {
  return ev('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] }, stream: [] })
}
function turnStart(turn) { return ev('turn/start', { turn }) }
function turnEnd(turn, reason = { kind: 'completed' }) { return ev('turn/end', { turn, reason }) }

// 1. blank session
reset()
let result = analyzeEvents([])
assert.equal(result.status, 'blank')
assert.equal(result.promptSeq, null)

// 2. completed turn with one text message and tool call
reset()
result = analyzeEvents([
  prompt('do the thing'),
  turnStart(1),
  ev('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{}' }),
  ev('tool/result', { turn: 1, step: 1, message: { role: 'tool', isError: false }, error: undefined }),
  assistant('final answer'),
  turnEnd(1),
])
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'final answer')
assert.deepEqual(result.result.toolCalls, ['pwsh'])
assert.equal(result.result.toolCount, 1)
assert.equal(result.progress.turn, 1)
assert.ok(isTerminalStatus(result.status))

// 3. turn still running
reset()
result = analyzeEvents([
  prompt('do the thing'),
  turnStart(1),
  ev('step/start', { turn: 1, step: 1 }),
  assistant('partial'),
])
assert.equal(result.status, 'running')
assert.equal(result.progress.turn, 1)
assert.equal(result.progress.step, 1)
assert.equal(result.result.text, '')

// 4. prompt queued behind an open earlier turn
reset()
result = analyzeEvents([
  prompt('first task'),
  turnStart(1),
  assistant('working'),
  prompt('second task'),
])
assert.equal(result.status, 'running')
assert.equal(result.queuedBehindTurn, 1)

// 5. continuation after a completed turn
reset()
result = analyzeEvents([
  prompt('first task'),
  turnStart(1),
  assistant('first answer'),
  turnEnd(1),
  prompt('follow-up task'),
  turnStart(2),
  ev('step/start', { turn: 2, step: 1 }),
])
assert.equal(result.status, 'running')
assert.equal(result.progress.turn, 2)
assert.equal(result.promptSeq, 4)

reset()
result = analyzeEvents([
  prompt('first task'),
  turnStart(1),
  assistant('first answer'),
  turnEnd(1),
  prompt('follow-up task'),
  turnStart(2),
  assistant('second answer'),
  turnEnd(2),
])
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'second answer')
assert.equal(result.progress.turn, 2)

// 6. prompt accepted, no turn started yet
reset()
result = analyzeEvents([prompt('pending task')])
assert.equal(result.status, 'queued')

// 7. failure reason surfaced
reset()
result = analyzeEvents([
  prompt('failing task'),
  turnStart(1),
  turnEnd(1, { kind: 'error', error: { code: 'llm/boom', message: 'model exploded' } }),
])
assert.equal(result.status, 'failed')
assert.equal(result.result.error.code, 'llm/boom')

// 8. cancellation reason surfaced
reset()
result = analyzeEvents([
  prompt('cancelled task'),
  turnStart(1),
  turnEnd(1, { kind: 'aborted', reason: { kind: 'user' } }),
])
assert.equal(result.status, 'cancelled')

// 9. a plugin-notice user message inside the step must not steal the prompt
reset()
result = analyzeEvents([
  prompt('task with notice'),
  turnStart(1),
  ev('user/message', { role: 'user', content: [{ type: 'text', text: 'model changed' }], source: { kind: 'model-selection' } }),
  assistant('answer after notice'),
  turnEnd(1),
])
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'answer after notice')
assert.equal(result.promptSource, 'rpc')

// 10. steer-style consumption: prompt added inside an open turn that then ends
reset()
result = analyzeEvents([
  prompt('first task'),
  turnStart(1),
  assistant('first answer'),
  prompt('steer input'),
  assistant('second answer'),
  turnEnd(1),
])
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'second answer')

// 11. non-RPC fallback still finds the last user message
reset()
result = analyzeEvents([
  prompt('no rpc marker', null),
  turnStart(1),
  assistant('legacy answer'),
  turnEnd(1),
])
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'legacy answer')
assert.equal(result.promptSource, 'user')

// --- Real-order logs: the loop inserts the prompt into the inbox before the
// surface user/message event, starts the turn, then claims the inbox work with a
// removal splice. The claim names the turn that actually processes the prompt.
function inboxInsert(id, rpcId, text) {
  return ev('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [{ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId } }],
  })
}
function inboxClaim() {
  return ev('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
}
function userSurface(id, rpcId, text) {
  return ev('user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId }, id })
}
function assistantTurn(text, turn) {
  return ev('assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] }, stream: [] })
}

// 12. realistic idle admission order: insert -> turn start -> claim -> surface
reset()
result = analyzeEvents([
  inboxInsert('m1', 'r1', 'task one'),
  turnStart(1),
  inboxClaim(),
  ev('step/start', { turn: 1, step: 1 }),
  userSurface('m1', 'r1', 'task one'),
  assistantTurn('answer one', 1),
  turnEnd(1),
])
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'answer one')
assert.equal(result.progress.turn, 1)
assert.equal(result.promptSource, 'rpc')

// 13. a second prompt admitted during a running turn is queued, not completed
reset()
const queuedLog = [
  inboxInsert('m1', 'r1', 'task one'),
  turnStart(1),
  inboxClaim(),
  userSurface('m1', 'r1', 'task one'),
  assistantTurn('partial', 1),
  inboxInsert('m2', 'r2', 'task two'),
  userSurface('m2', 'r2', 'task two'),
]
result = analyzeEvents(queuedLog)
assert.equal(result.status, 'queued')
assert.equal(result.queuedBehindTurn, 1)

// 14. after turn 1 ends, turn 2 claims prompt two and its answer is the result
queuedLog.push(
  turnEnd(1),
  turnStart(2),
  inboxClaim(),
  assistantTurn('answer two', 2),
  turnEnd(2),
)
result = analyzeEvents(queuedLog)
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'answer two')
assert.equal(result.progress.turn, 2)

// --- Claim identity and newer terminal reasons -----------------------------
function message(id, rpcId, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId } }
}
function queueMessage(value) {
  return ev('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [value] })
}
function claimMessages(...values) {
  return ev('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    removedCount: values.length,
    inserted: [],
  })
}

// 15. two queued prompts: claiming the older one must not mark the newer one
// running or completed. The newer prompt is answered by the turn that claims
// it specifically.
reset()
const m1 = message('m1', 'r1', 'task one')
const m2 = message('m2', 'r2', 'task two')
let twoQueued = [
  queueMessage(m1),
  turnStart(1),
  claimMessages(m1),
  ev('step/start', { turn: 1, step: 1 }),
  userSurface('m1', 'r1', 'task one'),
  assistantTurn('answer one', 1),
  queueMessage(m2),
  userSurface('m2', 'r2', 'task two'),
]
result = analyzeEvents(twoQueued)
assert.equal(result.status, 'queued')
assert.equal(result.result.text, '')
assert.equal(result.queuedBehindTurn, 1)
twoQueued.push(turnEnd(1))
result = analyzeEvents(twoQueued)
assert.equal(result.status, 'queued')
assert.equal(result.queuedBehindTurn, null)
twoQueued.push(
  turnStart(2),
  claimMessages(m2),
  assistantTurn('answer two', 2),
  turnEnd(2),
)
result = analyzeEvents(twoQueued)
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'answer two')
assert.equal(result.progress.turn, 2)

// 16. explicit removal of the prompt inside the already-open earlier turn is a
// queue discard/edit, not a claim. It must stay non-terminal and never inherit
// that earlier turn's (or an unrelated later turn's) answer.
reset()
const m3 = message('m3', 'r3', 'discarded follow-up')
const discarded = [
  queueMessage(m1),
  turnStart(1),
  claimMessages(m1),
  ev('step/start', { turn: 1, step: 1 }),
  userSurface('m1', 'r1', 'task one'),
  assistantTurn('partial answer one', 1),
  queueMessage(m3),
  userSurface('m3', 'r3', 'discarded follow-up'),
  claimMessages(m3),
]
result = analyzeEvents(discarded)
assert.equal(result.status, 'queued')
assert.equal(result.result.text, '')
discarded.push(turnEnd(1), turnStart(2), assistantTurn('unrelated answer', 2), turnEnd(2))
result = analyzeEvents(discarded)
assert.equal(result.status, 'queued')
assert.equal(result.result.text, '')

// 17. an explicit claim is not reported as running until the prompt actually
// surfaces as a user message; this keeps discard indistinguishable from claim
// only until positive evidence arrives.
reset()
const m4 = message('m4', 'r4', 'surface later')
const claiming = [queueMessage(m4), turnStart(1), claimMessages(m4), ev('step/start', { turn: 1, step: 1 })]
result = analyzeEvents(claiming)
assert.equal(result.status, 'queued')
claiming.push(userSurface('m4', 'r4', 'surface later'), assistantTurn('done', 1), turnEnd(1))
result = analyzeEvents(claiming)
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'done')

// 18. an unknown new ending reason is terminal but not a success.
reset()
result = analyzeEvents([
  prompt('future ending'),
  turnStart(1),
  turnEnd(1, { kind: 'future-reason' }),
])
assert.equal(result.status, 'unknown')
assert.equal(isTerminalStatus(result.status), true)
assert.ok(!isTerminalStatus('running'))
assert.ok(!isTerminalStatus('queued'))

// 19. tool errors are counted from both the result flag and the structured
// error field.
reset()
result = analyzeEvents([
  prompt('tool errors'),
  turnStart(1),
  ev('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{}' }),
  ev('tool/result', { turn: 1, step: 1, message: { role: 'tool', isError: true, content: [] } }),
  ev('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'pwsh', arguments: '{}' }),
  ev('tool/result', { turn: 1, step: 1, message: { role: 'tool', isError: false, content: [] }, error: { name: 'ToolError', code: 'failed' } }),
  assistant('finished'),
  turnEnd(1),
])
assert.equal(result.status, 'completed')
assert.equal(result.result.toolCount, 2)
assert.equal(result.result.toolErrors, 2)

// 20. current rc.4 logs record a claim only as {target,start,removedCount} with
// no removed-message list. Replaying the target queue must still attribute a
// removal to the exact queued prompt, so claiming the older message leaves the
// newer one queued.
reset()
const m5 = message('m5', 'r5', 'older queued task')
const m6 = message('m6', 'r6', 'newer queued task')
const countOnly = (count) => ev('agent/inbox/spliced', {
  target: 'next-turn',
  start: 0,
  removedCount: count,
  inserted: [],
})
const queuedAt = (value, start) => ev('agent/inbox/spliced', { target: 'next-turn', start, inserted: [value] })
const twoPending = [
  queuedAt(m5, 0),
  queuedAt(m6, 1),
  turnStart(1),
  countOnly(1),
  ev('step/start', { turn: 1, step: 1 }),
  userSurface('m5', 'r5', 'older queued task'),
  assistantTurn('older answer', 1),
]
result = analyzeEvents(twoPending)
assert.equal(result.status, 'queued')
assert.equal(result.result.text, '')
twoPending.push(
  turnEnd(1),
  turnStart(2),
  countOnly(1),
  userSurface('m6', 'r6', 'newer queued task'),
  assistantTurn('newer answer', 2),
  turnEnd(2),
)
result = analyzeEvents(twoPending)
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'newer answer')
assert.equal(result.progress.turn, 2)

// 21. structural fixture extracted from a real DSH 0.3.0-rc.4 delegated
// session: real inbox insertions/claims (count-only), rc.4 user-message
// identities, and plugin notices that must not steal the prompt.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/session-rc4.json', import.meta.url), 'utf8'))
const realEvents = fixture.events
assert.ok(realEvents.some((event) => event.type === 'agent/inbox/spliced'
  && event.data.inserted.length === 0 && event.data.removedCount === 1 && event.data.removed === undefined))
result = analyzeEvents(realEvents)
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'FOLLOWUP_OK')
assert.equal(result.progress.turn, 2)
assert.equal(result.promptSource, 'rpc')
const firstEnd = realEvents.findIndex((event) => event.type === 'turn/end' && event.data.turn === 1)
result = analyzeEvents(realEvents.slice(0, firstEnd + 1))
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'DELEGATE_OK')
assert.equal(result.progress.turn, 1)
const firstUserSurface = realEvents.findIndex((event) => event.type === 'user/message' && event.data.source.kind === 'user')
result = analyzeEvents(realEvents.slice(0, firstUserSurface))
assert.equal(result.status, 'queued')
assert.equal(result.result.text, '')
result = analyzeEvents(realEvents.slice(0, firstUserSurface + 1))
assert.equal(result.status, 'running')
assert.equal(result.result.text, '')

// 22. DSH 0.4 steer uses next-step: the already-open turn claims it at a later
// step with a pure deletion (no outcome). It must complete with that turn's
// answer instead of staying queued forever.
reset()
const steerMessage = message('m7', 'r7', 'steer this turn')
const steerClaim = (start) => ev('agent/inbox/spliced', {
  target: 'next-step', start, removedCount: 1, inserted: [],
})
const steeredTurn = [
  queueMessage(m1),
  turnStart(1),
  claimMessages(m1),
  userSurface('m1', 'r1', 'task one'),
  assistantTurn('initial answer', 1),
  ev('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [steerMessage] }),
  userSurface('m7', 'r7', 'steer this turn'),
  steerClaim(0),
  ev('step/start', { turn: 1, step: 2 }),
  assistantTurn('final steered answer', 1),
  turnEnd(1),
]
result = analyzeEvents(steeredTurn)
assert.equal(result.status, 'completed')
assert.equal(result.result.text, 'final steered answer')
assert.equal(result.progress.turn, 1)

// 23. DSH 0.4 ordinary removals carry outcome:'canceled'. Removing the current
// delegated prompt is a terminal cancellation, never a claim or a forever-queued
// task, and must not inherit the open turn's answer.
reset()
const canceledMessage = message('m8', 'r8', 'canceled follow-up')
const canceledLog = [
  queueMessage(m1),
  turnStart(1),
  claimMessages(m1),
  userSurface('m1', 'r1', 'task one'),
  assistantTurn('answer for the first task', 1),
  ev('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [canceledMessage] }),
  ev('agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
  }),
  turnEnd(1),
]
result = analyzeEvents(canceledLog)
assert.equal(result.status, 'cancelled')
assert.equal(result.result.text, '')
assert.equal(result.result.reason.kind, 'canceled')
assert.equal(isTerminalStatus(result.status), true)

console.log('analyzeEvents: all checks passed')
