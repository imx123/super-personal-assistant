/**
 * F-3: the report that survives a lost answer.
 *
 * The node's outbox is the promise that a fact the control plane never saw is not lost. This test wires the whole chain
 * together over real HTTP and a real file on disk: the DSH host's own `control_report` tool, the node's durable outbox, the
 * control plane's real report route, and the narrow exchange a node comes back through.
 *
 * What it holds to:
 *
 * - the report is written down **before** it goes on the wire, so an interruption between the request and its answer
 *   cannot lose it;
 * - a report that was applied and whose answer was lost is applied exactly once when it is replayed;
 * - a credential that ran out on its own is renewed through the node's own connection credential, and the generations the
 *   work was dispatched under are checked on the way.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Assignment, ProjectProfile, Ticket, Trigger } from '../src/core/index.ts'
import { ControlPlane } from '../src/control/control-plane.ts'
import { WORKER_PROFILE } from '../src/control/roles.ts'
import { FetchControlPlaneServer as ControlPlaneServer } from './fixtures/fetch-servers.ts'
import { createDshPortHost, type DshPortFetch } from '../src/node/dsh-port-host.ts'
import { FakeNode, type FakeNodeOptions } from '../src/node/fake-node.ts'
import { NodeOutbox } from '../src/node/outbox.ts'
import { drainNodeOutbox } from '../src/node/outbox-drain.ts'
import { issueSessionToken } from '../src/shared/session-token.ts'

const SECRET = 'outbox-replay-secret'
const API_TOKEN = 'outbox-replay-api-token'
/** The node's own connection credential: the one secret that opens the narrow exchange. */
const NODE_CREDENTIAL = 'outbox-replay-node-credential'
const START = '2026-01-01T00:00:00.000Z'
const NODE_ID = 'local'

let directory = ''
let control: ControlPlane | undefined
let server: ControlPlaneServer | undefined
let node: CredentialedNode | undefined
/** The node's own outbox, so it is closed with the rest of the test's own things. */
let nodeOutbox: NodeOutbox | undefined

/**
 * A fake node that carries the node's own connection credential.
 *
 * A deployment's node has one, and it is the credential the control plane checks before it opens the narrow exchange. The
 * fake has none of its own, so this test gives it one.
 */
class CredentialedNode extends FakeNode {
  readonly nodeCredential: string

  constructor(options: FakeNodeOptions, credential: string) {
    super(options)
    this.nodeCredential = credential
  }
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

/** One tool the host registered into the fake Agent's scoped registry. */
interface RegisteredTool {
  name: string
  execute(args: unknown, exec: { signal: AbortSignal }): Promise<unknown>
}

/** A DSH Agent stand-in with exactly the registry surface `createDshPortHost` uses. */
class FakeAgent {
  readonly tools = new Map<string, RegisteredTool>()
  readonly ctx = { tools: { register: (definition: RegisteredTool): (() => void) => {
    this.tools.set(definition.name, definition)
    return () => { this.tools.delete(definition.name) }
  } } }
}

/**
 * How the node's own transport behaves.
 *
 * `drop` lets the request reach the control plane and loses the answer on the way back: the control plane really applied
 * the report and the node never learns. `fail` loses the request itself: the control plane never saw it at all.
 */
type Transport = 'drop' | 'fail'

interface Opened {
  project: ProjectProfile
  ticket: Ticket
  assignment: Assignment
  workerSession: string
  address: { url: string }
  outbox: NodeOutbox
  host: ReturnType<typeof createDshPortHost>
  agent: FakeAgent
}

/**
 * A control plane with one Worker, a node with a durable outbox, and the DSH host that runs that Worker.
 *
 * The node's own credential is the one the control plane holds for it, so the narrow exchange really opens.
 */
async function open(transport: Transport = 'drop'): Promise<Opened> {
  directory = mkdtempSync(join(tmpdir(), 'superagent-outbox-replay-'))
  const root = join(directory, 'workspaces')
  const nodeRoot = join(directory, 'node')
  mkdirSync(nodeRoot, { recursive: true })
  node = new CredentialedNode({ nodeId: NODE_ID, root, now: () => START }, NODE_CREDENTIAL)
  control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'), nodeId: NODE_ID, node, secret: SECRET,
    workspaceRoot: root, now: () => START, confirmationTimeoutMs: 50, sessionTokenRefreshGraceSeconds: 0 })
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

  const agent = new FakeAgent()
  const sessions = {
    async ensure() { return agent },
    async prompt() {},
  }
  // The wait between two attempts is nothing here: the test drives the drain itself and does not want to sleep.
  const outbox = new NodeOutbox({ dataDir: join(directory, 'node-data'), nodeId: NODE_ID, retryDelayMs: 0,
    maxRetryDelayMs: 0 })
  nodeOutbox = outbox
  const host = createDshPortHost({ context: { agents: { get: () => undefined },
    workspaceRegistry: { async archiveSession() {} } },
  nodeRuntime: { sessions }, nodeId: NODE_ID, root: nodeRoot, controlUrl: address.url, outbox,
  nodeToken: NODE_CREDENTIAL, fetch: lossyTransport(transport) })
  const workerSession = `worker-${assignment.id}`
  return { project, ticket: control.store.tickets.get(created!.id)!, assignment, workerSession, address, outbox, host,
    agent }
}

