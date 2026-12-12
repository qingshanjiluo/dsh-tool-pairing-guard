/**
 * Mount-level checks: the guard wraps the real dispatch owner, repairs on the
 * way in, survives Cordis's traceable service proxy, and restores itself.
 *
 * The fake service below reproduces the two proxy behaviors that matter:
 *   - every function read returns a fresh wrapper bound to the proxy receiver,
 *     so identity cannot be checked through the proxy;
 *   - descriptor and prototype reads forward to the real target.
 */
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertValid } from './lib/wire.mjs'

// Keep the checks away from the running app's diagnostic file.
process.env.DSH_TOOL_PAIRING_GUARD_STATUS = join(tmpdir(), `dsh-tool-pairing-guard.test-${process.pid}.json`)
const { apply, STATUS_PATH, VERSION } = await import('../index.js')
const { DEFAULT_TRIMMED_TOOL_TEXT } = await import('../trim.js')

const PATCH_MARK = Symbol.for('dsh-tool-pairing-guard.patched')

const call = (id) => ({ type: 'tool-call', id, name: 'pwsh', arguments: '{}' })
const assistant = (id) => ({ role: 'assistant', id: `a-${id}`, source: { kind: 'model', provider: 'p', model: 'm' }, content: [call(id)] })
const tool = (id, value = 'ok') => ({ role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [{ type: 'text', text: value }] })
const user = (value) => ({ role: 'user', id: 'u', source: { kind: 'user' }, content: [{ type: 'text', text: value }] })

/** Wrap a service in the traceable proxy shape Cordis hands to plugins. */
function traceable(raw) {
  let proxy
  proxy = new Proxy(raw, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value !== 'function') return value
      return function tracedMethod(...args) {
        return Reflect.apply(value, proxy, args)
      }
    },
  })
  return proxy
}

class FakeLlm {
  constructor() {
    this.served = []
  }

  async *adapterStream(request, prepared) {
    this.served.push({ request, prepared, self: this })
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const drain = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const readStatus = () => JSON.parse(readFileSync(STATUS_PATH, 'utf8'))
const resetStatus = () => { try { rmSync(STATUS_PATH) } catch {} }
const originalOf = (proto) => Object.getOwnPropertyDescriptor(proto, 'adapterStream').value

let checked = 0
const ok = (label) => { checked++; console.log(`ok ${checked}: ${label}`) }

// 1. A plain install patches the prototype descriptor, not a proxy read.
{
  resetStatus()
  const raw = new FakeLlm()
  const llm = traceable(raw)
  const original = originalOf(FakeLlm.prototype)
  const warnings = []
  const disposers = []
  const ctx = {
    get: () => llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: (message) => warnings.push(message) }),
  }
  apply(ctx, { verbose: true })
  assert.equal(disposers.length, 1)
  const patched = originalOf(FakeLlm.prototype)
  assert.notEqual(patched, original)
  assert.equal(patched[PATCH_MARK], true)
  assert.equal(Object.getOwnPropertyDescriptor(raw, 'adapterStream'), undefined, 'no instance own property was created')
  const status = readStatus()
  assert.equal(status.installed, true)
  assert.equal(status.method, 'prototype-descriptor')
  assert.equal(status.version, VERSION)
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.version, VERSION, 'the manifest and the code version agree')
  ok('prototype descriptor is patched and verified')

  const request = Object.freeze({
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    messages: Object.freeze([user('start'), assistant('x'), user('继续')]),
  })
  await drain(llm.adapterStream(request))
  assert.equal(raw.served.length, 1)
  const sent = raw.served[0].request
  assert.equal(sent.messages.length, 4, 'the synthetic result reached the adapter')
  assert.equal(sent.messages[2].role, 'tool')
  assert.equal(sent.messages[2].toolCallId, 'x')
  assert.equal(request.messages.length, 3, 'the caller request stays untouched')
  assert.equal(raw.served[0].self, llm, 'the original method still sees the service as `this`')
  ok('a broken request is repaired before dispatch')

  // The first observed request forces a counter flush, so liveness is visible.
  const afterRequest = readStatus()
  assert.equal(afterRequest.requests, 1)
  assert.equal(afterRequest.repairedRequests, 1)
  assert.equal(afterRequest.repairs['missing-result'], 1)
  assert.equal(afterRequest.lastRepair.provider, 'deepseek-account')
  assert.equal(afterRequest.lastRepair.applied, true)
  assert.equal(afterRequest.lastRequest.messages, 3, 'the assembled request shape is recorded without content')
  assert.equal(afterRequest.lastRequest.prepared, false)
  assert.equal(afterRequest.lastRequest.provider, 'deepseek-account')
  ok('the status file records liveness and the last repair')

  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /deepseek-account\/deepseek-flash/)
  assert.match(warnings[0], /missing-result:x@2/)
  assert.doesNotMatch(warnings[0], /继续/, 'diagnostics never echo message content')
  ok('verbose repair logging names only provider, model and call ids')

  const healthy = Object.freeze({ provider: 'p', model: 'm', messages: Object.freeze([user('hello')]) })
  await drain(llm.adapterStream(healthy))
  assert.equal(raw.served[1].request, healthy, 'a healthy request keeps its identity')
  ok('healthy requests are dispatched unchanged')

  for (const dispose of disposers) dispose()
  assert.equal(originalOf(FakeLlm.prototype), original)
  const disposed = readStatus()
  assert.equal(disposed.installed, false)
  assert.equal(disposed.disposed, true)
  assert.equal(disposed.requests, 2)
  ok('dispose restores the original method and records it')
}

