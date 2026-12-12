/**
 * Tool-pairing repair for outbound model requests.
 *
 * A strict provider (Anthropic-style Messages endpoints such as DeepSeek's)
 * rejects a request when an assistant message carries a `tool-call` block that
 * is not answered inside the immediately following turn:
 *
 *   `messages.N.M: tool_use ids were found without tool_result blocks
 *    immediately after: call_...`
 *
 * The same history is accepted by lenient OpenAI-compatible gateways, so
 * switching a session between routes can surface it. DSH's own Messages
 * serializer validates most of the invariant, but its assistant branch resets
 * the pending set without first checking it, so an unanswered call followed by
 * another assistant (or a system update flushed before it) can leave the
 * process and fail only at the provider.
 *
 * This module rewrites a request's `messages` so the wire invariant holds:
 *
 *   - every unanswered `tool-call` receives a synthetic `tool` result at the
 *     next pairing boundary (a user turn, the next assistant turn, or the end);
 *   - every `tool` message whose call id is not pending is dropped by default.
 *
 * `system` and `developer` messages are transparent to pairing: DSH defers
 * them to the next assistant when it builds the wire body, so a real tool
 * result that follows one must never be mistaken for an orphan.
 *
 * The input request is never mutated; frozen messages are reused as-is.
 *
 * @module @local/dsh-tool-pairing-guard/sanitize
 */

/** Default result text for a call that never returned. */
export const DEFAULT_PLACEHOLDER =
  'The tool call was interrupted before it produced a result. Continue from the current state without it.'

/** Placeholder tokens substituted per unanswered call. */
const PLACEHOLDER_TOKENS = ['{tool}', '{id}']

/**
 * @typedef {{ kind: 'missing-result' | 'orphan-result', toolCallId: string, index: number, toolName?: string }} Repair
 * @typedef {{ kind: 'unusable-call' | 'duplicate-call-id' | 'orphan-result-kept', index: number, toolCallId: string, toolName?: string, detail?: string }} Anomaly
 * @typedef {{ messages: unknown, repairs: Repair[], anomalies: Anomaly[] }} SanitizeResult
 */

/**
 * Resolve the configured placeholder text.
 * @param options - caller options.
 * @returns a non-empty placeholder.
 */
function resolvePlaceholder(options) {
  const value = options?.placeholder
  return typeof value === 'string' && value !== '' ? value : DEFAULT_PLACEHOLDER
}

/**
 * Render the synthetic result text for one call.
 * @param template - configured placeholder, possibly with `{tool}` / `{id}` tokens.
 * @param id - the assistant tool-call id.
 * @param name - the recorded tool name, when known.
 * @returns the text the model sees.
 */
function placeholderText(template, id, name) {
  if (!template.includes('{')) return template
  let text = template
  for (const token of PLACEHOLDER_TOKENS) {
    if (!text.includes(token)) continue
    text = token === '{tool}'
      ? text.split(token).join(name || 'the tool')
      : text.split(token).join(id)
  }
  return text
}

/**
 * Build the synthetic result message for one unanswered call.
 *
 * `source` is present so any reader that trusts the durable tool-message shape
 * still finds the call id; request-only messages need no `id`.
 * @param id - the assistant tool-call id.
 * @param text - rendered placeholder text.
 * @returns a request-only tool message.
 */
function syntheticResult(id, text) {
  const message = {
    role: 'tool',
    source: { kind: 'tool', callId: id },
    toolCallId: id,
    content: [{ type: 'text', text }],
    isError: true,
  }
  return Object.freeze(message)
}

/**
 * Read the tool-call blocks of one assistant message.
 * @param message - a candidate message.
 * @returns the blocks worth pairing, each with its id and name.
 */
function toolCalls(message) {
  const content = Array.isArray(message.content) ? message.content : []
  const calls = []
  for (const block of content) {
    if (block?.type !== 'tool-call') continue
    const id = typeof block.id === 'string' ? block.id : ''
    calls.push({ id, name: typeof block.name === 'string' ? block.name : '' })
  }
  return calls
}

/**
 * Repair tool-call/tool-result pairing in a message list.
 *
 * Healthy input returns the original array (reference equality) so the request
 * keeps its prompt-cache prefix and dispatch object.
 *
 * The walk mirrors DSH's Messages serializer instead of using raw roles as
 * boundaries, because the serializer merges before it validates:
 *
 *   - consecutive assistant messages merge into one wire assistant, unless a
 *     system/developer message between them flushes as a system turn;
 *   - user and tool messages merge into one wire user turn, and the serializer
 *     moves tool_result blocks first inside it.
 *
 * A real result may therefore arrive after a user message or a sibling
 * assistant and still be valid on the wire. The round closes only at an
 * assistant that cannot merge with the previous one, or at the end; that is
 * the point where synthetic results are inserted.
 *
 * @param messages - the request messages, in conversation order.
 * @param options - placeholder text and orphan handling.
 * @returns the repaired list, applied repairs, and observations it could not repair.
 */
