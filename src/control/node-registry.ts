/**
 * The static list of the execution nodes this control plane talks to.
 *
 * One control plane may drive more than one machine. The list is static: a deployment names the nodes it has, and the
 * registry holds one transport, one liveness fact and one upstream cursor per node. Nothing here discovers a node — a node
 * that is not named is not there, and a node that is named but asleep is *offline* rather than absent.
 *
 * **The primary node is the one the Router lives on.** It is the only node whose failure stops the control plane, and it
 * is where an independent Ticket goes when the person named no device. Every other node is a secondary: it may be asleep,
 * and the control plane starts and keeps running without it.
 *
 * The registry never falls back. A work that is bound to a node that is not there is refused with the reason it cannot be
 * reached; it is never carried to another node, because the files of a Ticket live on the node that produced them.
 *
 * Each node carries its **own connection token**. The control plane never holds one credential for all nodes, so a node
 * that is compromised does not open the others.
 */
import { randomUUID } from 'node:crypto'
import { ANDROID_BACKEND_ID, NODE_PROTOCOL_VERSION, isBackendKind, type BackendKind, type MultiNodeNodeRegistration,
  type NodeEvent, type NodePort, type NodeStatus } from '../shared/protocol.ts'
import { AndroidOutboundPort } from './android-outbound-port.ts'
import { HttpNodePort } from './http-node.ts'
import { nodeOfCredential } from './node-credential.ts'
import { deriveDeviceAuthKey } from './permission-sync.ts'
import type { NodeDispatch, NodeRegistrationResult } from './node-dispatch.ts'
import type { NodeLiveSnapshot } from './node-resolver.ts'

/** The longest node id and display name a configuration may carry. */
const MAX_NODE_ID = 64
const MAX_DISPLAY_NAME = 120

type DesktopBackendKind = Exclude<BackendKind, 'android'>

/**
 * One configured node.
 *
 * The token names the node. The backend id names the adapter inside it, and kind is the protocol's category.
 */
interface NodeConfigBase {
  /** The node's own id; it names the node in every event and every binding. */
  readonly nodeId: string
  /** The name a person reads; it defaults to the node id. */
  readonly displayName: string
  /** This node's own connection token. It is never the control plane's operator token. */
  readonly token: string
  /** The backend inside this node that runs the Sessions. */
  readonly backendId: string
  /** Whether this node is the primary one: the node the Router lives on. */
  readonly isPrimary: boolean
}

export type StaticNodeConfig = NodeConfigBase & (
  | { readonly kind?: DesktopBackendKind; readonly url: string }
  | { readonly kind: 'android'; readonly backendId: typeof ANDROID_BACKEND_ID; readonly isPrimary: false;
      readonly url?: never }
)

/** The environment variable that carries the static node list. */
export const NODE_LIST_ENV = 'SUPERAGENT_NODES'

/** A node id is a short, safe name: letters, digits, dot, dash and underscore. */
const NODE_ID = /^[A-Za-z0-9._-]{1,64}$/

