/**
 * Real-session regressions.
 *
 * `session-around-failure.json` is a trimmed window of the folded surface of
 * the session that produced the reported provider error. Its durable history
 * keeps the reported call and its result adjacent, so the guard must not touch
 * it — documenting that the durable log itself is healthy.
 *
 * `session-head.json` is the first 120 surface messages cut at an arbitrary
 * point; it ends inside tool rounds and must be repaired into a valid wire.
 *
 * Serialization follows DSH's DeepSeek Messages serializer: tool results become
 * user messages, same-role messages merge, system/developer defer, and pairing
 * is validated on the merged wire.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sanitizeMessages } from '../sanitize.js'
import { toWire, strictViolations, adapterWalkViolations, assertValid } from './lib/wire.mjs'

const healthy = JSON.parse(readFileSync(new URL('./fixtures/session-around-failure.json', import.meta.url), 'utf8'))
const cut = JSON.parse(readFileSync(new URL('./fixtures/session-head.json', import.meta.url), 'utf8'))

// 1. The real excerpt that carried the reported failing call is already paired.
{
  const wire = toWire(healthy)
  assert.deepEqual(strictViolations(wire), [], 'the folded durable surface has no pending call')
  assert.deepEqual(adapterWalkViolations(wire), [], 'the adapter walk agrees')

  const result = sanitizeMessages(healthy)
  assert.equal(result.repairs.length, 0, 'a healthy real excerpt needs no repair')
  assert.equal(result.anomalies.length, 0, 'a healthy real excerpt has no anomalies')
  assert.equal(result.messages, healthy, 'the healthy real excerpt keeps its identity')
  assertValid(healthy, 'healthy-real-excerpt')

  const callIndex = healthy.findIndex(message => (message.content || []).some(block => block.id === 'call_0165651ece4b40f690afb295'))
  assert.ok(callIndex >= 0, 'the reported call is present in the excerpt')
  const resultIndex = healthy.findIndex(message => message.toolCallId === 'call_0165651ece4b40f690afb295')
  assert.equal(resultIndex, callIndex + 1, 'its tool result is the very next durable message')
  console.log(`ok: healthy real excerpt ${healthy.length} messages stays untouched (reported call at ${callIndex})`)
}

// 2. The cut prefix ends inside tool rounds and is repaired to a valid wire.
{
  const before = strictViolations(toWire(cut))
  assert.ok(before.length > 0, 'the cut excerpt must reproduce the reported class of violation')
  const repaired = sanitizeMessages(cut)
  assert.ok(repaired.repairs.length > 0, 'the guard repairs the cut excerpt')
  assertValid(repaired.messages, 'cut-excerpt')
  const after = strictViolations(toWire(repaired.messages))
  assert.deepEqual(after, [], 'no violation survives the repair')
  const kinds = new Set(repaired.repairs.map(repair => repair.kind))
  assert.ok(kinds.has('missing-result'), 'unanswered calls become synthetic results')
  assert.ok(repaired.repairs.every(repair => typeof repair.toolCallId === 'string' && repair.toolCallId.length > 0), 'every repair names a call id')
  console.log(`ok: cut excerpt violations ${before.length} -> 0, repairs ${repaired.repairs.length} (${[...kinds].join(', ')})`)
}

// 3. Cutting the real healthy history at a real tool-call boundary reproduces the
// reported failure shape on real content, and the repair closes it.
{
  const boundary = healthy.findIndex(message => message.role === 'assistant' && (message.content || []).some(block => block.type === 'tool-call'))
  assert.ok(boundary >= 0)
  const truncated = healthy.slice(0, boundary + 1)
  const before = strictViolations(toWire(truncated))
  assert.ok(before.length > 0, 'a mid-round cut must be visible to the provider')

  const repaired = sanitizeMessages(truncated, { placeholder: 'This tool call was interrupted.' })
  assert.ok(repaired.repairs.length > 0)
  assertValid(repaired.messages, 'real-mid-round-cut')
  assert.equal(repaired.messages.at(-1).role, 'tool')
  assert.equal(repaired.messages.at(-1).content[0].text, 'This tool call was interrupted.')
  console.log(`ok: a real mid-round cut (${before.length} violation) is repaired with ${repaired.repairs.length} synthetic result(s)`)
}