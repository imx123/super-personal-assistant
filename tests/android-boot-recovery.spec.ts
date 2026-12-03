/**
 * The loss of an Android Worker when the phone's process died.
 *
 * A phone that restarts loses every Session it held in memory: the Worker of an Assignment is simply not there any more,
 * while the control plane still waits for it. This file holds the rules of that moment:
 *
 * - a **new run** of the phone is told apart from a lost network by the id of its process, and only a new run makes the
 *   control plane ask about the Workers it pinned there;
 * - the phone itself is asked, and **only its own answer** may say that a Worker is gone;
 * - a Worker the phone does not hold any more fails its Session and is reported on its Assignment — the work waits for a
 *   person, and nothing is run again and nothing is dispatched;
 * - a Worker the phone still holds is taken over as it is, with the turn that runs right now;
 * - a phone that does not answer says nothing: a missing answer is never a death;
 * - the **same run** means the same process: a phone that only lost its network keeps every Worker it had, and the
 *   control plane asks nothing.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ControlPlane } from '../src/control/control-plane.ts'
import { AndroidOutboundPort } from '../src/control/android-outbound-port.ts'
import { NodeRegistry } from '../src/control/node-registry.ts'
import type { Assignment, Ticket } from '../src/core/index.ts'
import { ANDROID_BACKEND_ID, NODE_PROTOCOL_VERSION, type NodeCommand, type NodeEvent, type NodePort, type NodeStatus,
  type SessionRecord } from '../src/shared/protocol.ts'

const NOW = '2026-01-01T00:00:00.000Z'
const SECRET = 'android-boot-recovery-secret'
const BOOT = 'boot-one'
const OTHER_BOOT = 'boot-two'
const DESKTOP = { nodeId: 'desktop', displayName: 'Desktop', backendId: 'dsh', isPrimary: true,
  token: 'desktop-credential', url: 'http://127.0.0.1:4310' } as const
const PHONE = { nodeId: 'phone', displayName: 'Phone', backendId: ANDROID_BACKEND_ID, kind: 'android', isPrimary: false,
  token: 'phone-credential' } as const

/** The desktop node: it is reached the way it always was, and it says nothing about the phone. */
class DesktopPort implements NodePort {
  private readonly listeners = new Set<(event: NodeEvent) => void>()

  async send(): Promise<void> {}

  subscribe(listener: (event: NodeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  status(status: NodeStatus, seq: number): void {
    this.emit({ protocolVersion: NODE_PROTOCOL_VERSION, type: 'node.status', nodeId: status.nodeId, status, seq, at: NOW,
      sessionId: '', projectId: '', role: 'pm' })
  }

  emit(event: NodeEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}

/** One command frame the phone received. */
interface Frame {
  readonly id: string
  readonly command: NodeCommand
}

/** The phone: it holds the stream of its commands open and it may be asked about a Session. */
class Phone {
  /** The chunks the control plane wrote to the stream. */
  readonly chunks: string[] = []

  constructor(readonly port: AndroidOutboundPort, readonly connectionId: string) {
    port.openStream(connectionId, { write: chunk => { this.chunks.push(chunk) }, end: () => {} })
  }

  /** The frames the phone received. */
  get frames(): Frame[] {
    return this.chunks.join('').split('\n\n').filter(chunk => chunk.trim() !== '').map(chunk => {
      const id = /^id: (.+)$/m.exec(chunk)?.[1] ?? ''
      const data = chunk.split('\n').filter(line => line.startsWith('data:'))
        .map(line => line.slice('data:'.length).replace(/^ /, '')).join('\n')
      return { id, command: JSON.parse(data) as NodeCommand }
    })
  }

  /** Answer the greeting and prove that this stream belongs to a node that is there. */
  greet(bootId: string, seq: number): void {
    const greeting = this.frames.find(frame => frame.command.type === 'node.register')
    if (greeting === undefined) throw new Error('the stream was not greeted')
    this.port.observe(this.connectionId, { kind: 'ack', commandId: greeting.id, ok: true })
    this.port.observe(this.connectionId, { kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION,
      type: 'node.status', nodeId: PHONE.nodeId, sessionId: '', projectId: '', role: 'pm', seq, at: NOW,
      status: { nodeId: PHONE.nodeId, backend: 'android', backendId: ANDROID_BACKEND_ID, version: '1', online: true,
        at: NOW, bootId } } })
  }

  /** The answer of the phone about one Session. */
  answer(requestId: string, sessionId: string, inspection: Record<string, unknown>, seq = 2): void {
    this.port.observe(this.connectionId, { kind: 'event', event: { protocolVersion: NODE_PROTOCOL_VERSION,
      type: 'session.inspected', nodeId: PHONE.nodeId, sessionId, projectId: '', role: 'worker', seq, at: NOW,
      requestId, inspection } })
  }
}

/** The Worker of one Assignment, as the control plane records it. */
function workerRecord(): SessionRecord {
  return { sessionId: 'worker-assignment-1', projectId: 'standalone/ticket-1', assignmentId: 'assignment-1',
    role: 'worker', nodeId: PHONE.nodeId, workspace: '/work/standalone/ticket-1', status: 'running',
    toolProfile: 'worker', backendSessionId: 'backend-one', createdAt: NOW, updatedAt: NOW }
}

/** The Assignment of the Ticket, running on the phone. */
function assignment(): Assignment {
  return { id: 'assignment-1', state: 'running', createdAt: NOW, startedAt: NOW, controlSessionId: 'worker-assignment-1',
    sessionId: 'worker-assignment-1' }
}

/** The Ticket whose Worker runs on the phone. */
function ticket(): Ticket {
  return { id: 'ticket-1', title: 'Do the work', decisionId: 'decision-1',
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 's', id: 'a' },
      scope: '' },
    channels: [], assignments: [assignment()], inputs: [], undelivered: [], createdAt: NOW, updatedAt: NOW,
    origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] } }
}

