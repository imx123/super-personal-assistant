/**
 * The inspection of a Worker on an Android node.
 *
 * The control plane may ask the phone about one Session it pinned there. The question is the ordinary `session.inspect`
 * command and the answer is the ordinary `session.inspected` event, and this file holds the channel to those rules:
 *
 * - the answer is read only when it names the question that is waiting for it — the key of the command and the Session it
 *   was about — on the very stream the question went out on;
 * - an answer that names no question, another Session or a stream that is gone is refused before it reaches a listener or
 *   a Session record, and nothing is published;
 * - the very same answer again is the very same fact: it is acknowledged and it changes nothing;
 * - the body of the answer is read strictly: a status the protocol does not know, a turn that is not a number and a
 *   readiness that is not a yes or a no are refused, and a field the protocol does not know is dropped rather than carried;
 * - a question the phone does not answer leaves the outcome unknown — never a fact about the Session.
 */
import { describe, expect, it } from 'vitest'
import { AndroidOutboundPort } from '../src/control/android-outbound-port.ts'
import { ANDROID_BACKEND_ID, NODE_PROTOCOL_VERSION, NodeUnconfirmedError, type NodeCommand, type NodeEvent } from '../src/shared/protocol.ts'

const NOW = '2026-01-01T00:00:00.000Z'
const BOOT = 'boot-one'
const NODE = 'phone'

/** One command frame the phone received. */
interface Frame {
  /** The id of the frame: the epoch of this control plane and the number of the command. */
  readonly id: string
  /** The command itself. */
  readonly command: NodeCommand
}

/** The frames the phone received, read out of the written chunks. */
function framesOf(chunks: string[]): Frame[] {
  return chunks.join('').split('\n\n').filter(chunk => chunk.trim() !== '').map(chunk => {
    const id = /^id: (.+)$/m.exec(chunk)?.[1] ?? ''
    const data = chunk.split('\n').filter(line => line.startsWith('data:'))
      .map(line => line.slice('data:'.length).replace(/^ /, '')).join('\n')
    return { id, command: JSON.parse(data) as NodeCommand }
  })
}

/** The status the phone reports about itself. */
function statusObservation(bootId: string, seq: number): unknown {
  return { kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION, type: 'node.status', nodeId: NODE,
    sessionId: '', projectId: '', role: 'pm', seq, at: NOW,
    status: { nodeId: NODE, backend: 'android', backendId: ANDROID_BACKEND_ID, version: '1', online: true, at: NOW,
      bootId } } }
}

/** The answer of the phone about one Session. */
function inspectedEvent(requestId: string, sessionId: string, inspection: Record<string, unknown>, seq = 2): unknown {
  return { kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION, type: 'session.inspected', nodeId: NODE,
    sessionId, projectId: '', role: 'worker', seq, at: NOW, requestId, inspection } }
}

/** A phone that holds the stream of its commands open and has proved itself. */
class Phone {
  /** The chunks the control plane wrote to the stream. */
  readonly chunks: string[] = []
  /** The events the control plane published. */
  readonly published: NodeEvent[] = []

  constructor(readonly port: AndroidOutboundPort, readonly connectionId: string) {
    port.setRegistration({ protocolVersion: NODE_PROTOCOL_VERSION, nodeId: NODE, backend: 'android', version: '1' })
    port.openStream(connectionId, { write: chunk => { this.chunks.push(chunk) }, end: () => {} })
    port.subscribe(event => { this.published.push(event) })
  }

  /** Answer the greeting and prove that this stream belongs to a node that is there. */
  greet(bootId = BOOT, seq = 1): void {
    const greeting = this.frames.find(frame => frame.command.type === 'node.register')
    if (greeting === undefined) throw new Error('the stream was not greeted')
    this.port.observe(this.connectionId, { kind: 'ack', commandId: greeting.id, ok: true })
    this.port.observe(this.connectionId, statusObservation(bootId, seq))
  }

  /** The frames the phone received. */
  get frames(): Frame[] {
    return framesOf(this.chunks)
  }

