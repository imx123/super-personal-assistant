/**
 * A `NodePort` over one backend adapter: the protocol's commands become narrow adapter calls, and the adapter's Session
 * events become protocol events stamped with this node's identity and ordering.
 *
 * The port itself is backend-neutral — it names no DSH type and no other backend either — so a node may run several
 * backends, each behind its own port, and the control plane sees the same protocol in every case. The DSH adapter lives in
 * `adapters/dsh-backend-adapter.ts`; this module keeps the command mapping, the workspace containment and the envelopes.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { NODE_PROTOCOL_VERSION, isWorkerTerminalStatus, type DeliveryEvidence, type NodeCommand, type NodeEvent, type NodePort,
  type NodeStatus, type SessionInspection, type SessionRole, type WorkerGenerations, type WorkerTerminalReceiptRequest,
  type WorkerTerminalStatus } from '../shared/protocol.ts'
import { workspaceDirectory } from '../shared/workspace-path.ts'
import { DshBackendAdapter, type DshPortHost } from './adapters/dsh-backend-adapter.ts'
import type { BackendAdapter, BackendEvent } from './adapter.ts'
import { BackendSessionIndex } from './adapter.ts'
import { NodeCommandError, validateNodeCommand } from './command-validation.ts'
import type { NodeOutbox } from './outbox.ts'
import { reviewWorkspace, type ReviewDiffLimits } from './review-diff.ts'
import { workerTerminalReceipt, type WorkerTerminalFacts } from './terminal-receipt.ts'
import { resolveLogicalWorkspace } from './workspace-resolver.ts'

/** The route the control plane takes a durable terminal receipt on. */
const RECEIPT_PATH = '/v1/nodes/receipts'

/**
 * The roles a node runs a Session for.
 *
 * The protocol's `SessionRole` also names the `scout`, which the node never runs: a node ensures a PM, a Worker, the
 * Router or the memory manager, and nothing else.
 */
export type { NodeSessionRole } from './adapter.ts'

/**
 * One event the backend reports, before the port stamps its envelope.
 *
 * The backend knows the Session it watched and what the backend did; the port owns the protocol version, the node id, the
 * per-node `seq` and the timestamp, so a backend cannot forge ordering or identity. `projectId`, `role` and `assignmentId`
 * are optional: the port fills them from the Sessions it created, and a backend may supply them when it knows better.
 */
export type DshPortEvent = BackendEvent

/** The DSH-backed host the port drives; it is the DSH adapter's own narrow surface. */
export type { DshPortHost } from './adapters/dsh-backend-adapter.ts'

export interface DshNodePortOptions {
  /**
   * The backend behind this port.
   *
   * It is the port's own view of the backend, and it is what says what the backend can do. A node that runs several
   * backends gives each one its own port.
   */
  adapter?: BackendAdapter
  /**
   * The DSH host behind this port.
   *
   * It is the older way to say the same thing: the port wraps it in the DSH adapter. A deployment that passes an adapter
   * itself is the new way, and the two are never used together.
   */
  host?: DshPortHost
  /** Stable id of the node; every event carries it and the control plane routes by it. */
  nodeId: string
  /** Absolute node root; no command may name a workspace outside it. */
  root: string
  /** Clock for event and status timestamps; tests pin it. */
  now?: () => string
  /**
   * The bounds of the read-only Git review this node offers.
   *
   * They only ever narrow the defaults: a deployment may lower them, and the review stays a bounded read of the
   * Project's own repository whatever they are.
   */
  reviewDiff?: ReviewDiffLimits
  /**
   * The node's own durable outbox.
   *
   * A terminal fact about a Worker is written down here before it is published, so a node that goes away right after it
   * ended a Worker still leaves the fact behind. A node without an outbox keeps the older behaviour: the fact travels on
   * the live stream only.
   */
  outbox?: NodeOutbox
}

