/**
 * F-2: two nodes, one control plane.
 *
 * The control plane talks to a static list of nodes over the real HTTP and SSE transport. Two of them run the same
 * runtime session id and keep their own roots and their own data, so a mistake that let one node's work reach the other
 * would show up here.
 *
 * What the tests hold to:
 *
 * - a Ticket that names a device runs on that device, and a Ticket that names none runs on the primary one;
 * - the Router stays on the primary node, whatever the work does;
 * - a node that is not there is refused with the reason, and the work is never carried to another machine;
 * - the Assignment of a Ticket is pinned to its node, and a retry finds the same one — even after a restart;
 * - two Sessions of one backend never share one runtime Session, and two nodes may hold the very same runtime id;
 * - a node that runs another backend than the one it was configured with is refused, and so is a command that names
 *   another backend;
 * - the files a Worker produced travel back as names and hashes, never as paths.
 *
 * The models are not real: the nodes are the in-memory fake backends of F-1, and a report is made the way the node's own
 * tool would make it, through the real tool API of the control plane.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startControlPlane, type StartedControlPlane } from '../src/control/start.ts'
import { FakeBackendAdapter } from '../src/node/adapters/fake-backend-adapter.ts'
import { DshNodePort } from '../src/node/dsh-port.ts'
import { describeArtifact } from '../src/node/workspace-resolver.ts'
import { NODE_PROTOCOL_VERSION, type BackendCapabilities, type BackendKind } from '../src/shared/protocol.ts'
import { startFetchNodeServer } from './fixtures/fetch-servers.ts'

const API_TOKEN = 'multi-node-control-token'
const NODE_A_TOKEN = 'node-a-connection-token'
const NODE_B_TOKEN = 'node-b-connection-token'
/** The runtime session id the first Worker of every node reports: it is only unique inside the backend that gave it out. */
const RUNTIME_ID = 'shared-runtime-id'
const NOW = '2026-01-01T00:00:00.000Z'

/** A backend that can do everything. */
const FULL: BackendCapabilities = { turnInterrupt: true, twoStageReceipt: true, sessionResume: true, gitReviewDiff: true }
/** A backend that cannot end a turn: the console offers no interrupt on the Sessions it runs. */
const LIMITED: BackendCapabilities = { turnInterrupt: false, twoStageReceipt: true, sessionResume: true, gitReviewDiff: false }

let directory = ''
let started: StartedControlPlane | undefined
let serverA: Awaited<ReturnType<typeof startFetchNodeServer>> | undefined
let serverB: Awaited<ReturnType<typeof startFetchNodeServer>> | undefined

/** One node of the deployment: its own root, its own data and its own fake backend. */
interface Deployment {
  nodeId: string
  displayName: string
  url: string
  token: string
  root: string
  /** The backend the node really runs. */
  backendId: string
  /** The backend the control plane is configured with; the one the node runs when it is not named. */
  configuredBackendId: string
  adapter: FakeBackendAdapter
  port: DshNodePort
}

/**
 * A fake backend of one node.
 *
 * The first Worker of every node gets the very same runtime session id, so the node has to keep the two apart by the
 * whole tuple; the Router and every later Worker of a backend get an id of their own, because two Sessions of one
 * backend may never share one runtime Session.
 */
function backendOf(nodeId: string, backendId: string, capabilities: BackendCapabilities): FakeBackendAdapter {
  return new FakeBackendAdapter({ nodeId, backendId, kind: backendId as BackendKind, backendSessionId: RUNTIME_ID,
    capabilities, now: () => NOW })
}

/** Start one node of the deployment behind its own HTTP facade. */
async function startNode(options: {
  nodeId: string
  displayName: string
  token: string
  backendId: string
  capabilities?: BackendCapabilities
  /** The backend the control plane is configured with, when it is not the one the node runs. */
  configuredBackendId?: string
}): Promise<Deployment> {
  const root = join(directory, options.nodeId)
  mkdirSync(root, { recursive: true })
  const adapter = backendOf(options.nodeId, options.backendId, options.capabilities ?? FULL)
  const port = new DshNodePort({ nodeId: options.nodeId, root, adapter })
  const server = await startFetchNodeServer({ node: port, token: options.token, host: '127.0.0.1' })
  if (options.nodeId === 'node-a') serverA = server
  else serverB = server
  return {
    nodeId: options.nodeId,
    displayName: options.displayName,
    url: server.url,
    token: options.token,
    root,
    backendId: options.backendId,
    configuredBackendId: options.configuredBackendId ?? options.backendId,
    adapter,
    port,
  }
}