  /** The answers of the phone that the control plane published. */
  get inspections(): NodeEvent[] {
    return this.published.filter(event => event.type === 'session.inspected')
  }

  /** The frame of the one command of a kind the phone was asked for. */
  frameOf(type: NodeCommand['type']): Frame {
    const frame = this.frames.find(item => item.command.type === type)
    if (frame === undefined) throw new Error(`the phone was never asked for a ${type}`)
    return frame
  }
}

/** A phone whose stream is open and proved, with the questions it may answer. */
function connectedPhone(inspectionTimeoutMs = 400): Phone {
  const port = new AndroidOutboundPort({ nodeId: NODE, backendId: ANDROID_BACKEND_ID, inspectionTimeoutMs })
  const phone = new Phone(port, 'connection-one')
  phone.greet()
  return phone
}

describe('the inspection of an Android Worker', () => {
  it('reads the answer of the phone and settles the question that asked for it', async () => {
    const phone = connectedPhone()
    const answer = phone.port.inspect('worker-a')
    const frame = phone.frameOf('session.inspect')
    expect(frame.command).toMatchObject({ type: 'session.inspect', sessionId: 'worker-a' })
    expect(frame.command.idempotencyKey).not.toBe('')

    const refusal = phone.port.observe(phone.connectionId, inspectedEvent(frame.command.idempotencyKey, 'worker-a',
      { sessionId: 'worker-a', found: true, status: 'running', turn: 3, backendSessionId: 'backend-a', ready: true }))
    expect(refusal).toEqual({ ok: true })
    await expect(answer).resolves.toEqual({ sessionId: 'worker-a', found: true, status: 'running', turn: 3,
      backendSessionId: 'backend-a', ready: true })
    // The answer is published once, and it is the answer of that question.
    expect(phone.inspections).toHaveLength(1)
    expect(phone.inspections[0]).toMatchObject({ type: 'session.inspected', requestId: frame.command.idempotencyKey })
  })

  it('carries a Worker that is not there as the Session and the fact that it was not found', async () => {
    const phone = connectedPhone()
    const answer = phone.port.inspect('worker-a')
    const frame = phone.frameOf('session.inspect')
    phone.port.observe(phone.connectionId, inspectedEvent(frame.command.idempotencyKey, 'worker-a',
      { sessionId: 'worker-a', found: false }))
    await expect(answer).resolves.toEqual({ sessionId: 'worker-a', found: false })
    const published = phone.inspections[0]
    expect(published).toMatchObject({ type: 'session.inspected', inspection: { sessionId: 'worker-a', found: false } })
  })

  it('refuses an answer that names no question of its own, and publishes nothing', () => {
    const phone = connectedPhone()
    const refusal = phone.port.observe(phone.connectionId,
      inspectedEvent('no-such-question', 'worker-a', { sessionId: 'worker-a', found: false }))
    expect(refusal).toMatchObject({ ok: false, status: 409, code: 'UNSOLICITED_INSPECTION' })
    expect(phone.inspections).toHaveLength(0)
  })

  it('refuses an answer about another Session than the one that was asked about', async () => {
    const phone = connectedPhone()
    const answer = phone.port.inspect('worker-a')
    const frame = phone.frameOf('session.inspect')
    const refusal = phone.port.observe(phone.connectionId,
      inspectedEvent(frame.command.idempotencyKey, 'worker-b', { sessionId: 'worker-b', found: false }))
    expect(refusal).toMatchObject({ ok: false, status: 409, code: 'INSPECTION_MISMATCH' })
    expect(phone.inspections).toHaveLength(0)
    // The question is still open: it ends on its own bound, and it ends as unknown.
    await expect(answer).rejects.toThrow(/did not answer the inspection/)
  })

  it('refuses the answer of a question that went out on a stream that is gone', async () => {
    const phone = connectedPhone()
    const answer = phone.port.inspect('worker-a')
    const frame = phone.frameOf('session.inspect')
    // A second stream replaces the first one: the question of the old stream is over and its outcome is unknown.
    const second = new Phone(phone.port, 'connection-two')
    second.greet(BOOT, 2)
    await expect(answer).rejects.toThrow(/The command stream was replaced/)
    // The answer of the old question, sent on the new stream, is stale and is refused.
    const refusal = phone.port.observe(second.connectionId,
      inspectedEvent(frame.command.idempotencyKey, 'worker-a', { sessionId: 'worker-a', found: false }))
    expect(refusal).toMatchObject({ ok: false, status: 409 })
    expect(phone.inspections).toHaveLength(0)
  })

  it('takes the very same answer again as the very same fact', async () => {
    const phone = connectedPhone()
    const answer = phone.port.inspect('worker-a')
    const frame = phone.frameOf('session.inspect')
    const event = inspectedEvent(frame.command.idempotencyKey, 'worker-a', { sessionId: 'worker-a', found: false })
    expect(phone.port.observe(phone.connectionId, event)).toEqual({ ok: true })
    // The very same answer again is acknowledged and changes nothing.
    expect(phone.port.observe(phone.connectionId, event)).toEqual({ ok: true })
    expect(phone.inspections).toHaveLength(1)
    await expect(answer).resolves.toEqual({ sessionId: 'worker-a', found: false })
  })

  it('reads the body of the answer strictly', () => {
    const phone = connectedPhone()
    // The inspection and the event must name the same Session.
    expect(phone.port.observe(phone.connectionId, inspectedEvent('r1', 'worker-a',
      { sessionId: 'worker-b', found: false }))).toMatchObject({ ok: false, status: 400 })
    // The status of the Session is not one the protocol knows.
    expect(phone.port.observe(phone.connectionId, inspectedEvent('r2', 'worker-a',
      { sessionId: 'worker-a', found: true, status: 'thinking' }))).toMatchObject({ ok: false, status: 400 })
    // The turn is not a whole number above zero.
    expect(phone.port.observe(phone.connectionId, inspectedEvent('r3', 'worker-a',
      { sessionId: 'worker-a', found: true, status: 'running', turn: 'three' }))).toMatchObject({ ok: false, status: 400 })
    // The readiness is not a yes or a no.
    expect(phone.port.observe(phone.connectionId, inspectedEvent('r4', 'worker-a',
      { sessionId: 'worker-a', found: true, status: 'running', ready: 'yes' }))).toMatchObject({ ok: false, status: 400 })
    // The inspection of a Session belongs to a Worker.
    expect(phone.port.observe(phone.connectionId, { kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION,
      type: 'session.inspected', nodeId: NODE, sessionId: 'worker-a', projectId: '', role: 'pm', seq: 3, at: NOW,
      requestId: 'r5', inspection: { sessionId: 'worker-a', found: false } } })).toMatchObject({ ok: false, status: 400 })
    expect(phone.inspections).toHaveLength(0)
  })

  it('keeps the fields it knows and drops the rest', async () => {
    const phone = connectedPhone()
    const answer = phone.port.inspect('worker-a')
    const frame = phone.frameOf('session.inspect')
    phone.port.observe(phone.connectionId, inspectedEvent(frame.command.idempotencyKey, 'worker-a', { sessionId: 'worker-a',
      found: true, status: 'running', turn: 2, backendSessionId: 'backend-a', ready: true, error: 'a private word',
      routerOptions: { models: [] }, somethingElse: 'ignored' }))
    await expect(answer).resolves.toEqual({ sessionId: 'worker-a', found: true, status: 'running', turn: 2,
      backendSessionId: 'backend-a', ready: true })
  })

  it('leaves the outcome unknown when the phone does not answer', async () => {
    const phone = connectedPhone(200)
    const answer = phone.port.inspect('worker-a')
    const lost = await answer.then(() => undefined, (error: unknown) => error)
    expect(lost).toBeInstanceOf(NodeUnconfirmedError)
    expect((lost as Error).message).toMatch(/did not answer the inspection/)
    // Nothing was published: the phone never said anything about that Session.
    expect(phone.inspections).toHaveLength(0)
  })
})
