/**
 * Tool-pairing guard: a last-mile fallback for strict Messages-protocol routes.
 *
 * DSH builds one request per step from the durable session log and freezes it,
 * so neither a plugin nor an adapter may rewrite that history. The last
 * boundary that still receives a plain request object is the LLM service's
 * adapter dispatch (`adapterStream`); this plugin wraps it, repairs
 * tool-call/tool-result pairing on a copy, and lets normal dispatch and every
 * `llm/stream` listener run unchanged.
 *
 * Mounting notes (verified against DSH 0.2.2-rc.5):
 *
 *   - `ctx.get('llm')` returns Cordis's traceable proxy, not the raw service.
 *     Assigning a method on it can "succeed" while a later read returns a
 *     fresh shadow wrapper, so identity cannot be checked through the proxy.
 *   - The service class prototype is an ordinary writable object, and the
 *     descriptor read from the proxy forwards to the real target. The guard
 *     therefore patches the owner of the real `adapterStream` descriptor
 *     (instance or prototype) and verifies that exact descriptor.
 *   - Older revisions of this plugin patched the instance without recording the
 *     wrapped function; that stale own property is removed and re-mounted.
 *
 * @module @local/dsh-tool-pairing-guard
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { DEFAULT_PLACEHOLDER, sanitizeRequest } from './sanitize.js'
import { budgetFor, planRequest, resolveBudgetOptions } from './trim.js'

export const name = 'tool-pairing-guard'

/** The wrapped service must exist before `apply` runs. */
export const inject = ['llm']

/** Plugin version, mirrored in `package.json`, for diagnostics. */
export const VERSION = '0.4.0'

/** Marks a function as already guarded. */
const PATCH_MARK = Symbol.for('dsh-tool-pairing-guard.patched')

/** Stores the function a guard wrapped, so a later revision can re-mount. */
const ORIGINAL_MARK = Symbol.for('dsh-tool-pairing-guard.original')

/** Diagnostic status file; tests may redirect it with this environment variable. */
export const STATUS_PATH = process.env.DSH_TOOL_PAIRING_GUARD_STATUS
  || join(tmpdir(), 'dsh-tool-pairing-guard.status.json')

/** Minimum interval between request-counter status writes. */
const STATUS_INTERVAL_MS = 5000

/**
 * Write the diagnostic snapshot, never blocking or failing a request.
 * @param info - facts to persist.
 */
function writeStatus(info) {
  try {
    writeFileSync(STATUS_PATH, JSON.stringify({ ...info, version: VERSION, pid: process.pid, at: new Date().toISOString() }, null, 2))
  } catch {
    // Diagnostics only: a read-only temp directory must not fail the plugin.
  }
}

/**
 * Resolve the configured options with the documented defaults.
 * @param config - the row's `config` block.
 */
function resolveOptions(config) {
  const value = config ?? {}
  return {
    enabled: value.enabled !== false,
    placeholder: typeof value.placeholder === 'string' && value.placeholder !== ''
      ? value.placeholder
      : DEFAULT_PLACEHOLDER,
    dropOrphanResults: value.dropOrphanResults !== false,
    verbose: value.verbose !== false,
    dryRun: value.dryRun === true,
  }
}

/**
 * Build the mutable diagnostic counters for one mount.
 */
function createCounters() {
  return {
    requests: 0,
    repairedRequests: 0,
    trimmedRequests: 0,
    repairs: { 'missing-result': 0, 'orphan-result': 0 },
    anomalies: { 'unusable-call': 0, 'duplicate-call-id': 0, 'orphan-result-kept': 0 },
    trims: { 'trimmed-tool-results': 0, 'dropped-images': 0, 'dropped-messages': 0 },
    providers: {},
    lastRepair: undefined,
    lastTrim: undefined,
    lastRequest: undefined,
    maxRequestBytes: undefined,
  }
}

/**
 * Project the counters into the status file shape.
 * @param counters - live counters.
 */