// 2. A second apply replaces the guard instead of stacking wrappers.
{
  resetStatus()
  const raw = new FakeLlm()
  const llm = traceable(raw)
  const original = originalOf(FakeLlm.prototype)
  const disposers = []
  const ctx = {
    get: () => llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: () => {} }),
  }
  apply(ctx, { verbose: false })
  const first = originalOf(FakeLlm.prototype)
  apply(ctx, { verbose: false })
  const second = originalOf(FakeLlm.prototype)
  assert.notEqual(second, first)
  assert.equal(second[Symbol.for('dsh-tool-pairing-guard.original')], original, 'the new guard wraps the real method')

  // The live guard repairs; its counters own the status file.
  await drain(llm.adapterStream({ provider: 'p', model: 'm', messages: [user('a'), assistant('x'), user('b')] }))
  assert.equal(readStatus().installed, true)
  assert.equal(readStatus().repairedRequests, 1)

  // Disposing the superseded instance first must not clobber the live status.
  disposers[0]()
  const superseded = readStatus()
  assert.equal(superseded.installed, true, 'a newer guard keeps the status truthful')
  assert.equal(superseded.repairedRequests, 1)
  assert.equal(originalOf(FakeLlm.prototype), second, 'the older disposer leaves the newer guard alone')

  disposers[1]()
  assert.equal(originalOf(FakeLlm.prototype), original)
  assert.equal(readStatus().installed, false)
  ok('re-applying replaces the guard and unwraps the chain')
}

// 3. The 0.1.x legacy instance wrapper is removed before mounting.
{
  resetStatus()
  const raw = new FakeLlm()
  const original = originalOf(FakeLlm.prototype)
  const stale = async function* staleGuard() { yield { type: 'stale' } }
  stale[PATCH_MARK] = true
  raw.adapterStream = stale
  const llm = traceable(raw)
  const disposers = []
  const ctx = {
    get: () => llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: () => {} }),
  }
  apply(ctx, { verbose: false })
  assert.equal(Object.getOwnPropertyDescriptor(raw, 'adapterStream'), undefined, 'the stale own property is gone')
  const patched = originalOf(FakeLlm.prototype)
  assert.equal(patched[Symbol.for('dsh-tool-pairing-guard.original')], original)
  await drain(llm.adapterStream({ provider: 'p', model: 'm', messages: [user('a'), assistant('x'), user('b')] }))
  assert.equal(raw.served.length, 1, 'the new guard dispatches to the real method')
  for (const dispose of disposers) dispose()
  ok('a legacy instance wrapper is recovered')
}

