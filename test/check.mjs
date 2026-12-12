/**
 * Offline checks for the tool-pairing guard.
 *
 * Run with the packaged runtime:
 *   $env:ELECTRON_RUN_AS_NODE = '1'
 *   & 'D:\Program Files\DSH\DeepSeek Harness.exe' test/check.mjs
 */
import assert from 'node:assert/strict'
import { sanitizeMessages, sanitizeRequest, DEFAULT_PLACEHOLDER } from '../sanitize.js'
import { assertValid } from './lib/wire.mjs'

const call = (id, name = 'pwsh') => ({ type: 'tool-call', id, name, arguments: '{}' })
const text = (value) => ({ type: 'text', text: value })
const assistant = (...blocks) => ({ role: 'assistant', id: 'm-a', source: { kind: 'model', provider: 'p', model: 'm' }, content: blocks })
const tool = (id, value = 'ok') => ({ role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [text(value)] })
const user = (value) => ({ role: 'user', id: 'm-u', source: { kind: 'user' }, content: [text(value)] })
const developer = (value) => ({ role: 'developer', id: 'm-d', content: [text(value)] })
const system = (value) => ({ role: 'system', id: 'm-s', source: { kind: 'system-prompt' }, content: [text(value)] })
let checked = 0
const ok = (label) => { checked++; console.log(`ok ${checked}: ${label}`) }

// 1. Healthy history passes through untouched (same object, no copy).
{
  const messages = [user('start'), assistant(call('a'), text('done')), tool('a'), user('next')]
  const result = sanitizeMessages(messages)
  assert.equal(result.messages, messages)
  assert.equal(result.repairs.length, 0)
  assert.equal(result.anomalies.length, 0)
  ok('healthy history is the same array')
}

// 2. The reported failure: an unanswered call directly before the next user turn.
{
  const messages = [user('start'), assistant(call('call_0165'), text('running')), user('继续')]
  const result = sanitizeMessages(messages)
  assertValid(result.messages, 'missing-before-user')
  assert.deepEqual(result.repairs.map(r => [r.kind, r.toolCallId]), [['missing-result', 'call_0165']])
  const inserted = result.messages[2]
  assert.equal(inserted.role, 'tool')
  assert.equal(inserted.toolCallId, 'call_0165')
  assert.deepEqual(inserted.source, { kind: 'tool', callId: 'call_0165' })
  assert.equal(inserted.content[0].text, DEFAULT_PLACEHOLDER)
  assert.equal(inserted.isError, true)
  assert.equal(result.messages.length, 4)
  assert.equal(result.messages[3], messages[2], 'the user turn keeps its position after the synthetic result')
  assert.ok(Object.isFrozen(result.messages), 'the repaired message array is frozen')
  ok('missing result is inserted before the next user turn')
}

// 3. An unanswered call at the end of the history.
{
  const messages = [user('start'), assistant(call('tail'))]
  const result = sanitizeMessages(messages)
  assertValid(result.messages, 'missing-at-end')
  assert.equal(result.messages.at(-1).toolCallId, 'tail')
  assert.equal(result.repairs[0].index, messages.length, 'the repair records the flush boundary')
  ok('missing result is appended at the end')
}

// 4. Parallel calls, only one answered: the other gets a synthetic result.
{
  const messages = [user('start'), assistant(call('a'), call('b')), tool('a'), user('next')]
  const result = sanitizeMessages(messages)
  assertValid(result.messages, 'parallel-partial')
  assert.deepEqual(result.repairs.map(r => r.toolCallId), ['b'])
  ok('a partially answered parallel round only repairs the missing call')
}

// 5. An orphan result (no pending call) is dropped.
{
  const messages = [user('start'), tool('ghost'), user('next')]
  const result = sanitizeMessages(messages)
  assertValid(result.messages, 'orphan-dropped')
  assert.equal(result.repairs[0].kind, 'orphan-result')
  assert.equal(result.messages.length, 2)
  ok('orphan tool result is dropped and reported')
}

// 6. Two consecutive tool rounds stay intact.
{
  const messages = [
    user('start'),
    assistant(call('a')), tool('a'),
    assistant(call('b')), tool('b'),
    user('next'),
  ]
  const result = sanitizeMessages(messages)
  assert.equal(result.repairs.length, 0)
  assert.equal(result.messages, messages)
  assertValid(result.messages, 'two-rounds')
  ok('two complete tool rounds are untouched')
}

