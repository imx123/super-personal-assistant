/**
 * The contract between the control plane and one execution node.
 *
 * The control plane owns business state (Project, Ticket, Assignment, authorization, audit); a node
 * only runs Sessions and reports facts. Backend-neutral on purpose: the same contract describes DSH
 * today and a Claude Code or Codex adapter later, so this module imports nothing — no `@deepseek-ai/*`,
 * no `src/core`, no `src/app`.
 *
 * Tool names stay plain strings. A `RoleProfile` selects them; the protocol does not copy the control
 * plane's `PM_TOOLS` or `WORK_TOOLS`, and it does not know what any tool does.
 */

/** Bumped only when a command or event shape changes incompatibly. */
export const NODE_PROTOCOL_VERSION = 1

/**
 * The capability a node advertises when it can interrupt one running turn of one Session.
 *
 * The capability is what keeps the change backward compatible: a node that does not advertise it never receives the
 * command, and the control plane says plainly that the node cannot interrupt a turn instead of pretending it did.
 */
export const NODE_CAPABILITY_TURN_INTERRUPT = 'turn-interrupt'

/**
 * The capability a node advertises when it can answer a question about one Session's own state.
 *
 * The capability is what keeps the change backward compatible: a node that does not advertise it is never asked, and the
 * control plane says plainly that the node cannot answer instead of guessing from an event it may have missed.
 *
 * **An inspection grants no right of its own.** It says what one Session is doing on one node; it never moves a Ticket, it
 * never starts a Worker and it never stands in for the receipt of a Worker that really ended.
 */
export const NODE_CAPABILITY_SESSION_INSPECT = 'session-inspect'

/**
 * The failure of a command whose outcome is unknown.
 *
 * A node that never answered may have carried the command out anyway: the receipt is missing, not negative. A refusal
 * is the opposite — the node answered and said no — and it keeps the plain error it always had. The control plane tells
 * the two apart, because a message whose receipt is missing may not be sent again and may not be given a fresh
 * authority, while a message the node refused is simply over.
 */
export class NodeUnconfirmedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message)
    this.name = 'NodeUnconfirmedError'
    if (options?.cause !== undefined) this.cause = options.cause
  }
}

/**
 * The report states a Worker may submit through the control plane's tool API.
 *
 * `waiting` is the Executor's own state — recorded when a Worker's turn ends with nothing to do — and is never a claim a
 * Worker makes. The control plane's HTTP route and the node's `control_report` schema share this list so they cannot drift.
 */
export const WORKER_REPORT_STATES = ['progress', 'ready', 'blocked', 'failed', 'dropped'] as const
export type WorkerReportState = (typeof WORKER_REPORT_STATES)[number]

/**
 * What a Session is for: a Project's PM, an Assignment's Worker, read-only reconnaissance, the Router, or the memory
 * manager.
 *
 * The Router is the one Session that belongs to no Project: it is the console's own conversation, and it names no
 * Assignment. It still gets a Session id, a token and a lifecycle of its own, so the same boundaries as every other
 * role apply to it.
 *
 * The manager is the other Session that belongs to no Project: a system role that reviews the memory candidates and
 * holds nothing else. It is woken on demand and holds the least privilege of any role here.
 */
export type SessionRole = 'pm' | 'worker' | 'scout' | 'router' | 'manager'

/**
 * How one read-only Git review of a Project's workspace ended.
 *
 * `ok` is a complete read and `truncated` a read whose diff was cut at the byte bound. `no-repository` is a workspace
 * that is not a Git repository at all, and `no-baseline` a repository without a commit, so there is nothing to compare
 * against. `refused` is a read the boundary refused: the workspace is not the root of its own repository, its real path
 * leaves the node root, or the repository's own configuration and layout are not the workspace's own. `timeout` is a Git
 * command that ran out of time, and `failed` one that failed otherwise.
 */
export type ReviewDiffStatus = 'ok' | 'truncated' | 'no-repository' | 'no-baseline' | 'refused' | 'timeout' | 'failed'

/**
 * What one read-only Git review of a Project's workspace found.
 *
 * The node produces it and the control plane relays it to the Project's PM. Every field is a fact about the workspace at
 * the moment it was read: the diff is a snapshot of a directory several Workers share, so it can never show which Worker
 * or Assignment changed a file.
 */
export interface ReviewDiffResult {
  /** How the read ended. */
  status: ReviewDiffStatus
  /** The workspace the read describes, as the node resolved it. */
  workspace?: string
  /** The commit the changes are compared against; absent when the repository has no commit yet. */
  baseline?: string
  /** The bounded diff text; empty when there is nothing to show. */
  diff?: string
  /** The files the diff touches, bounded. */
  files?: string[]
  /** How many files the diff touches, before the bound. */
  fileCount?: number
  /** The untracked files of the workspace: their names only, never their content. */
  untracked?: string[]
  /** How many untracked files the workspace has, before the bound. */
  untrackedCount?: number
  /** The whitespace problems the check found, one line each. */
  whitespace?: string[]
  /** Whether the whitespace check found nothing at all. */
  whitespaceClean?: boolean
  /**
   * Whether every part of the read finished.
   *
   * A Git command that failed or ran out of time leaves the answer incomplete: the file list may be short and the
   * whitespace check may have found nothing because it never ran. The answer says so instead of looking like a clean
   * workspace.
   */
  complete?: boolean
  /** Why the read ended the way it did; safe to show to a PM. */
  reason?: string
}

/** The backend that actually runs a Session. */
export const BACKEND_KINDS = ['dsh', 'claude', 'codex', 'android'] as const
export type BackendKind = typeof BACKEND_KINDS[number]
export const ANDROID_BACKEND_ID = 'android-native'

export function isBackendKind(value: unknown): value is BackendKind {
  return BACKEND_KINDS.some(kind => kind === value)
}

/** Lifecycle of one Session as the control plane tracks it. */
export type SessionStatus = 'starting' | 'idle' | 'running' | 'stopping' | 'stopped' | 'archived' | 'failed'