/**
 * The node's own transport, with something lost on the way.
 *
 * The request really reaches the control plane in the `drop` case — the report is really applied — and the connection
 * breaks before the answer arrives. The node cannot tell the two apart, which is exactly the situation the outbox exists
 * for.
 */
function lossyTransport(transport: Transport): DshPortFetch {
  return async (url, init) => {
    if (transport === 'fail') throw new Error('the control plane could not be reached')
    const response = await fetch(url, init)
    if (url.endsWith('/v1/tools/worker/report')) {
      // The answer is read and then thrown away: the control plane really applied the report, and the node never learns.
      await response.text().catch(() => '')
      throw new Error('the connection dropped before the answer came back')
    }
    return response
  }
}

/** The transport the drain uses: nothing is lost on this one. */
const plainFetch: DshPortFetch = async (url, init) => fetch(url, init)

/**
 * A credential that ran out on its own.
 *
 * The token is hand-issued with a lifetime that ended long ago, so it is expired beyond the refresh grace: the node
 * cannot renew it with the credential it holds and has to come back through the narrow exchange.
 */
function expiredTokenFor(sessionId: string, tokenVersion: number): string {
  const record = control?.session(sessionId)
  if (!record) throw new Error(`The control plane has no Session ${sessionId}`)
  const now = Math.floor(Date.now() / 1000)
  return issueSessionToken({ sid: record.sessionId, pid: record.projectId,
    ...(record.assignmentId === undefined ? {} : { aid: record.assignmentId }), role: record.role, backend: 'dsh',
    nodeId: NODE_ID, tv: tokenVersion }, SECRET, 60, now - 600)
}

const EXEC = { signal: new AbortController().signal }

/**
 * The entry files of the outbox.
 *
 * The directory that holds the refused entries lives inside the outbox's own directory, so a test that reads the directory
 * has to leave it out: it is not an entry and it never goes out.
 */
