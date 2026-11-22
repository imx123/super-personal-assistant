/**
 * The backend-adapter contract: what a node needs from the backend that actually runs a Session.
 *
 * A node schedules; a backend holds the Session. This module is the seam between the two: the node names a Session and an
 * operation, and an adapter answers with what its backend really did. Nothing here names DSH — the DSH adapter lives in
 * `adapters/dsh-backend-adapter.ts` — and nothing here is a global: an adapter is an object a node owns, so two nodes may
 * run two adapters of the same kind without ever meeting.
 *
 * The Session's identity is the control plane's own (`router`, `pm-<projectId>`, `worker-<assignmentId>`) and stays stable
 * across nodes and backends. The backend's own id is a *runtime* fact: two adapters may hand out the very same backend
 * session id, so every index of a runtime Session is keyed by the whole tuple (see {@link BackendSessionIndex}).
 */
import { NODE_CAPABILITY_DELIVERY_EVIDENCE, NODE_CAPABILITY_GIT_REVIEW_DIFF, NODE_CAPABILITY_SESSION_RESUME,
  NODE_CAPABILITY_TURN_INTERRUPT, type BackendCapabilities, type BackendKind, type BackendSessionKey, type DeliveryEvidence,
  type NodeEvent, type NodeStatus, type RoleProfile, type RouterModel, type SessionInspection, type SessionRole,
  type WorkerGenerations } from '../shared/protocol.ts'

/** The omission of the keys of every member of a union, one member at a time. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/**
 * One event a backend reports, before the node stamps the protocol envelope on it.
 *
 * The backend knows the Session it watched and what it did; the node owns the protocol version, the node id, the per-node
 * `seq` and the timestamp, so a backend cannot forge ordering or identity. `projectId`, `role` and `assignmentId` are
 * optional: the node fills them from the Sessions it created, and a backend may supply them when it knows better.
 */
export type BackendEvent = DistributiveOmit<NodeEvent,
  'protocolVersion' | 'nodeId' | 'projectId' | 'role' | 'assignmentId' | 'seq' | 'at'> & {
  projectId?: string
  role?: SessionRole
  assignmentId?: string
}

/**
 * The roles a node runs a Session for.
 *
 * The protocol's `SessionRole` also names the `scout`, which the node never runs: a node ensures a PM, a Worker, the
 * Router or the memory manager, and nothing else.
 */
export type NodeSessionRole = 'pm' | 'worker' | 'router' | 'manager'

/**
 * What one backend is asked to prepare.
 *
 * The full `RoleProfile` crosses the seam, so a backend may choose the role's own preset and model while it has the
 * creation call in hand. A backend that manages its own decoration ignores it; the adapter applies the profile's
 * permission itself in either case.
 */
export interface BackendEnsureInput {
  /** The control plane's Session id: the identity the Session keeps, whatever the backend calls it. */
  readonly sessionId: string
  /** The directory the Session works in, already resolved inside the node's own root. */
  readonly workspace: string
  /** The Session's own title. */
  readonly title: string
  /** What the Session is for. */
  readonly role: NodeSessionRole
  /** The role's own instruction; absent when the role's profile carries it. */
  readonly prompt?: string
  /** The control plane's role definition, complete. */
  readonly profile: RoleProfile
  /** The control plane's short-lived token; the backend hands it to the proxy tools, never to the prompt. */
  readonly sessionToken: string
  /** The Ticket a Worker Session executes, when the command names one. */
  readonly ticketId?: string
  /** The Assignment a Worker Session executes. */
  readonly assignmentId?: string
  /**
   * The logical workspace the Session runs in, as the control plane named it.
   *
   * It is what the node's own file references carry: a file is named by its scope and its relative name, never by an
   * absolute path that would mean nothing on another machine.
   */
  readonly logicalWorkspaceKey?: string
  /**
   * The generations of the work, as the control plane counted them when it dispatched it.
   *
   * They are numbers and identifiers, never a credential. A node that holds them can prove, long after the fact, which
   * Assignment the work belongs to and which life of the Session produced it — which is what lets a report that was made
   * days ago and delivered days later still be a fact about the work it was made for.
   */
  readonly generations?: WorkerGenerations
}

/**
 * One backend, as the node that hosts it sees it.
 *
 * Every call is the node's own vocabulary: the node asks for a Session, a message, a stop, an interrupt, an archive, a
 * read. The adapter is the only thing that knows how its backend spells those, and it is also the only thing that knows
 * what the backend can do — the node never assumes a capability, it reads it.
 */