/**
 * Resolves `workspace` against the node root and refuses anything outside it.
 *
 * Both the supplied path and its resolved directory must stay under the node root.
 */
export function nodeWorkspace(root: string, workspace: string): string {
  return workspaceDirectory(root, workspace, `Workspace escapes the node root: ${workspace}`)
}

/**
 * The `NodePort` a node exposes over HTTP.
 *
 * It executes each command at most once per idempotency key (a duplicate arriving during the run awaits that same run),
 * maps commands onto the backend adapter, and republishes the adapter's Session events with a monotonically increasing
 * `seq`. It reports no Session status of its own except the two facts it performed itself: the archive the backend
 * acknowledged and the stop the backend confirmed. Every other status comes from the backend.
 *
 * The archive is published for every Session, because the archive is what the port performed. The stop is published on the
 * durable Worker path only — a Worker of an Assignment the node knows — because that is the path the receipt is written
 * on, and a terminal fact of the port's own anywhere else would change the behaviour those paths have always had.
 *
 * A node that keeps facts on disk owns its subscription to the backend for as long as it lives: the terminal fact of a
 * Worker is written down before it is published, and a node that nobody listens to still leaves that fact behind.
 */
/**
 * What the port knows about one Session it created.
 *
 * The Project, the role and the Assignment are what every event of that Session carries. A Worker carries more: the Ticket
 * it runs, the backend it runs in and the generations the work was dispatched under. They are captured once, when the
 * create named them, and never changed — the receipt of a terminal fact may only speak for the work it was created for.
 */
interface SessionMetadata {
  /** The Project the Session belongs to; a standalone Worker's own Ticket. */
  readonly projectId: string
  /** The role the Session runs for. */
  readonly role: SessionRole
  /** The Assignment the Session runs, when it runs one. */
  readonly assignmentId?: string
  /** The Ticket the Session runs, when it runs one. */
  readonly ticketId?: string
  /** The backend inside this node the Session runs in. */
  readonly backendId?: string
  /** The generations of the work the Session was dispatched under. */
  readonly generations?: WorkerGenerations
}

export class DshNodePort implements NodePort {
  /**
   * The runtime backend Sessions this port knows, by the whole tuple.
   *
   * A backend's own session id is only unique inside the backend that handed it out, so the index keys every entry by the
   * node, the backend and the backend's own id: two adapters that answer with the very same id never share a Session.
   */
  readonly sessions = new BackendSessionIndex()
  private readonly adapter: BackendAdapter
  private readonly nodeId: string
  private readonly root: string
  private readonly now: () => string
  private readonly reviewDiff: ReviewDiffLimits
  /** The node's own durable outbox; absent on a node that keeps no facts on disk. */
  private readonly outbox?: NodeOutbox
  /**
   * The workspace this node bound to each Project, by Project id.
   *
   * The review command names a Project and nothing else, so this is where the directory it reads comes from: the node
   * never takes a path from the command.
   */
  private readonly workspaces = new Map<string, string>()
  /** Keys of commands that already completed successfully; a repeated key is acknowledged without a second host call. */
  private readonly done = new Set<string>()
  /**
   * Commands still running, by key. A duplicate arriving while its key is here awaits the same Promise instead of calling
   * the host again; a failed run leaves `done` untouched, so the control plane may retry the key.
   */
  private readonly inflight = new Map<string, Promise<void>>()
  private readonly listeners = new Set<(event: NodeEvent) => void>()
  /**
   * What the port knows about the Sessions it created, so their events carry the right Project, role and Assignment.
   * The port records a Session before `ensure` runs, because DSH reports its creation while `ensure` is still pending.
   *
   * This is the port's own bookkeeping, keyed by the control plane's Session id; the runtime backend Sessions live in
   * {@link DshNodePort.sessions}, which is keyed by the whole tuple.
   */
  private readonly sessionMetadata = new Map<string, SessionMetadata>()
  /**
   * The id of this run of the node.
   *
   * It is made once, when the port is made, and it never changes while the port lives: a node that restarts gets a new
   * port and a new id, and the control plane tells two runs apart by it. A number that repeats after a restart is
   * therefore a new number and not a replay of an old one.
   */
  private readonly bootId = randomUUID()
  /** The single host subscription the port holds while at least one listener is attached. */
  private disposeEvents?: () => void
  /**
   * The subscription this port owns for as long as it lives, when it keeps facts on disk.
   *
   * A node that writes its terminal facts down must not lose one while nobody listens: the backend's events are captured
   * by the port itself, from the moment it is made, and every SSE subscriber sees the very same events. A node without an
   * outbox keeps the older behaviour: the subscription follows the listeners and is released with the last one.
   */
  private disposeLifecycle?: () => void
  /**
   * The terminal status this port published for one Session, when it published one.
   *
   * It is what tells a stop from a second stop and an archive from a second archive: a backend that reports the terminal
   * status itself has said it already, and the port adds nothing of its own for the very same outcome. It is forgotten when
   * the Session is created again, because that is a new life of the work and the old one's end says nothing about it.
   */
  private readonly terminalStatuses = new Map<string, WorkerTerminalStatus>()
  /** Whether this port is closed; nothing is published after that. */
  private closed = false
  private seq = 0