function entryFiles(outbox: NodeOutbox): string[] {
  return readdirSync(outbox.path).filter(name => name.endsWith('.json'))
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
  node = undefined
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('a report that lost its answer', () => {
  it('is written down before it goes on the wire, and applied exactly once when it is replayed', async () => {
    const { project, ticket, assignment, workerSession, address, outbox, host, agent } = await open()

    // The generations the control plane dispatched the work under: they are the node's own proof of which Assignment the
    // report belongs to, and they are numbers.
    const created = node!.commands.find(command => command.type === 'worker.create')
    expect(created?.type).toBe('worker.create')
    const generations = created !== undefined && created.type === 'worker.create' ? created.generations : undefined
    expect(generations).toEqual({ assignmentEpoch: 1, sessionLifecycleEpoch: 0, toolTokenVersion: 0 })

    await host.ensureSession({ sessionId: workerSession, workspace: join(directory, 'node', project.id), title: 'Worker',
      role: 'worker', prompt: WORKER_PROFILE.prompt, profile: WORKER_PROFILE,
      sessionToken: node!.tokens.get(workerSession)!, ticketId: ticket.id, assignmentId: assignment.id,
      ...(generations === undefined ? {} : { generations }) })

    const tool = agent.tools.get('control_report')!
    const result = await tool.execute({ ticketId: ticket.id, state: 'ready', summary: '写好了' }, EXEC)

    // The report was applied by the control plane and its answer was lost: the node says so honestly.
    expect(result).toMatchObject({ delivered: false, savedLocally: true })
    // And the report is on disk: the file is the promise that it is not lost.
    expect(entryFiles(outbox)).toHaveLength(1)
    const written = control!.store.tickets.get(ticket.id)?.assignments.at(-1)?.report
    expect(written).toMatchObject({ state: 'ready', summary: '写好了' })
    const appliedAt = written?.at

    // The node's credential ran out on its own while it was away.
    const expired = expiredTokenFor(workerSession, control!.session(workerSession)?.tokenVersion ?? 0)
    const drain = await drainNodeOutbox({ outbox, baseUrl: address.url, nodeToken: NODE_CREDENTIAL,
      tokenOf: () => expired, nodeId: NODE_ID, backendId: 'dsh', fetch: plainFetch })

    // The entry went out: the expired credential was exchanged for a fresh one, and the very same call was recognised.
    expect(drain.delivered).toBe(1)
    expect(outbox.pending()).toEqual([])
    // And the report was applied exactly once: the replay changed nothing.
    const after = control!.store.tickets.get(ticket.id)?.assignments.at(-1)?.report
    expect(after?.at).toBe(appliedAt)
    expect(after).toMatchObject({ state: 'ready', summary: '写好了' })
  })

  it('is on disk before the request leaves, and goes out when the control plane is back', async () => {
    const { project, ticket, assignment, workerSession, address, outbox, host, agent } = await open('fail')

    const created = node!.commands.find(command => command.type === 'worker.create')
    const generations = created !== undefined && created.type === 'worker.create' ? created.generations : undefined
    await host.ensureSession({ sessionId: workerSession, workspace: join(directory, 'node', project.id), title: 'Worker',
      role: 'worker', prompt: WORKER_PROFILE.prompt, profile: WORKER_PROFILE,
      sessionToken: node!.tokens.get(workerSession)!, ticketId: ticket.id, assignmentId: assignment.id,
      ...(generations === undefined ? {} : { generations }) })

    const tool = agent.tools.get('control_report')!
    const result = await tool.execute({ ticketId: ticket.id, state: 'ready', summary: '写好了' }, EXEC)

    // The request never left this machine: the report is on disk and the control plane holds nothing.
    expect(result).toMatchObject({ delivered: false, savedLocally: true })
    expect(entryFiles(outbox)).toHaveLength(1)
    expect(control!.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toBeUndefined()

    // The control plane is back: the node hands the very same report over, and it is applied once.
    const drain = await drainNodeOutbox({ outbox, baseUrl: address.url, nodeToken: NODE_CREDENTIAL,
      tokenOf: () => node!.tokens.get(workerSession), nodeId: NODE_ID, backendId: 'dsh', fetch: plainFetch })
    expect(drain.delivered).toBe(1)
    expect(outbox.pending()).toEqual([])
    expect(control!.store.tickets.get(ticket.id)?.assignments.at(-1)?.report)
      .toMatchObject({ state: 'ready', summary: '写好了' })
  })
})