export interface BackendAdapter {
  /**
   * The backend's own id inside its node: `dsh`, `claude`, `codex`, or a test backend's own.
   *
   * It is what tells two backends of one node apart, and it is one part of the tuple that identifies a runtime backend
   * Session.
   */
  readonly backendId: string
  /**
   * The kind of the backend, as the protocol names kinds.
   *
   * The protocol reserves the names it knows; a backend of a kind it does not name yet waits for that name, and its own id
   * is what tells it apart from the others in the meantime.
   */
  readonly kind: BackendKind
  /**
   * What this backend can really do.
   *
   * The answer is the adapter's own: a backend that cannot end a turn says so, and the node refuses the request instead of
   * ending the whole Session in its place.
   */
  capabilities(): BackendCapabilities
  /**
   * The protocol capability names the node advertises for this backend.
   *
   * A capability the protocol names is a promise about the node, and the node may offer more than the backend's own matrix
   * says: the delivery-evidence capability, for instance, promises that the node can be *asked* about a delivery, which is
   * a different promise from proving that a turn of the Session read it.
   */
  protocolCapabilities(): readonly string[]
  /** Resolve or create the Session and prepare it for its role. */
  ensureSession(input: BackendEnsureInput): Promise<void>
  /** Deliver `text` to the Session's next turn, once per idempotency key. */
  promptSession(sessionId: string, idempotencyKey: string, text: string, sessionToken?: string,
    inputIds?: readonly string[], routerModel?: RouterModel): Promise<void>
  /** Stop the Session and resolve once the stop has settled. */
  cancelSession(sessionId: string, reason?: string): Promise<void>
  /**
   * Interrupt the Session's current turn, and only that turn.
   *
   * The call is optional: a backend that cannot end one turn does not offer it, and the node refuses the request with
   * `UNSUPPORTED_CAPABILITY` rather than stopping the Session in its place.
   */
  interruptSession?(sessionId: string, options: { turn?: number; reason?: string }): Promise<void>
  /** Archive the Session; the call rejects when the archive did not happen. */
  archiveSession(sessionId: string): Promise<void>
  /** Report what the backend knows about one Session, without changing it. */
  inspectSession(sessionId: string, routerDetails?: true): Promise<SessionInspection>
  /**
   * What the backend can prove about one delivery.
   *
   * The call is optional: a backend that cannot answer says that the outcome is unknown, never that the message never
   * arrived.
   */
  evidenceSession?(sessionId: string, deliveryKey: string): Promise<DeliveryEvidence>
  /** Set the Session's permission by name. */
  setPermission(sessionId: string, permission: string): void
  /** Report the Session events the backend observes; returns the disposer that stops reporting. */
  onEvent(listener: (event: BackendEvent) => void): () => void
  /** The backend's own status, as the node stamps its identity and liveness on. */
  nodeStatus(): NodeStatus
}

/**
 * The capability names an adapter of a DSH-like backend advertises.
 *
 * The names are the ones the protocol already knows, so an older control plane reads them exactly as it read them before:
 * the turn interrupt, the delivery evidence, and — for a backend that resumes its own Sessions and serves the read-only
 * Git review — the two names this branch adds.
 */
export function dshProtocolCapabilities(options: {
  readonly turnInterrupt: boolean
  readonly deliveryEvidence: boolean
  readonly sessionResume: boolean
  readonly gitReviewDiff: boolean
}): readonly string[] {
  const names: string[] = []
  if (options.turnInterrupt) names.push(NODE_CAPABILITY_TURN_INTERRUPT)
  if (options.deliveryEvidence) names.push(NODE_CAPABILITY_DELIVERY_EVIDENCE)
  if (options.sessionResume) names.push(NODE_CAPABILITY_SESSION_RESUME)
  if (options.gitReviewDiff) names.push(NODE_CAPABILITY_GIT_REVIEW_DIFF)
  return names
}

/**
 * The index key of one runtime backend Session.
 *
 * The three parts are written as a JSON array, so no id may break the key apart: an id that holds a separator is still an
 * ordinary id, and two different tuples never produce the same key.
 */
export function backendSessionKeyOf(key: BackendSessionKey): string {
  return JSON.stringify([key.nodeId, key.backendId, key.backendSessionId])
}

/**
 * The index of the runtime backend Sessions one node knows.
 *
 * A runtime backend session id is only unique inside the backend that handed it out: two adapters may answer with the very
 * same string, and two nodes may run the same kind of backend with the same ids. Every entry is therefore keyed by the
 * whole tuple — the node, the backend and the backend's own id — so a lookup never confuses two adapters that happened to
 * answer with the same string.
 *
 * The index belongs to the node that owns the adapters, never to a global: a second node owns a second index, and nothing
 * reaches across.
 */
export class BackendSessionIndex {
  private readonly byKey = new Map<string, string>()
  private readonly byControl = new Map<string, BackendSessionKey>()

  /**
   * Bind a runtime backend Session to the control Session that runs it.
   *
   * A key that is already bound keeps its first owner: two control Sessions never share one runtime Session, so a second
   * binding of the same key is refused instead of overwriting the first.
   */
  bind(key: BackendSessionKey, controlSessionId: string): void {
    const index = backendSessionKeyOf(key)
    const existing = this.byKey.get(index)
    if (existing !== undefined && existing !== controlSessionId) {
      throw new Error('The backend Session ' + key.backendSessionId + ' of the backend ' + key.backendId
        + ' on the node ' + key.nodeId + ' already runs the Session ' + existing)
    }
    this.byKey.set(index, controlSessionId)
    this.byControl.set(controlSessionId, key)
  }

  /** The control Session that runs the runtime backend Session, when the index knows it. */
  controlSessionOf(key: BackendSessionKey): string | undefined {
    return this.byKey.get(backendSessionKeyOf(key))
  }

  /** The runtime backend Session a control Session runs, when the index knows it. */
  keyOf(controlSessionId: string): BackendSessionKey | undefined {
    return this.byControl.get(controlSessionId)
  }

  /** Forget one control Session, e.g. when it was stopped and archived. */
  release(controlSessionId: string): void {
    const key = this.byControl.get(controlSessionId)
    if (key === undefined) return
    this.byControl.delete(controlSessionId)
    this.byKey.delete(backendSessionKeyOf(key))
  }

  /** How many runtime backend Sessions the index holds. */
  get size(): number { return this.byKey.size }
}