export function sanitizeMessages(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages, repairs: [], anomalies: [] }
  }

  const template = resolvePlaceholder(options)
  const dropOrphanResults = options?.dropOrphanResults !== false

  /** @type {Repair[]} */
  const repairs = []
  /** @type {Anomaly[]} */
  const anomalies = []
  /** @type {Map<string, { name: string }>} */
  let pending = new Map()
  const out = []
  let changed = false
  /** A wire assistant block is open (at least one assistant since the last close). */
  let blockOpen = false
  /** Output index of the first tool/user message that forms the current wire user turn. */
  let slotStart = null
  /** Input index of that same message, reported in diagnostics. */
  let slotInputIndex = -1
  /** The previous non-meta message was an assistant (merge check). */
  let lastWasAssistant = false
  /** A system/developer message appeared since that assistant (it breaks the merge). */
  let metaSinceAssistant = false

  /**
   * Emit synthetic results for every call still unanswered when the round closes.
   *
   * They are spliced at the start of the current wire user turn (or right after
   * the assistant block when no user turn exists yet), so the serializer merges
   * them into the message the provider examines for results.
   */
  const flush = (index) => {
    if (pending.size === 0) return
    const useSlot = slotStart !== null
    const at = useSlot ? slotStart : out.length
    const repairIndex = useSlot ? slotInputIndex : index
    const synthesized = []
    for (const [id, call] of pending) {
      synthesized.push(syntheticResult(id, placeholderText(template, id, call.name)))
      repairs.push({ kind: 'missing-result', toolCallId: id, index: repairIndex, toolName: call.name })
    }
    out.splice(at, 0, ...synthesized)
    changed = true
    pending = new Map()
  }

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const role = message?.role

    if (role === 'assistant') {
      // Two assistants merge only when nothing flushed a system turn between
      // them and no user/tool turn intervened. Otherwise a new wire assistant
      // starts and the previous calls must be answered now.
      const merges = lastWasAssistant && !metaSinceAssistant
      if (!merges) {
        flush(i)
        blockOpen = false
        slotStart = null
        slotInputIndex = -1
      }
      out.push(message)
      blockOpen = true
      lastWasAssistant = true
      metaSinceAssistant = false
      const seen = new Set()
      for (const call of toolCalls(message)) {
        if (call.id === '') {
          anomalies.push({ kind: 'unusable-call', index: i, toolCallId: '', toolName: call.name, detail: 'tool-call id is empty or not a string' })
          continue
        }
        if (seen.has(call.id) || pending.has(call.id)) {
          anomalies.push({ kind: 'duplicate-call-id', index: i, toolCallId: call.id, toolName: call.name, detail: 'this call id was already declared by an open assistant turn' })
          continue
        }
        seen.add(call.id)
        pending.set(call.id, { name: call.name })
      }
      continue
    }

    if (role === 'tool') {
      // Tool results share the wire user turn, so the first one opens the slot.
      if (blockOpen && slotStart === null) {
        slotStart = out.length
        slotInputIndex = i
      }
      const raw = message.toolCallId
      const id = typeof raw === 'string' ? raw : ''
      if (id !== '' && pending.has(id)) {
        pending.delete(id)
        out.push(message)
      } else if (!dropOrphanResults) {
        out.push(message)
        anomalies.push({ kind: 'orphan-result-kept', index: i, toolCallId: id, detail: 'no pending call; kept because dropOrphanResults is false' })
      } else {
        repairs.push({ kind: 'orphan-result', toolCallId: id, index: i })
        changed = true
      }
      lastWasAssistant = false
      metaSinceAssistant = false
      continue
    }

    if (role === 'system' || role === 'developer') {
      // The serializer defers these as system turns and flushes them before the
      // next assistant, so a real result that follows one must be preserved.
      out.push(message)
      metaSinceAssistant = true
      continue
    }

    // user turns (durable or request-only) and any unknown role share the user turn.
    if (blockOpen && slotStart === null) {
      slotStart = out.length
      slotInputIndex = i
    }
    out.push(message)
    lastWasAssistant = false
    metaSinceAssistant = false
  }

  flush(messages.length)

  if (!changed) return { messages, repairs, anomalies }
  return { messages: Object.freeze(out), repairs, anomalies }
}

/**
 * Repair one model request without mutating it.
 *
 * @param request - the request handed to the adapter boundary.
 * @param options - see {@link sanitizeMessages}; `dryRun` reports without applying.
 * @returns the request to dispatch plus applied repairs and observations.
 */
export function sanitizeRequest(request, options = {}) {
  if (request === null || typeof request !== 'object') {
    return { request, repairs: [], anomalies: [] }
  }
  const result = sanitizeMessages(request.messages, options)
  if (result.repairs.length === 0 || options?.dryRun === true) {
    return { request, repairs: result.repairs, anomalies: result.anomalies }
  }
  return {
    request: Object.freeze({ ...request, messages: result.messages }),
    repairs: result.repairs,
    anomalies: result.anomalies,
  }
}