/**
 * The control plane, with its static node list.
 *
 * The workspace of the primary node lives under that node's own root: the control plane names an absolute path there,
 * and a node may only work inside its own root. The second node gets a logical key instead and resolves it itself.
 */
async function open(nodes: readonly Deployment[]): Promise<StartedControlPlane> {
  const primary = nodes.find(node => node.nodeId === 'node-a') ?? nodes[0]!
  const env = {
    SUPERAGENT_CONTROL_TOKEN: API_TOKEN,
    SUPERAGENT_CONTROL_DB: join(directory, 'control.sqlite'),
    SUPERAGENT_CONSOLE_DB: join(directory, 'console.sqlite'),
    SUPERAGENT_WORKSPACE_ROOT: join(primary.root, 'workspaces'),
    SUPERAGENT_NODE_ROOT: join(directory, 'control-root'),
    SUPERAGENT_CONTROL_PORT: '0',
    SUPERAGENT_NODES: JSON.stringify(nodes.map(node => ({
      nodeId: node.nodeId, displayName: node.displayName, url: node.url, token: node.token,
      backendId: node.configuredBackendId, isPrimary: node.nodeId === primary.nodeId,
    }))),
  }
  started = await startControlPlane({ env, heartbeatMs: 0 })
  return started
}

/** Restart the control plane on the same file: what it wrote about the nodes is durable. */
async function restart(nodes: readonly Deployment[]): Promise<StartedControlPlane> {
  await started?.close().catch(() => {})
  started = undefined
  return open(nodes)
}

function post(path: string, body: unknown = {}): Promise<Response> {
  return fetch(`${started!.address.url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${API_TOKEN}`,
    'content-type': 'application/json' }, body: JSON.stringify(body) })
}

function get(path: string): Promise<Response> {
  return fetch(`${started!.address.url}${path}`, { headers: { authorization: `Bearer ${API_TOKEN}` } })
}

/** The message a person sends the Router, and what became of it. */
interface Receipt {
  requestId: string
  outcome: string
  stage: string
  reason: string
  detail: string
  targetNodeId?: string
  ticketId?: string
  sessionId?: string
  error?: string
}

async function send(text: string): Promise<Receipt> {
  const response = await post('/v1/console/router/message', { text })
  expect(response.status).toBe(200)
  const body = await response.json() as { routing?: Receipt }
  return body.routing!
}

/** One Ticket as the console reads it. */
interface TicketView {
  id: string
  title: string
  status: string
  assignment?: {
    id: string
    state: string
    nodeId?: string
    backendId?: string
    report?: { state: string; summary: string; artifacts?: { nodeId: string; relativePath: string; sizeBytes: number
      sha256: string; updatedAt: string }[] }
  }
}

/** The standalone Tickets, as the console reads them. */
async function tickets(): Promise<TicketView[]> {
  const response = await get('/v1/console/projects')
  expect(response.status).toBe(200)
  const body = await response.json() as { standaloneTickets?: TicketView[] }
  return body.standaloneTickets ?? []
}

/** The Ticket of a routing, as the console reads it. */
async function ticketOf(ticketId: string): Promise<TicketView> {
  const view = (await tickets()).find(ticket => ticket.id === ticketId)
  expect(view).toBeDefined()
  return view!
}

/** The Session id of a Ticket's Worker. */
function workerSessionOf(view: TicketView): string {
  return `worker-${view.assignment!.id}`
}

/** One Session as the console reads it. */
interface SessionView {
  sessionId: string
  role: string
  nodeId: string
  interruptible?: boolean
}

/** The Sessions, as the console reads them. */
async function sessions(): Promise<SessionView[]> {
  const response = await get('/v1/sessions')
  expect(response.status).toBe(200)
  const body = await response.json() as { sessions?: SessionView[] }
  return body.sessions ?? []
}

