/**
 * The Android outbound channel, over the real HTTP surface.
 *
 * An Android node dials in: it holds the stream of its commands open and posts its answers back. This file is the formal
 * regression of that channel — the real control plane, the real HTTP routes, the real registry and the real transport.
 *
 * What the tests hold to:
 *
 * - a control plane with a desktop primary and an Android secondary starts, and the phone's absence holds nothing up;
 * - the two doors of the channel are opened by the phone's own credential and by nothing else: the operator's token, the
 *   viewer's token, the desktop's credential and a wrong node's credential are all refused;
 * - every stream starts with the registration, and a command is confirmed by the phone's own answer and by nothing else;
 * - a refusal keeps its reason, and a stream that dies leaves the outcome unknown — never quietly confirmed;
 * - one node holds one stream: a new stream replaces the old one, and the answers of the old one cannot touch the new one;
 * - a short disconnect replays the commands that were not confirmed, on the very same run of the node and with the very
 *   same ids — and a new run of the node is never asked to carry them out again;
 * - the events the channel does not carry are refused, and a terminal fact without its receipt is refused with them;
 * - the desktop node is untouched: it is still reached the way it always was.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startControlPlane, type StartedControlPlane } from '../src/control/start.ts'
import { FakeBackendAdapter } from '../src/node/adapters/fake-backend-adapter.ts'
import { DshNodePort } from '../src/node/dsh-port.ts'
import { ANDROID_BACKEND_ID, NODE_PROTOCOL_VERSION, NodeRefusalError, NodeUnconfirmedError,
  type BackendCapabilities, type NodeCommand } from '../src/shared/protocol.ts'
import { startFetchNodeServer } from './fixtures/fetch-servers.ts'

const API_TOKEN = 'android-transport-control-token'
const VIEWER_TOKEN = 'android-transport-viewer-token'
const DESKTOP_TOKEN = 'desktop-connection-token'
const PHONE_TOKEN = 'phone-connection-token'
const NOW = '2026-01-01T00:00:00.000Z'
/** The run of the node the phone reports; a new run is a new boot id. */
const BOOT = 'boot-one'
const OTHER_BOOT = 'boot-two'

/** A backend that can do everything. */
const FULL: BackendCapabilities = { turnInterrupt: true, twoStageReceipt: true, sessionResume: true, gitReviewDiff: true }

let directory = ''
let started: StartedControlPlane | undefined
let desktop: Awaited<ReturnType<typeof startFetchNodeServer>> | undefined

/** One command frame the phone received. */
interface CommandFrame {
  /** The id of the frame: the epoch of this control plane and the number of the command. */
  readonly id: string
  /** The command itself. */
  readonly command: NodeCommand
}

/**
 * The phone: the client of the channel.
 *
 * It holds the stream open, it reads the frames one by one, and it can be closed the way a phone that lost its network is
 * closed — by letting the connection go.
 */
class Phone {
  /** The frames the phone received so far. */
  readonly frames: CommandFrame[] = []
  /** The identity of this connection; the phone names it again with every answer. */
  readonly connectionId: string
  /** Whether the stream is over. */
  ended = false
  /** How many frames were handed out already; the next one is looked for behind them. */
  taken = 0
  private buffer = ''

  constructor(readonly response: Response, connectionId: string, private readonly controller: AbortController) {
    this.connectionId = connectionId
    void this.read()
  }

  private async read(): Promise<void> {
    const reader = this.response.body!.getReader()
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        this.buffer += decoder.decode(value, { stream: true })
        let boundary = this.buffer.indexOf('\n\n')
        while (boundary >= 0) {
          this.push(this.buffer.slice(0, boundary))
          this.buffer = this.buffer.slice(boundary + 2)
          boundary = this.buffer.indexOf('\n\n')
        }
      }
    } catch {
      // The stream was closed by the test or by the server; the frames that arrived are the ones that count.
    } finally {
      this.ended = true
    }
  }

  private push(frame: string): void {
    const id = /^id: (.+)$/m.exec(frame)?.[1]
    const data = frame.split('\n').filter(line => line.startsWith('data:'))
      .map(line => line.slice('data:'.length).replace(/^ /, '')).join('\n')
    if (id === undefined || data === '') return
    this.frames.push({ id, command: JSON.parse(data) as NodeCommand })
  }

  /** The phone lost the connection: the stream is over and the server sees it. */
  close(): void {
    this.controller.abort()
  }
}