// 4. Another plugin's instance wrapper is preserved in the chain.
{
  resetStatus()
  const raw = new FakeLlm()
  const outerCalls = []
  const outer = async function* otherGuard(request) {
    outerCalls.push(request)
    yield { type: 'from-outer' }
  }
  raw.adapterStream = outer
  const llm = traceable(raw)
  const disposers = []
  const ctx = {
    get: () => llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: () => {} }),
  }
  apply(ctx, { verbose: false })
  const installed = Object.getOwnPropertyDescriptor(raw, 'adapterStream').value
  assert.equal(installed[Symbol.for('dsh-tool-pairing-guard.original')], outer, 'the other guard stays in the chain')
  const chunks = await drain(llm.adapterStream({ provider: 'p', model: 'm', messages: [user('a'), assistant('x'), user('b')] }))
  assert.equal(outerCalls.length, 1, 'the outer wrapper still runs')
  assert.deepEqual(chunks, [{ type: 'from-outer' }])
  for (const dispose of disposers) dispose()
  assert.equal(Object.getOwnPropertyDescriptor(raw, 'adapterStream').value, outer)
  ok('a foreign instance wrapper is chained, not discarded')
}

// 5. prepared calls, adapter throws and cancellation behavior stay transparent.
{
  resetStatus()
  const raw = new FakeLlm()
  const llm = traceable(raw)
  const disposers = []
  const ctx = {
    get: () => llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: () => {} }),
  }
  apply(ctx, { verbose: false })
  const prepared = Object.freeze({ marker: 'prepared' })
  await drain(llm.adapterStream({ provider: 'p', model: 'm', messages: [user('a')] }, prepared))
  assert.equal(raw.served[0].prepared, prepared, 'the prepared handle passes through untouched')
  assert.equal(readStatus().lastRequest.prepared, true, 'prepared dispatches are recorded')

  class FailingLlm {
    async *adapterStream() { throw new Error('boom') }
  }
  const failingRaw = new FailingLlm()
  const failingCtx = {
    get: () => traceable(failingRaw),
    effect: (fn) => { fn() },
    logger: () => ({ warn: () => {} }),
  }
  apply(failingCtx, { verbose: false })
  await assert.rejects(() => drain(traceable(failingRaw).adapterStream({ provider: 'p', model: 'm', messages: [user('a')] })), /boom/)
  for (const dispose of disposers) dispose()
  ok('prepared handles and adapter failures pass through')
}

// 6. enabled=false mounts nothing.
{
  resetStatus()
  const raw = new FakeLlm()
  const original = originalOf(FakeLlm.prototype)
  let effects = 0
  const ctx = { get: () => traceable(raw), effect: () => { effects++ }, logger: () => ({ warn: () => {} }) }
  apply(ctx, { enabled: false })
  assert.equal(effects, 0)
  assert.equal(originalOf(FakeLlm.prototype), original)
  assert.throws(() => readStatus())
  ok('enabled=false registers no effect and writes no status')
}

// 7. A service without adapterStream fails loudly.
{
  resetStatus()
  assert.throws(() => apply({
    get: () => ({}),
    effect: (fn) => { fn() },
    logger: () => ({ warn: () => {} }),
  }, {}), /adapterStream is unavailable/)
  const status = readStatus()
  assert.equal(status.installed, false)
  assert.match(status.error, /unavailable/)
  assert.ok(status.diagnostics)
  ok('a missing dispatch method fails the mount and records diagnostics')
}

// 8. A frozen prototype cannot be patched; the mount reports it.
{
  resetStatus()
  class FrozenLlm {
    async *adapterStream() { yield { type: 'finish' } }
  }
  Object.freeze(FrozenLlm.prototype)
  assert.throws(() => apply({
    get: () => traceable(new FrozenLlm()),
    effect: (fn) => { fn() },
    logger: () => ({ warn: () => {} }),
  }, {}), /rejected the dispatch wrapper/)
  const status = readStatus()
  assert.equal(status.installed, false)
  assert.match(status.error, /rejected/)
  ok('an unwritable dispatch method fails the mount with diagnostics')
}

// 9. dryRun reports but dispatches the original request.
{
  resetStatus()
  const raw = new FakeLlm()
  const llm = traceable(raw)
  const warnings = []
  const disposers = []
  const ctx = {
    get: () => llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: (message) => warnings.push(message) }),
  }
  apply(ctx, { dryRun: true })
  const request = { provider: 'p', model: 'm', messages: [user('a'), assistant('x'), user('b')] }
  await drain(llm.adapterStream(request))
  assert.equal(raw.served[0].request, request, 'dryRun dispatches the original object')
  const status = readStatus()
  assert.equal(status.dryRun, true)
  assert.equal(status.repairedRequests, 1)
  assert.equal(status.lastRepair.applied, false)
  assert.equal(status.method, 'prototype-descriptor')
  for (const dispose of disposers) dispose()
  ok('dryRun reports repairs and leaves the request untouched')
}

