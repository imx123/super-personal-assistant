/**
 * F-3: the terminal receipt that survives a node restart.
 *
 * A node's live stream is a transport, not a ledger: a Worker that really ended is a fact that must not be lost when the
 * machine goes away. This test wires the whole chain together over real HTTP and a real file on disk: the node's own
 * durable outbox, the narrow receipt route the node comes back through, and the control plane's own ledger of the receipts
 * that arrived.
 *
 * What it holds to:
 *
 * - the receipt is written down **before** the node publishes the terminal fact, and it survives a restart of the node's
 *   own directory;
 * - a receipt that the live stream never carried is applied **exactly once**, and the console history shows the fact once;
 * - the very same receipt handed over again is accepted and changes nothing;
 * - a receipt of another node, another backend or an older life of the work is refused and changes nothing;
 * - the live stream and the durable channel are **one fact**: whichever carries it first applies it, and the other one
 *   recognises it;
 * - a DSH node, whose backend never reports a terminal status of its own, writes the receipt of a **confirmed** stop down
 *   — and writes nothing at all when the backend refused the stop;
 * - the node keeps **one** subscription to the backend for as long as it lives, and publishes nothing once it is closed.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Assignment, ProjectProfile, Ticket, Trigger } from '../src/core/index.ts'
import { ControlPlane } from '../src/control/control-plane.ts'
import { FetchControlPlaneServer as ControlPlaneServer } from './fixtures/fetch-servers.ts'
import { FakeBackendAdapter } from '../src/node/adapters/fake-backend-adapter.ts'
import { DshBackendAdapter } from '../src/node/adapters/dsh-backend-adapter.ts'
import { DshNodePort, type DshPortEvent, type DshPortHost } from '../src/node/dsh-port.ts'
import { FakeNode, type FakeNodeOptions } from '../src/node/fake-node.ts'
import { NodeOutbox } from '../src/node/outbox.ts'
import { drainNodeOutbox } from '../src/node/outbox-drain.ts'
import { NODE_PROTOCOL_VERSION, type BackendCapabilities, type NodeCommand, type NodeEvent, type NodeStatus,
  type SessionInspection, type WorkerTerminalReceiptRequest } from '../src/shared/protocol.ts'

const SECRET = 'terminal-receipt-secret'
const API_TOKEN = 'terminal-receipt-api-token'
/** The node's own connection credential: the one secret that opens the narrow receipt route. */
const NODE_CREDENTIAL = 'terminal-receipt-node-credential'
const NODE_ID = 'local'
const BACKEND_ID = 'dsh'
const START = '2026-01-01T00:00:00.000Z'
/** The Session of the Worker the DSH tests below run. */
const WORKER_SESSION = 'worker-assignment-1'

/** A backend that can do everything. */
const FULL: BackendCapabilities = { turnInterrupt: true, twoStageReceipt: true, sessionResume: true, gitReviewDiff: true }

let directory = ''
let control: ControlPlane | undefined
let server: ControlPlaneServer | undefined
/** The node's own outbox, so it is closed with the rest of the test's own things. */
let nodeOutbox: NodeOutbox | undefined
/** The control plane's own node, so the test may read the commands it really sent. */
let fakeNode: CredentialedNode | undefined

/**
 * A fake node that carries the node's own connection credential.
 *
 * A deployment's node has one, and it is the credential the control plane checks before it opens the narrow receipt route.
 */
class CredentialedNode extends FakeNode {
  readonly nodeCredential = NODE_CREDENTIAL

  constructor(options: FakeNodeOptions) {
    super(options)
  }
}

/**
 * A real node port that carries the node's own connection credential.
 *
 * The port is the node's own transport, and the credential is the secret the control plane already holds for that node.
 */
class CredentialedPort extends DshNodePort {
  readonly nodeCredential = NODE_CREDENTIAL
}

function trigger(id: string): Trigger {
  return { id, source: 'main-session', threads: [{ source: 'main-session', id: `thread-${id}` }],
    actor: { source: 'main-session', id: 'alice' }, human: true, at: START, text: 'Build it', meta: {} }
}

