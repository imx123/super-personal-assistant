/**
 * F-1: the backend-adapter seam.
 *
 * Two fake backends hand out the very same runtime session id and offer different abilities. Everything the node does with
 * one of them must leave the other alone: the launch, the message, the turn, the stop and the report.
 *
 * The tests run against the in-memory adapters and, over HTTP, against the node's own port — the real transport, with a
 * Fetch-safe ephemeral port and an isolated temporary root.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HttpNodePort } from '../src/control/http-node.ts'
import { assignmentSessionId } from '../src/core/index.ts'
import { DshBackendAdapter, type DshPortHost } from '../src/node/adapters/dsh-backend-adapter.ts'
import { FakeBackendAdapter } from '../src/node/adapters/fake-backend-adapter.ts'
import { BackendRegistry } from '../src/node/adapters/registry.ts'
import { BackendSessionIndex, backendSessionKeyOf } from '../src/node/adapter.ts'
import { DshNodePort } from '../src/node/dsh-port.ts'
import { NODE_PROTOCOL_VERSION, type BackendCapabilities, type DeliveryEvidence, type NodeCommand, type NodeStatus,
  type RoleProfile, type SessionInspection } from '../src/shared/protocol.ts'
import { startFetchNodeServer } from './fixtures/fetch-servers.ts'

const NOW = '2026-01-01T00:00:00.000Z'
const NODE_ID = 'node-a'
const RUNTIME_ID = 'shared-runtime-id'

const WORKER_PROFILE: RoleProfile = { name: 'worker.v1', prompt: 'Do the work.', tools: ['read'], deny: [],
  permission: 'workspace-write' }

/** A backend that can do everything. */
const FULL: BackendCapabilities = { turnInterrupt: true, twoStageReceipt: true, sessionResume: true, gitReviewDiff: true }
/** A backend that can do nothing: no turn of its own may be ended, and its receipt stops at the inbox. */
const NONE: BackendCapabilities = { turnInterrupt: false, twoStageReceipt: false, sessionResume: false, gitReviewDiff: false }

/** A `DshPortHost` that records what it was asked to do; no DSH Context is involved. */
function host(overrides: Partial<DshPortHost> = {}): DshPortHost {
  return {
    ensureSession: async () => {},
    promptSession: async () => {},
    cancelSession: async () => {},
    archiveSession: async () => {},
    inspectSession: async (sessionId): Promise<SessionInspection> => ({ sessionId, found: false }),
    setPermission: () => {},
    onEvent: () => () => {},
    nodeStatus: (): NodeStatus => ({ nodeId: NODE_ID, backend: 'dsh', version: '0.1.0', online: true, at: NOW }),
    ...overrides,
  }
}

/** The two backends of the tests below: the same runtime session id, different abilities. */
function twoBackends(): { alpha: FakeBackendAdapter; beta: FakeBackendAdapter } {
  return {
    alpha: new FakeBackendAdapter({ nodeId: NODE_ID, backendId: 'alpha', backendSessionId: RUNTIME_ID,
      capabilities: FULL, now: () => NOW }),
    beta: new FakeBackendAdapter({ nodeId: NODE_ID, backendId: 'beta', backendSessionId: RUNTIME_ID,
      capabilities: NONE, now: () => NOW }),
  }
}

/** Prepare one Session on one backend. */
async function ensure(adapter: FakeBackendAdapter, sessionId: string, workspace: string): Promise<void> {
  await adapter.ensureSession({ sessionId, workspace, title: sessionId, role: 'worker', profile: WORKER_PROFILE,
    sessionToken: 'session-token' })
}