/**
 * An operator's own stop of one Session.
 *
 * The stop is a fact about the Session, not about the work it was doing: a PM Session that was stopped leaves its
 * Project, its Tickets and its Workers exactly as they were, and a Router Session that was stopped leaves every
 * Ticket and every PM Mandate exactly as it was. The record is durable, so an `ensure`, a message, a scheduled
 * task, a report or a reconnect that comes in later cannot quietly bring the Session back: only an explicit resume
 * does that.
 *
 * `requested` is the state of a stop the node has not confirmed — a refused, timed-out or lost stop keeps the
 * operator's intent and stays reconcilable. `confirmed` is written only when the node itself confirmed that the
 * Session is gone.
 */
export interface OperatorStop {
  /** When the operator asked for the stop. */
  at: string
  /** Who asked for it. */
  by: string
  /** Why, as the operator wrote it. */
  reason?: string
  /** `requested` until the node confirmed the stop; `confirmed` afterwards. */
  state: 'requested' | 'confirmed'
  /** When the node confirmed that the Session is gone. */
  confirmedAt?: string
  /** The redacted diagnostic of a stop the node did not confirm. */
  error?: string
}

/**
 * The control plane's record of one Session.
 *
 * `sessionId` is the control-plane primary key: stable, backend-independent, and what tools, audit and
 * handoffs refer to. `backendSessionId` is the backend's own resume id (a DSH session id, a Claude
 * conversation id, a Codex thread id). It exists so a node can resume the same conversation after a
 * restart; it never replaces `sessionId` and is never accepted as one.
 */
export interface SessionRecord {
  sessionId: string
  backendSessionId?: string
  projectId: string
  assignmentId?: string
  role: SessionRole
  nodeId: string
  /** Absolute path of the Session's workspace on its node; a location, not an identity. */
  workspace: string
  status: SessionStatus
  /**
   * The control-plane node generation the Session's last ensure was confirmed under.
   *
   * A generation changes when the control plane starts and whenever the node comes back from offline, so a record left
   * over from an earlier generation is re-ensured once instead of being returned as if the node still knew it. The
   * field is optional so records persisted before it existed still load and count as stale.
   */
  nodeGeneration?: string
  /** The authenticated Android process to which this Worker was dispatched. */
  androidBootId?: string
  /** A replacement Android process confirmed that it does not hold this Worker. */
  androidProcessLost?: true
  /**
   * Generation of the Session's current token, advanced by every refresh.
   *
   * A token carries the generation it was signed with: the control plane accepts only the current one for tools, and the
   * one immediately before it for a refresh. The field is optional so records persisted before generations load as 0.
   */
  tokenVersion?: number
  /** `RoleProfile.name` the Session was created with. */
  toolProfile: string
  model?: string
  /** ISO 8601 timestamp with an explicit offset. */
  createdAt: string
  updatedAt: string
  archivedAt?: string
  /**
   * When this Session's authority was revoked.
   *
   * A revoked Session keeps its record and its history, but no token may be issued for it again: the ordinary tool routes,
   * the refresh route, every re-ensure and every message refuse it. The field is optional, so a record persisted before
   * revocation existed loads as not revoked.
   */
  revokedAt?: string
  /** Why the authority was revoked, as the operator wrote it. */
  revokedReason?: string
  /**
   * The operator's own stop of this Session, when there is one.
   *
   * The field is optional, so a record persisted before an operator could stop a Session loads as not stopped. A
   * stopped Session is not a revoked one: its ownership and its permission boundary stay exactly as they were, and only
   * an explicit resume clears the marker.
   */
  operatorStop?: OperatorStop
}

/**
 * A reusable role definition the control plane sends when it creates a Session.
 *
 * `permission` is a control-plane tier, not a backend preset name: the node maps it onto whatever its
 * backend calls the same thing.
 */
export interface RoleProfile {
  /** Stable profile name, stored as `SessionRecord.toolProfile`. */
  name: string
  /** System prompt (or prompt template) the node installs for the Session. */
  prompt: string
  /** Tool names the role may call; the control plane owns the allowlist. */
  tools: readonly string[]
  /** Tool names explicitly denied; `deny` wins over `tools`. */
  deny: readonly string[]
  permission: string
  /** Model id within the backend; absent means the backend's or deployment's default. */
  model?: string
  /**
   * The tools this delegation holds, when it holds fewer than the role's own list.
   *
   * It is the Mandate's own narrowing, carried to the node by the control plane that owns it: a tool the role grants but
   * this list does not name is refused as a Mandate that was exceeded, not as a role that may not use it. Absent means the
   * delegation holds the role's whole tool set.
   *
   * The list is the control plane's own fact — the Ticket's Mandate — and never the caller's: a node trusts it because it
   * arrives on the control plane's own authenticated channel, not because the model asked for it.
   */
  mandateTools?: readonly string[]
}

/** What a node announces when it registers; `nodeId` must match the command envelope. */
export interface NodeRegistration {
  protocolVersion: typeof NODE_PROTOCOL_VERSION
  nodeId: string
  backend: BackendKind
  version: string
  capabilities?: readonly string[]
}

/**
 * What a node reports when the control plane explicitly asks for one Session's state.
 *
 * `status` is the node's own fact, never the control plane's last event: a lost event or a lost command
 * acknowledgement leaves the control plane guessing, and this is the answer that replaces the guess. `ready`
 * says whether the role profile and its tools finished installing; a Session can be `idle` while `ensure` is
 * still failing, so a status alone is not proof that the command succeeded.
 */
export interface RouterModel {
  provider: string
  model: string
}

export interface ConsoleRuntimeSettings {
  schedulerTickMs: number
  reconcileIntervalMs: number
  tokenRefreshGraceSeconds: number
  /** Whether the daily memory inspection runs on its own. */
  memoryMaintenanceEnabled: boolean
  /** The minute of the day, in UTC, the daily memory inspection is due at. */
  memoryMaintenanceMinuteOfDay: number
}

export interface RouterOptions {
  models: (RouterModel & { name: string })[]
  selected?: RouterModel
  usage?: RouterModel & { tokens: number; contextWindow?: number }
}

export const ROUTER_ATTACHMENT_BYTES = 48 * 1024
export const ROUTER_ATTACHMENT_COUNT = 4

/**
 * The four conditions of the Project Gate, as the node's tool schema names them.
 *
 * The names are the shared vocabulary of both sides: the node offers them in the schema of the Router's gate tool, and
 * the control plane reads a decision that names them. The order is fixed — a decision is judged condition by condition,
 * and the first one that fails is the reason the gate gives.
 */