function snapshot(counters) {
  return {
    requests: counters.requests,
    repairedRequests: counters.repairedRequests,
    ...(counters.trimmedRequests > 0 ? { trimmedRequests: counters.trimmedRequests } : {}),
    repairs: { ...counters.repairs },
    anomalies: { ...counters.anomalies },
    trims: { ...counters.trims },
    ...(Object.keys(counters.providers).length === 0 ? {} : { providers: { ...counters.providers } }),
    ...(counters.maxRequestBytes === undefined ? {} : { maxRequestBytes: counters.maxRequestBytes }),
    ...(counters.lastRepair === undefined ? {} : { lastRepair: counters.lastRepair }),
    ...(counters.lastTrim === undefined ? {} : { lastTrim: counters.lastTrim }),
    ...(counters.lastRequest === undefined ? {} : { lastRequest: counters.lastRequest }),
  }
}

/**
 * Read one own property descriptor without letting an exotic proxy throw.
 * @param owner - object to inspect.
 * @param key - property name.
 */
function ownDescriptor(owner, key) {
  try {
    return Object.getOwnPropertyDescriptor(owner, key)
  } catch {
    return undefined
  }
}

/**
 * Find the object that owns the real `adapterStream` function.
 *
 * The traceable service proxy forwards descriptor reads to its target, so this
 * sees the instance's own property or the class prototype method, never the
 * per-read shadow wrapper.
 *
 * @param llm - the injected llm service (possibly a proxy).
 * @returns owner, descriptor, function, and kind, or undefined when unavailable.
 */
function locateMethod(llm) {
  const instance = ownDescriptor(llm, 'adapterStream')
  if (instance !== undefined && 'value' in instance && typeof instance.value === 'function') {
    return { kind: 'instance', owner: llm, descriptor: instance, fn: instance.value }
  }
  let proto = Object.getPrototypeOf(llm)
  for (let depth = 0; proto !== null && depth < 32; depth++) {
    const descriptor = ownDescriptor(proto, 'adapterStream')
    if (descriptor !== undefined && 'value' in descriptor && typeof descriptor.value === 'function') {
      return { kind: 'prototype', owner: proto, descriptor, fn: descriptor.value }
    }
    proto = Object.getPrototypeOf(proto)
  }
  // A proxy-only service offers no descriptor; fall back to the visible method.
  let visible
  try {
    visible = llm.adapterStream
  } catch {
    visible = undefined
  }
  if (typeof visible === 'function') {
    return { kind: 'proxy', owner: llm, descriptor: undefined, fn: visible }
  }
  return undefined
}

/**
 * Remove a legacy instance wrapper that recorded no inner function.
 * @param llm - the service.
 * @returns true when the stale own property was removed.
 */
function removeLegacyInstanceWrapper(llm) {
  try {
    return Reflect.deleteProperty(llm, 'adapterStream')
  } catch {
    return false
  }
}

/**
 * Describe the mount target for a failure diagnostic.
 * @param llm - the service.
 */
function describeService(llm) {
  const chain = []
  try {
    let proto = Object.getPrototypeOf(llm)
    for (let depth = 0; proto !== null && depth < 8; depth++) {
      chain.push({
        name: proto.constructor?.name ?? null,
        hasAdapterStream: Object.prototype.hasOwnProperty.call(proto, 'adapterStream'),
        frozen: Object.isFrozen(proto),
      })
      proto = Object.getPrototypeOf(proto)
    }
  } catch (error) {
    chain.push({ error: String(error?.message ?? error) })
  }
  return {
    type: typeof llm,
    frozen: (() => { try { return Object.isFrozen(llm) } catch { return null } })(),
    sealed: (() => { try { return Object.isSealed(llm) } catch { return null } })(),
    ownAdapterStream: ownDescriptor(llm, 'adapterStream') !== undefined,
    prototypeChain: chain,
  }
}

/**
 * Emit one diagnostic line per repair without echoing message content.
 * @param ctx - the plugin context.
 * @param result - sanitized request result.
 * @param request - the original request, read for provider/model only.
 */
