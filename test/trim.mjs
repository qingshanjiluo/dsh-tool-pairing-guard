/**
 * Request-body budget checks: the trimmer must fit a provider cap without
 * breaking tool pairing, which the guard repairs afterwards.
 *
 * Run with the packaged runtime:
 *   $env:ELECTRON_RUN_AS_NODE = '1'
 *   & 'D:\Program Files\DSH\DeepSeek Harness.exe' test/trim.mjs
 */
import assert from 'node:assert/strict'
import {
  DEFAULT_MAX_REQUEST_BYTES,
  DEFAULT_TRIMMED_IMAGE_TEXT,
  DEFAULT_TRIMMED_TOOL_TEXT,
  estimateRequestBytes,
  planRequest,
  resolveBudgetOptions,
} from '../trim.js'
import { sanitizeMessages } from '../sanitize.js'
import { assertValid } from './lib/wire.mjs'

const text = (value) => ({ type: 'text', text: value })
const call = (id) => ({ type: 'tool-call', id, name: 'pwsh', arguments: '{}' })
const image = (name = 'img') => ({ type: 'image', attachment: { attachmentId: name, mediaType: 'image/png', bytes: 1000, width: 10, height: 10 } })
const user = (value) => ({ role: 'user', id: `u-${value}`, source: { kind: 'user' }, content: Array.isArray(value) ? value : [text(value)] })
const assistant = (...blocks) => ({ role: 'assistant', id: 'a', source: { kind: 'model', provider: 'p', model: 'm' }, content: blocks })
const tool = (id, value) => ({ role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [text(value)] })

let checked = 0
const ok = (label) => { checked++; console.log(`ok ${checked}: ${label}`) }

// 1. Defaults and bounds.
{
  const defaults = resolveBudgetOptions()
  assert.equal(defaults.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES)
  assert.equal(defaults.keepRecentMessages, 12)
  assert.equal(defaults.maxRequestImages, 8)
  assert.equal(defaults.trimmedToolText, DEFAULT_TRIMMED_TOOL_TEXT)
  const bounded = resolveBudgetOptions({ maxRequestBytes: -1, keepRecentMessages: -2, maxRequestImages: -3 })
  assert.equal(bounded.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES)
  assert.equal(bounded.keepRecentMessages, 12)
  assert.equal(bounded.maxRequestImages, 8)
  ok('budget options keep documented defaults and bounds')
}

// 2. A request within budget is the same object.
{
  const request = Object.freeze({ messages: Object.freeze([user('a'), assistant(call('x')), tool('x', 'ok'), user('b')]) })
  const planned = planRequest(request, resolveBudgetOptions())
  assert.equal(planned.request, request)
  assert.equal(planned.stats.changed, false)
  assert.equal(planned.stats.before, planned.stats.after)
  ok('an in-budget request is untouched')
}

// 3. Old tool results are replaced first, keeping their call ids and pairing.
{
  const big = 'x'.repeat(200_000)
  const request = {
    messages: [
      user('anchor'),
      assistant(call('a1')), tool('a1', big),
      assistant(call('a2')), tool('a2', big),
      user('recent'),
    ],
  }
  const options = resolveBudgetOptions({ maxRequestBytes: 50_000, keepRecentMessages: 1 })
  const planned = planRequest(request, options)
  assert.equal(planned.stats.changed, true)
  assert.equal(planned.stats.trimmedToolResults, 2)
  assert.equal(planned.stats.droppedMessages, 0)
  assert.equal(planned.request.messages.length, request.messages.length, 'trimming a result keeps the message')
  const trimmed = planned.request.messages[2]
  assert.equal(trimmed.role, 'tool')
  assert.equal(trimmed.toolCallId, 'a1', 'the call id survives')
  assert.deepEqual(trimmed.content, [{ type: 'text', text: DEFAULT_TRIMMED_TOOL_TEXT }])
  assertValid(planned.request.messages, 'trimmed-tool-results')
  ok('oversized tool results are trimmed and stay paired')
}

// 4. Inside an oversized request, the image cap keeps the newest images and
// replaces the rest.
{
  const request = {
    messages: [user('anchor'), assistant(image('old-1'), call('x')), tool('x', 'ok'), assistant(image('new-1'), call('y')), tool('y', 'ok'), user('recent')],
  }
  // Two image estimates (2 × 1.5 MiB) exceed a 2 MiB budget; one drop fits.
  const options = resolveBudgetOptions({ maxRequestImages: 1, maxRequestBytes: 2 * 1024 * 1024 })
  const planned = planRequest(request, options)
  assert.equal(planned.stats.changed, true)
  assert.equal(planned.stats.droppedImages, 1)
  const older = planned.request.messages[1].content
  assert.equal(older[0].type, 'text')
  assert.equal(older[0].text, DEFAULT_TRIMMED_IMAGE_TEXT)
  const newer = planned.request.messages[3].content
  assert.equal(newer[0].type, 'image', 'the newest image survives')
  ok('an oversized request keeps only the newest images')
}

// 5. Whole messages are dropped from the oldest side, never the anchor, and the
// pairing repair closes what the cut leaves open.
{
  const big = 'r'.repeat(200_000)
  const request = {
    messages: [
      user('anchor'),
      assistant({ type: 'reasoning', text: big }, call('a1')), tool('a1', 'ok'),
      assistant({ type: 'reasoning', text: big }, call('a2')), tool('a2', 'ok'),
      user('recent'),
    ],
  }
  const options = resolveBudgetOptions({ maxRequestBytes: 50_000, keepRecentMessages: 1 })
  const planned = planRequest(request, options)
  assert.equal(planned.stats.changed, true)
  assert.ok(planned.stats.droppedMessages > 0)
  assert.equal(planned.request.messages[0].role, 'user', 'the anchor turn stays first')
  const repaired = sanitizeMessages(planned.request.messages)
  assertValid(repaired.messages, 'trimmed-messages')
  ok('oversized histories drop whole messages and are repaired afterwards')
}

// 6. The estimate grows with payload size.
{
  const options = resolveBudgetOptions()
  const small = estimateRequestBytes({ messages: [user('a')] }, options)
  const large = estimateRequestBytes({ messages: [user('a')], system: 's'.repeat(10_000) }, options)
  assert.ok(large > small)
  ok('the byte estimate follows the payload')
}

console.log(`\nok: ${checked} trim checks passed`)