export const PROJECT_GATE_CONDITIONS = [
  'multiple_independent_modules',
  'reasonable_decoupling',
  'genuine_parallelism',
  'benefit_outweighs_coordination',
] as const

/** One of the four conditions of the Project Gate. */
export type ProjectGateCondition = typeof PROJECT_GATE_CONDITIONS[number]

export interface RouterTextAttachment {
  name: string
  text: string
}

export interface SessionInspection {
  sessionId: string
  /** False when the node has no Session with this id. */
  found: boolean
  /** The node's current status; present when `found`. */
  status?: SessionStatus
  /**
   * The turn the Session runs right now, when the node knows one.
   *
   * The number is what an interrupt names, and it is the node's own fact: after a reconnect or a control-plane restart
   * it is the only way to learn which turn runs, so the interrupt never ends a turn that started in the meantime.
   */
  turn?: number
  /** The backend's own resume id, when the node knows it. */
  backendSessionId?: string
  /** Whether the role profile and tools finished installing; absent when the node does not track it. */
  ready?: boolean
  /** The installation or node error that left `ready` false. */
  error?: string
  routerOptions?: RouterOptions
}

/** Liveness of a node from the control plane's point of view. */
export interface NodeStatus {
  nodeId: string
  backend: BackendKind
  /**
   * The backend's own id inside this node, when the node names it.
   *
   * It is what tells two backends of one node apart, and it is what a command's own `backendId` is checked against: a
   * command that names another backend is refused rather than carried out by the wrong one. The field is optional, so a
   * node of an older version keeps working and its commands are simply not checked against it.
   */
  backendId?: string
  version: string
  online: boolean
  /** ISO 8601 timestamp with an explicit offset. */
  at: string
  capabilities?: readonly string[]
  /**
   * The id of this run of the node, when the node names it.
   *
   * A node restarts and counts its events from 1 again, so the numbers of two runs are told apart by this id: a number
   * that repeats after a restart is a new number, not a replay. The field is optional, so a node of an older version
   * keeps the older behaviour and the control plane falls back to the continuity of its own connection.
   */
  bootId?: string
}

/** Fields every command carries. */
interface CommandEnvelope {
  protocolVersion: typeof NODE_PROTOCOL_VERSION
  /** The node the command is addressed to. */
  nodeId: string
  /** Stable for one logical command; a node must execute a repeated key at most once. */
  idempotencyKey: string
  /** ISO 8601 timestamp with an explicit offset. */
  at: string
}

/**
 * Commands the control plane sends to a node, discriminated by `type`.
 *
 * Commands that create a Session carry that Session's short-lived `sessionToken`; the node hands it to
 * the Session's tools and never parses or logs it. `session.message` may carry the latest token too, so a
 * node can keep its proxy tools current; it is opaque there as well because a node has no signing secret.
 *
 * `review.diff` names a Project and nothing else: the node reads that Project's own workspace with a fixed, read-only
 * Git command set. It carries no path and no Git argument, so a caller can never point it at another directory or at a
 * command of its own.
 */
export type NodeCommand =
  | (CommandEnvelope & { type: 'node.register'; registration: MultiNodeNodeRegistration })
  | (CommandEnvelope & { type: 'node.heartbeat'; status: NodeStatus })
  | (CommandEnvelope & { type: 'project.bind'; projectId: string; workspace: string })
  | (CommandEnvelope & {
    type: 'pm.ensure'
    sessionId: string
    project: { id: string; title: string; goal: string }
    workspace: string
    profile: RoleProfile
    sessionToken: string
    prompt: string
  })
  | (CommandEnvelope & {
    type: 'worker.create'
    sessionId: string
    projectId: string
    assignmentId: string
    ticketId: string
    workspace: string
    profile: RoleProfile
    sessionToken: string
    prompt: string
  } & WorkerCreateExtension)
  | (CommandEnvelope & {
    /**
     * Ensure the Router Session.
     *
     * The Router belongs to no Project: the command names its own Session id and its own workspace, and the node keeps it
     * apart from every Project's Sessions. The command is additive — a node that does not know it refuses it, and an older
     * control plane never sends it — so the protocol version does not move.
     */
    type: 'router.ensure'
    sessionId: string
    workspace: string
    profile: RoleProfile
    sessionToken: string
    prompt: string
  })
  | (CommandEnvelope & {
    /**
     * Ensure the memory manager's Session.
     *
     * The manager belongs to no Project either: the command names its own Session id and its own workspace, and the node
     * keeps it apart from every Project's Sessions and from the Router's. The command is additive — a node that does not
     * know it refuses it, and an older control plane never sends it — so the protocol version does not move.
     */
    type: 'memory_manager.ensure'
    sessionId: string
    workspace: string
    profile: RoleProfile
    sessionToken: string
    prompt: string
  })
  | (CommandEnvelope & { type: 'session.message'; sessionId: string; text: string; sessionToken?: string
    inputIds?: readonly string[]; routerModel?: RouterModel })
  | (CommandEnvelope & { type: 'session.cancel'; sessionId: string; reason?: string })
  | (CommandEnvelope & {
    /**
     * Interrupt the Session's current turn, and only that turn.
     *
     * It is not a stop: the Session keeps its identity, its authority, its Assignment and its Ticket, and the messages
     * that wait for the next turn stay in the Session's inbox. Only the turn that runs right now is ended, and the node
     * answers after it saw that turn end.
     *
     * `turn` names the turn the caller believes is running. A node that is already running another turn refuses the
     * command instead of ending that one: a turn that started after the operator's request is not the turn the operator
     * asked to interrupt. The field is optional, and a node without it interrupts whichever turn it is running.
     *
     * The command is additive: a node that does not know it refuses it, and an older control plane never sends it, so
     * the protocol version does not move.
     */
    type: 'session.interrupt'
    sessionId: string
    reason?: string
    turn?: number
  })
  | (CommandEnvelope & { type: 'session.archive'; sessionId: string })
  | (CommandEnvelope & { type: 'session.inspect'; sessionId: string; routerDetails?: true })
  | (CommandEnvelope & { type: 'permission.set'; sessionId: string; permission: string })
  | (CommandEnvelope & { type: 'workspace.ensure'; projectId: string; workspace: string })
  | (CommandEnvelope & { type: 'review.diff'; projectId: string })
  /**
   * Ask the node whether it received one delivery.
   *
   * The command names the Session the delivery was for and the exact key the delivery was made under. The node answers
   * with {@link DeliveryEvidence}: what it can *prove* about that one key in that one Session.
   *
   * It is additive: a node that does not know it refuses the command, and an older control plane never sends it, so the
   * protocol version does not move.
   */
  | (CommandEnvelope & { type: 'delivery.evidence'; sessionId: string; deliveryKey: string })