describe('what a backend says it can do', () => {
  it('reads the turn interrupt from the host it really has', () => {
    const withInterrupt = new DshBackendAdapter(host({ interruptSession: async () => {} }))
    const without = new DshBackendAdapter(host({}))
    expect(withInterrupt.capabilities().turnInterrupt).toBe(true)
    expect(without.capabilities().turnInterrupt).toBe(false)
  })

  it('never claims a receipt it cannot prove', () => {
    // The DSH host can be asked about a delivery, and its answer stops at the inbox: the persisted history records that a
    // turn started or ended, never which input that turn took.
    const adapter = new DshBackendAdapter(host({ evidenceSession: async (): Promise<DeliveryEvidence> =>
      ({ state: 'inbox', reason: 'the message waits in the Session inbox' }) }))
    expect(adapter.capabilities().twoStageReceipt).toBe(false)
    // The node may still be asked about a delivery: that is a different promise from proving that a turn read it.
    expect(adapter.protocolCapabilities()).toContain('delivery-evidence')
  })

  it('advertises the delivery evidence only when the host can answer', () => {
    const answering = new DshBackendAdapter(host({ evidenceSession: async (): Promise<DeliveryEvidence> =>
      ({ state: 'unknown' }) }))
    const silent = new DshBackendAdapter(host({}))
    expect(answering.protocolCapabilities()).toContain('delivery-evidence')
    expect(silent.protocolCapabilities()).not.toContain('delivery-evidence')
  })

  it('names its own backend, so the node never has to guess which one it holds', () => {
    const adapter = new DshBackendAdapter(host({}))
    expect(adapter.backendId).toBe('dsh')
    expect(adapter.kind).toBe('dsh')
  })
})

describe('the identity of a runtime backend session', () => {
  it('tells two adapters apart that hand out the very same runtime id', () => {
    const index = new BackendSessionIndex()
    const alpha = { nodeId: NODE_ID, backendId: 'alpha', backendSessionId: RUNTIME_ID }
    const beta = { nodeId: NODE_ID, backendId: 'beta', backendSessionId: RUNTIME_ID }
    index.bind(alpha, 'worker-a1')
    index.bind(beta, 'worker-b1')
    expect(index.controlSessionOf(alpha)).toBe('worker-a1')
    expect(index.controlSessionOf(beta)).toBe('worker-b1')
    expect(backendSessionKeyOf(alpha)).not.toBe(backendSessionKeyOf(beta))
  })

  it('tells two nodes apart that run the same backend under the same id', () => {
    const index = new BackendSessionIndex()
    const here = { nodeId: 'node-a', backendId: 'dsh', backendSessionId: RUNTIME_ID }
    const there = { nodeId: 'node-b', backendId: 'dsh', backendSessionId: RUNTIME_ID }
    index.bind(here, 'worker-a1')
    index.bind(there, 'worker-b1')
    expect(index.controlSessionOf(here)).toBe('worker-a1')
    expect(index.controlSessionOf(there)).toBe('worker-b1')
  })

  it('refuses to bind one runtime session to two control sessions', () => {
    const index = new BackendSessionIndex()
    const key = { nodeId: NODE_ID, backendId: 'alpha', backendSessionId: RUNTIME_ID }
    index.bind(key, 'worker-a1')
    expect(() => index.bind(key, 'worker-a2')).toThrow(/already runs the Session/)
    expect(index.controlSessionOf(key)).toBe('worker-a1')
  })

  it('forgets a control Session it released', () => {
    const index = new BackendSessionIndex()
    const key = { nodeId: NODE_ID, backendId: 'alpha', backendSessionId: RUNTIME_ID }
    index.bind(key, 'worker-a1')
    index.release('worker-a1')
    expect(index.controlSessionOf(key)).toBeUndefined()
    expect(index.size).toBe(0)
  })
})

describe('the backends one node offers', () => {
  it('refuses a second backend under an id that is already taken', () => {
    const registry = new BackendRegistry({ nodeId: NODE_ID })
    const { alpha } = twoBackends()
    registry.register(alpha)
    const other = new FakeBackendAdapter({ nodeId: NODE_ID, backendId: 'alpha', capabilities: FULL })
    expect(() => registry.register(other)).toThrow(/already offers a backend/)
    expect(registry.adapters()).toHaveLength(1)
  })

  it('answers what a backend can do, without a global anywhere', () => {
    const registry = new BackendRegistry({ nodeId: NODE_ID })
    const { alpha, beta } = twoBackends()
    registry.register(alpha)
    registry.register(beta)
    expect(registry.capabilitiesOf('alpha')).toEqual(FULL)
    expect(registry.capabilitiesOf('beta')).toEqual(NONE)
    expect(registry.capabilitiesOf('missing')).toBeUndefined()
  })
})