function fail(message: string): never {
  throw new Error(`${NODE_LIST_ENV} is invalid: ${message}`)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function desktopKind(value: unknown): DesktopBackendKind | undefined {
  return isBackendKind(value) && value !== 'android' ? value : undefined
}

/** Android's enrollment must stay distinct from every other node, including legacy desktops. */
function androidIdentityError(nodes: readonly StaticNodeConfig[]): string | undefined {
  const credentials = new Map<string, StaticNodeConfig>()
  const owners = new Map<string, StaticNodeConfig>()
  for (const node of nodes) {
    if (node.kind === 'android') {
      if (node.backendId !== ANDROID_BACKEND_ID || node.isPrimary || node.url !== undefined
        || !NODE_ID.test(node.nodeId) || node.token === '' || node.token !== text(node.token)) {
        return `the Android node ${node.nodeId} needs an explicit secondary, outbound identity and its own credential`
      }
    } else if (node.backendId === ANDROID_BACKEND_ID || node.backendId === 'android') {
      return `the node ${node.nodeId} must declare kind android for an Android backend`
    }
    const sameCredential = credentials.get(node.token)
    if (sameCredential !== undefined && (node.kind === 'android' || sameCredential.kind === 'android')) {
      return `the Android connection credential must not be shared by nodes ${sameCredential.nodeId} and ${node.nodeId}`
    }
    const sameId = owners.get(node.nodeId)
    if (sameId !== undefined && (node.kind === 'android' || sameId.kind === 'android')) {
      return `the Android node id ${node.nodeId} is used twice`
    }
    credentials.set(node.token, node)
    owners.set(node.nodeId, node)
  }
}

/**
 * Read the static node list out of its configured value.
 *
 * The value is a JSON array of objects, one per node:
 *
 * ```json
 * [{ "nodeId": "node-a", "displayName": "机器 A", "url": "http://100.64.0.2:4310",
 *    "token": "…", "backendId": "dsh", "isPrimary": true }]
 * ```
 *
 * The rules are the ones a deployment may not get wrong: exactly one node is the primary, every node id is unique, every
 * node has its own token, and every node names a backend this control plane knows. A list that breaks one of them is
 * refused here, at startup, and never half-applied.
 */
export function parseNodeList(raw: string): StaticNodeConfig[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    fail('the value is not JSON')
  }
  if (!Array.isArray(parsed)) fail('the value is not a list of nodes')
  if (parsed.length === 0) fail('the list is empty')
  const seen = new Set<string>()
  const nodes: StaticNodeConfig[] = []
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) fail('one entry is not an object')
    const value = entry as Record<string, unknown>
    const nodeId = text(value.nodeId)
    if (!NODE_ID.test(nodeId)) fail(`the node id ${JSON.stringify(nodeId)} is not a usable name`)
    if (seen.has(nodeId)) fail(`the node id ${nodeId} is used twice`)
    seen.add(nodeId)
    const kind = text(value.kind)
    const token = text(value.token)
    if (token === '') fail(`the node ${nodeId} has no connection token of its own`)
    const displayName = text(value.displayName) || nodeId
    if (displayName.length > MAX_DISPLAY_NAME) fail(`the display name of the node ${nodeId} is too long`)
    const backendId = text(value.backendId)
    const isPrimary = value.isPrimary === true
    if (kind === 'android') {
      if (backendId !== ANDROID_BACKEND_ID || isPrimary || value.url !== undefined) {
        fail(`the Android node ${nodeId} must be secondary and specify backendId ${ANDROID_BACKEND_ID} without a url`)
      }
      nodes.push({ nodeId, displayName, token, kind, backendId, isPrimary })
      continue
    }
    const explicitKind = desktopKind(kind)
    if (value.kind !== undefined && explicitKind === undefined) fail(`the node ${nodeId} names the unknown kind ${kind}`)
    const legacyBackendId = backendId || explicitKind || 'dsh'
    if (desktopKind(legacyBackendId) === undefined) fail(`the node ${nodeId} names the unknown backend ${legacyBackendId}`)
    if (explicitKind !== undefined && explicitKind !== legacyBackendId) {
      fail(`the node ${nodeId} has incompatible kind ${explicitKind} and backendId ${legacyBackendId}`)
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(text(value.url))
    } catch {
      fail(`the node ${nodeId} has no usable url`)
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      fail(`the node ${nodeId} must be reached over http or https`)
    }
    nodes.push({
      nodeId,
      displayName,
      url: parsedUrl.origin,
      token,
      backendId: legacyBackendId,
      isPrimary,
      ...(explicitKind === undefined ? {} : { kind: explicitKind }),
    })
  }
  const identityError = androidIdentityError(nodes)
  if (identityError !== undefined) fail(identityError)
  const primaries = nodes.filter(node => node.isPrimary)
  if (primaries.length === 0) fail('no node is marked as the primary one')
  if (primaries.length > 1) {
    fail(`the nodes ${primaries.map(node => node.nodeId).join(', ')} are all marked as the primary one`)
  }
  return nodes
}

/**
 * The nodes a deployment configured.
 *
 * The static list is the whole truth when it is given. The older single-node configuration stays exactly as it was: a
 * `SUPERAGENT_NODE_URL` with its own token becomes the one primary node, and a deployment that names neither has no node
 * at all — the in-process fake node of a test.
 *
 * Naming both is a conflict and not a merge: two truths about which node the Router lives on cannot both be right, so
 * the deployment is refused instead of one of them silently winning.
 */