/**
 * The envelope every event carries.
 *
 * `sessionId` and `projectId` identify what the event is about; node-scoped events (`node.status`)
 * carry empty strings there and an inert `role`, because a node has no Session. Consumers must route
 * on the envelope but never treat it as authority: authorization comes from a verified session token.
 */
interface EventEnvelope {
  protocolVersion: typeof NODE_PROTOCOL_VERSION
  nodeId: string
  sessionId: string
  projectId: string
  assignmentId?: string
  role: SessionRole
  /** Monotonic per node from 1; lets the control plane detect gaps and order events. */
  seq: number
  /**
   * The node's own `seq` of the event the control plane recorded, when the event came from a node.
   *
   * The control plane gives every recorded event a sequence of its own, because a node restarts and counts from 1 again.
   * That own sequence is the `seq` a client sees; the node's counter is kept here, so a node restart stays visible instead
   * of silently reusing a number. The control plane itself sets this field, and the node never sends it.
   */
  nodeSeq?: number
  /** ISO 8601 timestamp with an explicit offset. */
  at: string
}

/**
 * The Session statuses that end a Session's life.
 *
 * They are the statuses a node reports when a Session is really gone: `stopped` after a stop the backend carried out,
 * `archived` after an archive the backend made durable, and `failed` after the backend itself gave up. `stopping` is not
 * one of them — it is a transition, and a Session that is stopping is still there.
 *
 * The list is the protocol's own, so the node and the control plane cannot drift about what "the Session is over" means.
 */
export const WORKER_TERMINAL_STATUSES = ['stopped', 'archived', 'failed'] as const
/** One of the statuses that end a Session's life. */
export type WorkerTerminalStatus = (typeof WORKER_TERMINAL_STATUSES)[number]

/**
 * Whether a Session status ends the Session's life.
 *
 * The answer is what tells a terminal fact from an ordinary one: an ordinary status is a moment in the life of a Session
 * and may be replaced by the next one, while a terminal status is the end of it.
 */
export function isWorkerTerminalStatus(status: string): status is WorkerTerminalStatus {
  return (WORKER_TERMINAL_STATUSES as readonly string[]).includes(status)
}

/** Events a node reports, discriminated by `type`. A node reports facts; the control plane interprets them. */
export type NodeEvent =
  | (EventEnvelope & { type: 'node.status'; status: NodeStatus })
  | (EventEnvelope & {
    type: 'session.status'
    status: SessionStatus
    /**
     * The stable identity of the durable receipt of this terminal fact.
     *
     * A node that wrote the fact down before it published it names the receipt here, so the control plane recognises the
     * two as the very same fact: the live stream and the durable channel never apply it twice. The field is absent when
     * the node wrote no receipt — an ordinary status, a Session that is not a Worker's, or a node of an older version.
     */
    receiptId?: string
    /**
     * The durable receipt of this terminal fact, in full.
     *
     * The identity alone is not enough: the control plane has to compare the body of the fact with the body the durable
     * channel carries, or the first of the two would adopt the other's digest and a receipt that says another thing
     * would pass for the very same fact. The receipt travels with the event, so both channels are checked the same way:
     * the same node, the same backend, the same Assignment, the same life of the work and the same payload.
     *
     * The field is absent when the node wrote no receipt down — an ordinary status, a Session that is not a Worker's, or
     * a node of an older version. Such a status keeps the meaning it always had.
     */
    receipt?: WorkerTerminalReceiptRequest
  })
  | (EventEnvelope & {
    type: 'session.event'
    kind: 'message' | 'turn-start' | 'turn-end' | 'error' | 'usage' | 'guard.denial'
    /**
     * The event's own facts.
     *
     * A `turn-start` names the turn it opened and the Input ids it took; a `turn-end` names the turn it closed, why it
     * ended (`completed`, `aborted`, `blocked`, `error`, `max-tokens`, `interrupted`) and, for an `aborted` turn, the
     * `cause` that aborted it (`user` for a turn a person interrupted). The cause is what tells an interrupted turn from
     * one that failed on its own.
     *
     * A `guard.denial` carries the {@link GuardDenialFacts} of one call the node's own tool guard refused. It is a fact
     * about a refusal that already happened, never an instruction: the control plane counts it, and the model that made
     * the call is told about the refusal by the node itself.
     */
    data?: unknown
  })
  | (EventEnvelope & { type: 'session.inspected'; requestId: string; inspection: SessionInspection })
  | (EventEnvelope & { type: 'review.diff'; requestId: string; result: ReviewDiffResult })
  /**
   * The node's answer about one delivery.
   *
   * It answers the question that was asked — the exact key in the exact Session — and it answers with what the node can
   * prove, never with what it happens to remember. The request id echoes the key of the question, so the asking side can
   * match the answer to its own question and to nobody else's. The answer also names the Session and the exact key the
   * question was about: an answer that does not echo both is not an answer to this question, and the asking side treats it
   * as no answer at all rather than as a proof.
   */
  | (EventEnvelope & { type: 'delivery.evidence'; requestId: string; deliveryKey: string; evidence: DeliveryEvidence })
  | (EventEnvelope & { type: 'tool.call'; tool: string; args: unknown; toolCallId: string })
  | (EventEnvelope & {
    /**
     * The facts of one tool call the backend made, as the node reports them.
     *
     * The node pairs the call with its own result before it reports anything, so the fact says whether the call
     * succeeded and never carries the arguments of the call or the output of the tool.
     */
    type: 'tool.fact'
    fact: ToolFact
  })
  | (EventEnvelope & {
    type: 'schedule.run'
    /** The plan the run belongs to. */
    scheduleId: string
    /** The run's own id; the same slot of the same plan always has the same id. */
    runId: string
    /** How the run ended: `delivered`, `failed` or `interrupted`. */
    state: string
    /** Whether the node acknowledged the message. A lost confirmation is never a success. */
    acknowledged: boolean
    /** Why the run failed, when it did. */
    reason?: string
  })