function reportRepair(ctx, result, request) {
  const summary = result.repairs
    .slice(0, 8)
    .map(repair => `${repair.kind}:${repair.toolCallId || 'unknown'}@${repair.index}`)
    .join(', ')
  const suffix = result.repairs.length > 8 ? ` (+${result.repairs.length - 8} more)` : ''
  const where = `${request?.provider ?? '?'}/${request?.model ?? '?'}`
  warn(ctx, `repaired tool pairing for ${where}: ${summary}${suffix}`)
}

/**
 * Emit one diagnostic line for observations the guard cannot fix.
 * @param ctx - the plugin context.
 * @param anomalies - observations for this request.
 * @param request - the original request, read for provider/model only.
 */
function reportAnomalies(ctx, anomalies, request) {
  const summary = anomalies
    .slice(0, 4)
    .map(anomaly => `${anomaly.kind}:${anomaly.toolCallId || 'unknown'}@${anomaly.index}`)
    .join(', ')
  const suffix = anomalies.length > 4 ? ` (+${anomalies.length - 4} more)` : ''
  const where = `${request?.provider ?? '?'}/${request?.model ?? '?'}`
  warn(ctx, `tool pairing needed but cannot be repaired for ${where}: ${summary}${suffix}`)
}

/**
 * Log through the plugin logger when present, otherwise the console.
 * @param ctx - the plugin context.
 * @param message - diagnostic line.
 */
function warn(ctx, message) {
  try {
    const logger = typeof ctx?.logger === 'function' ? ctx.logger('tool-pairing-guard') : undefined
    if (typeof logger?.warn === 'function') {
      logger.warn(message)
      return
    }
  } catch {
    // Fall through to the console.
  }
  console.warn(`[tool-pairing-guard] ${message}`)
}