/** Wait for the asynchronous Executor callbacks to settle the Store. */
async function until(predicate: () => boolean, message: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${message}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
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

/** The transport the drain uses: nothing is lost on this one. */
const plainFetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string
  signal?: AbortSignal }): Promise<{ ok: boolean; status: number; text(): Promise<string> }> => fetch(url, init)

/** One Project with one Ticket, whose Worker runs on the node. */
interface Opened {
  project: ProjectProfile
  ticket: Ticket
  assignment: Assignment
  workerSession: string
  address: { url: string }
}

/**
 * A control plane with one Worker, and the commands it really sent.
 *
 * The node is a `FakeNode` the kernel drives in process. The machine under test is the **other** half of the story — the
 * real node port with the real durable outbox — and it is deliberately not the control plane's own transport, so the
 * terminal fact it produces never reaches the control plane over a live stream.
 */
async function open(): Promise<Opened> {
  directory = mkdtempSync(join(tmpdir(), 'superagent-terminal-receipt-'))
  const root = join(directory, 'workspaces')
  const node = new CredentialedNode({ nodeId: NODE_ID, root })
  fakeNode = node
  control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'), nodeId: NODE_ID, node, secret: SECRET,
    workspaceRoot: root, confirmationTimeoutMs: 50 })
  await control.registerNode()
  control.store.triggers.save(trigger('trigger-1'))
  const project = control.createProject('trigger-1', 'Project', 'Goal')
  const pm = await control.openProject(project.id)
  const [created] = control.engine.createProjectTickets(project.id, pm.sessionId, [{ title: 'Ticket', goal: 'Do it' }])
  const assignment = created!.assignments[0]!
  await until(() => control!.store.tickets.get(created!.id)?.assignments.at(-1)?.state === 'running',
    'the Assignment did not start')
  server = new ControlPlaneServer(control, { token: API_TOKEN })
  const address = await server.listen(0)
  return { project, ticket: control.store.tickets.get(created!.id)!, assignment, workerSession: `worker-${assignment.id}`,
    address }
}

/**
 * The machine: the real node port, over a real backend, with the node's own durable outbox.
 *
 * The outbox lives in the node's own data directory, so the test may close it and open it again from the very same
 * directory — which is what a node that restarted looks like from the outside.
 */
function machine(dataDir: string): { port: DshNodePort; adapter: FakeBackendAdapter; outbox: NodeOutbox } {
  const root = join(directory, 'node')
  mkdirSync(root, { recursive: true })
  const adapter = new FakeBackendAdapter({ nodeId: NODE_ID, backendId: BACKEND_ID, capabilities: FULL })
  const outbox = new NodeOutbox({ dataDir, nodeId: NODE_ID, retryDelayMs: 0, maxRetryDelayMs: 0 })
  nodeOutbox = outbox
  const port = new DshNodePort({ nodeId: NODE_ID, root, adapter, outbox })
  return { port, adapter, outbox }
}

/** Hand one receipt to the control plane, on the node's own connection credential. */
async function handOver(address: { url: string }, body: unknown): Promise<Response> {
  return fetch(`${address.url}/v1/nodes/receipts`, { method: 'POST',
    headers: { authorization: `Bearer ${NODE_CREDENTIAL}`, 'content-type': 'application/json' },
    body: JSON.stringify(body) })
}

/** The terminal facts of one Session that the console history holds. */
function terminalFactsOf(control: ControlPlane, status: string): number {
  return control.eventHistory(0).events
    .filter(event => event.type === 'session.status' && event.status === status).length
}

