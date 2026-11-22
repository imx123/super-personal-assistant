/**
 * F-3: the node's own durable outbox.
 *
 * The outbox is the node's promise that a fact the control plane never saw is not lost. It is the node's own directory
 * and nothing else is written into it, and the node has no business database of its own.
 *
 * What the tests hold it to:
 *
 * - an entry is written down atomically and is found again after a restart;
 * - the same call is always the same entry, so a retry never becomes a second fact;
 * - the entries are handed over in the order they were produced;
 * - a delivery settles the entry, a temporary failure keeps it with a bounded wait, and a refusal keeps it for the
 *   operator;
 * - the attempts are bounded, so an entry that never goes out does not wait for ever;
 * - the name of an entry can never leave the outbox directory;
 * - a file that is not an entry is put aside and never delivered;
 * - only one drain runs at a time;
 * - no credential is ever written down;
 * - the delivery carries the identity of the original call, and an expired Session token is exchanged with the node's own
 *   credential rather than with a token that ran out.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { drainNodeOutbox } from '../src/node/outbox-drain.ts'
import { NodeOutbox, outboxDeliveryKey, type OutboxAudit, type OutboxDraft } from '../src/node/outbox.ts'

let directory = ''

/** A fresh outbox in the test's own directory. */
function makeOutbox(options: { now?: () => number; maxAttempts?: number; retryDelayMs?: number;
  maxRetryDelayMs?: number; audits?: OutboxAudit[] } = {}): NodeOutbox {
  const audits = options.audits
  return new NodeOutbox({
    dataDir: directory,
    nodeId: 'node-b',
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
    ...(options.maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs: options.maxRetryDelayMs }),
    ...(audits === undefined ? {} : { onAudit: audit => audits.push(audit) }),
  })
}

/** One report the node could not hand over. */
function draft(overrides: Partial<OutboxDraft> = {}): OutboxDraft {
  return {
    kind: 'worker_report',
    path: '/v1/tools/worker/report',
    body: { ticketId: 'ticket-1', assignmentId: 'assignment-1', report: { state: 'ready', summary: 'done' } },
    sessionId: 'worker-assignment-1',
    ticketId: 'ticket-1',
    assignmentId: 'assignment-1',
    backendId: 'claude',
    callKey: 'call-1',
    ...overrides,
  }
}

/** One answer of a fake control plane. */
function answer(status: number, body: unknown): { ok: boolean; status: number; text(): Promise<string> } {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }
}

/**
 * The entry files of the outbox.
 *
 * The directory that holds the refused entries lives inside the outbox's own directory, so a test that reads the directory
 * has to leave it out: it is not an entry and it never goes out.
 */
function entryFiles(outbox: NodeOutbox): string[] {
  return readdirSync(outbox.path).filter(name => name.endsWith('.json'))
}

/** One entry that carries the generations of the work it is about. */
function draftWithGenerations(overrides: Partial<OutboxDraft> = {}): OutboxDraft {
  return draft({ generations: { assignmentEpoch: 3, sessionLifecycleEpoch: 1, toolTokenVersion: 2 }, ...overrides })
}

afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('the node outbox', () => {
  it('writes an entry down and reads it back', () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    const key = outbox.enqueue(draft())
    expect(key).toBe(outboxDeliveryKey('node-b', 'ticket-1', 'assignment-1', 'call-1'))
    const pending = outbox.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ key, ticketId: 'ticket-1', assignmentId: 'assignment-1', callKey: 'call-1' })
  })

  it('finds the entries again after a restart', () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    makeOutbox().enqueue(draft())
    // A new process reads the same directory: the file is the truth, not the memory.
    expect(makeOutbox().pending()).toHaveLength(1)
  })

  it('keeps one entry for one call', () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    const first = outbox.enqueue(draft())
    const second = outbox.enqueue(draft({ body: { ticketId: 'ticket-1', report: { state: 'progress', summary: 'again' } } }))
    expect(second).toBe(first)
    expect(outbox.pending()).toHaveLength(1)
  })

  it('hands the entries over in the order they were produced', () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    let clock = 1_000
    const outbox = makeOutbox({ now: () => clock })
    outbox.enqueue(draft({ callKey: 'call-1' }))
    clock = 2_000
    outbox.enqueue(draft({ callKey: 'call-2' }))
    clock = 3_000
    outbox.enqueue(draft({ callKey: 'call-3' }))
    expect(outbox.pending().map(entry => entry.callKey)).toEqual(['call-1', 'call-2', 'call-3'])
  })

  it('settles an entry the control plane took', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draft())
    const report = await outbox.drain(async () => ({ kind: 'delivered' }))
    expect(report).toMatchObject({ checked: 1, delivered: 1, pending: 0, deadLettered: 0 })
    expect(outbox.pending()).toEqual([])
    expect(entryFiles(outbox)).toEqual([])
  })

  it('keeps an entry that failed for a temporary reason and waits longer each time', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    let clock = 10_000
    const outbox = makeOutbox({ now: () => clock, retryDelayMs: 1_000, maxRetryDelayMs: 60_000 })
    outbox.enqueue(draft())
    await outbox.drain(async () => ({ kind: 'retry', reason: 'the control plane is away' }))
    const first = outbox.pending()[0]!
    expect(first.attempts).toBe(1)
    expect(first.nextAttemptAt).toBe(11_000)
    // The wait grows: an entry that keeps failing is not asked again sooner and sooner.
    clock = 11_000
    await outbox.drain(async () => ({ kind: 'retry', reason: 'the control plane is away' }))
    const second = outbox.pending()[0]!
    expect(second.attempts).toBe(2)
    expect(second.nextAttemptAt).toBe(13_000)
  })

  it('keeps an entry that never goes out for the operator', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox({ maxAttempts: 2, retryDelayMs: 0, maxRetryDelayMs: 0 })
    outbox.enqueue(draft())
    await outbox.drain(async () => ({ kind: 'retry', reason: 'away' }))
    const report = await outbox.drain(async () => ({ kind: 'retry', reason: 'away' }))
    expect(report.deadLettered).toBe(1)
    expect(outbox.pending()).toEqual([])
    expect(readdirSync(outbox.deadLetterPath)).toHaveLength(1)
  })

  it('keeps a refused entry for the operator, with the reason', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draft())
    const report = await outbox.drain(async () => ({ kind: 'reject', reason: 'the Assignment was replaced' }))
    expect(report.deadLettered).toBe(1)
    expect(outbox.pending()).toEqual([])
    const kept = readdirSync(outbox.deadLetterPath)
    expect(kept).toHaveLength(1)
    expect(readFileSync(join(outbox.deadLetterPath, kept[0]!), 'utf8')).toContain('the Assignment was replaced')
  })

  it('names every entry after a digest, so a name can never leave the directory', () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    const key = outbox.enqueue(draft({ callKey: '../../escape' }))
    expect(key).toMatch(/^[0-9a-f]{32}$/)
    expect(entryFiles(outbox)).toEqual([`${key}.json`])
  })

  it('puts a file that is not an entry aside instead of delivering it', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    writeFileSync(join(outbox.path, `${'a'.repeat(32)}.json`), '{"not":"an entry"}')
    const seen: string[] = []
    const report = await outbox.drain(async entry => {
      seen.push(entry.callKey)
      return { kind: 'delivered' }
    })
    expect(seen).toEqual([])
    expect(report.checked).toBe(0)
    expect(readdirSync(outbox.deadLetterPath).length).toBeGreaterThan(0)
  })

  it('runs one drain at a time', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draft({ callKey: 'call-1' }))
    outbox.enqueue(draft({ callKey: 'call-2' }))
    const seen: string[] = []
    const deliver = async (entry: { callKey: string }): Promise<{ kind: 'delivered' }> => {
      seen.push(entry.callKey)
      await new Promise(resolve => setTimeout(resolve, 5))
      return { kind: 'delivered' }
    }
    await Promise.all([outbox.drain(deliver), outbox.drain(deliver)])
    // Two entries, two attempts: a second drain waits for the first one instead of sending them again.
    expect(seen.sort()).toEqual(['call-1', 'call-2'])
  })

  it('keeps credentials out of the entry and out of the audit trail', () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const audits: OutboxAudit[] = []
    const outbox = makeOutbox({ audits })
    const key = outbox.enqueue(draft())
    const written = readFileSync(join(outbox.path, `${key}.json`), 'utf8')
    expect(written).not.toMatch(/authorization|bearer|token/i)
    expect(audits[0]).not.toHaveProperty('body')
    expect(JSON.stringify(audits[0])).not.toMatch(/authorization|bearer|token/i)
  })
})

