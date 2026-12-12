/**
 * Session forensics for the tool-pairing guard.
 *
 * Folds a DSH JSONL session artifact (zstd frames or plaintext), prints the
 * pairing profile of its durable surface, and reports what the guard would do
 * to it. This is the tool used to verify that a reported failure is (or is not)
 * visible in the durable history.
 *
 * Usage:
 *   TPG_SESSION=<session.v4.jsonl.zstd> node test/analyze-session.mjs [--seq N] [--json]
 *   node test/analyze-session.mjs <session-file> [--seq N] [--json]
 *
 * `--seq N` stops before the event with sequence N (for example the
 * `request/header` sequence of a failing request).
 */
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { sanitizeMessages } from '../sanitize.js'
import { toWire, strictViolations, adapterWalkViolations } from './lib/wire.mjs'

const ZSTD_MAGIC = 0xfd2fb528

/** Locate complete Zstandard frames in a concatenated-frame container. */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    offset += 4
    if (offset === buffer.length) break
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryBytes = descriptor & 3
    const headerBytes = (singleSegment ? 0 : 1) + (dictionaryBytes === 3 ? 4 : dictionaryBytes) + (contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag)
    if (buffer.length - offset < headerBytes) break
    offset += headerBytes
    for (;;) {
      if (buffer.length - offset < 3) return frames
      const header = buffer.readUIntLE(offset, 3)
      offset += 3
      const last = (header & 1) !== 0
      const type = (header >>> 1) & 3
      const size = header >>> 3
      const payload = type === 1 ? 1 : size
      if (buffer.length - offset < payload) return frames
      offset += payload
      if (last) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) break
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

/** Decode either a plaintext or a concatenated-zstd JSONL artifact. */
function decode(path) {
  const bytes = readFileSync(path)
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === ZSTD_MAGIC) {
    const frames = scanZstdFrames(bytes)
    const parts = frames.map(frame => zstdDecompressSync(bytes.subarray(frame.start, frame.end)))
    return Buffer.concat(parts).toString('utf8')
  }
  return bytes.toString('utf8')
}

/** One message per surface event, following append / positional replace. */
function foldSurface(events) {
  const nodes = []
  const bySeq = new Map()
  for (const event of events) {
    const op = event.surfaceOp
    if (op === undefined || event.type === 'compaction/prune') continue
    const message = event.type === 'user/message' ? (event.data?.message ?? event.data) : event.data?.message
    if (message === undefined) continue
    if (op === 'append') {
      nodes.push(event.seq)
      bySeq.set(event.seq, message)
      continue
    }
    if (typeof op !== 'object' || op.op !== 'replace') continue
    const start = nodes.indexOf(op.startSeq)
    const end = nodes.indexOf(op.endSeq)
    if (start === -1 || end === -1) continue
    for (const seq of nodes.slice(start, end + 1)) bySeq.delete(seq)
    nodes.splice(start, end - start + 1, event.seq)
    bySeq.set(event.seq, message)
  }
  return nodes.map(seq => bySeq.get(seq))
}

const args = process.argv.slice(2)
const path = args.find(arg => !arg.startsWith('--')) ?? process.env.TPG_SESSION
if (!path) {
  console.error('usage: analyze-session.mjs <session-file> [--seq N] [--json]')
  process.exit(2)
}
const until = args.includes('--seq') ? Number(args[args.indexOf('--seq') + 1]) : Number.POSITIVE_INFINITY
const asJson = args.includes('--json')

const events = decode(path).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
const surface = foldSurface(events.filter(event => event.seq < until))
const result = sanitizeMessages(surface)
const wire = toWire(result.messages)
const rounds = surface.filter(message => message.role === 'assistant' && (message.content || []).some(block => block.type === 'tool-call')).length
const report = {
  file: path,
  events: events.length,
  until,
  surfaceMessages: surface.length,
  roles: Object.fromEntries(Object.entries(surface.reduce((counts, message) => {
    counts[message.role] = (counts[message.role] ?? 0) + 1
    return counts
  }, {})).sort((left, right) => right[1] - left[1])),
  toolRounds: rounds,
  wireMessages: wire.length,
  strictViolations: strictViolations(wire).slice(0, 20),
  adapterWalkViolations: adapterWalkViolations(wire).slice(0, 20),
  repairs: result.repairs,
  anomalies: result.anomalies,
  healthy: result.messages === surface,
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`file            ${report.file}`)
  console.log(`events          ${report.events}`)
  console.log(`surface         ${report.surfaceMessages} messages, ${report.toolRounds} tool rounds`)
  console.log(`wire            ${report.wireMessages} messages`)
  console.log(`violations      strict ${report.strictViolations.length}, adapter ${report.adapterWalkViolations.length}`)
  console.log(`guard           ${report.healthy ? 'healthy (identity)' : 'would repair'}, repairs ${report.repairs.length}, anomalies ${report.anomalies.length}`)
  if (report.repairs.length) console.log('  repairs:', report.repairs.slice(0, 8).map(repair => `${repair.kind}:${repair.toolCallId}@${repair.index}`).join(', '))
  if (report.anomalies.length) console.log('  anomalies:', report.anomalies.slice(0, 8).map(anomaly => `${anomaly.kind}:${anomaly.toolCallId}@${anomaly.index}`).join(', '))
  if (report.strictViolations.length) console.log('  first violations:', report.strictViolations.slice(0, 3).join(' | '))
}