afterEach(async () => {
  // The order matters: the API stops first, then the kernel releases the database it holds open, then the node's own
  // outbox is closed. Windows refuses to remove a directory whose file is still open.
  await server?.close().catch(() => {})
  server = undefined
  await control?.close().catch(() => {})
  control = undefined
  nodeOutbox?.close()
  nodeOutbox = undefined
  fakeNode = undefined
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('the terminal receipt of a Worker', () => {
  it('survives a restart of the node and is applied exactly once', async () => {
    const { project, assignment, workerSession, address } = await open()

    // The machine under test: the real node port with the real outbox.
    const dataDir = join(directory, 'node-data')
    const node = machine(dataDir)

    // The very command the control plane sent, with the workspace the machine may resolve.
    const created = fakeNode!.commands.find(command => command.type === 'worker.create')
    expect(created?.type).toBe('worker.create')
    if (created === undefined || created.type !== 'worker.create') throw new Error('The Worker was never created')
    await node.port.send({ ...created, workspace: join(directory, 'node', project.id) })

    // The backend ends the Session: that is the node's own terminal fact, and it is what the receipt is about.
    await node.adapter.cancelSession(workerSession)

    // The receipt was written down before the fact was published, and it is on disk.
    expect(entryFiles(node.outbox)).toHaveLength(1)
    const entry = node.outbox.pending()[0]!
    expect(entry.kind).toBe('worker_terminal_receipt')
    const body = entry.body

    // The node restarts: the outbox is closed and opened again from the very same directory, and the entry is still there.
    node.outbox.close()
    const restarted = new NodeOutbox({ dataDir, nodeId: NODE_ID, retryDelayMs: 0, maxRetryDelayMs: 0 })
    nodeOutbox = restarted
    expect(restarted.pending()).toHaveLength(1)

    // The node comes back and hands the receipt over, on its own connection credential.
    const drain = await drainNodeOutbox({ outbox: restarted, baseUrl: address.url, nodeToken: NODE_CREDENTIAL,
      tokenOf: () => undefined, nodeId: NODE_ID, backendId: BACKEND_ID, fetch: plainFetch })
    expect(drain.delivered).toBe(1)
    // And the entry is gone: the outbox does not keep a fact the control plane already holds.
    expect(restarted.pending()).toEqual([])

    // The control plane knows the Worker is gone, although no live stream ever told it.
    expect(control!.session(workerSession)?.status).toBe('stopped')
    // And the console history shows the terminal fact exactly once.
    expect(terminalFactsOf(control!, 'stopped')).toBe(1)

    // The very same receipt handed over again is accepted and changes nothing.
    const again = await handOver(address, body)
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ accepted: true, applied: false })
    expect(terminalFactsOf(control!, 'stopped')).toBe(1)

    // A receipt of another machine, of another backend or of an older life of the work is refused, and nothing moves.
    const wrongNode = await handOver(address, { ...body, nodeId: 'another-node' })
    expect(wrongNode.status).toBe(403)
    const wrongBackend = await handOver(address, { ...body, backendId: 'claude' })
    expect(wrongBackend.status).toBe(403)
    const oldLifecycle = await handOver(address, { ...body, sessionLifecycleEpoch: 7 })
    expect(oldLifecycle.status).toBe(409)

    // The state is exactly what it was: the Worker is stopped and the fact is shown once.
    expect(control!.session(workerSession)?.status).toBe('stopped')
    expect(control!.session(workerSession)?.assignmentId).toBe(assignment.id)
    expect(terminalFactsOf(control!, 'stopped')).toBe(1)
  }, 30_000)

  it('is one fact with the live stream, whichever carries it first', async () => {
    // Here the machine *is* the control plane's own node: the terminal fact travels the live stream and the durable
    // channel both, and the control plane must apply it once.
    directory = mkdtempSync(join(tmpdir(), 'superagent-terminal-receipt-'))
    // The machine's own root holds the workspaces: the node may only work inside its own root, and the control plane
    // names the workspace the machine may resolve.
    const nodeRoot = join(directory, 'node')
    mkdirSync(nodeRoot, { recursive: true })
    const root = join(nodeRoot, 'workspaces')
    const dataDir = join(directory, 'node-data')
    const adapter = new FakeBackendAdapter({ nodeId: NODE_ID, backendId: BACKEND_ID, capabilities: FULL })
    const outbox = new NodeOutbox({ dataDir, nodeId: NODE_ID, retryDelayMs: 0, maxRetryDelayMs: 0 })
    nodeOutbox = outbox
    const port = new CredentialedPort({ nodeId: NODE_ID, root: nodeRoot, adapter, outbox })
    control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'), nodeId: NODE_ID, node: port, secret: SECRET,
      workspaceRoot: root, confirmationTimeoutMs: 50 })
    await control.registerNode()
    control.store.triggers.save(trigger('trigger-1'))
    const project = control.createProject('trigger-1', 'Project', 'Goal')
    const pm = await control.openProject(project.id)
    const [created] = control.engine.createProjectTickets(project.id, pm.sessionId, [{ title: 'Ticket', goal: 'Do it' }])
    const assignment = created!.assignments[0]!
    await until(() => control!.store.tickets.get(created!.id)?.assignments.at(-1)?.state === 'running',
      'the Assignment did not start')
    server = new ControlPlaneServer(control, { token: API_TOKEN })
    const address = await server.listen(0)
    const workerSession = `worker-${assignment.id}`

    // The backend ends the Session: the live stream carries the fact, and the node writes it down first.
    await adapter.cancelSession(workerSession)
    expect(entryFiles(outbox)).toHaveLength(1)
    const body = outbox.pending()[0]!.body
    expect(control!.session(workerSession)?.status).toBe('stopped')

    // The durable copy of the very same fact arrives afterwards and changes nothing.
    const drain = await drainNodeOutbox({ outbox, baseUrl: address.url, nodeToken: NODE_CREDENTIAL,
      tokenOf: () => undefined, nodeId: NODE_ID, backendId: BACKEND_ID, fetch: plainFetch })
    expect(drain.delivered).toBe(1)
    expect(terminalFactsOf(control!, 'stopped')).toBe(1)

    // A body that differs from the one the live stream applied is a conflict, not an update: the body that was recorded
    // first is the fact, and the other one may not take its place.
    const differing = await handOver(address, { ...body, at: '2026-01-01T00:00:09.000Z' })
    expect(differing.status).toBe(409)
    expect(await differing.json()).toMatchObject({ code: 'PAYLOAD_CONFLICT' })
    expect(terminalFactsOf(control!, 'stopped')).toBe(1)
  }, 30_000)

  it('does not let a live fact drag the Session back from the end it already has', async () => {
    const { project, workerSession, address } = await open()

    // The machine under test: the real node port with the real outbox. It is not the control plane's own node, so what it
    // publishes never reaches the control plane over a live stream.
    const node = machine(join(directory, 'node-data'))
    const created = fakeNode!.commands.find(command => command.type === 'worker.create')
    expect(created?.type).toBe('worker.create')
    if (created === undefined || created.type !== 'worker.create') throw new Error('The Worker was never created')
    await node.port.send({ ...created, workspace: join(directory, 'node', project.id) })

    // The Worker ends and is archived afterwards: two facts, two receipts.
    await node.adapter.cancelSession(workerSession)
    await node.adapter.archiveSession(workerSession)
    const archived = node.outbox.pending().find(entry => String(entry.body.status) === 'archived')!
    expect(archived).toBeDefined()

    // The durable channel says the Session is archived: the end of a Session is final.
    const handed = await handOver(address, archived.body)
    expect(handed.status).toBe(200)
    expect(control!.session(workerSession)?.status).toBe('archived')

    // A live fact of another end — with a later clock — does not drag the Session back: the state moves forward only, and
    // the clock of the node is not a fact about the work.
    const receipt: WorkerTerminalReceiptRequest = {
      nodeId: NODE_ID,
      backendId: BACKEND_ID,
      ticketId: String(archived.body.ticketId),
      assignmentId: String(archived.body.assignmentId),
      controlSessionId: workerSession,
      status: 'stopped',
      at: '2099-01-01T00:00:00.000Z',
      bootId: String(archived.body.bootId),
      eventId: Number(archived.body.eventId) + 1,
      receiptId: 'a-second-receipt',
      assignmentEpoch: Number(archived.body.assignmentEpoch),
      sessionLifecycleEpoch: Number(archived.body.sessionLifecycleEpoch),
    }
    fakeNode!.simulateEvent({
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: NODE_ID,
      sessionId: workerSession,
      projectId: project.id,
      role: 'worker',
      assignmentId: receipt.assignmentId,
      type: 'session.status',
      status: 'stopped',
      receipt,
    })

    expect(control!.session(workerSession)?.status).toBe('archived')
    expect(terminalFactsOf(control!, 'archived')).toBe(1)
    expect(terminalFactsOf(control!, 'stopped')).toBe(0)
  }, 30_000)
})