/**
 * Mount the guard.
 * @param ctx - the plugin context.
 * @param config - the row's `config` block.
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  if (!options.enabled) return
  const budget = resolveBudgetOptions(config)

  ctx.effect(() => {
    const llm = ctx.get ? ctx.get('llm') : ctx.llm
    if (llm === null || typeof llm !== 'object' && typeof llm !== 'function') {
      writeStatus({ installed: false, error: 'the llm service is unavailable' })
      throw new Error('tool-pairing-guard: the llm service is unavailable, so the guard cannot be installed')
    }

    let located = locateMethod(llm)
    if (located === undefined) {
      const diagnostics = describeService(llm)
      writeStatus({ installed: false, error: 'llm.adapterStream is unavailable', diagnostics })
      throw new Error('tool-pairing-guard: llm.adapterStream is unavailable, so the guard cannot be installed')
    }

    // An own accessor or non-function would shadow a prototype patch and make
    // verification meaningless; refuse loudly instead of mounting a no-op.
    const ownProbe = ownDescriptor(llm, 'adapterStream')
    if (ownProbe !== undefined && (!('value' in ownProbe) || typeof ownProbe.value !== 'function')) {
      const diagnostics = describeService(llm)
      writeStatus({ installed: false, error: 'adapterStream is not a writable data method on the instance', diagnostics })
      throw new Error('tool-pairing-guard: adapterStream is not a writable data method on the instance')
    }

    let original = located.fn
    // When the current method is a guard of ours, the guard replaces the
    // wrapper and must restore the function it wrapped, never itself.
    let replacedGuard = false
    if (original[PATCH_MARK] === true) {
      const inner = original[ORIGINAL_MARK]
      if (typeof inner === 'function' && inner[PATCH_MARK] !== true) {
        original = inner
        replacedGuard = true
      } else if (located.kind === 'instance') {
        // Legacy revision: the own property has no recorded inner function.
        // Removing it exposes the real service method again.
        if (!removeLegacyInstanceWrapper(llm)) {
          const diagnostics = describeService(llm)
          writeStatus({ installed: false, error: 'a previous guard could not be unwrapped', diagnostics })
          throw new Error('tool-pairing-guard: a previous guard owns adapterStream and cannot be unwrapped; restart DSH')
        }
        located = locateMethod(llm)
        if (located === undefined || located.fn[PATCH_MARK] === true) {
          const diagnostics = describeService(llm)
          writeStatus({ installed: false, error: 'a previous guard could not be unwrapped', diagnostics })
          throw new Error('tool-pairing-guard: a previous guard survives unwrapping; restart DSH')
        }
        original = located.fn
      } else {
        const diagnostics = describeService(llm)
        writeStatus({ installed: false, error: 'a previous guard owns adapterStream and cannot be unwrapped', diagnostics })
        throw new Error('tool-pairing-guard: a previous guard owns adapterStream and cannot be unwrapped; restart DSH')
      }
    }

    const counters = createCounters()
    counters.maxRequestBytes = budget.maxRequestBytes
    let lastStatusWrite = 0
    let mountKind = located.kind === 'instance'
      ? 'instance-descriptor'
      : located.kind === 'prototype' ? 'prototype-descriptor' : 'proxy-descriptor'

    /** Persist install state and counters, throttled unless forced. */
    const flushStatus = (force) => {
      const now = Date.now()
      if (!force && now - lastStatusWrite < STATUS_INTERVAL_MS) return
      lastStatusWrite = now
      writeStatus({ installed: true, method: mountKind, dryRun: options.dryRun, ...snapshot(counters) })
    }

    const guarded = async function* adapterStream(request, prepared) {
      counters.requests += 1
      try {
        const providerName = typeof request?.provider === 'string' ? request.provider : '(unknown)'
        counters.providers[providerName] = (counters.providers[providerName] ?? 0) + 1
        counters.lastRequest = {
          at: new Date().toISOString(),
          provider: typeof request?.provider === 'string' ? request.provider : null,
          model: typeof request?.model === 'string' ? request.model : null,
          messages: Array.isArray(request?.messages) ? request.messages.length : null,
          prepared: prepared !== undefined,
        }
      } catch {
        // A hostile getter on the request must not break dispatch; the shape
        // diagnostic is optional.
        counters.lastRequest = { at: new Date().toISOString(), provider: null, model: null, messages: null, prepared: prepared !== undefined }
      }
      let next = request
      try {
        // 1. Fit the provider body budget first: trimming removes content and
        //    can orphan a tool call, which the repair below then settles.
        let working = request
        const requestBudget = budgetFor(budget, request?.provider)
        const planned = planRequest(request, requestBudget)
        if (counters.lastRequest !== undefined && planned.stats.before > 0) {
          counters.lastRequest.bytes = planned.stats.before
          counters.lastRequest.budget = requestBudget.maxRequestBytes
        }
        if (planned.stats.changed && options.dryRun !== true) {
          working = planned.request
          counters.trimmedRequests += 1
          counters.trims['trimmed-tool-results'] += planned.stats.trimmedToolResults
          counters.trims['dropped-images'] += planned.stats.droppedImages
          counters.trims['dropped-messages'] += planned.stats.droppedMessages
          counters.lastTrim = {
            at: new Date().toISOString(),
            provider: typeof request?.provider === 'string' ? request.provider : null,
            model: typeof request?.model === 'string' ? request.model : null,
            before: planned.stats.before,
            after: planned.stats.after,
            budget: requestBudget.maxRequestBytes,
            trimmedToolResults: planned.stats.trimmedToolResults,
            droppedImages: planned.stats.droppedImages,
            droppedMessages: planned.stats.droppedMessages,
          }
          if (options.verbose) {
            warn(ctx, `trimmed ${request?.provider ?? '?'}/${request?.model ?? '?'} request body `
              + `${(planned.stats.before / 1048576).toFixed(1)}MiB -> ${(planned.stats.after / 1048576).toFixed(1)}MiB `
              + `(tool-results ${planned.stats.trimmedToolResults}, images ${planned.stats.droppedImages}, messages ${planned.stats.droppedMessages})`)
          }
        }

        // 2. Repair tool pairing on the possibly-trimmed request.
        const result = sanitizeRequest(working, options)
        next = result.request
        if (result.repairs.length > 0) {
          counters.repairedRequests += 1
          for (const repair of result.repairs) {
            counters.repairs[repair.kind] = (counters.repairs[repair.kind] ?? 0) + 1
          }
          counters.lastRepair = {
            at: new Date().toISOString(),
            provider: typeof request?.provider === 'string' ? request.provider : null,
            model: typeof request?.model === 'string' ? request.model : null,
            repairs: result.repairs.slice(0, 8).map(repair => `${repair.kind}:${repair.toolCallId || 'unknown'}@${repair.index}`),
            total: result.repairs.length,
            applied: options.dryRun !== true,
          }
          if (options.verbose) reportRepair(ctx, result, request)
          flushStatus(true)
        } else if (result.anomalies.length > 0) {
          for (const anomaly of result.anomalies) {
            counters.anomalies[anomaly.kind] = (counters.anomalies[anomaly.kind] ?? 0) + 1
          }
          if (options.verbose) reportAnomalies(ctx, result.anomalies, request)
          flushStatus(counters.requests === 1)
        } else {
          // The first observed request always refreshes the status file, so a
          // running install is visible without waiting for a repair.
          flushStatus(counters.requests === 1 || counters.trimmedRequests > 0)
        }
      } catch (error) {
        next = request
        warn(ctx, `repair failed, dispatching the original request: ${String(error?.message ?? error)}`)
      }
      yield* original.call(this, next, prepared)
    }
    guarded[PATCH_MARK] = true
    guarded[ORIGINAL_MARK] = original

    const target = located.owner
    const prior = replacedGuard && located.descriptor !== undefined
      ? { ...located.descriptor, value: original }
      : located.descriptor
    let installed = false
    try {
      Object.defineProperty(target, 'adapterStream', {
        value: guarded,
        writable: true,
        configurable: true,
        enumerable: prior?.enumerable === true,
      })
      installed = ownDescriptor(target, 'adapterStream')?.value === guarded
    } catch {
      installed = false
    }
    if (!installed) {
      try {
        target.adapterStream = guarded
        installed = ownDescriptor(target, 'adapterStream')?.value === guarded
        if (installed) mountKind = `${mountKind}-assignment`
      } catch {
        installed = false
      }
    }

    if (!installed) {
      // A write may have landed even though the follow-up descriptor read
      // failed (an exotic proxy). Never leave an unverified wrapper behind.
      try {
        if (ownDescriptor(target, 'adapterStream')?.value === guarded) {
          if (prior === undefined) Reflect.deleteProperty(target, 'adapterStream')
          else Object.defineProperty(target, 'adapterStream', prior)
        }
      } catch {
        // Best-effort cleanup before failing the mount.
      }
      const diagnostics = describeService(llm)
      writeStatus({ installed: false, error: 'the running llm service rejected the dispatch wrapper', diagnostics })
      throw new Error('tool-pairing-guard: the running llm service rejected the dispatch wrapper')
    }

    flushStatus(true)

    return () => {
      const current = ownDescriptor(target, 'adapterStream')
      if (current?.value === guarded) {
        try {
          if (prior === undefined) Reflect.deleteProperty(target, 'adapterStream')
          else Object.defineProperty(target, 'adapterStream', prior)
        } catch {
          // Restoring is best-effort; the process is unloading this plugin.
        }
      }
      // HMR may install the next revision before this disposer runs. In that
      // case the newer guard owns the status file; leaving it alone keeps the
      // liveness counters truthful.
      const active = ownDescriptor(target, 'adapterStream')?.value
      if (typeof active === 'function' && active[PATCH_MARK] === true) return
      writeStatus({ installed: false, disposed: true, method: mountKind, ...snapshot(counters) })
    }
  })
}

/** The bundle's Config is plain data; expose the default text for surfaces. */
export { DEFAULT_PLACEHOLDER }