/**
 * Authority for one tool call.
 *
 * Every field is derived from a verified session token. Tool arguments never supply these values, so a
 * model cannot widen its scope by naming another Session, Project or Assignment.
 */
export interface ToolContext {
  sessionId: string
  projectId: string
  assignmentId?: string
  role: SessionRole
  nodeId: string
  backend: BackendKind
  /** The invocation this context belongs to; absent when resolved outside a call. */
  toolCallId?: string
}

/** A tool invocation forwarded by a node or plugin; `sessionToken` is opaque to both. */
export interface ToolCall {
  protocolVersion: typeof NODE_PROTOCOL_VERSION
  /** Control-plane-issued token; see `session-token.ts`. Never log it. */
  sessionToken: string
  /** Plain tool name. The control plane, not the protocol, owns the catalogue. */
  tool: string
  args: unknown
  idempotencyKey: string
}

/** The result of one tool call. `ok: false` must carry `error`; `ok: true` may omit `result`. */
export interface ToolResult {
  ok: boolean
  result?: unknown
  error?: { code: string; message: string }
}

/**
 * The control plane's transport-neutral port to one execution node. HTTP, WebSocket, stdio or an
 * in-process FakeNode can implement it; the kernel only depends on this interface.
 */
export interface NodePort {
  send(command: NodeCommand): Promise<void>
  subscribe(listener: (event: NodeEvent) => void): () => void
  /**
   * Ask the node for a Session's current state instead of inferring it from events.
   *
   * Optional so an in-process or older transport still satisfies the port; a transport that implements it
   * gives the control plane the only loss-proof confirmation of a `starting` record.
   */
  inspect?(sessionId: string, routerDetails?: true): Promise<SessionInspection>
  /**
   * Ask the node what it can prove about one delivery.
   *
   * The question names the Session and the exact idempotency key. The answer is what the node can *prove* about that key
   * in that Session: a message it can show it holds, a turn it can show read it, a proof that it never got it, or
   * `unknown` when it cannot tell.
   *
   * Optional, so an older transport still satisfies the port. A transport that does not implement it answers `unknown`:
   * the absence of a way to ask is never a proof that the message was not received.
   */
  evidence?(sessionId: string, deliveryKey: string): Promise<DeliveryEvidence>
}

/**
 * The reason codes a permission denial may carry.
 *
 * They are the only reasons that count towards the escalation of a denial. Everything else — a node that is offline, a
 * token that may be refreshed, a model that sent a malformed argument, a command that exited with a non-zero status, a
 * network timeout, a person who stopped a Session, a Worker's own `blocked` report — is a fact about something else and
 * never becomes a denial.
 *
 * `ROLE_TOOL_DENIED` is a call for a tool the role may not use, `PROJECT_SCOPE_VIOLATION` a call that reaches outside the
 * Session's own Project, `MANDATE_EXCEEDED` a call that goes beyond the delegation the Session holds, and
 * `WORKSPACE_OUT_OF_BOUNDS` a call that reaches outside the Session's workspace or into Git's own metadata.
 */
export const GUARD_DENIAL_REASON_CODES = [
  'ROLE_TOOL_DENIED',
  'PROJECT_SCOPE_VIOLATION',
  'MANDATE_EXCEEDED',
  'WORKSPACE_OUT_OF_BOUNDS',
] as const

/** One reason a permission denial may carry. */
export type GuardDenialReasonCode = (typeof GUARD_DENIAL_REASON_CODES)[number]

/**
 * The structured facts of one call a guard refused.
 *
 * They are the only things the control plane counts. There is no free text here and no tool arguments: a denial is a fact
 * about a refusal, and the arguments of the refused call are the lower-trust data of a model that was already told no.
 *
 * `turnId` names the turn the call was made in, and it is what binds a refusal to the turn that produced it. It is
 * absent when the guard cannot name a turn, and the control plane then treats the refusal as a fact without a turn.
 *
 * `callId` is the stable identity the backend gave the call itself — the id of the tool invocation, not of the event
 * that carried it. It is what makes a replay of a refusal recognisable as the very same call: the same call always has
 * the same id, and another call never shares it.
 *
 * `backend` names the backend that decided the refusal. The control plane runs one backend, and a fact that claims
 * another one is not a fact about this work.
 */
export interface GuardDenialFacts {
  /** The tool the call was made for. */
  readonly toolName: string
  /** Why the guard refused it. */
  readonly reasonCode: GuardDenialReasonCode
  /** The turn the call was made in, when the guard knows it. */
  readonly turnId?: string
  /** The stable identity of the call the backend made. */
  readonly callId?: string
  /** The backend that decided the refusal. */
  readonly backend?: string
}

// === COORDINATION & MEMORY V1 ===

/**
 * How one tool call ended.
 *
 * `succeeded` is a call the backend carried out; `failed` is one it refused or that errored. It is the only thing about
 * a call that may be counted, and it is the backend's own answer rather than a guess: the node pairs the call with its
 * result before it reports the fact.
 */
export type ToolFactOutcome = 'succeeded' | 'failed'

/**
 * The facts of one tool call the backend made.
 *
 * They are the smallest set that says what happened without saying anything the model wrote: the tool's name, how the
 * call ended, the identity of the call itself and — for a call that changed a file inside the Session's own workspace —
 * the relative path it changed.
 *
 * The arguments of the call and the output of the tool are never part of a fact. A path is a *relative* path inside the
 * workspace the Session really works in, so it names a place in the work and not a place on the machine; a call whose
 * path cannot be attributed to that workspace carries no path at all.
 */