/**
 * A DSH host as the production one behaves.
 *
 * The real host answers a cancel only after the background cleanup and the turn really settled, and its status callbacks
 * say `starting`, `running` and `idle` — never `stopped`. The terminal fact of a Worker therefore comes from the
 * confirmation of the cancel itself, and the node is the one that turns that confirmation into a fact.
 */
class ProductionStyleHost implements DshPortHost {
  readonly listeners = new Set<(event: DshPortEvent) => void>()
  /** The Sessions this host was asked to cancel. */
  readonly cancelled: string[] = []
  /** When set, a cancel fails with it, as a host whose Session never settled does. */
  cancelFailure?: Error

  async ensureSession(): Promise<void> {}
  async promptSession(): Promise<void> {}
  async cancelSession(sessionId: string): Promise<void> {
    if (this.cancelFailure) throw this.cancelFailure
    this.cancelled.push(sessionId)
    // The turn really settled, and the host reports the Session as idle — a moment in its life, never its end.
    this.emit({ type: 'session.status', sessionId, status: 'idle' })
  }
  async archiveSession(): Promise<void> {}
  async inspectSession(sessionId: string): Promise<SessionInspection> { return { sessionId, found: false } }
  setPermission(): void {}
  onEvent(listener: (event: DshPortEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  nodeStatus(): NodeStatus {
    return { nodeId: NODE_ID, backend: 'dsh', version: '0.1.0', online: true, at: START }
  }
  /** Hand one event of this host to every listener that is attached. */
  emit(event: DshPortEvent): void { for (const listener of [...this.listeners]) listener(event) }
}

/** The command the control plane sends to create a Worker, with the generations of the work it names. */
function workerCreate(idempotencyKey = 'worker-create-1'): NodeCommand {
  return { protocolVersion: NODE_PROTOCOL_VERSION, nodeId: NODE_ID, idempotencyKey, at: START,
    type: 'worker.create', sessionId: WORKER_SESSION, projectId: 'project-1', assignmentId: 'assignment-1',
    ticketId: 'ticket-1', workspace: join(directory, 'node', 'project-1'),
    profile: { name: 'worker.v1', prompt: 'Do it.', tools: [], deny: [], permission: 'workspace-write' },
    sessionToken: 'worker-token', prompt: 'Do it.',
    generations: { assignmentEpoch: 0, sessionLifecycleEpoch: 0, toolTokenVersion: 0 } }
}

/** The command the control plane sends to stop that Worker. */
function cancel(idempotencyKey = 'cancel-1'): NodeCommand {
  return { protocolVersion: NODE_PROTOCOL_VERSION, nodeId: NODE_ID, idempotencyKey, at: START,
    type: 'session.cancel', sessionId: WORKER_SESSION, reason: 'the operator stopped it' }
}

/** The command the control plane sends to archive that Worker. */
function archive(idempotencyKey = 'archive-1'): NodeCommand {
  return { protocolVersion: NODE_PROTOCOL_VERSION, nodeId: NODE_ID, idempotencyKey, at: START,
    type: 'session.archive', sessionId: WORKER_SESSION }
}

/** A DSH node over a production-style host, with the node's own durable outbox. */
function dshMachine(): { port: DshNodePort; host: ProductionStyleHost; outbox: NodeOutbox } {
  directory = mkdtempSync(join(tmpdir(), 'superagent-terminal-receipt-'))
  const root = join(directory, 'node')
  mkdirSync(root, { recursive: true })
  const outbox = new NodeOutbox({ dataDir: join(directory, 'node-data'), nodeId: NODE_ID, retryDelayMs: 0,
    maxRetryDelayMs: 0 })
  nodeOutbox = outbox
  const host = new ProductionStyleHost()
  const port = new DshNodePort({ nodeId: NODE_ID, root, adapter: new DshBackendAdapter(host), outbox })
  return { port, host, outbox }
}

describe('a DSH node that confirms a stop', () => {
  it('writes the terminal receipt of the confirmed stop down', async () => {
    const { port, host, outbox } = dshMachine()
    await port.send(workerCreate())

    // The backend confirms the stop and reports no terminal status of its own — the DSH host never does.
    await port.send(cancel())
    expect(host.cancelled).toEqual([WORKER_SESSION])

    // The confirmation is the fact: one receipt, and it says the Worker is stopped.
    const entries = outbox.pending()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.kind).toBe('worker_terminal_receipt')
    expect(entries[0]!.body).toMatchObject({ status: 'stopped', nodeId: NODE_ID, backendId: BACKEND_ID,
      ticketId: 'ticket-1', assignmentId: 'assignment-1', controlSessionId: WORKER_SESSION })
  })

  it('writes no receipt when the backend refused the stop', async () => {
    const { port, host, outbox } = dshMachine()
    await port.send(workerCreate())

    // The Session never settled, so the stop did not happen: the command fails and nothing is claimed.
    host.cancelFailure = new Error('the Session did not settle within 10000 ms')
    await expect(port.send(cancel())).rejects.toThrow(/did not settle/)
    expect(outbox.pending()).toEqual([])
  })

  it('writes one receipt when the backend reports the stop itself', async () => {
    const { port, host, outbox } = dshMachine()
    await port.send(workerCreate())

    // A backend that says it stopped the Session has said it; the node adds nothing of its own.
    host.emit({ type: 'session.status', sessionId: WORKER_SESSION, status: 'stopped' })
    await port.send(cancel())

    const entries = outbox.pending()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.body).toMatchObject({ status: 'stopped' })
  })

  it('writes the receipt of the archive down as well, after the stop', async () => {
    const { port, host, outbox } = dshMachine()
    await port.send(workerCreate())

    // The backend confirms the stop and reports no terminal status of its own — the DSH host never does.
    await port.send(cancel())
    expect(host.cancelled).toEqual([WORKER_SESSION])

    // The archive is a fact of its own: the Session is archived, and the node says so even though the Session was
    // stopped before — the end of a Session only becomes more final.
    await port.send(archive())

    const entries = outbox.pending()
    expect(entries.map(entry => entry.body.status)).toEqual(['stopped', 'archived'])
  })
})

describe('the life of the node port', () => {
  it('holds one subscription to the backend, whatever listens to it', async () => {
    const { port, host } = dshMachine()

    // The port keeps its own subscription, so a Worker that ends while nobody listens still leaves its receipt behind.
    expect(host.listeners.size).toBe(1)
    const first = port.subscribe(() => {})
    const second = port.subscribe(() => {})
    expect(host.listeners.size).toBe(1)
    first()
    second()
    // The listeners' coming and going is not the port's business: its own subscription stays.
    expect(host.listeners.size).toBe(1)
  })

  it('publishes nothing and writes nothing down after it is closed', async () => {
    const { port, host, outbox } = dshMachine()
    const events: NodeEvent[] = []
    port.subscribe(event => events.push(event))

    port.close()
    // The node is gone: the backend's own events reach nobody, and nothing is written down any more.
    host.emit({ type: 'session.status', sessionId: WORKER_SESSION, status: 'stopped' })
    expect(events).toEqual([])
    expect(outbox.pending()).toEqual([])
    expect(host.listeners.size).toBe(0)
  })
})
