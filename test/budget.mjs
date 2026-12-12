/**
 * Per-provider budget resolution: the strict Messages route gets a much smaller
 * body than the OpenAI-compatible gateways.
 */
import assert from 'node:assert/strict'
import { budgetFor, DEFAULT_MAX_REQUEST_BYTES, resolveBudgetOptions } from '../trim.js'

const resolved = resolveBudgetOptions({
  maxRequestBytes: 7 * 1024 * 1024,
  providerBudgets: { 'deepseek-account': 1048576, broken: 'nope', negative: -1 },
})

assert.equal(resolved.maxRequestBytes, 7 * 1024 * 1024)
assert.deepEqual(resolved.providerBudgets, { 'deepseek-account': 1048576 }, 'only finite non-negative numbers survive')

const strict = budgetFor(resolved, 'deepseek-account')
assert.equal(strict.maxRequestBytes, 1048576)
assert.equal(strict.keepRecentMessages, resolved.keepRecentMessages, 'other options carry over')

assert.equal(budgetFor(resolved, 'go'), resolved, 'an unlisted route reuses the resolved options')
assert.equal(budgetFor(resolved, undefined).maxRequestBytes, resolved.maxRequestBytes)
assert.equal(budgetFor(resolveBudgetOptions({}), 'x').maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES)

// 0 disables trimming for exactly that route.
const off = resolveBudgetOptions({ providerBudgets: { 'deepseek-account': 0 } })
assert.equal(budgetFor(off, 'deepseek-account').maxRequestBytes, 0)

console.log('ok: per-provider budget checks passed')