/** The turn the control plane believes a Session runs, as the kernel keeps it. */
function turnsOf(control: ControlPlane): Map<string, number> {
  return (control as unknown as { sessionTurns: Map<string, number> }).sessionTurns
}

let directory = ''
let control: ControlPlane | undefined
let registry: NodeRegistry | undefined
let phonePort: AndroidOutboundPort | undefined

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'superagent-android-boot-'))
  const desktop = new DesktopPort()
  phonePort = new AndroidOutboundPort({ nodeId: PHONE.nodeId, backendId: ANDROID_BACKEND_ID, inspectionTimeoutMs: 500 })
  phonePort.setRegistration({ protocolVersion: NODE_PROTOCOL_VERSION, nodeId: PHONE.nodeId, backend: 'android', version: '1' })
  registry = new NodeRegistry({ nodes: [DESKTOP, PHONE],
    createPort: node => node.nodeId === PHONE.nodeId ? phonePort! : desktop })
  control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'), workspaceRoot: directory, nodeId: DESKTOP.nodeId,
    secret: SECRET, node: desktop, nodes: registry, memoryMaintenanceEnabled: false })
  // The Worker of the old run and the Assignment it runs.
  control.sessions.set('worker-assignment-1', workerRecord())
  control.store.tickets.save(ticket())
  turnsOf(control).set('worker-assignment-1', 7)
})