describe('the delivery of the node outbox', () => {
  it('hands an entry over with the identity of the original call', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draft())
    const calls: { url: string; headers: Record<string, string>; body: unknown }[] = []
    const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) })
      return answer(200, { ticket: { id: 'ticket-1' } })
    }
    const report = await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'session-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    expect(report.delivered).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://control.test/v1/tools/worker/report')
    expect(calls[0]!.headers.authorization).toBe('Bearer session-token')
    // The identity of the original call travels with the replay, so the control plane recognises it as the same call.
    expect(calls[0]!.headers['x-superagent-call-id']).toBe('call-1')
  })

  it('keeps an entry the control plane refused for good', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draft())
    const fetchImpl = async () => answer(403, { error: 'the Session was revoked', code: 'PERMISSION_REVOKED' })
    const report = await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'session-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    expect(report.deadLettered).toBe(1)
    expect(outbox.pending()).toEqual([])
  })

  it('retries an entry the control plane did not answer', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox({ retryDelayMs: 0, maxRetryDelayMs: 0 })
    outbox.enqueue(draft())
    const fetchImpl = async () => answer(503, { error: 'the control plane is starting' })
    const report = await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'session-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    expect(report.pending).toBe(1)
    expect(report.deadLettered).toBe(0)
    expect(outbox.pending()).toHaveLength(1)
  })

  it('exchanges its own credential when the Session token ran out', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draftWithGenerations())
    const calls: { url: string; headers: Record<string, string> }[] = []
    const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers })
      if (url.endsWith('/v1/nodes/token/exchange')) {
        return answer(200, { token: 'fresh-token', expiresAt: '2026-01-01T00:10:00.000Z' })
      }
      if (init.headers.authorization === 'Bearer expired-token') return answer(401, { error: 'expired' })
      return answer(200, { ticket: { id: 'ticket-1' } })
    }
    const report = await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'expired-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    expect(report.delivered).toBe(1)
    const exchange = calls.find(call => call.url.endsWith('/v1/nodes/token/exchange'))
    expect(exchange).toBeDefined()
    // The node proves which node it is with its own credential, and never with the token that ran out.
    expect(exchange!.headers.authorization).toBe('Bearer node-token')
    expect(calls.some(call => call.headers.authorization === 'Bearer fresh-token')).toBe(true)
  })

  it('keeps an entry whose exchange was refused for good', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draftWithGenerations())
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/v1/nodes/token/exchange')) {
        return answer(409, { error: 'the Assignment was replaced', code: 'STALE_GENERATION' })
      }
      return answer(401, { error: 'expired' })
    }
    const report = await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'expired-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    expect(report.deadLettered).toBe(1)
    expect(outbox.pending()).toEqual([])
  })
})

/**
 * The generations of the work: the numbers that say which Assignment a report belongs to and which life of the Session
 * produced it.
 *
 * The tests hold to:
 *
 * - the generations travel with the entry and are found again after a restart;
 * - the exchange names all three of them, and a `0` is named as the generation it is;
 * - an entry that carries none is never exchanged: it is only asked whether the very call was applied;
 * - a report the control plane already applied is let go after a lost answer and an expired token;
 * - a report the control plane never applied is not.
 */