  constructor(options: DshNodePortOptions) {
    if (!options.nodeId) throw new Error('A node id is required')
    if (!options.root) throw new Error('A node root is required')
    if (!options.adapter && !options.host) throw new Error('A backend adapter is required')
    // The DSH host is the older way to name the backend; the adapter is what the port talks to either way.
    this.adapter = options.adapter ?? new DshBackendAdapter(options.host!)
    this.nodeId = options.nodeId
    this.root = resolve(options.root)
    this.now = options.now ?? (() => new Date().toISOString())
    this.reviewDiff = options.reviewDiff ?? {}
    this.outbox = options.outbox
    // The port's own subscription is taken before anybody may listen: a Worker that ends while the control plane is not
    // connected still leaves its receipt behind, and a subscriber that comes later sees the very same events.
    if (this.outbox !== undefined) {
      this.disposeLifecycle = this.adapter.onEvent(event => { this.publish(event) })
    }
  }

  /** The backend this port drives, and the id that names it inside its node. */
  get backendId(): string {
    return this.adapter.backendId
  }

  /**
   * Executes each command at most once per idempotency key, including when a duplicate arrives during the run.
   *
   * A key that already completed resolves at once, while a key still running resolves on the very same Promise, so two
   * copies of one command cannot reach the backend twice. The mapping starts on the next microtask, after `inflight` holds
   * the key; only a run that succeeded joins `done`, keeping a failed key retryable. A command that is malformed at
   * runtime is refused before the key is even looked at: a type the union does not cover must never be acknowledged.
   */
  send(command: NodeCommand): Promise<void> {
    try {
      validateNodeCommand(command)
    } catch (error) {
      // A rejected Promise, not a throw: the port promises a Promise and the HTTP facade reports its message.
      return Promise.reject(error)
    }
    const key = command.idempotencyKey
    if (this.done.has(key)) return Promise.resolve()
    const running = this.inflight.get(key)
    if (running) return running

    const execution = Promise.resolve().then(async () => {
      try {
        await this.execute(command)
        this.done.add(key)
      } catch (error) {
        // A refusal keeps the code the validator or a host raised; an unexpected backend failure becomes the node's 5xx.
        throw error instanceof NodeCommandError ? error : new NodeCommandError('execution-failed',
          error instanceof Error ? error.message : String(error), { cause: error })
      } finally {
        this.inflight.delete(key)
      }
    })
    // Recorded before the mapping runs: the command body begins on the next microtask, not inside this call.
    this.inflight.set(key, execution)
    return execution
  }

  /** Answers one Session's state for an in-process caller; the HTTP transport asks through `session.inspect` instead. */
  inspect(sessionId: string): Promise<SessionInspection> {
    return this.adapter.inspectSession(sessionId)
  }

