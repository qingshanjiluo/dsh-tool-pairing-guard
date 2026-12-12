/**
 * Request-body budget: shrink an oversized outbound request before it is sent.
 *
 * Some gateways reject a request whose body exceeds a hard cap, and they report
 * it as a read timeout rather than an error about size (measured on
 * `api.dshapi.icu`: 8.00 MiB passes, 8.10 MiB fails with `408 Timed out while
 * reading request body` after ~60 s). The same body is accepted by gateways
 * without that cap, so a session moved between routes fails only on the capped
 * one.
 *
 * This module makes the request fit, in three increasingly destructive passes,
 * always from the oldest content outward and never inside the newest
 * `keepRecentMessages` messages:
 *
 *   1. replace old tool results with a short placeholder (keeps the call id, so
 *      tool pairing survives);
 *   2. remove old image blocks (replaced by deterministic text);
 *   3. drop whole old messages, then let the pairing repair clean up leftovers.
 *
 * The first message stays as an anchor: it is the compaction summary or the
 * session's opening request, which gives the model its task.
 *
 * @module @local/dsh-tool-pairing-guard/trim
 */

/** Default body budget: 7 MiB, leaving headroom under a measured 8 MiB cap. */
export const DEFAULT_MAX_REQUEST_BYTES = 7 * 1024 * 1024

/** Default replacement text for a trimmed tool result. */
export const DEFAULT_TRIMMED_TOOL_TEXT =
  '[output trimmed: this result was dropped to keep the request under the provider body limit]'

/** Default replacement text for a dropped image. */
export const DEFAULT_TRIMMED_IMAGE_TEXT =
  '[image omitted to keep the request under the provider body limit]'

/** Rough per-message overhead (role, id, JSON structure). */
const MESSAGE_OVERHEAD = 40

/** Rough per-block overhead beyond its payload. */
const BLOCK_OVERHEAD = 40

/** Conservative multiplier for JSON escaping of text payloads. */
const ESCAPE_RATIO = 1.05

/**
 * UTF-8 byte length of a string, or 0 for a non-string.
 * @param value - candidate text.
 * @returns byte count.
 */
function bytesOf(value) {
  if (typeof value !== 'string' || value.length === 0) return 0
  return Buffer.byteLength(value, 'utf8')
}

/**
 * Estimate the bytes one content block costs in the serialized body.
 * @param block - one content block.
 * @param options - resolved budget options.
 * @returns estimated bytes.
 */
function blockBytes(block, options) {
  if (block === null || typeof block !== 'object') return 0
  switch (block.type) {
    case 'text':
    case 'reasoning':
      return BLOCK_OVERHEAD + Math.ceil(bytesOf(block.text) * ESCAPE_RATIO)
    case 'tool-call': {
      const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})
      return BLOCK_OVERHEAD + bytesOf(block.id) + bytesOf(block.name) + Math.ceil(bytesOf(args) * ESCAPE_RATIO)
    }
    case 'image':
    case 'file':
      return BLOCK_OVERHEAD + options.imageEstimateBytes
    case 'tool-addition':
    case 'tool-removal':
      return BLOCK_OVERHEAD + 40
    default:
      return BLOCK_OVERHEAD + Math.ceil(bytesOf(JSON.stringify(block)) * ESCAPE_RATIO)
  }
}

/**
 * Estimate the bytes one message costs in the serialized body.
 * @param message - one request message.
 * @param options - resolved budget options.
 * @returns estimated bytes.
 */
export function messageBytes(message, options) {
  const content = Array.isArray(message?.content) ? message.content : []
  let total = MESSAGE_OVERHEAD
  for (const block of content) total += blockBytes(block, options)
  if (typeof message?.toolCallId === 'string') total += BLOCK_OVERHEAD + bytesOf(message.toolCallId)
  return total
}

/**
 * Estimate the bytes the whole request costs.
 * @param request - the request about to be dispatched.
 * @param options - resolved budget options.
 * @returns estimated bytes including system prompt and tool declarations.
 */
export function estimateRequestBytes(request, options) {
  let total = 0
  for (const message of request?.messages ?? []) total += messageBytes(message, options)
  const system = request?.system
  if (typeof system === 'string') total += Math.ceil(bytesOf(system) * ESCAPE_RATIO)
  const tools = request?.tools
  if (Array.isArray(tools) && tools.length > 0) total += Math.ceil(bytesOf(JSON.stringify(tools)) * ESCAPE_RATIO)
  if (request?.toolHistory !== undefined) total += Math.ceil(bytesOf(JSON.stringify(request.toolHistory)) * ESCAPE_RATIO)
  return total
}

/**
 * Resolve budget options with defaults and bounds.
 * @param config - the plugin's config block.
 * @returns resolved options.
 */