// 10. A failing sanitizer must not break dispatch.
{
  resetStatus()
  const raw = new FakeLlm()
  const llm = traceable(raw)
  const warnings = []
  const disposers = []
  const ctx = {
    get: () => llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: (message) => warnings.push(message) }),
  }
  apply(ctx, { verbose: true })
  const request = { provider: 'p', model: 'm' }
  Object.defineProperty(request, 'messages', { enumerable: true, get() { throw new Error('getter boom') } })
  await drain(llm.adapterStream(request))
  assert.equal(raw.served[0].request, request)
  assert.ok(warnings.some(message => /repair failed/.test(message)))
  for (const dispose of disposers) dispose()
  ok('a sanitizer failure falls back to the original request')
}

// 11. An instance accessor that shadows the prototype method is refused.
{
  resetStatus()
  const raw = new FakeLlm()
  Object.defineProperty(raw, 'adapterStream', {
    configurable: true,
    get() { return async function* shadowed() { yield { type: 'shadowed' } } },
  })
  assert.throws(() => apply({
    get: () => traceable(raw),
    effect: (fn) => { fn() },
    logger: () => ({ warn: () => {} }),
  }, {}), /not a writable data method/)
  const status = readStatus()
  assert.equal(status.installed, false)
  assert.match(status.error, /not a writable data method/)
  ok('an accessor shadowing the dispatch method is refused')
}

// 12. The service may be reached through ctx.llm instead of ctx.get.
{
  resetStatus()
  const raw = new FakeLlm()
  const llm = traceable(raw)
  const disposers = []
  apply({
    llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: () => {} }),
  }, { verbose: false })
  assert.equal(originalOf(FakeLlm.prototype)[PATCH_MARK], true)
  for (const dispose of disposers) dispose()
  ok('ctx.llm fallback mounts the same way')
}

// 18. An oversized request is trimmed first and then pairing-repaired.
{
  resetStatus()
  const raw = new FakeLlm()
  const llm = traceable(raw)
  const disposers = []
  const warnings = []
  const ctx = {
    get: () => llm,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: () => ({ warn: (message) => warnings.push(message) }),
  }
  apply(ctx, { verbose: true, maxRequestBytes: 50_000, keepRecentMessages: 1 })

  const big = 'x'.repeat(200_000)
  const request = {
    provider: 'p',
    model: 'm',
    messages: [
      user('anchor'),
      assistant('a1'), tool('a1', big),
      assistant('a2'), tool('a2', big),
      user('recent'),
    ],
  }
  await drain(llm.adapterStream(request))
  const sent = raw.served[0].request
  assert.notEqual(sent, request, 'the trimmed request is a new object')
  assert.equal(sent.messages.length, request.messages.length, 'trimming tool results keeps the messages')
  assert.deepEqual(sent.messages[2].content, [{ type: 'text', text: DEFAULT_TRIMMED_TOOL_TEXT }])
  assertValid(sent.messages, 'trimmed-dispatch')

  const status = readStatus()
  assert.equal(status.installed, true)
  assert.equal(status.trimmedRequests, 1)
  assert.equal(status.trims['trimmed-tool-results'], 2)
  assert.equal(status.maxRequestBytes, 50_000)
  assert.equal(status.lastTrim.budget, 50_000)
  assert.ok(status.lastTrim.before > status.lastTrim.after)
  assert.ok(warnings.some(message => /trimmed p\/m request body/.test(message)))
  assert.ok(warnings.every(message => !message.includes(big)), 'trim logging never echoes content')

  const small = Object.freeze({ provider: 'p', model: 'm', messages: Object.freeze([user('hi')]) })
  await drain(llm.adapterStream(small))
  assert.equal(raw.served[1].request, small, 'an in-budget request keeps its identity')
  assert.equal(readStatus().trimmedRequests, 1)
  for (const dispose of disposers) dispose()
  ok('an oversized request is trimmed, repaired and counted')
}

console.log(`\nok: ${checked} mount checks passed`)