  /**
   * What this node can prove about one delivery, for an in-process caller.
   *
   * The HTTP transport asks the same question through the `delivery.evidence` command instead. A backend that cannot answer
   * says that the outcome is unknown; it never says the message never arrived.
   */
  async evidence(sessionId: string, deliveryKey: string): Promise<DeliveryEvidence> {
    const answer = this.adapter.evidenceSession
    if (!answer) return { state: 'unknown', reason: 'this node cannot answer a question about a delivery' }
    return answer.call(this.adapter, sessionId, deliveryKey)
  }

  /** Runs one command's mapping against the backend, once per key until a failed run is retried. */
  private async execute(command: NodeCommand): Promise<void> {
    switch (command.type) {
      case 'node.register':
        this.publish({ sessionId: '', role: 'pm', type: 'node.status', status: this.status(true) })
        break

      case 'node.heartbeat':
        this.publish({ sessionId: '', role: 'pm', type: 'node.status', status: this.status(command.status.online) })
        break

      // Both commands name the directory a Project's Sessions work in; the node only creates it under its own root.
      case 'workspace.ensure':
      case 'project.bind': {
        const workspace = this.workspaceOf(command.workspace)
        mkdirSync(workspace, { recursive: true, mode: 0o700 })
        this.workspaces.set(command.projectId, workspace)
        break
      }

      case 'pm.ensure': {
        const workspace = this.workspaceOf(command.workspace)
        mkdirSync(workspace, { recursive: true, mode: 0o700 })
        this.workspaces.set(command.project.id, workspace)
        this.rememberSession(command.sessionId, { projectId: command.project.id, role: 'pm' })
        await this.adapter.ensureSession({ sessionId: command.sessionId, workspace, title: command.project.title,
          role: 'pm', prompt: command.profile.prompt, profile: command.profile, sessionToken: command.sessionToken })
        break
      }

      case 'worker.create': {
        // The backend the work is bound to: a command that names another one is not carried out by this node.
        this.checkBackend(command)
        // The workspace is either the absolute path the control plane sent or a logical key it resolves against this
        // node's own root: the two machines do not share a directory tree.
        const workspace = this.workspaceOfCommand(command.workspace, command.logicalWorkspaceKey)
        mkdirSync(workspace, { recursive: true, mode: 0o700 })
        this.workspaces.set(command.projectId, workspace)
        // The facts of the work are captured here and never changed: the Ticket it runs, the Assignment it runs and the
        // generations it was dispatched under. A terminal receipt may only speak for the work it was created for, so a
        // create that named no generations leaves the node without a receipt to write — the node never makes a number up.
        this.rememberSession(command.sessionId, { projectId: command.projectId, role: 'worker',
          assignmentId: command.assignmentId, ticketId: command.ticketId,
          backendId: command.backendId ?? this.adapter.backendId,
          ...(command.generations === undefined ? {} : { generations: command.generations }) })
        // The control plane sends the role prompt here by default and a Ticket's own prompt otherwise; either way it is
        // the Session's first message, so an empty one falls back to the profile's.
        await this.adapter.ensureSession({ sessionId: command.sessionId, workspace, title: `Worker ${command.ticketId}`,
          role: 'worker', prompt: command.prompt || command.profile.prompt, profile: command.profile,
          sessionToken: command.sessionToken, ticketId: command.ticketId, assignmentId: command.assignmentId,
          ...(command.logicalWorkspaceKey === undefined ? {} : { logicalWorkspaceKey: command.logicalWorkspaceKey }),
          // The generations of the work travel with it: the node keeps them for the facts the Worker produces, so a fact
          // that is delivered days later can still be proven to belong to this Assignment and to this life of it.
          ...(command.generations === undefined ? {} : { generations: command.generations }) })
        break
      }

      // The Router: one Session of its own, in a workspace of its own, bound to no Project.
      case 'router.ensure': {
        const workspace = this.workspaceOf(command.workspace)
        mkdirSync(workspace, { recursive: true, mode: 0o700 })
        this.rememberSession(command.sessionId, { projectId: '', role: 'router' })
        await this.adapter.ensureSession({ sessionId: command.sessionId, workspace, title: 'Router',
          role: 'router', prompt: command.prompt, profile: command.profile, sessionToken: command.sessionToken })
        break
      }

      // The memory manager: one Session of its own, in a workspace of its own, bound to no Project. The node keeps it
      // apart from every Project's Sessions and from the Router's, exactly as it does for the Router.
      case 'memory_manager.ensure': {
        const workspace = this.workspaceOf(command.workspace)
        mkdirSync(workspace, { recursive: true, mode: 0o700 })
        this.rememberSession(command.sessionId, { projectId: '', role: 'manager' })
        await this.adapter.ensureSession({ sessionId: command.sessionId, workspace, title: 'Memory Manager',
          role: 'manager', prompt: command.prompt, profile: command.profile, sessionToken: command.sessionToken })
        break
      }

      case 'session.message':
        // The backend's queue is idempotent per key, and awaiting it is what lets a refused delivery fail the command.
        await this.adapter.promptSession(command.sessionId, command.idempotencyKey, command.text, command.sessionToken,
          command.inputIds, command.routerModel)
        break

      case 'session.cancel': {
        // The backend's own answer is the confirmation: it resolves only after the Session really settled, and a refusal
        // rejects the command. Nothing is published and nothing is written down when the stop did not happen.
        await this.adapter.cancelSession(command.sessionId, command.reason)
        // What the backend already said about the end of this Session decides whether the confirmation is a new fact.
        // 'stopped' is the very outcome this cancel confirms, and 'archived' says the Session is gone in another way: in
        // both cases the end of the Session is already a fact, and a second terminal fact would be a second receipt of one
        // end. A 'failed' is the backend's own word about the work — the confirmation of the stop is still the port's own
        // fact about the Session.
        //
        // A backend that says nothing — the DSH host reports only starting, running and idle — leaves the confirmation
        // as the only fact there is, and the node publishes it: the receipt is written down and the live stream carries
        // that very fact. It is published on the durable Worker path only: a Session that is not a Worker of an Assignment
        // the node knows has no receipt, and a terminal fact of the port's own for it would change the behaviour every
        // other path has always had.
        const terminal = this.terminalStatuses.get(command.sessionId)
        if (terminal !== 'stopped' && terminal !== 'archived' && this.durableWorkerOf(command.sessionId) !== undefined) {
          this.publish({ type: 'session.status', sessionId: command.sessionId, status: 'stopped' })
        }
        break
      }

      // The interrupt ends one turn and leaves the Session alone. The backend resolves only after it saw that turn end.
      case 'session.interrupt': {
        const interrupt = this.adapter.interruptSession
        // A backend that cannot end a turn is not stopped in its place: the request is refused with its own code, so the
        // caller learns that the turn is still running instead of finding a Session that no longer exists.
        if (!interrupt) {
          throw new NodeCommandError('unsupported-capability',
            'This backend cannot interrupt a turn: it does not offer "turn-interrupt"')
        }
        await interrupt.call(this.adapter, command.sessionId, {
          ...(command.turn === undefined ? {} : { turn: command.turn }),
          ...(command.reason === undefined ? {} : { reason: command.reason }),
        })
        break
      }

      case 'session.archive':
        await this.adapter.archiveSession(command.sessionId)
        // The backend acknowledged only after the archive was durable, so the status is a fact the port itself performed.
        // It is published unless that very outcome is already recorded: a backend that reported the archive itself has
        // said it, and there is nothing to add. A Session that was stopped or failed before is archived all the same —
        // the archive is a later and more final end of the same Session, not a repetition of the one before it.
        if (this.terminalStatuses.get(command.sessionId) !== 'archived') {
          this.publish({ type: 'session.status', sessionId: command.sessionId, status: 'archived' })
        }
        break

      case 'session.inspect': {
        const inspection = await this.adapter.inspectSession(command.sessionId, command.routerDetails)
        // The runtime backend Session is bound to the control Session that runs it, under the whole tuple. The very same
        // runtime id on another backend or on another node is another Session, and the tuple keeps them apart. The very
        // same id on this very backend, already running another control Session, is a real conflict: the node refuses it
        // instead of publishing an inspection that only looks valid.
        if (inspection.backendSessionId !== undefined) {
          const key = { nodeId: this.nodeId, backendId: this.adapter.backendId,
            backendSessionId: inspection.backendSessionId }
          const owner = this.sessions.controlSessionOf(key)
          if (owner !== undefined && owner !== command.sessionId) {
            throw new NodeCommandError('execution-failed',
              `The backend Session ${key.backendSessionId} of the backend ${key.backendId} on the node ${key.nodeId} `
              + `already runs the Session ${owner}`)
          }
          this.sessions.bind(key, command.sessionId)
        }
        // The request id echoes the key so the asking transport can match the answer to its request.
        this.publish({ type: 'session.inspected', sessionId: command.sessionId,
          requestId: command.idempotencyKey, inspection })
        break
      }

      // The question about one delivery: the backend answers with what it can prove about that exact key in that exact
      // Session, and the answer names the Session and the exact key again, so the asking side can match the answer to its
      // own question and to nobody else's.
      case 'delivery.evidence': {
        const evidence = await this.evidence(command.sessionId, command.deliveryKey)
        this.publish({ type: 'delivery.evidence', sessionId: command.sessionId,
          requestId: command.idempotencyKey, deliveryKey: command.deliveryKey, evidence })
        break
      }

      case 'permission.set':
        this.adapter.setPermission(command.sessionId, command.permission)
        break

      // The read-only review of a Project's workspace. The command names the Project, the node reads the workspace it
      // bound to that Project, and the answer travels back as an event the control plane matches by the request id.
      case 'review.diff': {
        const workspace = this.workspaces.get(command.projectId)
        const result = workspace === undefined
          ? { status: 'refused' as const, reason: 'This node holds no workspace for the Project' }
          : await reviewWorkspace({ workspace, root: this.root, ...this.reviewDiff })
        this.publish({ type: 'review.diff', sessionId: '', projectId: command.projectId, role: 'pm',
          requestId: command.idempotencyKey, result })
        break
      }
    }
  }