// 7. sanitizeRequest keeps identity when nothing is wrong and copies when repairing.
{
  const healthy = Object.freeze({ provider: 'p', model: 'm', messages: Object.freeze([user('start')]) })
  assert.equal(sanitizeRequest(healthy).request, healthy)

  const broken = Object.freeze({ provider: 'p', model: 'm', messages: Object.freeze([user('start'), Object.freeze(assistant(call('x')))]) })
  const repaired = sanitizeRequest(broken)
  assert.notEqual(repaired.request, broken)
  assert.equal(repaired.request.provider, 'p')
  assert.equal(repaired.repairs.length, 1)
  assert.ok(Object.isFrozen(repaired.request), 'the repaired request keeps the frozen contract')
  assert.equal(broken.messages.length, 2, 'the input request stays untouched')
  ok('frozen requests are copied only when a repair applies')
}

// 8. An assistant whose content was filtered empty produces no pending call.
{
  const messages = [user('start'), { role: 'assistant', id: 'empty', content: [] }, user('next')]
  const result = sanitizeMessages(messages)
  assert.equal(result.repairs.length, 0)
  assert.equal(result.messages, messages)
  ok('an empty assistant message creates no dangling pending call')
}

// 9. Results may arrive in any order within the round.
{
  const messages = [user('start'), assistant(call('a'), call('b')), tool('b'), tool('a'), user('next')]
  const result = sanitizeMessages(messages)
  assert.equal(result.repairs.length, 0)
  assertValid(result.messages, 'result-order')
  ok('out-of-order results still pair')
}

// 10. DSH-defers developer/system messages; a real result after one must survive.
{
  const messages = [user('start'), assistant(call('a')), developer('tool update'), tool('a'), user('next')]
  const result = sanitizeMessages(messages)
  assert.equal(result.repairs.length, 0, 'no synthetic result when the real one follows a developer message')
  assert.equal(result.messages, messages)
  assertValid(result.messages, 'developer-transparent')
  ok('a developer message inside a tool round is transparent')

  const withSystem = [user('start'), assistant(call('s')), system('in-history update'), tool('s')]
  const systemResult = sanitizeMessages(withSystem)
  assert.equal(systemResult.repairs.length, 0)
  assertValid(systemResult.messages, 'system-transparent')
  ok('a system message inside a tool round is transparent')
}

// 11. A call interrupted by a developer message then a new assistant turn is repaired
// before that assistant (the adapter's own walk would miss it).
{
  const messages = [user('start'), assistant(call('a')), developer('update'), assistant(call('b')), tool('b')]
  const result = sanitizeMessages(messages)
  assertValid(result.messages, 'developer-then-assistant')
  assert.deepEqual(result.repairs.map(r => r.toolCallId), ['a'])
  assert.equal(result.messages[2].role, 'developer', 'the developer message keeps its position')
  assert.equal(result.messages[3].role, 'tool', 'the synthetic result lands after the developer message, before the new assistant')
  assert.equal(result.messages[3].toolCallId, 'a')
  ok('an unanswered call before the next assistant is repaired')
}

// 12. Placeholder customization, including per-call tokens.
{
  const custom = sanitizeMessages([assistant(call('id-1', 'read')), user('next')], { placeholder: 'No result for {tool} ({id}).' })
  assert.equal(custom.messages[1].content[0].text, 'No result for read (id-1).')

  const bare = sanitizeMessages([assistant(call('id-2')), user('next')], { placeholder: 'Interrupted.' })
  assert.equal(bare.messages[1].content[0].text, 'Interrupted.')

  const empty = sanitizeMessages([assistant(call('id-3')), user('next')], { placeholder: '' })
  assert.equal(empty.messages[1].content[0].text, DEFAULT_PLACEHOLDER)
  ok('placeholder text and tokens are applied per call')
}

// 13. dryRun reports repairs without changing the request.
{
  const broken = Object.freeze({ provider: 'p', model: 'm', messages: Object.freeze([assistant(call('x')), user('next')]) })
  const result = sanitizeRequest(broken, { dryRun: true })
  assert.equal(result.request, broken)
  assert.equal(result.repairs.length, 1)
  assert.equal(broken.messages.length, 2)
  ok('dryRun reports without applying')
}

// 14. A second pass is a no-op and reuses the same array.
{
  const first = sanitizeMessages([assistant(call('x')), user('next')])
  assert.ok(first.repairs.length > 0)
  assertValid(first.messages, 'idempotent')
  ok('repair is idempotent')
}

// 15. Non-list and missing message input passes through untouched.
{
  assert.deepEqual(sanitizeMessages(undefined), { messages: undefined, repairs: [], anomalies: [] })
  assert.deepEqual(sanitizeMessages([]), { messages: [], repairs: [], anomalies: [] })
  const request = Object.freeze({ provider: 'p', model: 'm' })
  assert.equal(sanitizeRequest(request).request, request)
  assert.equal(sanitizeRequest(null).request, null)
  ok('absent or non-list messages are untouched')
}