/** Open the stream of one node, as the phone does. */
async function openPhone(nodeId: string, token: string, query = ''): Promise<Phone> {
  const controller = new AbortController()
  const response = await fetch(`${started!.address.url}/v1/nodes/${encodeURIComponent(nodeId)}/commands${query}`, {
    headers: { authorization: `Bearer ${token}` }, signal: controller.signal })
  return new Phone(response, response.headers.get('x-superagent-connection-id') ?? '', controller)
}

/** The raw answer of the control plane to a request of the phone, without reading its stream. */
function request(path: string, token?: string, query = ''): Promise<Response> {
  return fetch(`${started!.address.url}${path}${query}`, {
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` } })
}

/** The status of an answer, read to the end so that the connection is given back. */
async function statusOf(response: Response): Promise<number> {
  await response.text()
  return response.status
}

/** One observation of the phone: the answer to a command, or a fact of the protocol. */
function observe(body: unknown, options: { token?: string; connectionId?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${options.token ?? PHONE_TOKEN}`,
    'content-type': 'application/json' }
  if (options.connectionId !== undefined) headers['x-superagent-connection-id'] = options.connectionId
  return fetch(`${started!.address.url}/v1/nodes/phone/observations`, { method: 'POST', headers,
    body: JSON.stringify(body) })
}

/** The status the phone reports about itself. */
function statusObservation(bootId: string, seq: number, online = true): unknown {
  return { kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION, type: 'node.status', nodeId: 'phone',
    sessionId: '', projectId: '', role: 'pm', seq, at: NOW,
    status: { nodeId: 'phone', backend: 'android', backendId: ANDROID_BACKEND_ID, version: '1', online, at: NOW,
      bootId } } }
}

/** One business command for the phone. */
function command(sessionId: string): NodeCommand {
  return { protocolVersion: NODE_PROTOCOL_VERSION, nodeId: 'phone', idempotencyKey: `cancel-${sessionId}`, at: NOW,
    type: 'session.cancel', sessionId }
}

/**
 * The next frame that carries a command of the given type, waiting for it to arrive.
 *
 * Every call hands out a frame the phone has not handed out before, so two commands of the same kind are told apart.
 */
async function waitForFrame(phone: Phone, type: string, timeoutMs = 10_000): Promise<CommandFrame> {
  let found: CommandFrame | undefined
  await vi.waitFor(() => {
    found = phone.frames.slice(phone.taken).find(frame => frame.command.type === type)
    expect(found).toBeDefined()
  }, { timeout: timeoutMs })
  phone.taken = phone.frames.indexOf(found!) + 1
  return found!
}

/** The live state of the nodes, as the control plane holds it. */
async function nodeStates(): Promise<Record<string, { online?: boolean; backendId?: string }>> {
  const response = await request('/v1/state', API_TOKEN)
  expect(response.status).toBe(200)
  const body = await response.json() as { nodes?: Record<string, { online?: boolean; backendId?: string }> }
  return body.nodes ?? {}
}

/**
 * The phone that is there: it holds a stream, it has greeted, and it has proved itself.
 *
 * The proof is the phone's own `node.status`, and it is what opens the door to business commands: a command that goes out
 * to a machine that has not said who it is is a command nobody can confirm.
 */