/** The live state of the nodes, as the control plane holds it. */
async function nodeStates(): Promise<Record<string, { online?: boolean; backendId?: string }>> {
  const response = await get('/v1/state')
  expect(response.status).toBe(200)
  const body = await response.json() as { nodes?: Record<string, { online?: boolean; backendId?: string }> }
  return body.nodes ?? {}
}

/** The report a node's own tool makes, through the real tool API of the control plane. */
async function report(ticketId: string, token: string, artifacts: unknown[]): Promise<Response> {
  return fetch(`${started!.address.url}/v1/tools/worker/report`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ticketId, report: { state: 'progress', summary: 'done' }, artifacts }) })
}

/**
 * The frames of the control plane's own event stream, until one of them matches.
 *
 * The stream replays what the kernel recorded before it follows the live one, so the frames a test looks for are usually
 * there before the first read returns.
 */
async function eventFramesUntil(match: (frame: Record<string, unknown>) => boolean,
  timeoutMs = 10_000): Promise<Record<string, unknown>[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const response = await fetch(`${started!.address.url}/v1/events/stream`, { headers: { authorization: `Bearer ${API_TOKEN}`,
    accept: 'text/event-stream' }, signal: controller.signal })
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const frames: Record<string, unknown>[] = []
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = frame.split('\n').filter(line => line.startsWith('data:'))
          .map(line => line.slice('data:'.length).replace(/^ /, '')).join('\n')
        if (data !== '') frames.push(JSON.parse(data) as Record<string, unknown>)
        boundary = buffer.indexOf('\n\n')
      }
      if (frames.some(match)) break
    }
  } catch {
    // The stream is closed by the test itself; a frame that never came is a failure the assertion reports.
  } finally {
    clearTimeout(timer)
    controller.abort()
    await reader.cancel().catch(() => {})
  }
  return frames
}