describe('the generations of the work an entry carries', () => {
  it('travels with the entry and is found again after a restart', () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draftWithGenerations())
    const entry = outbox.pending()[0]!
    expect(entry.generations).toEqual({ assignmentEpoch: 3, sessionLifecycleEpoch: 1, toolTokenVersion: 2 })
    // The file is the truth: a new process reads the same numbers back.
    expect(makeOutbox().pending()[0]!.generations).toEqual({ assignmentEpoch: 3, sessionLifecycleEpoch: 1,
      toolTokenVersion: 2 })
  })

  it('names them in the exchange, and says that the node knows them', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draftWithGenerations())
    const calls: { url: string; body: Record<string, unknown> }[] = []
    const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, body: JSON.parse(init.body!) as Record<string, unknown> })
      if (url.endsWith('/v1/nodes/token/exchange')) return answer(200, { token: 'fresh-token' })
      if (init.headers.authorization === 'Bearer expired-token') return answer(401, { error: 'expired' })
      return answer(200, { ticket: { id: 'ticket-1' } })
    }
    await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'expired-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    const exchange = calls.find(call => call.url.endsWith('/v1/nodes/token/exchange'))!
    // The numbers are the ones the work was dispatched under, and **all three** of them travel: every one of them is
    // then checked exactly, and a `0` is a generation of its own.
    expect(exchange.body).toMatchObject({ assignmentEpoch: 3, sessionLifecycleEpoch: 1, toolTokenVersion: 2 })
  })

  it('names a zero as the generation it is', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draftWithGenerations({ generations: { assignmentEpoch: 0, sessionLifecycleEpoch: 0,
      toolTokenVersion: 0 } }))
    const calls: { url: string; body: Record<string, unknown> }[] = []
    const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, body: JSON.parse(init.body!) as Record<string, unknown> })
      if (url.endsWith('/v1/nodes/token/exchange')) return answer(200, { token: 'fresh-token' })
      if (init.headers.authorization === 'Bearer expired-token') return answer(401, { error: 'expired' })
      return answer(200, { ticket: { id: 'ticket-1' } })
    }
    await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'expired-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    const exchange = calls.find(call => call.url.endsWith('/v1/nodes/token/exchange'))!
    // A `0` is a generation of its own: it is named, not left out.
    expect(exchange.body).toMatchObject({ assignmentEpoch: 0, sessionLifecycleEpoch: 0, toolTokenVersion: 0 })
  })

  it('never exchanges an entry that carries no generations, and keeps it for the operator', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draft())
    const calls: { url: string }[] = []
    const fetchImpl = async (url: string) => {
      calls.push({ url })
      if (url.endsWith('/v1/nodes/reports/confirm')) return answer(200, { accepted: false })
      if (url.endsWith('/v1/nodes/token/exchange')) return answer(200, { token: 'fresh-token' })
      return answer(401, { error: 'expired' })
    }
    const report = await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'expired-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    // The entry cannot prove which life it belongs to, so it is not authorized for a fresh replay: the door is not even
    // asked. It may only be asked whether the control plane already applied the very call.
    expect(calls.some(call => call.url.endsWith('/v1/nodes/token/exchange'))).toBe(false)
    expect(calls.some(call => call.url.endsWith('/v1/nodes/reports/confirm'))).toBe(true)
    expect(report.deadLettered).toBe(1)
    expect(outbox.pending()).toEqual([])
  })

  it('lets an entry go when the control plane says it already applied the very call', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draftWithGenerations())
    const calls: { url: string; body: Record<string, unknown> }[] = []
    const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, body: JSON.parse(init.body!) as Record<string, unknown> })
      if (url.endsWith('/v1/nodes/token/exchange')) {
        return answer(409, { error: 'the Assignment was replaced', code: 'STALE_GENERATION' })
      }
      if (url.endsWith('/v1/nodes/reports/confirm')) return answer(200, { accepted: true })
      return answer(401, { error: 'expired' })
    }
    const report = await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'expired-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    // The answer was lost and the credential ran out, but the control plane holds the very call: the report is a fact it
    // already has, and the node may let it go.
    expect(report.delivered).toBe(1)
    expect(outbox.pending()).toEqual([])
    const confirm = calls.find(call => call.url.endsWith('/v1/nodes/reports/confirm'))!
    // The question carries the very body the node sent, so the control plane may compare the payload itself.
    expect(confirm.body).toMatchObject({ nodeId: 'node-b', backendId: 'claude', ticketId: 'ticket-1',
      assignmentId: 'assignment-1', callKey: 'call-1' })
    expect((confirm.body.body as Record<string, unknown>).report).toEqual({ state: 'ready', summary: 'done' })
  })

  it('keeps an entry the control plane never applied', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draftWithGenerations())
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/v1/nodes/token/exchange')) {
        return answer(409, { error: 'the Assignment was replaced', code: 'STALE_GENERATION' })
      }
      if (url.endsWith('/v1/nodes/reports/confirm')) return answer(200, { accepted: false })
      return answer(401, { error: 'expired' })
    }
    const report = await drainNodeOutbox({ outbox, baseUrl: 'http://control.test', nodeToken: 'node-token',
      tokenOf: () => 'expired-token', nodeId: 'node-b', backendId: 'claude', fetch: fetchImpl })
    // The control plane does not hold the call: the entry is kept for the operator rather than quietly dropped.
    expect(report.deadLettered).toBe(1)
    expect(outbox.pending()).toEqual([])
    expect(readdirSync(outbox.deadLetterPath)).toHaveLength(1)
  })
})