async function connectedPhone(bootId = BOOT): Promise<Phone> {
  const phone = await openPhone('phone', PHONE_TOKEN)
  const greeting = await waitForFrame(phone, 'node.register')
  expect((await observe({ kind: 'ack', commandId: greeting.id, ok: true }, { connectionId: phone.connectionId })).status)
    .toBe(204)
  expect((await observe(statusObservation(bootId, 1), { connectionId: phone.connectionId })).status).toBe(204)
  return phone
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'superagent-android-transport-'))
  const root = join(directory, 'desktop')
  mkdirSync(root, { recursive: true })
  const adapter = new FakeBackendAdapter({ nodeId: 'desktop', backendId: 'dsh', kind: 'dsh',
    backendSessionId: 'desktop-router', capabilities: FULL, now: () => NOW })
  const port = new DshNodePort({ nodeId: 'desktop', root, adapter })
  desktop = await startFetchNodeServer({ node: port, token: DESKTOP_TOKEN, host: '127.0.0.1' })
  started = await startControlPlane({ env: {
    SUPERAGENT_CONTROL_TOKEN: API_TOKEN,
    SUPERAGENT_CONTROL_VIEWER_TOKEN: VIEWER_TOKEN,
    SUPERAGENT_CONTROL_DB: join(directory, 'control.sqlite'),
    SUPERAGENT_CONSOLE_DB: join(directory, 'console.sqlite'),
    SUPERAGENT_WORKSPACE_ROOT: join(directory, 'workspaces'),
    SUPERAGENT_NODE_ROOT: join(directory, 'control-root'),
    SUPERAGENT_CONTROL_PORT: '0',
    SUPERAGENT_NODES: JSON.stringify([
      { nodeId: 'desktop', displayName: 'Desktop', url: desktop.url, token: DESKTOP_TOKEN, backendId: 'dsh',
        isPrimary: true },
      { nodeId: 'phone', displayName: 'Phone', kind: 'android', backendId: ANDROID_BACKEND_ID, token: PHONE_TOKEN,
        isPrimary: false },
    ]),
  }, heartbeatMs: 0 })
}, 40_000)

