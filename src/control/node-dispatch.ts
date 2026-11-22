/**
 * The seam between the kernel and the nodes it talks to.
 *
 * Every command that leaves this control plane goes through this seam, and the seam is what knows **which** node a
 * command belongs to. The kernel itself never holds a bare transport: a Session that is bound to another machine is
 * reached through the node that owns it, and a command for a node this control plane does not have is refused instead of
 * being sent somewhere else.
 *
 * Two things are deliberately kept apart. The **upstream** side is per node: one transport, one liveness fact and one
 * cursor per node, and the node's own event counter is its own. The **downstream** side is the control plane's: the
 * console's global sequence, which spans every node, is not this seam's business.
 *
 * The single-node implementation is the one a deployment without a static node list gets, and it behaves exactly as it
 * always did: one node, one transport, the Router on it.
 */
import { randomUUID } from 'node:crypto'
import type { MultiNodeNodeRegistration, NodeEvent, NodePort, NodeStatus } from '../shared/protocol.ts'
import { nodeOfCredential } from './node-credential.ts'
import type { NodeLiveSnapshot } from './node-resolver.ts'

/**
 * What one registration attempt ended with.
 *
 * A node that did not answer is offline, and the reason is kept: the caller decides what an offline node means — the
 * primary stops the startup, a secondary does not — and the person who reads the refusal needs the node's own words.
 */
export interface NodeRegistrationResult {
  /** Whether the node answered. */
  readonly ok: boolean
  /** Why the node did not answer, when it did not. */
  readonly reason?: string
}

/**
 * What the kernel needs from the nodes it talks to.
 *
 * It is deliberately narrow: the kernel asks for the transport of a node, for the backend inside it, for whether it may
 * be reached, for the live facts the Router and the console read, and it asks the seam to register a node.
 */
export interface NodeDispatch {
  /** The node the Router of this control plane lives on. */
  readonly primaryNodeId: string
  /** The backend inside the primary node that runs the Router. */
  readonly primaryBackendId: string
  /** The transport of one node, when this control plane has that node. */
  portFor(nodeId: string): NodePort | undefined
  /** The backend inside one node, when this control plane has that node. */
  backendOf(nodeId: string): string | undefined
  /** Whether one node may be reached right now. */
  isOnline(nodeId: string): boolean
  /** The live facts of every node, as the resolver and the Router read them. */
  snapshots(): ReadonlyArray<NodeLiveSnapshot>
  /** Listen to every node's own stream; the listener is told which node an event came from. */
  subscribe(listener: (event: NodeEvent, nodeId: string) => void): () => void
  /**
   * Register one node with it.
   *
   * The answer says whether the node answered: a node that did not is offline, and the caller decides what an offline
   * node means — the primary stops the startup, a secondary does not.
   */
  register(nodeId: string, registration: MultiNodeNodeRegistration): Promise<NodeRegistrationResult>
  /**
   * The node a connection credential belongs to, when it belongs to one of this control plane's nodes.
   *
   * This is how a node proves which node it is when it asks the control plane for something the operator's token may not
   * open. The answer is the node's id or nothing at all: a credential is never revealed, not even to its own node.
   */
  nodeOfCredential(presented: string): string | undefined
}

/**
 * The one node of a control plane that has no static node list.
 *
 * It is the older behaviour, unchanged: one transport, the node the deployment named, and the Router on it.
 */
export class SingleNodeDispatch implements NodeDispatch {
  /**
   * @param statusOf - the node's own last status, when it reported one. A node that never answered is *unknown*, not
   * offline: the older behaviour let a command go out to a node whose status was not known yet.
   * @param credential - the node's own connection credential, when the transport knows it. It is what lets the node prove
   * which node it is; it is never written anywhere a reader could see it.
   */
  constructor(private readonly port: NodePort, readonly primaryNodeId: string,
    readonly primaryBackendId: string = 'dsh', private readonly statusOf?: () => NodeStatus | undefined,
    private readonly credential?: string) {}

  portFor(nodeId: string): NodePort | undefined {
    return nodeId === this.primaryNodeId ? this.port : undefined
  }

  backendOf(nodeId: string): string | undefined {
    return nodeId === this.primaryNodeId ? this.primaryBackendId : undefined
  }

  isOnline(nodeId: string): boolean {
    if (nodeId !== this.primaryNodeId) return false
    const status = this.statusOf?.()
    return status === undefined || status.online !== false
  }

  snapshots(): ReadonlyArray<NodeLiveSnapshot> {
    const status = this.statusOf?.()
    const capabilities: readonly string[] = status?.capabilities ?? []
    return [{
      nodeId: this.primaryNodeId,
      isPrimary: true,
      connectionStatus: status === undefined ? 'reconnecting' : status.online ? 'online' : 'offline',
      ...(status?.at === undefined ? {} : { lastSeenAt: status.at }),
      backends: [{
        backendId: this.primaryBackendId,
        kind: this.primaryBackendId,
        available: status?.online !== false,
        capabilities: {
          turnInterrupt: capabilities.includes('turn-interrupt'),
          twoStageReceipt: capabilities.includes('two-stage-receipt'),
          sessionResume: capabilities.includes('session-resume'),
          gitReviewDiff: capabilities.includes('git-review-diff'),
        },
      }],
    }]
  }

  subscribe(listener: (event: NodeEvent, nodeId: string) => void): () => void {
    return this.port.subscribe(event => { listener(event, this.primaryNodeId) })
  }

  async register(nodeId: string, registration: MultiNodeNodeRegistration): Promise<NodeRegistrationResult> {
    if (nodeId !== this.primaryNodeId) return { ok: false, reason: `This control plane has no node ${nodeId}` }
    try {
      // Every attempt has its own key: a node executes a repeated key at most once, so a repeated key would be
      // acknowledged without the node ever seeing the command. The key is fresh for every attempt and carries no clock,
      // so a control plane that restarted asks the node again and the node publishes its status again: the status of
      // the node is the authority, and a restart may not inherit a fact the node never said in this run.
      await this.port.send({
        protocolVersion: registration.protocolVersion,
        nodeId,
        idempotencyKey: `node-register:${nodeId}:${randomUUID()}`,
        at: new Date().toISOString(),
        type: 'node.register',
        registration,
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * The node a connection credential belongs to, when it belongs to this control plane's one node.
   *
   * The comparison is constant-time, and a credential of another length is refused without a comparison at all.
   */
  nodeOfCredential(presented: string): string | undefined {
    if (this.credential === undefined || this.credential === '') return undefined
    return nodeOfCredential([{ nodeId: this.primaryNodeId, token: this.credential }], presented)
  }
}