export function configuredNodes(env: Record<string, string | undefined>): {
  nodes: StaticNodeConfig[]
  legacy: boolean
} {
  const list = env[NODE_LIST_ENV]
  const legacyUrl = text(env.SUPERAGENT_NODE_URL)
  if (list !== undefined && list.trim() !== '') {
    if (legacyUrl !== '') {
      throw new Error(`${NODE_LIST_ENV} and SUPERAGENT_NODE_URL cannot both be set: a deployment names its nodes once`)
    }
    return { nodes: parseNodeList(list), legacy: false }
  }
  if (legacyUrl === '') return { nodes: [], legacy: true }
  const nodeId = text(env.SUPERAGENT_NODE_ID) || 'local'
  const token = text(env.SUPERAGENT_NODE_TOKEN)
  if (token === '') throw new Error('SUPERAGENT_NODE_TOKEN is required when SUPERAGENT_NODE_URL is set')
  let url: URL
  try {
    url = new URL(legacyUrl)
  } catch {
    throw new Error('SUPERAGENT_NODE_URL is invalid')
  }
  return {
    nodes: [{ nodeId, displayName: nodeId, url: url.origin, token, backendId: 'dsh', isPrimary: true }],
    legacy: true,
  }
}

/**
 * The upstream cursor of one node.
 *
 * The cursor is per node **and** per boot: a node that restarts counts its events from 1 again, so the number that
 * repeats after a restart is a new number and not a replay. Two nodes may therefore carry the same sequence number at the
 * same time without either of them being out of order.
 */
export interface NodeCursor {
  /** The boot the numbers belong to; it changes when the node restarts. */
  readonly bootId: string
  /** The last sequence number this control plane saw from that boot. */
  readonly lastSeq: number
}

/** What one node of the registry knows about itself. */
export interface NodeEntry {
  /** The node as the deployment configured it. */
  config: StaticNodeConfig
  /** The transport that talks to it. */
  readonly port: NodePort
  /** The node's last known status; absent while it has never answered. */
  status?: NodeStatus
  /** Why the node was last unreachable, in the registry's own words. */
  lastError: string
  /** The upstream cursor of that node. */
  cursor: NodeCursor
  /**
   * The registration this control plane last sent to that node.
   *
   * It is kept so a later registration repeats the same one: the version and the capabilities the node is told about are
   * the control plane's own facts, and a registration the registry makes on its own must not report less than the one the
   * kernel made.
   */
  registration?: MultiNodeNodeRegistration
}

export interface NodeRegistryOptions {
  /** The nodes of the deployment, in the order they were configured. */
  readonly nodes: readonly StaticNodeConfig[]
  /** The version this control plane reports; the default is the package's own. */
  readonly version?: string
  /** How long a secondary node waits before it is tried again, in milliseconds. */
  readonly retryMs?: number
  /** Builds the transport of one node; a test hands its own in. */
  readonly createPort?: (node: StaticNodeConfig) => NodePort
  /** Told when a node's own stream was reopened, so the owner may refresh the facts it missed. */
  readonly onReconnect?: (nodeId: string) => void
  /** Told when a node's own stream went down, so the owner may record the node as offline. */
  readonly onDisconnect?: (nodeId: string) => void
  /** The clock of the registry's own facts. */
  readonly now?: () => string
}

/** The default wait before a secondary node is tried again. */
export const DEFAULT_SECONDARY_RETRY_MS = 5_000

/**
 * The nodes of one control plane, with their transports, their liveness and their cursors.
 *
 * The registry owns the *upstream* side: it holds one transport per node, keeps each node's own cursor and knows which
 * node may be reached. The *downstream* side — the console's own global sequence — belongs to the control plane and is
 * untouched by it: the registry only tags what it forwards.
 */
export class NodeRegistry implements NodeDispatch {
  /** The nodes, by their own id. */
  private readonly entries = new Map<string, NodeEntry>()
  /** Only local operator-approved phone enrollments may be removed dynamically. */
  private readonly enrolled = new Set<string>()
  /** The listeners of the merged event stream. */
  private readonly listeners = new Set<(event: NodeEvent, nodeId: string) => void>()
  /** The unsubscribe of every node's own stream. */
  private readonly unsubscribes = new Map<string, () => void>()
  /** The timer that tries the offline secondary nodes again. */
  private retryTimer?: ReturnType<typeof setTimeout>
  private closed = false

