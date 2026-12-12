/**
 * Shared wire-level helpers for the checks.
 *
 * `toWire` mirrors DSH's Messages serializer closely enough to test the one
 * invariant this plugin guarantees: assistant tool-call -> tool_use, tool
 * result -> user message with tool_result, consecutive same-role messages
 * merge, system/developer defer to the next assistant, and tool results are
 * reordered first inside their user message.
 */
import assert from 'node:assert/strict'
import { sanitizeMessages } from '../../sanitize.js'

export function toWire(messages) {
  const wire = []
  let systemUpdates = []
  const flushSystemUpdates = () => { if (systemUpdates.length) wire.push(...systemUpdates.splice(0)) }
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      systemUpdates.push({ role: 'system', content: message.content })
      continue
    }
    const content = message.role === 'assistant'
      ? (message.content || []).flatMap(block => {
        if (block.type === 'text') return block.text ? [{ type: 'text', text: block.text }] : []
        if (block.type === 'reasoning') return [{ type: 'thinking', thinking: block.text }]
        if (block.type === 'tool-call') return [{ type: 'tool_use', id: block.id, name: block.name }]
        return []
      })
      : message.role === 'tool'
        ? [{ type: 'tool_result', tool_use_id: message.toolCallId, content: message.content }]
        : (message.content || []).flatMap(block => block.type === 'text' ? (block.text ? [{ type: 'text', text: block.text }] : []) : [])
    if ((message.role === 'user' || message.role === 'assistant') && content.length === 0) continue
    if (message.role === 'assistant') flushSystemUpdates()
    const wireRole = message.role === 'tool' ? 'user' : message.role
    const previous = wire.at(-1)
    if (previous && previous.role === wireRole) previous.content.push(...content)
    else wire.push({ role: wireRole, content })
  }
  flushSystemUpdates()
  for (const message of wire) {
    if (message.role !== 'user') continue
    const results = message.content.filter(block => block.type === 'tool_result')
    message.content = [...results, ...message.content.filter(block => block.type !== 'tool_result')]
  }
  return wire
}

/** What the provider enforces: no unanswered call may pass any boundary, including a system turn. */
export function strictViolations(wire) {
  const bad = []
  let pending = new Set()
  for (let i = 0; i < wire.length; i++) {
    const message = wire[i]
    if (message.role === 'assistant') {
      if (pending.size) bad.push(`messages.${i}: unanswered ${[...pending].join(',')}`)
      const calls = message.content.filter(block => block.type === 'tool_use')
      pending = new Set(calls.map(block => block.id))
      if (pending.size !== calls.length) bad.push(`messages.${i}: duplicate tool_use id`)
    } else if (message.role === 'user') {
      for (const result of message.content.filter(block => block.type === 'tool_result')) {
        if (!pending.delete(result.tool_use_id)) bad.push(`messages.${i}: orphan result ${result.tool_use_id}`)
      }
      if (pending.size) bad.push(`messages.${i}: unanswered ${[...pending].join(',')}`)
    } else if (pending.size) {
      bad.push(`messages.${i}: ${message.role} between a call and its result (${[...pending].join(',')})`)
      pending = new Set()
    }
  }
  if (pending.size) bad.push(`messages.${wire.length}: unanswered at end ${[...pending].join(',')}`)
  return bad
}

/** DSH 0.2.2-rc.5's own walk: the assistant branch resets pending without checking it first. */
export function adapterWalkViolations(wire) {
  const bad = []
  let pending = new Set()
  for (let i = 0; i < wire.length; i++) {
    const message = wire[i]
    if (message.role === 'assistant') {
      const calls = message.content.filter(block => block.type === 'tool_use')
      pending = new Set(calls.map(block => block.id))
      if (pending.size !== calls.length) bad.push(`messages.${i}: duplicate tool_use id`)
    } else if (message.role === 'user') {
      for (const result of message.content.filter(block => block.type === 'tool_result')) {
        if (!pending.delete(result.tool_use_id)) bad.push(`messages.${i}: orphan result ${result.tool_use_id}`)
      }
      if (pending.size) bad.push(`messages.${i}: unanswered ${[...pending].join(',')}`)
    }
  }
  if (pending.size) bad.push(`messages.${wire.length}: unanswered at end`)
  return bad
}

/** Assert the repaired list is valid for both walks and that repairing it again is a no-op. */
export function assertValid(messages, label) {
  const wire = toWire(messages)
  assert.deepEqual(strictViolations(wire), [], `${label}: provider-visible violations`)
  assert.deepEqual(adapterWalkViolations(wire), [], `${label}: adapter-visible violations`)
  const again = sanitizeMessages(messages)
  assert.equal(again.repairs.length, 0, `${label}: repair is idempotent`)
  assert.equal(again.messages, messages, `${label}: second pass reuses the list`)
}