  /**
   * Remember what the port knows about one Session it created.
   *
   * A Session that is created again is a new life of that work: the terminal status of the old life says nothing about
   * it, so it is forgotten here. Otherwise a stop of the new life would be taken for a stop that already happened, and
   * the receipt of the new life would be refused because of the old one.
   */
  private rememberSession(sessionId: string, metadata: SessionMetadata): void {
    this.sessionMetadata.set(sessionId, metadata)
    this.terminalStatuses.delete(sessionId)
  }

  /** Resolves a command's workspace, reporting a path outside the node root as an invalid command rather than a failure. */
  private workspaceOf(workspace: string): string {
    try {
      return nodeWorkspace(this.root, workspace)
    } catch (error) {
      throw new NodeCommandError('invalid-command', error instanceof Error ? error.message : String(error), { cause: error })
    }
  }

  /**
   * Resolves the workspace of a command that may name a logical key.
   *
   * A logical key names a scope under this node's own root, and the resolver refuses a key that climbs out of it, names
   * a drive or a UNC path, carries a backslash or is not a safe name at all.
   */
  private workspaceOfCommand(workspace: string, logicalKey: string | undefined): string {
    if (logicalKey === undefined || logicalKey === '') return this.workspaceOf(workspace)
    try {
      return resolveLogicalWorkspace(this.root, logicalKey)
    } catch (error) {
      throw new NodeCommandError('invalid-command', error instanceof Error ? error.message : String(error), { cause: error })
    }
  }