  constructor(private readonly options: NodeRegistryOptions) {
    if (options.nodes.length === 0) throw new Error('A node registry needs at least one node')
    const identityError = androidIdentityError(options.nodes)
    if (identityError !== undefined) throw new Error(identityError)
    const primaries = options.nodes.filter(node => node.isPrimary)
    if (primaries.length !== 1) throw new Error('A node registry needs exactly one primary node')
    for (const config of options.nodes) {
      const port = options.createPort
        ? options.createPort(config)
        : this.defaultPort(config)
      this.entries.set(config.nodeId, {
        config,
        port,
        lastError: '',
        cursor: { bootId: '', lastSeq: 0 },
      })
    }
  }

  private defaultPort(config: StaticNodeConfig): NodePort {
    if (config.kind === 'android') {
      // An Android node is not reached: it dials in. The transport is therefore the one that holds the stream the phone
      // opens, and it is told the registration up front so that every stream starts by saying who this control plane is.
      const port = new AndroidOutboundPort({ nodeId: config.nodeId, backendId: config.backendId })
      port.setRegistration({
        protocolVersion: NODE_PROTOCOL_VERSION,
        nodeId: config.nodeId,
        backend: 'android',
        version: this.options.version ?? '0',
      })
      return port
    }
    return new HttpNodePort({ url: config.url, token: config.token, nodeId: config.nodeId })
  }

  /**
   * The outbound transport of one Android node, when this registry holds one.
   *
   * The answer is nothing at all for every other node: a desktop node is reached, not dialled in, and it has no stream of
   * its own to open.
   */
  androidPort(nodeId: string): AndroidOutboundPort | undefined {
    const port = this.entries.get(nodeId)?.port
    return port instanceof AndroidOutboundPort ? port : undefined
  }