describe('two backends that share one runtime session id', () => {
  let directory = ''
  let root = ''

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-adapter-'))
    root = join(directory, 'node')
    mkdirSync(root, { recursive: true })
  })

  afterEach(() => {
    if (directory) rmSync(directory, { recursive: true, force: true })
    directory = ''
  })

  it('launches a Session on the backend it was sent to', async () => {
    const { alpha, beta } = twoBackends()
    await ensure(alpha, 'worker-a1', join(root, 'a'))
    await ensure(beta, 'worker-b1', join(root, 'b'))
    expect(alpha.sessions.has('worker-a1')).toBe(true)
    expect(alpha.sessions.has('worker-b1')).toBe(false)
    expect(beta.sessions.has('worker-b1')).toBe(true)
    expect(beta.sessions.has('worker-a1')).toBe(false)
  })

  it('keeps a message on the backend it was sent to', async () => {
    const { alpha, beta } = twoBackends()
    await ensure(alpha, 'worker-a1', join(root, 'a'))
    await ensure(beta, 'worker-b1', join(root, 'b'))
    await alpha.promptSession('worker-a1', 'key-1', 'the report of A')
    expect(alpha.messages.get('worker-a1')).toEqual(['the report of A'])
    expect(beta.messages.get('worker-b1')).toBeUndefined()
    expect(beta.messages.get('worker-a1')).toBeUndefined()
  })

  it('tells a delivery of one backend from the same key on the other', async () => {
    const { alpha, beta } = twoBackends()
    // The same control Session id and the very same runtime session id on both backends: only the backend itself tells
    // them apart.
    await ensure(alpha, 'worker-1', join(root, 'a'))
    await ensure(beta, 'worker-1', join(root, 'b'))
    await alpha.promptSession('worker-1', 'key-1', 'the report of A')
    expect((await alpha.evidenceSession('worker-1', 'key-1')).state).toBe('inbox')
    // The very same key on the other backend is a delivery it never received: the runtime session id is shared, the
    // delivery is not.
    expect((await beta.evidenceSession('worker-1', 'key-1')).state).toBe('unknown')
    expect(beta.messages.get('worker-1')).toBeUndefined()
  })

  it('keeps the turn of each Session on its own backend', async () => {
    const { alpha, beta } = twoBackends()
    await ensure(alpha, 'worker-a1', join(root, 'a'))
    await ensure(beta, 'worker-b1', join(root, 'b'))
    const first = alpha.holdTurn('worker-a1')
    const second = beta.holdTurn('worker-b1')
    expect(first).toBe(1)
    expect(second).toBe(1)
    expect(alpha.turnOf('worker-a1')).toBe(first)
    expect(beta.turnOf('worker-b1')).toBe(second)
  })

  it('ends only the turn it was asked to end', async () => {
    const { alpha, beta } = twoBackends()
    await ensure(alpha, 'worker-a1', join(root, 'a'))
    await ensure(beta, 'worker-b1', join(root, 'b'))
    const turn = alpha.holdTurn('worker-a1')
    beta.holdTurn('worker-b1')
    const interrupt = alpha.interruptSession
    expect(interrupt).toBeDefined()
    await interrupt!('worker-a1', { turn })
    expect(alpha.turnOf('worker-a1')).toBeUndefined()
    // The other backend still runs its own turn: the interrupt never reached it.
    expect(beta.turnOf('worker-b1')).toBe(1)
  })

  it('stops only the Session it was asked to stop', async () => {
    const { alpha, beta } = twoBackends()
    await ensure(alpha, 'worker-a1', join(root, 'a'))
    await ensure(beta, 'worker-b1', join(root, 'b'))
    await alpha.cancelSession('worker-a1', 'the operator stopped it')
    expect(alpha.sessions.get('worker-a1')?.status).toBe('stopped')
    expect(alpha.stopReasons.get('worker-a1')).toBe('the operator stopped it')
    expect(beta.sessions.get('worker-b1')?.status).toBe('idle')
    expect(beta.calls.filter(call => call.startsWith('cancel:'))).toEqual([])
  })

  it('does not offer a turn interrupt it cannot do, and never stops the Session instead', async () => {
    const { beta } = twoBackends()
    await ensure(beta, 'worker-b1', join(root, 'b'))
    beta.holdTurn('worker-b1')
    // The call is simply not there: a backend that cannot end a turn does not pretend to.
    expect(beta.interruptSession).toBeUndefined()
    // And it never stops the Session either.
    expect(beta.sessions.get('worker-b1')?.status).toBe('running')
    expect(beta.calls.filter(call => call.startsWith('cancel:'))).toEqual([])
  })
})