  subscribe(listener: (event: NodeEvent) => void): () => void {
    // A closed port hears nothing any more: the node is gone, and no event reaches anybody.
    if (this.closed) return () => {}
    this.listeners.add(listener)
    // One backend subscription serves every listener: the first listener attaches it and the last one detaches it.
    // A port that owns a subscription of its own never attaches a second one: the backend would report every event twice.
    if (this.disposeLifecycle === undefined) {
      this.disposeEvents ??= this.adapter.onEvent(event => { this.publish(event) })
    }
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      this.listeners.delete(listener)
      // The subscription the port owns is not the listeners' to release: it belongs to the port's own life.
      if (this.listeners.size === 0 && this.disposeLifecycle === undefined) {
        this.disposeEvents?.()
        this.disposeEvents = undefined
      }
    }
  }

  /**
   * Close this port: the subscription it owns is released and nothing is published any more.
   *
   * The node's own lifetime ends with the port, and a backend that reports an event after that must not reach anybody: a
   * fact published after the node went away is a fact nobody can receive. Closing twice is the same as closing once.
   */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.disposeLifecycle?.()
    this.disposeLifecycle = undefined
    this.disposeEvents?.()
    this.disposeEvents = undefined
    this.listeners.clear()
  }

  /** Stamps one event with this node's envelope, then hands it to every listener. */
  private publish(event: DshPortEvent): void {
    // A closed port publishes nothing: the node is gone, and nobody may hear of it any more.
    if (this.closed) return
    const known = this.sessionMetadata.get(event.sessionId)
    const assignmentId = event.assignmentId ?? known?.assignmentId
    // A cast, because spreading a union widens the discriminated payload; the envelope fields below are what the
    // protocol requires and what the cast restores.
    const full = {
      ...event,
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: this.nodeId,
      projectId: event.projectId ?? known?.projectId ?? '',
      role: event.role ?? known?.role ?? 'worker',
      seq: ++this.seq,
      at: this.now(),
      ...(assignmentId === undefined ? {} : { assignmentId }),
    } as NodeEvent
    // The terminal status this port published for that Session: a stop that follows one says nothing new.
    const status = full.type === 'session.status' ? full.status : undefined
    if (status !== undefined && isWorkerTerminalStatus(status)) {
      this.terminalStatuses.set(full.sessionId, status)
    }
    // The durable copy of a terminal fact is written down **before** the event goes out: a node that dies between the two
    // leaves the fact on disk, and the control plane learns of it when the node comes back.
    const receipt = this.writeTerminalReceipt(full, known)
    let published = full
    if (receipt !== undefined && full.type === 'session.status') {
      // The receipt travels with the event: the control plane compares the body of the fact on the live stream with the
      // body the durable channel carries, and both channels are checked the same way.
      published = { ...full, receiptId: receipt.receiptId, receipt }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(published)
      } catch {
        // A broken listener must not fail the command that produced the event; the transport removes it on close.
      }
    }
  }

  /**
   * Write the durable receipt of one terminal fact down, and name it.
   *
   * Only a **Worker** has a receipt: a PM, the Router and the memory manager belong to no Assignment, and a receipt of
   * theirs would prove nothing about any work. Only a **terminal status** has one: an ordinary status is a moment in the
   * life of a Session and may be replaced by the next one.
   *
   * The fact is the backend's own: the terminal status the adapter reported, the archive the port published after the
   * backend acknowledged it, or the stop the port published after the backend confirmed it. Nothing here is invented — the
   * node never says a Session is gone because a turn ended, because it went idle or because a call failed.
   *
   * The node writes nothing it cannot prove: the work, the machine and the generations are the ones the `worker.create`
   * command carried, and a Worker created without generations gets no receipt — the node never makes a number up.
   *
   * A write that fails is a diagnostic and not a failed event: the fact still travels on the live stream, and the node
   * keeps working. It is simply not durable, and the control plane is told so by the absence of the receipt.
   */
  private writeTerminalReceipt(event: NodeEvent, known: SessionMetadata | undefined): WorkerTerminalReceiptRequest | undefined {
    if (this.outbox === undefined) return undefined
    if (event.type !== 'session.status') return undefined
    const facts = this.durableWorkerOf(event.sessionId)
    if (facts === undefined) return undefined
    const receipt = workerTerminalReceipt(facts, { status: event.status, at: event.at, bootId: this.bootId,
      eventId: event.seq })
    if (receipt === undefined) return undefined
    const body: Record<string, unknown> = {
      nodeId: receipt.nodeId,
      backendId: receipt.backendId,
      ticketId: receipt.ticketId,
      assignmentId: receipt.assignmentId,
      controlSessionId: receipt.controlSessionId,
      status: receipt.status,
      at: receipt.at,
      bootId: receipt.bootId,
      eventId: receipt.eventId,
      receiptId: receipt.receiptId,
      assignmentEpoch: receipt.assignmentEpoch,
      sessionLifecycleEpoch: receipt.sessionLifecycleEpoch,
    }
    try {
      this.outbox.enqueue({ kind: 'worker_terminal_receipt', path: RECEIPT_PATH, body,
        sessionId: facts.controlSessionId, ticketId: facts.ticketId, assignmentId: facts.assignmentId,
        backendId: facts.backendId, callKey: receipt.receiptId,
        ...(known?.generations === undefined ? {} : { generations: known.generations }) })
    } catch (error) {
      process.stderr.write(`superagent node could not write a terminal receipt: ${
        error instanceof Error ? error.message : String(error)}\n`)
      return undefined
    }
    return receipt
  }

  /**
   * The facts a terminal receipt of one Worker may carry, when the node really knows them.
   *
   * The Session must be a Worker of an Assignment the node was told about, the generations must be there, and the machine
   * and the backend must be the ones this node really runs. A Session the node knows nothing about has no receipt: the
   * node never makes a number up, and it publishes no terminal fact of its own for it either.
   */
  private durableWorkerOf(sessionId: string): WorkerTerminalFacts | undefined {
    const known = this.sessionMetadata.get(sessionId)
    if (known === undefined) return undefined
    if (known.role !== 'worker') return undefined
    if (known.assignmentId === undefined || known.ticketId === undefined || known.ticketId === '') return undefined
    if (known.generations === undefined) return undefined
    return {
      nodeId: this.nodeId,
      backendId: known.backendId ?? this.adapter.backendId,
      ticketId: known.ticketId,
      assignmentId: known.assignmentId,
      controlSessionId: sessionId,
      assignmentEpoch: known.generations.assignmentEpoch,
      sessionLifecycleEpoch: known.generations.sessionLifecycleEpoch,
    }
  }

  /** The node's live status with the liveness a register or heartbeat command asked for. */
  private status(online: boolean): NodeStatus {
    // The backend's own id and the boot of this run are the node's own facts: the control plane checks a command's
    // target against the backend id and tells two runs of the node apart by the boot.
    return { ...this.adapter.nodeStatus(), nodeId: this.nodeId, backendId: this.adapter.backendId,
      online, at: this.now(), bootId: this.bootId }
  }

  /**
   * The backend a command names, checked against the one this port really runs.
   *
   * A command that names another backend is refused rather than carried out by this one: the work of a Ticket is bound
   * to a backend, and a node that ran it in another one would answer for a Session that does not exist there. A command
   * that names no backend keeps the older meaning — the node's own backend runs it.
   */
  private checkBackend(command: { backendId?: string }): void {
    const named = command.backendId
    if (named === undefined || named === '') return
    if (named !== this.adapter.backendId) {
      throw new NodeCommandError('invalid-command',
        `This node runs the backend ${this.adapter.backendId}, not the backend ${named}`)
    }
  }
}