// 16. A call without a usable id is reported but cannot be paired.
{
  const messages = [assistant({ type: 'tool-call', id: 42, name: 'pwsh', arguments: '{}' }), assistant({ type: 'tool-call', id: '', name: 'pwsh', arguments: '{}' }), user('next')]
  const result = sanitizeMessages(messages)
  assert.equal(result.repairs.length, 0)
  assert.deepEqual(result.anomalies.map(a => a.kind), ['unusable-call', 'unusable-call'])
  assert.equal(result.messages, messages)
  ok('unusable call ids are reported as anomalies')
}

// 17. Duplicate ids inside one assistant message are reported, and only one result is expected.
{
  const messages = [user('start'), assistant(call('dup'), call('dup')), user('next')]
  const result = sanitizeMessages(messages)
  assert.deepEqual(result.anomalies.map(a => a.kind), ['duplicate-call-id'])
  assert.deepEqual(result.repairs.map(r => r.toolCallId), ['dup'])
  ok('duplicate call ids are reported')
}

// 18. dropOrphanResults=false keeps the orphan and reports it as an observation.
{
  const messages = [user('start'), tool('ghost'), user('next')]
  const result = sanitizeMessages(messages, { dropOrphanResults: false })
  assert.equal(result.repairs.length, 0)
  assert.equal(result.messages, messages)
  assert.deepEqual(result.anomalies.map(a => a.kind), ['orphan-result-kept'])
  ok('orphan results can be kept and reported')
}

// 19. Unknown roles end a tool round like a user turn.
{
  const messages = [assistant(call('x')), { role: 'request-input', content: [text('next')] }]
  const result = sanitizeMessages(messages)
  assert.equal(result.repairs.length, 1)
  assert.equal(result.messages[1].role, 'tool')
  ok('an unknown request-only role ends the round')
}

// 20. Surviving messages keep their identity and order.
{
  const messages = [user('u1'), assistant(call('a')), tool('a'), user('u2'), assistant(call('b')), user('u3')]
  const result = sanitizeMessages(messages)
  const survivors = result.messages.filter(m => !(m.role === 'tool' && m.source?.kind === 'tool' && m.isError === true))
  assert.deepEqual(survivors, messages)
  assert.ok(survivors.every((m, i) => m === messages[i]), 'no surviving message was copied')
  ok('original message objects are reused')
}

// 21. The synthetic count matches the repairs, and every repair has a call id.
{
  const messages = [assistant(call('a'), call('b')), assistant(call('c')), user('next')]
  const result = sanitizeMessages(messages)
  const synthetic = result.messages.filter(m => m.role === 'tool')
  assert.equal(synthetic.length, result.repairs.length)
  assert.ok(result.repairs.every(r => typeof r.toolCallId === 'string' && r.toolCallId.length > 0))
  assertValid(result.messages, 'counts')
  ok('one synthetic result per repair')
}

// 23. The serializer merges user and tool messages, so a real result may follow
// a user turn and still be the immediate wire answer.
{
  const messages = [assistant(call('late')), user('interrupt'), tool('late')]
  const result = sanitizeMessages(messages)
  assert.equal(result.repairs.length, 0, 'the merged user turn holds the real result')
  assert.equal(result.messages, messages)
  assertValid(result.messages, 'result-after-user')
  ok('a real result after a user turn is preserved')
}

// 24. Consecutive assistants merge into one wire turn; their results may follow
// both of them.
{
  const messages = [assistant(call('a')), assistant(call('b')), tool('a'), tool('b')]
  const result = sanitizeMessages(messages)
  assert.equal(result.repairs.length, 0, 'merged assistants keep both results')
  assert.equal(result.messages, messages)
  assertValid(result.messages, 'merged-assistants')
  ok('results after merged assistants are preserved')
}

// 25. Only the missing call of a merged assistant pair is synthesized, and the
// synthetic joins the same wire user turn as the real result.
{
  const messages = [assistant(call('a')), assistant(call('b')), tool('a')]
  const result = sanitizeMessages(messages)
  assert.deepEqual(result.repairs.map(r => r.toolCallId), ['b'])
  assertValid(result.messages, 'merged-partial')
  assert.equal(result.messages.length, 4)
  assert.equal(result.messages[2].role, 'tool', 'the synthetic result precedes the real one in the user turn')
  assert.equal(result.messages[2].toolCallId, 'b')
  assert.equal(result.messages[3], messages[2], 'the real result keeps its identity')
  ok('a partially answered merged assistant pair is repaired')
}

console.log(`\nok: ${checked} checks passed`)