afterEach(async () => {
  await control?.close().catch(() => {})
  control = undefined
  registry?.close()
  registry = undefined
  phonePort = undefined
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

/** The phone that is there: it holds a stream, it has greeted, and it has proved itself. */
function connectedPhone(bootId = BOOT, seq = 1): Phone {
  const phone = new Phone(phonePort!, 'connection-one')
  phone.greet(bootId, seq)
  return phone
}

/** Wait for the frame of one command the phone was asked for. */
async function waitForFrame(phone: Phone, type: NodeCommand['type'], timeoutMs = 10_000): Promise<Frame> {
  let found: Frame | undefined
  await vi.waitFor(() => {
    found = phone.frames.find(frame => frame.command.type === type)
    expect(found).toBeDefined()
  }, { timeout: timeoutMs })
  return found!
}

describe('the Android Worker of a process that died', () => {
  it('fails the Worker and reports it on the Assignment when the new run does not hold it', async () => {
    connectedPhone()
    // The phone restarts: a new stream and a new run of its process.
    const second = new Phone(phonePort!, 'connection-two')
    second.greet(OTHER_BOOT, 1)
    // The control plane asks the phone about the Worker it pinned there.
    const frame = await waitForFrame(second, 'session.inspect')
    expect(frame.command).toMatchObject({ type: 'session.inspect', sessionId: 'worker-assignment-1' })
    second.answer(frame.command.idempotencyKey, 'worker-assignment-1',
      { sessionId: 'worker-assignment-1', found: false })

    // The Worker of the old run is gone: the Session failed and the Assignment was told.
    await vi.waitFor(() => {
      expect(control!.sessions.get('worker-assignment-1')?.status).toBe('failed')
    }, { timeout: 10_000 })
    expect(control!.store.tickets.get('ticket-1')?.delivery?.error).toMatch(/worker-assignment-1/)
    await expect(control!.sendMessage('worker-assignment-1', 'retry old work')).rejects.toThrow(/new Assignment/)
    // The turn that ran on it is gone with it: nothing may interrupt a turn that does not run any more.
    expect(turnsOf(control!).has('worker-assignment-1')).toBe(false)
  }, 40_000)

  it('takes over the Worker the new run still holds, with the turn that runs right now', async () => {
    connectedPhone()
    const second = new Phone(phonePort!, 'connection-two')
    second.greet(OTHER_BOOT, 1)
    const frame = await waitForFrame(second, 'session.inspect')
    second.answer(frame.command.idempotencyKey, 'worker-assignment-1', { sessionId: 'worker-assignment-1', found: true,
      status: 'running', turn: 4, backendSessionId: 'backend-two', ready: true })

    await vi.waitFor(() => {
      expect(turnsOf(control!).get('worker-assignment-1')).toBe(4)
    }, { timeout: 10_000 })
    const record = control!.sessions.get('worker-assignment-1')
    expect(record?.status).toBe('running')
    expect(record?.backendSessionId).toBe('backend-two')
    // The work was not failed: the Worker is there.
    expect(control!.store.tickets.get('ticket-1')?.delivery).toBeUndefined()
  }, 40_000)

  it('keeps the Worker of the same run: a lost network is not a lost process', async () => {
    connectedPhone()
    // The phone comes back with the very same run of its process: every Worker it had is still there.
    const second = new Phone(phonePort!, 'connection-two')
    second.greet(BOOT, 2)
    await new Promise(resolve => setTimeout(resolve, 400))
    // Nothing was asked about the Worker: the control plane knows that the same run means the same process.
    expect(second.frames.filter(frame => frame.command.type === 'session.inspect')).toHaveLength(0)
    expect(control!.sessions.get('worker-assignment-1')?.status).toBe('running')
    expect(control!.store.tickets.get('ticket-1')?.delivery).toBeUndefined()
  }, 40_000)

  it('does not declare a Worker gone when the phone does not answer', async () => {
    connectedPhone()
    const second = new Phone(phonePort!, 'connection-two')
    second.greet(OTHER_BOOT, 1)
    // The phone is asked and it never answers: it says nothing about its Worker.
    await waitForFrame(second, 'session.inspect')
    await new Promise(resolve => setTimeout(resolve, 1_200))
    expect(control!.sessions.get('worker-assignment-1')?.status).toBe('running')
    expect(control!.store.tickets.get('ticket-1')?.delivery).toBeUndefined()
  }, 40_000)

  it('retries unanswered recovery when the replacement boot reconnects', async () => {
    connectedPhone()
    const second = new Phone(phonePort!, 'connection-two')
    second.greet(OTHER_BOOT, 1)
    const original = await waitForFrame(second, 'session.inspect')
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(control!.sessions.get('worker-assignment-1')?.status).toBe('running')

    const third = new Phone(phonePort!, 'connection-three')
    third.greet(OTHER_BOOT, 2)
    const retry = await waitForFrame(third, 'session.inspect')
    expect(retry.command.idempotencyKey).not.toBe(original.command.idempotencyKey)
    third.answer(retry.command.idempotencyKey, 'worker-assignment-1',
      { sessionId: 'worker-assignment-1', found: false }, 3)
    await vi.waitFor(() => expect(control!.sessions.get('worker-assignment-1')?.status).toBe('failed'))
  }, 40_000)

  it('leaves a Worker already dispatched to the replacement process alone', async () => {
    connectedPhone()
    control!.sessions.get('worker-assignment-1')!.androidBootId = OTHER_BOOT
    const second = new Phone(phonePort!, 'connection-two')
    second.greet(OTHER_BOOT, 1)
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(second.frames.filter(frame => frame.command.type === 'session.inspect')).toHaveLength(0)
    expect(control!.sessions.get('worker-assignment-1')?.status).toBe('running')
  }, 40_000)
})