describe('the name of the Session an Assignment runs', () => {
  it('reads the control plane\'s own name, and the older one a record still carries', () => {
    expect(assignmentSessionId('t1', { controlSessionId: 'worker-t1' })).toBe('worker-t1')
    // A record persisted before the rename still names its Session under the older name.
    expect(assignmentSessionId('t1', { sessionId: 'worker-t1-h1' })).toBe('worker-t1-h1')
    // An Assignment recorded before handoffs ran in the base Session.
    expect(assignmentSessionId('t1', {})).toBe('worker-t1')
  })
})

describe('a node whose backend cannot end a turn', () => {
  let directory = ''
  let root = ''
  let adapter: FakeBackendAdapter
  let node: DshNodePort
  let server: Awaited<ReturnType<typeof startFetchNodeServer>>

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-adapter-http-'))
    root = join(directory, 'node')
    mkdirSync(root, { recursive: true })
    adapter = new FakeBackendAdapter({ nodeId: NODE_ID, backendId: 'alpha', backendSessionId: RUNTIME_ID,
      capabilities: NONE, now: () => NOW })
    node = new DshNodePort({ nodeId: NODE_ID, root, adapter })
    server = await startFetchNodeServer({ node, token: 'node-token', host: '127.0.0.1' })
  })

  afterEach(async () => {
    await server?.close().catch(() => {})
    if (directory) rmSync(directory, { recursive: true, force: true })
    directory = ''
  })

  function envelope(idempotencyKey: string): { protocolVersion: typeof NODE_PROTOCOL_VERSION; nodeId: string
    idempotencyKey: string; at: string } {
    return { protocolVersion: NODE_PROTOCOL_VERSION, nodeId: NODE_ID, idempotencyKey, at: NOW }
  }

  function workerCreate(): NodeCommand {
    return { ...envelope('worker-1'), type: 'worker.create', sessionId: 'worker-1', projectId: 'project-1',
      assignmentId: 'assignment-1', ticketId: 'ticket-1', workspace: join(root, 'project-1'),
      profile: WORKER_PROFILE, sessionToken: 'session-token', prompt: 'Do the ticket' }
  }

  it('refuses the interrupt with its own code, over the real transport', async () => {
    const client = new HttpNodePort({ url: server.url, token: 'node-token', nodeId: NODE_ID })
    await client.send(workerCreate())
    await expect(client.send({ ...envelope('interrupt-1'), type: 'session.interrupt', sessionId: 'worker-1', turn: 1 }))
      .rejects.toThrow(/unsupported-capability/)
    // The Session was never stopped in the turn's place.
    expect(adapter.calls.filter(call => call.startsWith('cancel:'))).toEqual([])
    expect(adapter.sessions.get('worker-1')?.status).not.toBe('stopped')
  })

  it('binds the runtime backend Session under the whole tuple', async () => {
    const client = new HttpNodePort({ url: server.url, token: 'node-token', nodeId: NODE_ID })
    await client.send(workerCreate())
    await client.send({ ...envelope('inspect-1'), type: 'session.inspect', sessionId: 'worker-1' })
    // The runtime Session id is the backend's own, and it is only unique inside the backend that handed it out: the
    // index keeps it under the node, the backend and that id together.
    expect(node.sessions.keyOf('worker-1')).toEqual({ nodeId: NODE_ID, backendId: 'alpha',
      backendSessionId: RUNTIME_ID })
  })
})