afterEach(async () => {
  await started?.close().catch(() => {})
  started = undefined
  await serverA?.close().catch(() => {})
  await serverB?.close().catch(() => {})
  serverA = undefined
  serverB = undefined
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('a control plane with two nodes', () => {
  it('runs one Ticket on the primary node and one on the node the person named', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    // The two Tickets are dispatched at the same moment: neither may wait for the other.
    const [onA, onB] = await Promise.all([
      send('创建一个独立工单，写入 A 的结果'),
      send('创建一个独立工单 @node:node-b 写入 B 的结果'),
    ])
    expect(onA.ticketId).toBeTruthy()
    expect(onB.ticketId).toBeTruthy()
    expect(onB.targetNodeId).toBe('node-b')

    await vi.waitFor(() => {
      expect(a.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true)
      expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true)
    })

    // The Assignment of each Ticket is pinned to its node, and the console says so.
    expect((await ticketOf(onA.ticketId!)).assignment?.nodeId).toBe('node-a')
    expect((await ticketOf(onB.ticketId!)).assignment?.nodeId).toBe('node-b')
    // The backend of each Assignment is the one its own node runs.
    expect((await ticketOf(onA.ticketId!)).assignment?.backendId).toBe('dsh')
    expect((await ticketOf(onB.ticketId!)).assignment?.backendId).toBe('claude')

    // The Router stays on the primary node, whatever the work does.
    await vi.waitFor(() => expect(a.port.sessions.keyOf('router')).toBeDefined())
    expect(b.port.sessions.keyOf('router')).toBeUndefined()
  })

  it('gives the second node its own workspace, and keeps the two apart', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    const onB = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    await vi.waitFor(() => expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true))
    const viewB = await ticketOf(onB.ticketId!)
    const sessionB = b.adapter.sessions.get(workerSessionOf(viewB))
    // The Ticket of the second node lives under that node's own root, in the scope the control plane named.
    expect(sessionB?.workspace).toBe(join(b.root, 'standalone', onB.ticketId!))

    const onA = await send('创建一个独立工单，写入 A 的结果')
    await vi.waitFor(() => expect(a.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true))
    const viewA = await ticketOf(onA.ticketId!)
    const sessionA = a.adapter.sessions.get(workerSessionOf(viewA))
    // The primary's Ticket lives under the control plane's own workspace root.
    expect(sessionA?.workspace).toBe(join(a.root, 'workspaces', onA.ticketId!))
  })

  it('keeps the two runtime Sessions apart although they share their runtime id', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    const onA = await send('创建一个独立工单，写入 A 的结果')
    const onB = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    await vi.waitFor(() => {
      expect(a.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true)
      expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true)
    })
    const viewA = await ticketOf(onA.ticketId!)
    const viewB = await ticketOf(onB.ticketId!)
    const workerA = workerSessionOf(viewA)
    const workerB = workerSessionOf(viewB)

    // The runtime id is the same on both sides, and the node keeps its own Sessions under the whole tuple.
    await vi.waitFor(() => {
      expect(a.port.sessions.keyOf(workerA)).toEqual({ nodeId: 'node-a', backendId: 'dsh',
        backendSessionId: RUNTIME_ID })
      expect(b.port.sessions.keyOf(workerB)).toEqual({ nodeId: 'node-b', backendId: 'claude',
        backendSessionId: RUNTIME_ID })
    })
    // Neither node knows the other's Ticket.
    expect(a.adapter.sessions.has(workerB)).toBe(false)
    expect(b.adapter.sessions.has(workerA)).toBe(false)
  })

  it('never lets two Sessions of one backend share one runtime Session', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    await open([a])

    const onA = await send('创建一个独立工单，写入 A 的结果')
    await vi.waitFor(() => expect(a.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true))
    const viewA = await ticketOf(onA.ticketId!)
    const worker = workerSessionOf(viewA)

    // The Router and the Worker of one backend are two Sessions, so they are two runtime Sessions.
    const routerId = a.adapter.runtimeIds.get('router')
    const workerId = a.adapter.runtimeIds.get(worker)
    expect(routerId).toBeDefined()
    expect(workerId).toBeDefined()
    expect(routerId).not.toBe(workerId)

    // A second Worker of the same backend gets an id of its own as well.
    const before = a.adapter.calls.filter(call => call.startsWith('ensure:')).length
    const second = await send('创建一个独立工单，写入 A 的第二份结果')
    await vi.waitFor(() => expect(a.adapter.calls.filter(call => call.startsWith('ensure:')).length).toBeGreaterThan(before))
    const viewSecond = await ticketOf(second.ticketId!)
    const otherId = a.adapter.runtimeIds.get(workerSessionOf(viewSecond))
    expect(otherId).toBeDefined()
    expect(otherId).not.toBe(workerId)
    expect(otherId).not.toBe(routerId)

    // And the node refuses to bind one runtime Session to a second control Session.
    expect(() => a.port.sessions.bind({ nodeId: 'node-a', backendId: 'dsh', backendSessionId: workerId! },
      'worker-somebody-else')).toThrow()
  })

  it('refuses a node that is not there, and does not fall back to the primary one', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    // The second node is named but not there: its address is a real one that nobody answers on any more.
    const missing = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await serverB!.close()
    serverB = undefined
    await open([a, missing])

    const refused = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    expect(refused.outcome).toBe('refused')
    expect(refused.reason).toBe('node_offline')
    // Nothing was created, and nothing was carried to the primary node.
    expect(refused.ticketId).toBeUndefined()
    expect(a.adapter.calls.filter(call => call.startsWith('ensure:'))).toEqual([])
    expect(await tickets()).toHaveLength(0)
  })

  it('refuses a node that is not configured at all', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    await open([a])

    const refused = await send('创建一个独立工单 @node:node-z 写入 Z 的结果')
    expect(refused.outcome).toBe('refused')
    expect(refused.reason).toBe('unknown_node')
    expect(await tickets()).toHaveLength(0)
  })

  it('refuses a message that names two nodes, and one that names a malformed node', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    const ambiguous = await send('创建一个独立工单 @node:node-a @node:node-b 写入结果')
    expect(ambiguous.outcome).toBe('refused')
    expect(ambiguous.reason).toBe('ambiguous_node')

    // A tag that names a path is malformed, not a node that happens to be unknown.
    for (const malformed of ['@node:../etc', '@node:..', '@node:node-b/etc', '@node:node-b\\etc']) {
      const refused = await send(`创建一个独立工单 ${malformed} 写入结果`)
      expect(refused.outcome).toBe('refused')
      expect(refused.reason).toBe('invalid_node')
    }
    expect(await tickets()).toHaveLength(0)
  })

  it('keeps the Assignment on its node when the Ticket is continued', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    const onB = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    await vi.waitFor(() => expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true))
    const before = b.adapter.calls.filter(call => call.startsWith('ensure:')).length

    // The person continues the Ticket: the work stays on the node that holds its files.
    await send(`继续工单 ${onB.ticketId}`)
    await vi.waitFor(() => expect(b.adapter.calls.some(call => call.startsWith('prompt:'))).toBe(true))
    expect(b.adapter.calls.filter(call => call.startsWith('ensure:')).length).toBe(before)
    expect((await ticketOf(onB.ticketId!)).assignment?.nodeId).toBe('node-b')
  })

  it('keeps the Ticket on its node after the control plane was restarted', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    const onB = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    await vi.waitFor(() => expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true))

    // The control plane goes away and comes back on the same file: the pin it wrote is durable.
    await restart([a, b])
    expect((await ticketOf(onB.ticketId!)).assignment?.nodeId).toBe('node-b')

    // And the work of that Ticket still goes to the node that holds its files.
    await send(`继续工单 ${onB.ticketId}`)
    await vi.waitFor(() => expect(b.adapter.calls.some(call => call.startsWith('prompt:'))).toBe(true))
    expect((await ticketOf(onB.ticketId!)).assignment?.nodeId).toBe('node-b')
  })

  it('refuses a node that runs another backend than the one it was configured with', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    // The second node runs the DSH backend while the deployment configured the Claude one.
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'dsh',
      configuredBackendId: 'claude' })
    await open([a, b])

    // The node says which backend it runs, and the control plane compares it with the one it configured.
    await vi.waitFor(async () => {
      expect((await nodeStates())['node-b']?.online).toBe(false)
    })

    const refused = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    expect(refused.outcome).toBe('refused')
    expect(refused.reason).toBe('node_offline')
    expect(await tickets()).toHaveLength(0)
  })

  it('refuses a command that names another backend', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    // The command is addressed to the Claude node and names the DSH backend: the node refuses it.
    const response = await fetch(`${b.url}/commands`, { method: 'POST',
      headers: { authorization: `Bearer ${NODE_B_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ protocolVersion: NODE_PROTOCOL_VERSION, nodeId: 'node-b',
        idempotencyKey: 'wrong-backend-1', at: NOW, type: 'worker.create', sessionId: 'worker-wrong',
        projectId: 'standalone', assignmentId: 'wrong', ticketId: 'wrong', workspace: join(b.root, 'workspaces'),
        profile: { name: 'worker', prompt: '', tools: [], deny: [], permission: 'read-only' },
        sessionToken: 'token', prompt: 'hello', backendId: 'dsh' }) })
    expect(response.status).toBe(422)
  })

  it('offers no interrupt on a node whose backend cannot end a turn', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    // The second node runs a backend that cannot end one running turn.
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude',
      capabilities: LIMITED })
    await open([a, b])

    const onA = await send('创建一个独立工单，写入 A 的结果')
    const onB = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    await vi.waitFor(() => {
      expect(a.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true)
      expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true)
    })
    const workerA = `worker-${(await ticketOf(onA.ticketId!)).assignment!.id}`
    const workerB = `worker-${(await ticketOf(onB.ticketId!)).assignment!.id}`

    await vi.waitFor(async () => {
      const view = await sessions()
      expect(view.find(session => session.sessionId === workerA)?.interruptible).toBe(true)
      expect(view.find(session => session.sessionId === workerB)?.interruptible).toBe(false)
    })
  })

  it('carries the files a Worker produced back as names and hashes', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    const onB = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    const onA = await send('创建一个独立工单，写入 A 的结果')
    await vi.waitFor(() => {
      expect(a.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true)
      expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true)
    })
    const viewB = await ticketOf(onB.ticketId!)
    const viewA = await ticketOf(onA.ticketId!)

    // The Worker wrote a file in its own workspace, and the node describes it.
    const workspace = b.adapter.sessions.get(workerSessionOf(viewB))!.workspace
    mkdirSync(join(workspace, 'out'), { recursive: true })
    writeFileSync(join(workspace, 'out', 'result.txt'), 'hello from B')
    // The hash and the size are the node's own facts: the test computes them the way the node does and never guesses them.
    const described = describeArtifact('node-b', workspace, `standalone/${onB.ticketId}`, 'out/result.txt')
    expect(described).toBeDefined()
    expect(described!.sha256).toMatch(/^[0-9a-f]{64}$/)

    const reported = await report(onB.ticketId!, b.adapter.tokens.get(workerSessionOf(viewB))!, [described])
    expect(reported.status).toBe(200)

    const after = await ticketOf(onB.ticketId!)
    // The reference is a name inside the workspace and the facts about the file — never a path and never a URL.
    expect(after.assignment?.report?.artifacts).toEqual([{ nodeId: 'node-b', relativePath: 'out/result.txt',
      sizeBytes: described!.sizeBytes, sha256: described!.sha256, updatedAt: described!.updatedAt }])

    // The primary node's own Worker reports its file the same way: the two nodes keep their own hashes.
    const workspaceA = a.adapter.sessions.get(workerSessionOf(viewA))!.workspace
    mkdirSync(join(workspaceA, 'out'), { recursive: true })
    writeFileSync(join(workspaceA, 'out', 'result.txt'), 'hello from A')
    const describedA = describeArtifact('node-a', workspaceA, '', 'out/result.txt')
    expect(describedA).toBeDefined()
    expect(describedA!.sha256).not.toBe(described!.sha256)

    const reportedA = await report(onA.ticketId!, a.adapter.tokens.get(workerSessionOf(viewA))!, [describedA])
    expect(reportedA.status).toBe(200)
    expect((await ticketOf(onA.ticketId!)).assignment?.report?.artifacts).toEqual([{ nodeId: 'node-a',
      relativePath: 'out/result.txt', sizeBytes: describedA!.sizeBytes, sha256: describedA!.sha256,
      updatedAt: describedA!.updatedAt }])
  })

  it('drops a file that does not belong to the Assignment', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    const onB = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    await vi.waitFor(() => expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true))
    const view = await ticketOf(onB.ticketId!)
    const token = b.adapter.tokens.get(workerSessionOf(view))!

    // A file of another machine, a name that climbs out of the workspace and an absolute path: none of them is a fact
    // about this work.
    const reported = await report(onB.ticketId!, token, [
      { nodeId: 'node-a', logicalWorkspaceKey: `standalone/${onB.ticketId}`, relativePath: 'out/result.txt',
        sizeBytes: 13, sha256: 'a'.repeat(64), updatedAt: NOW },
      { nodeId: 'node-b', logicalWorkspaceKey: `standalone/${onB.ticketId}`, relativePath: '../escape.txt',
        sizeBytes: 13, sha256: 'c'.repeat(64), updatedAt: NOW },
      { nodeId: 'node-b', logicalWorkspaceKey: `standalone/${onB.ticketId}`, relativePath: join(b.root, 'out', 'x.txt'),
        sizeBytes: 13, sha256: 'd'.repeat(64), updatedAt: NOW },
    ])
    expect(reported.status).toBe(200)
    expect((await ticketOf(onB.ticketId!)).assignment?.report?.artifacts).toBeUndefined()
  })

  it('carries the events of both nodes on its own stream, each with its own node and Session', async () => {
    directory = mkdtempSync(join(tmpdir(), 'superagent-multi-node-'))
    const a = await startNode({ nodeId: 'node-a', displayName: '机器 A', token: NODE_A_TOKEN, backendId: 'dsh' })
    const b = await startNode({ nodeId: 'node-b', displayName: '机器 B', token: NODE_B_TOKEN, backendId: 'claude' })
    await open([a, b])

    const onB = await send('创建一个独立工单 @node:node-b 写入 B 的结果')
    await vi.waitFor(() => expect(b.adapter.calls.some(call => call.startsWith('ensure:'))).toBe(true))
    const view = await ticketOf(onB.ticketId!)
    const worker = workerSessionOf(view)

    // The stream replays what the kernel recorded, and every frame names the node and the Session it is about.
    const frames = await eventFramesUntil(frame => frame.sessionId === worker)
    const aboutWorker = frames.filter(frame => frame.sessionId === worker)
    expect(aboutWorker.length).toBeGreaterThan(0)
    expect(aboutWorker.every(frame => frame.nodeId === 'node-b')).toBe(true)
  })
})