export interface ToolFact {
  /** The tool the call was made for. */
  readonly toolName: string
  /** How the call ended. */
  readonly outcome: ToolFactOutcome
  /** The stable identity of the call the backend gave it. */
  readonly callId: string
  /** The turn the call was made in, when the node knows one. */
  readonly turnId?: string
  /**
   * The backend that made the call, when the node names one.
   *
   * The control plane knows which backend it talks to, and a fact of another backend is not a fact about this work. The
   * field is optional, so a fact of an older node still reads.
   */
  readonly backend?: string
  /** The relative paths the call changed, when it changed files inside the workspace. */
  readonly changedPaths?: readonly string[]
}

/**
 * The capability a node advertises when it can answer a question about a delivery it was asked about.
 *
 * The capability is what keeps the change backward compatible: a node that does not advertise it is never asked, and the
 * control plane says plainly that the answer is unknown instead of pretending the message was not received.
 */
export const NODE_CAPABILITY_DELIVERY_EVIDENCE = 'delivery-evidence'

/**
 * What a node can prove about one delivery.
 *
 * `inbox` is a proof that the message is in the target's inbox: the node can show the message itself. `consumed_turn` is
 * a proof that a turn of the target read it — the stronger fact, and the only one that may ever be reported as a
 * consumption. `absent` is a proof that the message never arrived: the node looked in a place that holds the whole
 * history and found nothing there. `unknown` is everything else: the node cannot tell, the query is not supported, the
 * node is not there, or the answer would rest on a cache that a restart empties.
 *
 * `unknown` is the safe answer, and a node that cannot prove anything must say it: a missing cache entry is not a proof
 * that the message was never received.
 */
export type DeliveryEvidenceState = 'inbox' | 'consumed_turn' | 'absent' | 'unknown'

/**
 * One answer about one delivery.
 *
 * The state is the fact; the reason is the node's own bounded words about how it knows. There is no body of the message
 * here, no path and no credential: the answer says whether the delivery happened, never what it said.
 */
export interface DeliveryEvidence {
  /** What the node can prove. */
  readonly state: DeliveryEvidenceState
  /** Why the node answers this way, in its own bounded words. */
  readonly reason?: string
}

// === MULTI-NODE & ADAPTER V1 ===

/**
 * What one backend can really do.
 *
 * The four facts are the ones a caller needs before it offers an action: a running turn may be ended while the Session
 * itself lives on, a delivery is reported in two stages (the inbox took it, and a turn of the Session read it), a Session
 * may be resumed by the backend's own id after a restart, and the backend's workspace may be read with the read-only Git
 * review.
 *
 * Every field is the backend's own answer. A backend that cannot do a thing says `false` for it: nothing is assumed from
 * the name of a backend, and one backend of a kind never lends another its abilities. A backend whose receipt stops at the
 * inbox says `twoStageReceipt: false` rather than pretending that a turn read the message.
 */
export interface BackendCapabilities {
  /** The backend can end one running turn of one Session and keep the rest of the Session. */
  readonly turnInterrupt: boolean
  /** The backend proves both that a message is in the inbox and that a turn of the Session read it. */
  readonly twoStageReceipt: boolean
  /** The backend can resume a Session by the backend's own id after a restart. */
  readonly sessionResume: boolean
  /** The backend's workspace can be read with the read-only Git review. */
  readonly gitReviewDiff: boolean
}

/**
 * The capability a node advertises when its backend can resume a Session by the backend's own id.
 *
 * The capability is what keeps the promise checkable: a node that does not advertise it is never asked to resume, and the
 * control plane says plainly that the backend cannot instead of pretending a Session came back.
 */
export const NODE_CAPABILITY_SESSION_RESUME = 'session-resume'

/**
 * The capability a node advertises when its backend can serve the read-only Git review of a Project's workspace.
 *
 * A backend that cannot review its workspace never receives the review command, so a Project's PM is told that the
 * review is not available rather than shown an empty diff that looks like a clean workspace.
 */
export const NODE_CAPABILITY_GIT_REVIEW_DIFF = 'git-review-diff'

/**
 * The capability a node advertises when its backend reports a delivery in two stages.
 *
 * The capability is what tells the console which receipt to show: a node that advertises it may say that a turn of the
 * Session read the message, and a node that does not may only say that the message is in the inbox. The two are different
 * facts, and the second is never shown as the first.
 */
export const NODE_CAPABILITY_TWO_STAGE_RECEIPT = 'two-stage-receipt'

/**
 * The reason a command was refused because the backend cannot carry it out at all.
 *
 * It is its own code and never a general failure: a pure turn interrupt that the backend cannot do is refused with this
 * code, and it is never answered with a cancellation of the whole Session — that would end the Session the operator asked
 * to keep.
 */
export const NODE_ERROR_UNSUPPORTED_CAPABILITY = 'UNSUPPORTED_CAPABILITY'

/**
 * A command a node answered and refused.
 *
 * The node's own answer carries the reason and, when it has one, the code of the refusal: a backend that cannot end a turn
 * refuses with `unsupported-capability`, and the control plane turns that into the {@link NODE_ERROR_UNSUPPORTED_CAPABILITY}
 * a caller can act on. A refusal is the opposite of a lost answer: the node said no, and the command did not happen.
 */
export class NodeRefusalError extends Error {
  constructor(readonly code: string | undefined, message: string) {
    super(message)
    this.name = 'NodeRefusalError'
  }
}

/**
 * The identity of one runtime backend Session.
 *
 * A backend's own session id is only meaningful inside the backend that handed it out: two adapters may answer with the
 * very same string, and two nodes may run the same kind of backend with the same ids. The whole tuple is therefore the
 * identity, and every index of a runtime Session is keyed by it.
 */
export interface BackendSessionKey {
  /** The node the backend runs on. */
  readonly nodeId: string
  /** The backend the Session runs in, inside that node. */
  readonly backendId: string
  /** The backend's own id for the Session. */
  readonly backendSessionId: string
}

/**
 * What a node's advertised capability names say about the backend behind it.
 *
 * The names are the wire form of {@link BackendCapabilities}: a node says which of them it offers, and the matrix is read
 * back from that list. A name that is not there is a capability the node does not claim, and the matrix says so.
 */