export function resolveBudgetOptions(config) {
  const value = config ?? {}
  const budget = Number(value.maxRequestBytes)
  const keep = Number(value.keepRecentMessages)
  const imageEstimate = Number(value.imageEstimateBytes)
  const maxImages = Number(value.maxRequestImages)
  const overrides = {}
  const raw = value.providerBudgets
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [provider, bytes] of Object.entries(raw)) {
      const n = Number(bytes)
      if (typeof provider === 'string' && provider !== '' && Number.isFinite(n) && n >= 0) {
        overrides[provider] = Math.floor(n)
      }
    }
  }
  return {
    maxRequestBytes: Number.isFinite(budget) && budget >= 0 ? Math.floor(budget) : DEFAULT_MAX_REQUEST_BYTES,
    providerBudgets: overrides,
    keepRecentMessages: Number.isFinite(keep) && keep >= 0 ? Math.floor(keep) : 12,
    imageEstimateBytes: Number.isFinite(imageEstimate) && imageEstimate > 0 ? Math.floor(imageEstimate) : 1536 * 1024,
    maxRequestImages: Number.isFinite(maxImages) && maxImages >= 0 ? Math.floor(maxImages) : 8,
    trimmedToolText: typeof value.trimmedToolText === 'string' && value.trimmedToolText !== ''
      ? value.trimmedToolText
      : DEFAULT_TRIMMED_TOOL_TEXT,
    trimmedImageText: typeof value.trimmedImageText === 'string' && value.trimmedImageText !== ''
      ? value.trimmedImageText
      : DEFAULT_TRIMMED_IMAGE_TEXT,
  }
}

/**
 * Resolve the budget for one request, honoring a per-provider override.
 * @param options - resolved budget options.
 * @param provider - the route name on the request.
 * @returns the same options with this route's budget applied.
 */
export function budgetFor(options, provider) {
  const override = typeof provider === 'string' ? options.providerBudgets?.[provider] : undefined
  if (override === undefined || override === options.maxRequestBytes) return options
  return { ...options, maxRequestBytes: override }
}

/**
 * Shrink a request until its estimated body fits the budget.
 * @param request - the request about to be dispatched.
 * @param options - resolved budget options.
 * @returns a possibly rewritten request plus what was changed.
 */
export function planRequest(request, options) {
  const stats = {
    before: 0,
    after: 0,
    trimmedToolResults: 0,
    droppedImages: 0,
    droppedMessages: 0,
    changed: false,
  }
  if (request === null || typeof request !== 'object') return { request, stats }
  if (!(options.maxRequestBytes > 0) && !(options.maxRequestImages > 0)) return { request, stats }

  const messages = Array.isArray(request.messages) ? request.messages : []
  stats.before = estimateRequestBytes(request, options)

  const output = messages.slice()
  let total = stats.before
  const protectedFrom = Math.max(1, output.length - options.keepRecentMessages)

  /** Replace one message and keep the running estimate accurate. */
  const replaceAt = (index, next) => {
    const delta = messageBytes(next, options) - messageBytes(output[index], options)
    output[index] = next
    total += delta
  }

  // Pass 0: hard cap on image count, oldest first.
  if (options.maxRequestImages > 0) {
    let seen = 0
    for (let i = output.length - 1; i >= 0; i--) {
      const blocks = output[i]?.content
      if (!Array.isArray(blocks)) continue
      for (let b = blocks.length - 1; b >= 0; b--) {
        if (blocks[b]?.type !== 'image') continue
        seen++
        if (seen <= options.maxRequestImages) continue
        const next = blocks.slice()
        next[b] = { type: 'text', text: options.trimmedImageText }
        replaceAt(i, { ...output[i], content: next })
        stats.droppedImages++
      }
    }
  }

  // Pass 1: tool results, oldest first. The budget passes only run when the
  // request is over budget, so an in-budget request keeps every result.
  if (total > options.maxRequestBytes) {
    for (let i = 0; i < protectedFrom && total > options.maxRequestBytes; i++) {
      const message = output[i]
      if (message?.role !== 'tool') continue
      replaceAt(i, {
        ...message,
        content: [{ type: 'text', text: options.trimmedToolText }],
      })
      stats.trimmedToolResults++
    }
  }

  // Pass 2: images still inside the remaining history, oldest first.
  if (total > options.maxRequestBytes) {
    for (let i = 0; i < protectedFrom && total > options.maxRequestBytes; i++) {
      const message = output[i]
      const blocks = message?.content
      if (!Array.isArray(blocks) || !blocks.some(block => block?.type === 'image')) continue
      const next = blocks.map(block => block?.type === 'image'
        ? { type: 'text', text: options.trimmedImageText }
        : block)
      replaceAt(i, { ...message, content: next })
      stats.droppedImages += blocks.filter(block => block?.type === 'image').length
    }
  }

  // Pass 3: drop whole messages from the start, keeping the anchor at 0.
  if (total > options.maxRequestBytes) {
    let cursor = 1
    while (cursor < protectedFrom && total > options.maxRequestBytes) {
      const message = output[cursor]
      if (message === undefined) break
      let width = 1
      if (message.role === 'assistant') {
        // Its tool results belong to it; drop them together.
        while (cursor + width < protectedFrom && output[cursor + width]?.role === 'tool') width++
      }
      for (let k = 0; k < width; k++) total -= messageBytes(output[cursor + k], options)
      output.splice(cursor, width)
      stats.droppedMessages += width
    }
    // The request must still open with a user or developer turn.
    while (output.length > 0 && output[0]?.role !== 'user' && output[0]?.role !== 'developer') {
      total -= messageBytes(output[0], options)
      output.shift()
      stats.droppedMessages++
    }
  }

  stats.after = total
  stats.changed = stats.trimmedToolResults > 0 || stats.droppedImages > 0 || stats.droppedMessages > 0
  if (!stats.changed) return { request, stats }
  return { request: { ...request, messages: output }, stats }
}