  /** Install a previously sealed or newly approved phone; never replace a deployment-configured node. */
  addEnrolledAndroid(nodeId: string, displayName: string, token: string): void {
    if (this.closed || !/^phone-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nodeId)
        || !/^[A-Za-z0-9_-]{43}$/.test(token) || !displayName || displayName.length > 48
        || this.entries.has(nodeId) || this.nodeOfCredential(token) !== undefined) throw new Error('Invalid phone enrollment')
    const config: StaticNodeConfig = { nodeId, displayName, token, backendId: ANDROID_BACKEND_ID, kind: 'android', isPrimary: false }
    const entry: NodeEntry = { config, port: this.defaultPort(config), lastError: '', cursor: { bootId: '', lastSeq: 0 } }
    this.entries.set(nodeId, entry)
    this.enrolled.add(nodeId)
    if (this.listeners.size > 0) this.attach(entry)
  }

  isEnrolledAndroid(nodeId: string): boolean { return !this.closed && this.enrolled.has(nodeId) }

  /** The bearer stops authenticating before the old connection is closed. No queued command survives. */
  removeEnrolledAndroid(nodeId: string): boolean {
    if (!this.enrolled.delete(nodeId)) return false
    const port = this.androidPort(nodeId)
    this.entries.delete(nodeId)
    this.unsubscribes.get(nodeId)?.()
    this.unsubscribes.delete(nodeId)
    port?.retireCredential()
    port?.close()
    return true
  }

  /** Persist first, then synchronously replace the running credential and close only this lease. */
  rotateAndroidBearer(nodeId: string, token: string, persist: (previous: string) => void): void {
    const entry = this.entries.get(nodeId)
    const port = this.androidPort(nodeId)
    if (entry?.config.kind !== 'android' || port === undefined || this.closed) {
      throw new Error('No such paired outbound Android node')
    }
    if (this.nodeOfCredential(token) !== undefined) throw new Error('Credentials must be distinct')
    const next = { ...entry.config, token }
    persist(entry.config.token)
    entry.config = next
    port.retireCredential()
  }

  /** The primary node: the one the Router lives on. */
  get primary(): StaticNodeConfig {
    const primary = [...this.entries.values()].find(entry => entry.config.isPrimary)
    if (primary === undefined) throw new Error('This registry has no primary node')
    return primary.config
  }

  /** The node the Router of this control plane lives on. */
  get primaryNodeId(): string {
    return this.primary.nodeId
  }

  /** The backend inside the primary node that runs the Router. */
  get primaryBackendId(): string {
    return this.primary.backendId
  }

  /** The backend inside one node, when this registry holds that node. */
  backendOf(nodeId: string): string | undefined {
    return this.entries.get(nodeId)?.config.backendId
  }

  backendKindOf(nodeId: string): BackendKind | undefined {
    const config = this.entries.get(nodeId)?.config
    return config?.kind ?? desktopKind(config?.backendId)
  }

  /** The node of a given id, when this registry holds it. */
  entry(nodeId: string): NodeEntry | undefined {
    return this.entries.get(nodeId)
  }

  /** Every node of the registry, in the order they were configured. */
  all(): NodeEntry[] {
    return [...this.entries.values()]
  }

  /** The transport of one node, when this registry holds it. */
  portFor(nodeId: string): NodePort | undefined {
    return this.entries.get(nodeId)?.port
  }

  /** The last status one node reported, when it reported one. */
  statusOf(nodeId: string): NodeStatus | undefined {
    return this.entries.get(nodeId)?.status
  }

  /** Whether a node may be reached right now. */
  isOnline(nodeId: string): boolean {
    const entry = this.entries.get(nodeId)
    if (entry === undefined) return false
    return entry.status?.online === true
  }

  /** The upstream cursor of one node. */
  cursorOf(nodeId: string): NodeCursor | undefined {
    return this.entries.get(nodeId)?.cursor
  }

  /**
   * The live facts of every node, as the resolver and the Router read them.
   *
   * The facts are read-only: they say which node is there, what it runs and what its backend can do. Nothing here is
   * written to a long-term memory — a node that is asleep today is a fact of today, and a memory of it would be wrong
   * tomorrow.
   */
  snapshots(): NodeLiveSnapshot[] {
    return this.all().map(entry => {
      const status = entry.status
      const capabilities: readonly string[] = status?.capabilities ?? []
      return {
        nodeId: entry.config.nodeId,
        displayName: entry.config.displayName,
        isPrimary: entry.config.isPrimary,
        connectionStatus: status === undefined
          ? (entry.config.isPrimary ? 'reconnecting' : 'offline')
          : status.online ? 'online' : 'offline',
        ...(status?.at === undefined ? {} : { lastSeenAt: status.at }),
        backends: [{
          backendId: entry.config.backendId,
          kind: status?.backend ?? entry.config.kind ?? entry.config.backendId,
          available: status?.online === true,
          capabilities: {
            turnInterrupt: capabilities.includes('turn-interrupt'),
            twoStageReceipt: capabilities.includes('two-stage-receipt'),
            sessionResume: capabilities.includes('session-resume'),
            gitReviewDiff: capabilities.includes('git-review-diff'),
          },
        }],
      }
    })
  }

  /**
   * Listen to every node's own stream.
   *
   * The events of two nodes are told apart by the node that sent them, and neither stream is suppressed because of the
   * other: a second node that counts its events from 1 again is a second node, not a replay of the first one.
   */
  subscribe(listener: (event: NodeEvent, nodeId: string) => void): () => void {
    this.listeners.add(listener)
    for (const entry of this.all()) this.attach(entry)
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.detachAll()
    }
  }

  /** Open one node's own stream and forward what it carries. */
  private attach(entry: NodeEntry): void {
    if (this.closed) return
    if (this.unsubscribes.has(entry.config.nodeId)) return
    // A node that restarts between two heartbeats is only visible in the reopened stream: the owner is told, so it may
    // refresh the facts the missed events carried. A node whose stream went down is offline until it answers again, and
    // the owner is told that too, so a command never goes out into a machine that is not there.
    if (entry.port instanceof HttpNodePort) {
      entry.port.onReconnect = () => { this.options.onReconnect?.(entry.config.nodeId) }
      // The node's own stream is open: that is the moment the node may be asked for its facts again. The registration
      // goes out **after** the stream carries it, so the status the node publishes really reaches this control plane —
      // a status published while nobody listened is lost, and a node that is only "answered" is not a node that is there.
      // A first connection that failed counts as well: the node is asked again when it finally comes up.
      entry.port.onOpen = () => { void this.register(entry.config.nodeId) }
      entry.port.onDisconnect = () => {
        // The node stopped answering: it is offline until it says otherwise, and only that node is marked — every other
        // node of this control plane keeps its own liveness.
        const offline = this.entries.get(entry.config.nodeId)
        if (offline !== undefined && offline.status !== undefined) {
          offline.status = { ...offline.status, online: false }
        }
        this.options.onDisconnect?.(entry.config.nodeId)
      }
      // The node said the events this control plane missed are gone. It is asked to register again, so its facts are
      // fresh; the events themselves are not invented.
      entry.port.onGap = () => { void this.register(entry.config.nodeId) }
    }
    if (entry.port instanceof AndroidOutboundPort) {
      // The phone holds the stream, so its opening is its own doing and needs no registration from here: the transport
      // greets every new stream by itself. What the owner must hear is the other end of it — the phone is gone until it
      // dials in again, and only that phone is marked offline.
      entry.port.onDisconnect = () => {
        const offline = this.entries.get(entry.config.nodeId)
        if (offline !== undefined && offline.status !== undefined) {
          offline.status = { ...offline.status, online: false }
        }
        this.options.onDisconnect?.(entry.config.nodeId)
      }
    }
    const unsubscribe = entry.port.subscribe(event => {
      // A replayed event is the very same event: it is not announced twice.
      if (this.noteEvent(entry.config.nodeId, event)) return
      for (const listener of this.listeners) {
        try {
          listener(event, entry.config.nodeId)
        } catch (error) {
          process.stderr.write(`superagent node registry listener failed: ${
            error instanceof Error ? error.message : String(error)}\n`)
        }
      }
    })
    this.unsubscribes.set(entry.config.nodeId, unsubscribe)
  }

  /** Close every node's own stream. */
  private detachAll(): void {
    for (const unsubscribe of this.unsubscribes.values()) unsubscribe()
    this.unsubscribes.clear()
  }

  /**
   * Record what one node reported.
   *
   * The cursor moves forward only: a node that counts from 1 again after a restart is a new boot, and the numbers of the
   * old boot are never taken back.
   *
   * The node's own status is the authority: a status that names another backend than the one this control plane
   * configured is a conflict and is recorded as one, because the work that was bound to the configured backend would run
   * somewhere else. A node that names no backend at all keeps the older behaviour.
   *
   * The answer says whether the event was already seen: a node that replays the events a control plane missed sends the
   * ones it already had, and those are not announced a second time.
   */
  private noteEvent(nodeId: string, event: NodeEvent): boolean {
    const entry = this.entries.get(nodeId)
    if (entry === undefined) return false
    // The event must be about the machine it arrived on. A node that names another one is not a fact about this node, and
    // the entry of that other node is not touched by it either. The check runs **before** anything else: an event of
    // another machine must not move this node's cursor — the numbers of two nodes are told apart by the node they belong
    // to — and it must not be announced as this node's fact.
    if (event.nodeId !== '' && event.nodeId !== nodeId) return true
    const androidNode = entry.config.kind === 'android'
    if (androidNode && (event.nodeId !== nodeId || !Number.isSafeInteger(event.seq) || event.seq < 1
      || (event.type !== 'node.status' && entry.status?.online !== true))) return true
    if (event.type === 'node.status') {
      // The status must be about the node it arrived on: a node that names another machine is not a fact about this one,
      // and the entry of that other machine is not touched by it. Such a status is not forwarded either — the owner would
      // read it as a fact about the node it really belongs to.
      if (event.status.nodeId !== nodeId) return true
      const status = event.status
      const androidStatus = status.backend === 'android' || status.backendId === ANDROID_BACKEND_ID
        || status.backendId === 'android'
      if ((androidStatus || androidNode) && !(androidNode && status.backend === 'android'
        && status.backendId === ANDROID_BACKEND_ID && text(status.bootId) !== '')) {
        entry.lastError = `The node ${nodeId} reported an invalid Android backend identity`
        if (entry.status?.online === true) {
          entry.status = { ...entry.status, online: false }
          this.options.onDisconnect?.(nodeId)
        }
        return true
      }
      if (androidNode) {
        if (status.bootId === entry.cursor.bootId && event.seq <= entry.cursor.lastSeq) return true
        if (status.online) entry.lastError = ''
      }
      entry.status = event.status
      const advertised = event.status.backendId
      if (advertised !== undefined && advertised !== '' && advertised !== entry.config.backendId) {
        entry.lastError = `The node ${nodeId} runs the backend ${advertised}, not the backend ${entry.config.backendId}`
        entry.status = { ...event.status, online: false }
        return false
      }
      const bootId = event.status.bootId
      if (bootId !== undefined && bootId !== '' && bootId !== entry.cursor.bootId) {
        entry.cursor = { bootId, lastSeq: 0 }
      }
    }
    // A number this control plane already has is a replay of an event it saw: it is not a new fact.
    if (event.seq > 0 && event.seq <= entry.cursor.lastSeq) return true
    if (event.seq > entry.cursor.lastSeq) entry.cursor = { ...entry.cursor, lastSeq: event.seq }
    return false
  }

  /**
   * The node a connection credential belongs to, when it belongs to one of this control plane's nodes.
   *
   * Every credential of the list is compared, in constant time, and the answer is the node's id or nothing at all. The
   * operator's console token is not one of them and never opens a node's own door.
   */
  nodeOfCredential(presented: string): string | undefined {
    return nodeOfCredential(this.all().map(entry => ({ nodeId: entry.config.nodeId, token: entry.config.token })),
      presented)
  }

  /**
   * The key one node signs its permission changes with.
   *
   * It is derived from that node's own credential, so every node signs with a key of its own and one node's key never
   * signs for another. The key is not written down and never leaves this process.
   */
  deviceAuthKey(nodeId: string): Buffer | undefined {
    const entry = this.entries.get(nodeId)
    if (entry === undefined) return undefined
    return deriveDeviceAuthKey(entry.config.token)
  }

  /**
   * Register one node with it.
   *
   * The answer says whether the node answered. The node is recorded as offline when it did not, and the reason is kept:
   * the primary is a gate for the startup, and a secondary is simply an offline node that the registry keeps trying.
   *
   * **An answer is not a liveness.** The primary keeps the behaviour it always had — its registration is the gate of the
   * startup, so the answer is what says that it is there. A secondary is never called online by the answer alone: only
   * the node's own `node.status` says that it is there, and that status arrives on the node's own stream.
   */
  async register(nodeId: string, registration?: MultiNodeNodeRegistration): Promise<NodeRegistrationResult> {
    const entry = this.entries.get(nodeId)
    if (entry === undefined) return { ok: false, reason: `This control plane has no node ${nodeId}` }
    const backend = this.backendKindOf(nodeId) ?? 'dsh'
    if (registration !== undefined && (backend === 'android' || registration.backend === 'android')
      && (registration.backend !== backend || registration.nodeId !== nodeId)) {
      return { ok: false, reason: `The registration does not match the Android identity of ${nodeId}` }
    }
    // The registration the kernel made is kept, so a registration the registry makes on its own repeats it: the node is
    // told the same version and the same capabilities every time.
    if (registration !== undefined) entry.registration = registration
    const status: NodeStatus = {
      nodeId,
      backend,
      version: entry.registration?.version ?? this.options.version ?? '0',
      online: true,
      at: this.now(),
      capabilities: [],
    }
    const value: MultiNodeNodeRegistration = entry.registration ?? {
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId,
      backend: status.backend,
      version: status.version,
    }
    if (entry.port instanceof AndroidOutboundPort) {
      // An Android node is not asked: it dials in, and the transport greets every new stream with the registration on
      // its own. What is left to say here is whether the phone is there at all, and the answer is the phone's own stream
      // rather than a command that nobody asked for.
      entry.port.setRegistration(value)
      if (!entry.port.connected) {
        return { ok: false, reason: `The Android node ${nodeId} has no open command stream` }
      }
      return { ok: true }
    }
    // Every attempt has its own key: a node executes a repeated key at most once, so a repeated key would be
    // acknowledged without the node ever seeing the command. The key is fresh for every attempt and carries no clock,
    // so a control plane that restarted asks the node again and the node publishes its status again: the status of
    // the node is the authority, and a restart may not inherit a fact the node never said in this run.
    try {
      await entry.port.send({
        protocolVersion: NODE_PROTOCOL_VERSION,
        nodeId,
        idempotencyKey: `node-register:${nodeId}:${randomUUID()}`,
        at: status.at,
        type: 'node.register',
        registration: value,
      })
      // The node's own status is the authority. A registration only says that the node answered: the capabilities and
      // the backend it runs are facts the node reports, and a status that already carries them is never overwritten by
      // the empty ones this call could write.
      //
      // The **primary** keeps the behaviour it always had: its registration is the gate of the startup, and the answer
      // is what says that the node is there. A **secondary** is never called online by an answer alone — a node that
      // answers a command may still be a node that runs another backend than the one this control plane configured, and
      // a node whose own status was never seen is unknown rather than online. Only the node's own `node.status` says
      // that a secondary is there, and it says it on the stream that is open.
      const observed = entry.status
      if (entry.config.isPrimary) {
        entry.status = observed === undefined
          ? status
          : { ...observed, online: observed.online !== false, at: observed.at }
        // A node that is online has nothing to report about its last failure; a node that is not keeps the reason.
        if (entry.status.online) entry.lastError = ''
      }
      return { ok: true }
    } catch (error) {
      entry.lastError = error instanceof Error ? error.message : String(error)
      if (entry.status !== undefined) entry.status = { ...entry.status, online: false, at: this.now() }
      return { ok: false, reason: entry.lastError }
    }
  }

  /**
   * Register the secondary nodes and keep trying the ones that are not there.
   *
   * A secondary that does not answer is not a failure of the startup — it is an offline node, and the registry keeps
   * trying it on its own rhythm. The primary is not touched here: the control plane registers it itself, because its
   * failure stops the startup.
   *
   * The secondaries are started on their own and are **not** waited for: a machine that is asleep must not hold the
   * console back, and one slow node must not hold the others back either. Each of them asks its node again as soon as
   * that node's own stream is open, and the rhythm below keeps trying the ones that are not there.
   */
  async startSecondary(): Promise<void> {
    for (const entry of this.all()) {
      if (entry.config.isPrimary) continue
      void this.register(entry.config.nodeId).catch(() => {})
    }
    this.startRetry()
  }

  /**
   * Keep trying the secondary nodes that are not there.
   *
   * The rhythm is bounded and flat: every node is tried again on the same cadence, and a node that answers is not tried
   * again until it is offline once more. A node that stays asleep never holds anything up — the timer only asks.
   */
  private startRetry(): void {
    if (this.closed || this.retryTimer !== undefined) return
    // The tick schedules the next round itself: one timer, one rhythm.
    void this.tick()
  }

  private scheduleRetry(delayMs: number): void {
    if (this.closed) return
    this.retryTimer = setTimeout(() => { void this.tick() }, delayMs)
    this.retryTimer.unref?.()
  }

  private async tick(): Promise<void> {
    this.retryTimer = undefined
    if (this.closed) return
    // The nodes are asked at the same time: a machine that does not answer must not hold the other ones back, and the
    // rhythm below stays the same for every node.
    const waiting = this.all().filter(entry => !entry.config.isPrimary && entry.status?.online !== true)
    await Promise.all(waiting.map(entry => this.register(entry.config.nodeId).catch(() => undefined)))
    this.scheduleRetry(this.options.retryMs ?? DEFAULT_SECONDARY_RETRY_MS)
  }

  /** The clock of the registry's own facts. */
  private now(): string {
    return this.options.now?.() ?? new Date().toISOString()
  }

  /** Close every stream and stop the retry; nothing is tried again after that. */
  close(): void {
    this.closed = true
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    this.detachAll()
    // A phone that is still holding a stream is told the stream is over, and every command that was still open ends as
    // unknown: the shutdown does not wait for a phone that may never answer.
    for (const entry of this.all()) {
      if (entry.port instanceof AndroidOutboundPort) entry.port.close()
    }
    this.listeners.clear()
  }
}