export function backendCapabilitiesOf(names: readonly string[] | undefined): BackendCapabilities {
  const offered = new Set(names ?? [])
  return {
    turnInterrupt: offered.has(NODE_CAPABILITY_TURN_INTERRUPT),
    twoStageReceipt: offered.has(NODE_CAPABILITY_TWO_STAGE_RECEIPT),
    sessionResume: offered.has(NODE_CAPABILITY_SESSION_RESUME),
    gitReviewDiff: offered.has(NODE_CAPABILITY_GIT_REVIEW_DIFF),
  }
}

// === MULTI-NODE ROUTING V1 ===

/**
 * The fact of one run of a node.
 *
 * A node restarts, and after a restart its own event counter starts from 1 again. The boot id is what tells two runs of
 * the same node apart, so an upstream cursor may be kept per node **and** per boot: a number that repeats after a
 * restart is a new number, not a replay of an old one.
 *
 * The field is optional everywhere: a node that does not report a boot id keeps the older behaviour, and the control
 * plane falls back to the continuity of its own connection.
 */
export interface NodeBootFact {
  /** The id of this run of the node; it changes when the node restarts. */
  readonly bootId?: string
}

/** The status a node reports, with the boot it reports from. */
export type MultiNodeNodeStatus = NodeStatus & NodeBootFact

/** The registration a node sends, with the boot it registers from. */
export type MultiNodeNodeRegistration = NodeRegistration & NodeBootFact

/**
 * The extension of the `worker.create` command that names the target of the work.
 *
 * A Worker of an independent Ticket runs on a node the control plane chose, and the two machines do not share a file
 * system: the control plane cannot name a directory the node would understand. It names a **logical workspace key**
 * instead (`standalone/<ticketId>`), and the node resolves it against its own root.
 *
 * The fields are optional: a command without them keeps the older meaning — the node's own default backend and the
 * absolute workspace the command already carried.
 */
export interface WorkerCreateExtension {
  /** The logical workspace of the Session, as the control plane names it. */
  readonly logicalWorkspaceKey?: string
  /** The backend inside the node that runs the Session. */
  readonly backendId?: string
  /**
   * The generations of the work, as the control plane counted them when it dispatched it.
   *
   * They are numbers and identifiers, never a credential: a node that holds them can prove that the work it is carrying
   * belongs to *this* Assignment and to *this* life of it, even after it was away long enough for every token it had to
   * run out. A command without them keeps the older meaning — the node knows no generation and says nothing.
   */
  readonly generations?: WorkerGenerations
}

/**
 * The generations of one piece of work.
 *
 * A piece of work belongs to a life: the Assignment it runs, the Session that runs it and the credential that Session
 * held. Every one of them is counted, and a fact produced under one of them may only be delivered under the very same
 * ones. The numbers travel with the work so a node that comes back after a long disconnection can still prove which life
 * its fact belongs to.
 *
 * The credential generation may be **older** than the one the Session holds now: a token that was rotated while the node
 * was away does not make the work stale, and a durable fact produced under the older credential is still a fact about the
 * same work. The other two may not: a replaced Assignment or a new life of the same Session is a different work.
 */
export interface WorkerGenerations {
  /** The lifecycle generation of the Assignment the work runs. */
  readonly assignmentEpoch: number
  /** The lifecycle generation of the Session that runs the work. */
  readonly sessionLifecycleEpoch: number
  /** The credential generation the Session held when the work was dispatched. */
  readonly toolTokenVersion: number
}

/**
 * One file a Worker produced, as the node reports it.
 *
 * The reference is a *name*, never a path: it says which node holds the file, in which logical workspace and under which
 * relative name. It never carries an absolute path and never carries a URL, so a report cannot point a reader at a file
 * outside the workspace it belongs to.
 *
 * The size, the hash and the timestamps are the facts a reader checks the file against. The control plane re-derives
 * them itself when it can, and never believes a hash it did not compute.
 */
export interface ArtifactRef {
  /** The node that holds the file. */
  readonly nodeId: string
  /** The logical workspace the file belongs to. */
  readonly logicalWorkspaceKey: string
  /** The name of the file, relative to the workspace root. */
  readonly relativePath: string
  /** The size of the file in bytes. */
  readonly sizeBytes: number
  /** The SHA-256 of the file's content, in lower-case hex. */
  readonly sha256: string
  /** When the file was last written, as an ISO 8601 timestamp. */
  readonly updatedAt: string
}

/**
 * How a delivery was received.
 *
 * The two stages are different facts and are never merged: `inbox` is a proof that the message waits in the target's
 * inbox, and `consumed` is a proof that a turn of the target read it. A backend that cannot prove the second stage says
 * `inbox` and nothing more — the console shows the stage it really has.
 */
export type DeliveryMode = 'inbox' | 'consumed' | 'unknown'

/** The extension of the event envelope that names the backend behind the fact. */
export interface NodeBackendFact {
  /** The backend inside the node that produced the fact. */
  readonly backendId?: string
}

/** The event envelope, with the backend the fact came from. */
export type MultiNodeEventEnvelope = EventEnvelope & NodeBackendFact

/**
 * The Session record, with the backend the Session runs in.
 *
 * A node may run more than one backend, and the name of the backend is what tells two Sessions apart inside one node.
 * The field is optional, so a record persisted before the binding existed loads as a Session of the control plane's own
 * backend.
 */
export type MultiNodeSessionRecord = SessionRecord & { readonly backendId?: string }

// === MULTI-NODE OUTBOX & TOKEN EXCHANGE V1 ===

/**
 * The codes a refused node exchange answers with.
 *
 * They are stable, because a node has to be able to tell them apart: a stale generation may become current again after a
 * reconnect, while a withdrawn authority never does. A node keeps a permanently refused entry in its dead-letter
 * directory and never writes anything over the control plane's state with it.
 */
export const NODE_EXCHANGE_STALE_GENERATION = 'STALE_GENERATION'
export const NODE_EXCHANGE_PERMISSION_REVOKED = 'PERMISSION_REVOKED'
export const NODE_EXCHANGE_TARGET_NOT_FOUND = 'TARGET_NOT_FOUND'
/**
 * The code of a refused node exchange whose key is already recorded with another payload.
 *
 * It is its own code because it is neither a stale generation nor a withdrawn authority: the call happened, and it said
 * something else. A node may not carry that one over the one that was recorded.
 */
export const NODE_EXCHANGE_PAYLOAD_CONFLICT = 'PAYLOAD_CONFLICT'

