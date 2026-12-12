/**
 * Property checks over generated histories.
 *
 * Invariants:
 *   - sanitize never throws;
 *   - a request with no repairs keeps the original request and array;
 *   - a repaired list is valid for the provider and for DSH's adapter walk;
 *   - repairing again changes nothing;
 *   - messages that survive stay reference-identical and ordered;
 *   - one synthetic result is added per missing-result repair.
 *
 * The generator is seeded so failures are reproducible.
 */
import assert from 'node:assert/strict'
import { sanitizeMessages, sanitizeRequest } from '../sanitize.js'
import { toWire, strictViolations, adapterWalkViolations } from './lib/wire.mjs'

let seed = Number(process.env.TPG_SEED ?? 20261212)
const random = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296
  return seed / 4294967296
}
const pick = (values) => values[Math.floor(random() * values.length)]
const text = (value) => ({ type: 'text', text: value })
const user = (value) => ({ role: 'user', id: `u-${value}`, source: { kind: 'user' }, content: [text(`message ${value}`)] })
const developer = (value) => ({ role: 'developer', id: `d-${value}`, content: [text(`update ${value}`)] })
const system = (value) => ({ role: 'system', id: `s-${value}`, source: { kind: 'system-prompt' }, content: [text(`system ${value}`)] })

let callCounter = 0
const call = () => ({ type: 'tool-call', id: `call_${++callCounter}`, name: pick(['read', 'pwsh', 'grep']), arguments: '{}' })
const assistant = (blocks) => ({ role: 'assistant', id: `a-${++callCounter}`, source: { kind: 'model', provider: 'p', model: 'm' }, content: blocks })
const tool = (id) => ({ role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [text('ok')] })

function generate() {
  const messages = [user('start')]
  const open = []
  const length = 1 + Math.floor(random() * 26)
  for (let i = 0; i < length; i++) {
    const roll = random()
    if (roll < 0.34) {
      const blocks = []
      const count = Math.floor(random() * 3)
      for (let c = 0; c < count; c++) {
        const block = call()
        blocks.push(block)
        open.push(block.id)
      }
      if (random() < 0.3) blocks.push(text('thinking out loud'))
      messages.push(assistant(blocks))
    } else if (roll < 0.62 && open.length > 0) {
      const index = Math.floor(random() * open.length)
      messages.push(tool(open.splice(index, 1)[0]))
    } else if (roll < 0.70) {
      messages.push(tool(`orphan_${++callCounter}`))
    } else if (roll < 0.82) {
      messages.push(user(`${++callCounter}`))
    } else if (roll < 0.92) {
      messages.push(developer(`${++callCounter}`))
    } else {
      messages.push(system(`${++callCounter}`))
    }
  }
  // Sometimes cut mid-round, sometimes finish the offered calls.
  for (const id of open) if (random() < 0.5) messages.push(tool(id))
  return Object.freeze(messages)
}

const syntheticCount = (messages) => messages.filter(message => message.role === 'tool' && message.source?.kind === 'tool' && message.isError === true).length

for (let iteration = 0; iteration < 500; iteration++) {
  const messages = generate()
  const result = sanitizeMessages(messages)
  const label = `iteration ${iteration}`

  if (result.repairs.length === 0) {
    assert.equal(result.messages, messages, `${label}: no-repair keeps identity`)
  } else {
    assert.ok(Object.isFrozen(result.messages), `${label}: repaired list is frozen`)
    assert.notEqual(result.messages, messages, `${label}: a repair returns a new list`)
  }

  const wire = toWire(result.messages)
  assert.deepEqual(strictViolations(wire), [], `${label}: provider-visible`)
  assert.deepEqual(adapterWalkViolations(wire), [], `${label}: adapter-visible`)

  const again = sanitizeMessages(result.messages)
  assert.equal(again.repairs.length, 0, `${label}: idempotent repairs`)
  assert.equal(again.messages, result.messages, `${label}: idempotent identity`)

  // Surviving messages keep their identity and relative order; only orphan
  // tool results may be dropped.
  const generated = new Set(messages)
  const outSet = new Set(result.messages)
  const survivingInput = messages.filter(message => outSet.has(message))
  const survivingOutput = result.messages.filter(message => generated.has(message))
  assert.deepEqual(survivingOutput, survivingInput, `${label}: surviving order is preserved`)
  assert.ok(survivingOutput.every((message, index) => message === survivingInput[index]), `${label}: identity is preserved`)
  const dropped = messages.filter(message => !outSet.has(message))
  assert.ok(dropped.every(message => message.role === 'tool'), `${label}: only orphan tool results are dropped`)
  assert.equal(survivingInput.length + dropped.length, messages.length, `${label}: every message is kept or dropped`)

  // One synthetic message per missing-result repair.
  const missing = result.repairs.filter(repair => repair.kind === 'missing-result')
  const synthetics = syntheticCount(result.messages) - syntheticCount(messages)
  assert.equal(synthetics, missing.length, `${label}: one synthetic per missing-result`)

  // Frozen requests copy only when a repair applies.
  const request = Object.freeze({ provider: 'p', model: 'm', messages })
  const requestResult = sanitizeRequest(request)
  if (missing.length === 0 && result.repairs.length === 0) {
    assert.equal(requestResult.request, request, `${label}: request identity`)
  } else if (result.repairs.length > 0) {
    assert.notEqual(requestResult.request, request, `${label}: request is copied`)
    assert.ok(Object.isFrozen(requestResult.request), `${label}: repaired request is frozen`)
  }

  // dryRun never changes the request.
  const dry = sanitizeRequest(request, { dryRun: true })
  assert.equal(dry.request, request, `${label}: dryRun identity`)
  assert.equal(dry.repairs.length, result.repairs.length, `${label}: dryRun reports the same repairs`)
}

// Keeping orphan results is a diagnostic mode; it must never synthesize or drop.
{
  const messages = [user('a'), tool('ghost'), user('b')]
  const kept = sanitizeMessages(messages, { dropOrphanResults: false })
  assert.equal(kept.messages, messages)
  assert.equal(kept.repairs.length, 0)
  assert.deepEqual(kept.anomalies.map(anomaly => anomaly.kind), ['orphan-result-kept'])
}

console.log('ok: 500 generated histories kept every invariant')