/**
 * The promises the outbox keeps.
 *
 * The tests hold to:
 *
 * - a temporary failure does not run out of attempts: a control plane that is away for a day must not turn every report
 *   of that day into a dead letter;
 * - an entry somebody is sending right now is not sent a second time;
 * - an entry that is acknowledged is gone, and one that will never go out is kept for the operator.
 */
describe('the promises of the outbox', () => {
  it('keeps a temporary failure waiting for as long as it takes', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox({ now: () => 0, retryDelayMs: 0, maxRetryDelayMs: 0 })
    outbox.enqueue(draft())
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await outbox.drain(async () => ({ kind: 'retry', reason: 'the control plane is away' }))
    }
    // Twelve failures and the entry is still there: a temporary failure is not a refusal.
    expect(outbox.pending()).toHaveLength(1)
    expect(outbox.pending()[0]!.attempts).toBe(12)
    expect(outbox.pending()[0]!.nextAttemptAt).toBe(0)
  })

  it('does not send an entry somebody else is sending', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    outbox.enqueue(draft())
    const key = outbox.pending()[0]!.key
    expect(outbox.claim(key)).toBeDefined()
    const seen: string[] = []
    const deliver = async (entry: { callKey: string }): Promise<{ kind: 'delivered' }> => {
      seen.push(entry.callKey)
      return { kind: 'delivered' }
    }
    const report = await outbox.drain(deliver)
    // The claim held: the drain left the entry alone.
    expect(seen).toEqual([])
    expect(report.pending).toBe(1)
    // And once the claim is given up, the drain takes it.
    outbox.release(key)
    await outbox.drain(deliver)
    expect(seen).toEqual(['call-1'])
  })

  it('takes an acknowledged entry away and keeps a refused one for the operator', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-'))
    const outbox = makeOutbox()
    const key = outbox.enqueue(draft())
    outbox.acknowledge(key)
    expect(outbox.pending()).toEqual([])
    expect(entryFiles(outbox)).toEqual([])

    const other = outbox.enqueue(draft({ callKey: 'call-2' }))
    outbox.deadLetterEntry(other, 'the Assignment was replaced')
    expect(outbox.pending()).toEqual([])
    expect(readdirSync(outbox.deadLetterPath)).toHaveLength(1)
    expect(readFileSync(join(outbox.deadLetterPath, `${other}.json`), 'utf8')).toContain('the Assignment was replaced')
  })
})