/** The code of a refused node exchange. */
export type NodeTokenExchangeCode =
  | typeof NODE_EXCHANGE_STALE_GENERATION
  | typeof NODE_EXCHANGE_PERMISSION_REVOKED
  | typeof NODE_EXCHANGE_TARGET_NOT_FOUND
  | typeof NODE_EXCHANGE_PAYLOAD_CONFLICT

/**
 * What a node asks for when its Session token ran out while it was away.
 *
 * The body names the work, never the authority: the node proves which node it is with its own connection credential, and
 * the control plane checks the rest against its own records. The generations are what makes the request about *this*
 * Assignment and not about another one that took its place.
 *
 * **All three generations are required.** The exchange route is new, so no deployment ever relied on a weaker shape of
 * it, and a request that leaves a number out says nothing about the life it is about: a `0` is a generation of its own and
 * is only right when the work really is in generation `0`.
 */
export interface NodeTokenExchangeRequest {
  /** The node the caller claims to be; it must be the node whose credential was presented. */
  readonly nodeId: string
  /** The backend inside that node that runs the Worker. */
  readonly backendId: string
  /** The Ticket the Worker runs. */
  readonly ticketId: string
  /** The Assignment the Worker runs. */
  readonly assignmentId: string
  /** The control-plane Session of that Worker. */
  readonly controlSessionId: string
  /** The lifecycle generation the node believes the Assignment is in. */
  readonly assignmentEpoch: number
  /** The lifecycle generation the node believes the Session is in. */
  readonly sessionLifecycleEpoch: number
  /** The credential generation the node believes it holds. */
  readonly toolTokenVersion: number
}

/**
 * What a node asks when it cannot tell whether a report it sent was ever applied.
 *
 * The question is about one call and nothing else: the node names the work, the call and the very body it sent, and the
 * control plane answers with what its own ledger holds. The route never applies anything and never hands out a
 * credential — it can only say that the very same call was already recorded with the very same payload.
 */
export interface NodeReportConfirmRequest {
  /** The node the caller claims to be; it must be the node whose credential was presented. */
  readonly nodeId: string
  /** The backend inside that node that runs the Worker. */
  readonly backendId: string
  /** The Ticket the report was about. */
  readonly ticketId: string
  /** The Assignment the report was about. */
  readonly assignmentId: string
  /** The id of the original call; the same call is always the same call. */
  readonly callKey: string
  /** The very body the node sent, so the control plane can compare the payload itself. */
  readonly body: Record<string, unknown>
}

/**
 * The answer to the question above.
 *
 * `accepted` says that the very same call was already recorded with the very same payload — so the report is a fact the
 * control plane already holds, and the node may let it go. `accepted: false` says that it does not hold it, which is not
 * a refusal of anything: the report may still be on its way.
 */
export interface NodeReportConfirmAnswer {
  /** Whether the very same call was already recorded with the very same payload. */
  readonly accepted: boolean
}

/**
 * The answer of a granted exchange: a fresh Session token and the moment it runs out.
 *
 * The token is an ordinary Worker token: it opens the ordinary tool routes, under the ordinary rules, and it expires like
 * every other one. The exchange grants no capability of its own.
 */
export interface NodeTokenExchangeAnswer {
  /** The new Session token. */
  readonly token: string
  /** When the token runs out, as an ISO 8601 timestamp. */
  readonly expiresAt: string
}

/**
 * The counts of one node's own outbox, as the node reports them.
 *
 * The counts are facts about the node's own directory and never carry a body, a path or a credential: an operator reads
 * how much is waiting and how much was kept for them, and nothing else.
 */
export interface NodeOutboxCounts {
  /** How many entries are waiting to be handed over. */
  readonly pending: number
  /** How many entries were kept because the control plane refused them for good. */
  readonly deadLettered: number
}

/**
 * What a node hands over when a Worker Session really ended.
 *
 * It is the durable copy of one terminal fact, and it is the node's own word: the node that ran the Worker says which
 * machine ran it, which work it ran and which life of that work it belonged to. The control plane checks every name
 * against its own records before it applies anything — the receipt may only ever say what the node already knew.
 *
 * **The generations travel with it.** The Assignment's generation and the Session's lifecycle are the two numbers that say
 * *which* work this is; a receipt of an older life is refused rather than applied to the life that replaced it. The
 * credential generation is deliberately absent: a terminal fact outlives the token that carried it, and the receipt opens
 * no route of its own.
 *
 * **The identity is stable.** `receiptId` names the fact and the event that carried it: the very same receipt delivered
 * twice is recognised as the very same receipt, and a receipt that claims the same identity with another body is a
 * conflict. The node's own run and its own event number are part of it, so two different terminal events stay two facts.
 */
export interface WorkerTerminalReceiptRequest {
  /** The node the caller claims to be; it must be the node whose credential was presented. */
  readonly nodeId: string
  /** The backend inside that node that ran the Worker. */
  readonly backendId: string
  /** The Ticket the Worker ran. */
  readonly ticketId: string
  /** The Assignment the Worker ran. */
  readonly assignmentId: string
  /** The control-plane Session of that Worker. */
  readonly controlSessionId: string
  /** The terminal status the node reported. */
  readonly status: WorkerTerminalStatus
  /** When the node reported it, as an ISO 8601 timestamp. */
  readonly at: string
  /** The id of this run of the node; it changes when the node restarts. */
  readonly bootId: string
  /** The node's own number of the event that ended the Session. */
  readonly eventId: number
  /** The stable identity of this receipt. */
  readonly receiptId: string
  /** The lifecycle generation of the Assignment the Worker ran. */
  readonly assignmentEpoch: number
  /** The lifecycle generation of the Session that ran it. */
  readonly sessionLifecycleEpoch: number
}

/**
 * The answer to a receipt.
 *
 * `accepted` says that the receipt is one this control plane holds — either because it applied it just now or because it
 * already held it. `applied` says that this very delivery changed something: a receipt that was already applied is
 * accepted and changes nothing.
 */
export interface WorkerTerminalReceiptAnswer {
  /** Whether the receipt is one this control plane holds. */
  readonly accepted: boolean
  /** Whether this delivery changed the control plane's state. */
  readonly applied: boolean
}