afterEach(async () => {
  await started?.close().catch(() => {})
  started = undefined
  await desktop?.close().catch(() => {})
  desktop = undefined
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('the Android outbound channel', () => {
  it('starts with a desktop primary and a phone that is not there, and the phone never looks online', async () => {
    // The startup is not held up by the phone: it is a secondary, and it is asleep.
    expect(started).toBeDefined()
    const state = await nodeStates()
    // The desktop is reached the way it always was, and it answered.
    await vi.waitFor(async () => {
      expect((await nodeStates())['desktop']?.online).toBe(true)
    }, { timeout: 20_000 })
    // The phone has never said a word, so it is not a node this control plane knows to be there.
    expect(state['phone']).toBeUndefined()
  }, 40_000)

  it('opens the stream with the phone\'s own credential and refuses every other one', async () => {
    const phone = await openPhone('phone', PHONE_TOKEN)
    // Every stream carries the identity of its connection, and it is different for every stream.
    expect(phone.connectionId).not.toBe('')
    const other = await openPhone('phone', PHONE_TOKEN)
    expect(other.connectionId).not.toBe(phone.connectionId)
    other.close()

    // The operator's token and the viewer's token are not a node credential: one secret that opens two doors is two
    // powers, and a phone that held the console's secret would hold the console's power as well.
    for (const token of [API_TOKEN, VIEWER_TOKEN]) {
      expect(await statusOf(await request('/v1/nodes/phone/commands', token))).toBe(401)
    }
    // No credential at all is no credential.
    expect(await statusOf(await request('/v1/nodes/phone/commands'))).toBe(401)
    // The desktop's credential is another node's credential: it opens the desktop's own door and not this one.
    expect(await statusOf(await request('/v1/nodes/phone/commands', DESKTOP_TOKEN))).toBe(403)
    // And the phone's credential does not open the desktop's door either.
    expect(await statusOf(await request('/v1/nodes/desktop/commands', PHONE_TOKEN))).toBe(403)
    // The desktop is not an Android node at all: there is no stream of its own to open.
    expect(await statusOf(await request('/v1/nodes/desktop/commands', DESKTOP_TOKEN))).toBe(404)
  }, 40_000)

  it('greets every stream with the registration and confirms a command only when the phone answers', async () => {
    const phone = await connectedPhone()
    // The greeting is the first frame of the stream, and it says which node this control plane is.
    const greeting = phone.frames[0]!
    expect(greeting.command.type).toBe('node.register')
    expect(greeting.command).toMatchObject({ nodeId: 'phone', registration: { nodeId: 'phone', backend: 'android' } })
    // The phone proved itself, and the control plane says it is there.
    await vi.waitFor(async () => {
      expect((await nodeStates())['phone']?.online).toBe(true)
    }, { timeout: 20_000 })

    // A command goes out to the phone, and only the phone's own answer confirms it.
    const port = started!.control.androidPort('phone')!
    const pending = port.send(command('worker-one'))
    const frame = await waitForFrame(phone, 'session.cancel')
    expect(frame.command).toMatchObject({ type: 'session.cancel', sessionId: 'worker-one' })
    expect((await observe({ kind: 'ack', commandId: frame.id, ok: true }, { connectionId: phone.connectionId })).status)
      .toBe(204)
    await expect(pending).resolves.toBeUndefined()

    // A refusal is a refusal: it keeps its own reason and it never reads as a success.
    const refused = port.send(command('worker-two'))
    const refusedFrame = await waitForFrame(phone, 'session.cancel')
    expect((await observe({ kind: 'ack', commandId: refusedFrame.id, ok: false,
      error: { code: 'BUSY', message: 'the phone is busy' } }, { connectionId: phone.connectionId })).status).toBe(204)
    const refusal = await refused.then(() => undefined, (error: unknown) => error)
    expect(refusal).toBeInstanceOf(NodeRefusalError)
    expect((refusal as NodeRefusalError).code).toBe('BUSY')
    expect((refusal as NodeRefusalError).message).toBe('the phone is busy')

    // The very same answer again is the very same fact, and it changes nothing.
    expect((await observe({ kind: 'ack', commandId: frame.id, ok: true }, { connectionId: phone.connectionId })).status)
      .toBe(204)
    // Another answer of the same command is a conflict, and it is refused rather than written over the first one.
    const conflict = await observe({ kind: 'ack', commandId: frame.id, ok: false,
      error: { code: 'BUSY', message: 'another reason' } }, { connectionId: phone.connectionId })
    expect(conflict.status).toBe(409)
    expect((await conflict.json() as { code?: string }).code).toBe('CONFLICTING_ANSWER')
    // A command that was never sent is not an answer at all.
    const unknown = await observe({ kind: 'ack', commandId: 'nothing:1', ok: true }, { connectionId: phone.connectionId })
    expect(unknown.status).toBe(409)
    expect((await unknown.json() as { code?: string }).code).toBe('UNKNOWN_COMMAND')
  }, 40_000)

  it('leaves the outcome unknown when the stream dies, and never confirms on its own', async () => {
    const phone = await connectedPhone()
    const port = started!.control.androidPort('phone')!
    const pending = port.send(command('worker-one'))
    await waitForFrame(phone, 'session.cancel')
    // The connection goes away before the phone answered: the command may have run and may not have, and only the phone
    // can say. The control plane is told the outcome is unknown.
    phone.close()
    const lost = await pending.then(() => undefined, (error: unknown) => error)
    expect(lost).toBeInstanceOf(NodeUnconfirmedError)

    // A command that goes out to a node that is not there is unknown as well — never a quiet success.
    const absent = await port.send(command('worker-two')).then(() => undefined, (error: unknown) => error)
    expect(absent).toBeInstanceOf(NodeUnconfirmedError)
  }, 40_000)

  it('holds one stream per node: a new stream replaces the old one, and the old answers cannot touch the new one', async () => {
    const phone = await connectedPhone()
    const port = started!.control.androidPort('phone')!
    // A command goes out on the first stream, and the phone does not answer it there.
    const pending = port.send(command('worker-old'))
    const outcome = pending.then(() => undefined, (error: unknown) => error)
    const oldFrame = await waitForFrame(phone, 'session.cancel')

    // A second stream takes the place of the first one.
    const second = await openPhone('phone', PHONE_TOKEN)
    expect(second.connectionId).not.toBe(phone.connectionId)
    // The greeting of the new stream is answered on the stream it was written to, before the node proved itself on it.
    const greeting = await waitForFrame(second, 'node.register')
    expect((await observe({ kind: 'ack', commandId: greeting.id, ok: true }, { connectionId: second.connectionId })).status)
      .toBe(204)

    // The node that was there is not there any more: the owner is told at once, and the node is offline until it proves
    // itself again.
    await vi.waitFor(async () => {
      expect((await nodeStates())['phone']?.online).toBe(false)
    }, { timeout: 20_000 })

    // The answers of the old stream belong to a connection that no longer carries the work: they are refused.
    const stale = await observe({ kind: 'ack', commandId: oldFrame.id, ok: true }, { connectionId: phone.connectionId })
    expect(stale.status).toBe(409)
    expect((await stale.json() as { code?: string }).code).toBe('STALE_CONNECTION')
    // And the answer of the command the old stream carried confirms nothing on the new one: the new stream never
    // carried it, and the command is not carried again before the node proves itself.
    const old = await observe({ kind: 'ack', commandId: oldFrame.id, ok: true }, { connectionId: second.connectionId })
    expect(old.status).toBe(409)
    expect((await old.json() as { code?: string }).code).toBe('STALE_ANSWER')
    // The command of the replaced stream is unknown: only the phone can say what became of it.
    expect(await outcome).toBeInstanceOf(NodeUnconfirmedError)

    // A status that repeats a number this control plane already has says nothing new: it changes nothing, and the node
    // stays offline.
    expect((await observe(statusObservation(BOOT, 1), { connectionId: second.connectionId })).status).toBe(204)
    expect((await nodeStates())['phone']?.online).toBe(false)
    // A fresh number of the very same run brings the node back.
    expect((await observe(statusObservation(BOOT, 2), { connectionId: second.connectionId })).status).toBe(204)
    await vi.waitFor(async () => {
      expect((await nodeStates())['phone']?.online).toBe(true)
    }, { timeout: 20_000 })
    // The command that was not confirmed is carried again, with the very same id: the phone recognises it and carries it
    // out at most once.
    const carried = await waitForFrame(second, 'session.cancel')
    expect(carried.id).toBe(oldFrame.id)
    expect(carried.command.idempotencyKey).toBe(oldFrame.command.idempotencyKey)

    // And they did not touch the new lease: the new stream still works.
    const pendingOne = port.send(command('worker-one'))
    const frame = await waitForFrame(second, 'session.cancel')
    expect(frame.command).toMatchObject({ type: 'session.cancel', sessionId: 'worker-one' })
    expect((await observe({ kind: 'ack', commandId: frame.id, ok: true }, { connectionId: second.connectionId })).status)
      .toBe(204)
    await expect(pendingOne).resolves.toBeUndefined()
  }, 40_000)

  it('replays the commands that were not confirmed on the same run of the node, and never on a new one', async () => {
    const phone = await connectedPhone()
    const port = started!.control.androidPort('phone')!
    const pending = port.send(command('worker-one'))
    const frame = await waitForFrame(phone, 'session.cancel')
    // The connection goes away before the phone answered.
    phone.close()
    const lost = await pending.then(() => undefined, (error: unknown) => error)
    expect(lost).toBeInstanceOf(NodeUnconfirmedError)

    // The phone comes back and says it is the very same run of the node: the command that was not confirmed is carried
    // again, with the very same id and the very same key, so the phone recognises it and carries it out at most once.
    const again = await openPhone('phone', PHONE_TOKEN)
    const greeting = await waitForFrame(again, 'node.register')
    expect((await observe({ kind: 'ack', commandId: greeting.id, ok: true }, { connectionId: again.connectionId })).status)
      .toBe(204)
    expect((await observe(statusObservation(BOOT, 2), { connectionId: again.connectionId })).status).toBe(204)
    const replayed = await waitForFrame(again, 'session.cancel')
    expect(replayed.id).toBe(frame.id)
    expect(replayed.command.idempotencyKey).toBe(frame.command.idempotencyKey)

    // A new run of the node knows nothing of what the old one was asked to do: it is never asked to carry it out again.
    const other = await openPhone('phone', PHONE_TOKEN)
    const otherGreeting = await waitForFrame(other, 'node.register')
    expect((await observe({ kind: 'ack', commandId: otherGreeting.id, ok: true },
      { connectionId: other.connectionId })).status).toBe(204)
    expect((await observe(statusObservation(OTHER_BOOT, 3), { connectionId: other.connectionId })).status).toBe(204)
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(other.frames.filter(frame => frame.command.type === 'session.cancel')).toHaveLength(0)
  }, 40_000)

  it('refuses the events the channel does not carry and a terminal fact without its receipt', async () => {
    const phone = await connectedPhone()
    // A review diff belongs to the primary desktop node; a schedule run belongs to the control plane; a delivery proof
    // answers a request the phone never got.
    for (const type of ['review.diff', 'schedule.run', 'delivery.evidence']) {
      const refused = await observe({ kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION, type,
        nodeId: 'phone', sessionId: 'worker-one', projectId: 'project', role: 'worker', seq: 5, at: NOW } },
      { connectionId: phone.connectionId })
      expect(await statusOf(refused)).toBe(400)
    }
    // An inspection answers a question this control plane asked: an answer that names no question is not an answer, and
    // it is refused before it reaches a listener or a Session record.
    const unsolicited = await observe({ kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION,
      type: 'session.inspected', nodeId: 'phone', sessionId: 'worker-one', projectId: '', role: 'worker', seq: 5, at: NOW,
      requestId: 'session-inspect:worker-one:nobody-asked', inspection: { sessionId: 'worker-one', found: false } } },
    { connectionId: phone.connectionId })
    expect(unsolicited.status).toBe(409)
    expect((await unsolicited.json() as { code?: string }).code).toBe('UNSOLICITED_INSPECTION')
    // An inspection that names no Session at all is refused as well.
    const malformed = await observe({ kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION,
      type: 'session.inspected', nodeId: 'phone', sessionId: 'worker-one', projectId: '', role: 'worker', seq: 5, at: NOW } },
    { connectionId: phone.connectionId })
    expect(await statusOf(malformed)).toBe(400)
    // A Worker that really ended says so with its receipt; a terminal status without one would apply a fact that no
    // ledger holds, so it is refused rather than believed.
    const terminal = await observe({ kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION, type: 'session.status',
      nodeId: 'phone', sessionId: 'worker-one', projectId: 'project', role: 'worker', seq: 6, at: NOW, status: 'stopped' } },
    { connectionId: phone.connectionId })
    expect(await statusOf(terminal)).toBe(400)
    // A body of another shape is refused as well.
    expect(await statusOf(await observe({ kind: 'something' }, { connectionId: phone.connectionId }))).toBe(400)
    // And an observation that names no connection belongs to no stream.
    expect(await statusOf(await observe({ kind: 'ack', commandId: 'x:1', ok: true }))).toBe(400)
  }, 40_000)

  it('refuses a cursor of another run of this control plane and tells the phone where to go on', async () => {
    const phone = await connectedPhone()
    const stale = await request('/v1/nodes/phone/commands', PHONE_TOKEN, '?Last-Event-ID=another-run:7')
    expect(stale.status).toBe(409)
    const answer = await stale.json() as { code?: string; resumeFrom?: string }
    expect(answer.code).toBe('CURSOR_GAP')
    expect(answer.resumeFrom).toBeDefined()
    // A cursor that is not a number at all names no command: this server never wrote `1e2`, `+1` or an empty number, and
    // a number it never wrote is refused as the malformed thing it is.
    for (const cursor of ['another-run:1e2', 'another-run:+1', 'another-run:']) {
      const malformed = await request('/v1/nodes/phone/commands', PHONE_TOKEN, `?Last-Event-ID=${cursor}`)
      expect(malformed.status).toBe(400)
      expect((await malformed.json() as { code?: string }).code).toBe('INVALID_CURSOR')
    }
    // The gap does not hold the phone out: a new stream is opened and the phone is greeted again.
    const again = await openPhone('phone', PHONE_TOKEN)
    await waitForFrame(again, 'node.register')
  }, 40_000)

  it('closes the stream with the control plane', async () => {
    const phone = await connectedPhone()
    const port = started!.control.androidPort('phone')!
    const pending = port.send(command('worker-one'))
    await waitForFrame(phone, 'session.cancel')
    await started!.close()
    started = undefined
    // The shutdown does not wait for a phone that may never answer: the stream is over and the command that was still
    // open ends as unknown.
    const lost = await pending.then(() => undefined, (error: unknown) => error)
    expect(lost).toBeInstanceOf(NodeUnconfirmedError)
    await vi.waitFor(() => { expect(phone.ended).toBe(true) }, { timeout: 10_000 })
  }, 40_000)
})
