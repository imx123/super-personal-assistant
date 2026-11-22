/** Domain model of a proactive agent: the concepts and their invariants, independent of any source, policy, or executor. */
import type { Reason } from './reasons.ts'

/** Actor identity in the source's own vocabulary; Policy decides which actors may originate work on that Source. */
export interface ActorRef { source: string; id: string }
/** Thread identity; the rule that derives `id` from a native event belongs to the source. */
export interface ThreadRef { source: string; id: string }
/** Write-only address on a thread; the address format belongs to the source. */
export interface ChannelRef { source: string; thread: string; address: Record<string, string> }

/** Stable key of a thread across the whole domain. */
export const threadKey = (ref: ThreadRef): string => `${ref.source}:${ref.id}`
/**
 * Normalizes valid timestamps to `Date#toISOString` form so stored timestamps compare lexicographically in memory and SQL;
 * values that do not parse as a timestamp are returned unchanged.
 */
export function isoTime(value: string): string {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : value
}

/** One immutable event produced by a source. `text` and `meta` are untrusted external data. */
export interface Trigger {
  id: string
  source: string
  /** Every thread the trigger belongs to; the first (`threads[0]`) is the primary thread that hosts its evaluation. */
  threads: ThreadRef[]
  actor: ActorRef
  /** Source-declared: the event was written by a person rather than a bot, CI, or this agent. */
  human: boolean
  /** Source-declared: the sender addressed the agent, by mentioning it or in a direct message to it. */
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  channel?: ChannelRef
  url?: string
  /** Source-native details for adapters; the core never interprets them. */
  meta: Record<string, unknown>
}

/** Where a trigger went after intake; it grants nothing, but decides who decides a person's follow-up (see `followupOwners`). */
export interface TriggerDisposition {
  /** Rejected by the source scope filter before entering the domain, for the Source's reason. */
  filtered?: Reason
  evalId?: string
  decisionId?: string
  /**
   * The tickets it reached, by subscription fan-out or attached by the main Session; a ticket that ended or could not resume
   * without its worker taking it up no longer counts.
   */
  fanout: string[]
  /** The tickets of `fanout` it reached only on a Thread their Executor follows for context, which makes it none of theirs. */
  context?: string[]
  /** A person, or the main Session for a message no ticket decides, sent it to Eval again; a hand-back does not set it. */
  requeued?: true
  /** The tickets whose Executor handed it back as beyond the ticket, each once, with why; it goes to Eval once none decides it. */
  handbacks?: { ticketId: string; reason: string; at: string }[]
  /** The tickets whose Executor acknowledged it or answered it, taking it up as within the ticket. */
  acked?: string[]
  at: string
}
/** What deciding a follow-up's owners reads: the stored tickets, Threads and dispositions, as the Store and the core keep them. */
export interface FollowupRecords {
  tickets: { get(id: string): Ticket | undefined }
  threads: { get(key: string): Thread | undefined }
  triggers: { disposition(id: string): TriggerDisposition | undefined }
}
/**
 * The tickets whose worker decides a person's follow-up: those it reached on their own Threads that can still decide it
 * and did not hand it back. A ticket can while it is live, also once a person dropped its Subscription to the Thread, and
 * while it is ended, not by a person, with the Trigger waiting to resume it. None once a person sent it to Eval, or while
 * an Eval holds it, which an earlier version may have queued. While a ticket owns it, the message goes to no Eval, and the
 * main Session may only stop the work on it.
 */
export function followupOwners(trigger: Pick<Trigger, 'id' | 'human' | 'threads'>, records: FollowupRecords): string[] {
  if (!trigger.human) return []
  const disposition = records.triggers.disposition(trigger.id)
  if (!disposition || disposition.requeued) return []
  // The disposition alone rules most messages out, so a Thread or a ticket is read only for one that may have an owner.
  const returned = new Set(disposition.handbacks?.map(item => item.ticketId))
  const reached = disposition.fanout.filter(id => !returned.has(id) && !disposition.context?.includes(id))
  if (!reached.length || records.threads.get(threadKey(trigger.threads[0]!))?.evaluating?.triggerIds.includes(trigger.id)) return []
  return reached.filter(id => {
    const ticket = records.tickets.get(id)
    return !!ticket && !ticket.archived && (liveTicket(ticket) || (ticket.ended?.by !== 'human' && ticket.ended?.outcome !== 'handedOff'
      && ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === trigger.id && ticket.undelivered.includes(input.id))))
  })
}
/**
 * Whether a Decision settled what a person's message asks for: a stop on it, taken or refused, decides only that ticket's
 * work, routing it to a ticket leaves it to that ticket's worker, and an unavailable one decided nothing.
 */
export const settled = (decision: Pick<Decision, 'kind' | 'reason'>): boolean => !['stop', 'unavailable'].includes(decision.kind)
  && !decision.reason.some(reason => ['stopNotExplicit', 'stopUnknown', 'routed'].includes(reason.code))

export type Strength = 'explicit' | 'inferred'
/** The cells of a receiving scope's row in the admission table, by whether the sender is listed and addresses the agent. */
export type AdmissionCell = 'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed'
/**
 * Whether proactive candidates are assessed and accepted (`auto`), still assessed so Decisions record what they would accept
 * (`would_accept`) without accepting (`observe`), or not admitted (`off`).
 */
export type AcceptMode = 'off' | 'observe' | 'auto'
/** Where a Mandate's Trigger was received: its Source, its receiving scope as the Source recorded it, and its admission row. */
interface Received { source?: string; scope?: Record<string, unknown>; row?: string }
/**
 * How the gate admitted the Trigger a Mandate came from, which `revalidate` re-checks (see `docs/002`):
 * - `addressed`: a sender on the Source's list addressed the agent;
 * - `followup`: a message on a Thread that has tickets;
 * - `admission`: the cell of the receiving scope's admission row; `observation` when it made an inferred candidate under
 *   an accept mode;
 * - `listed`: accepted before Mandates recorded their basis, from a sender who must still be on the list; `authority` is
 *   what an earlier version recorded instead.
 * `sender` names the allowed sender at acceptance time, and `rules` the rules an assessment matched.
 */
export type MandateBasis = Received & { sender?: string; rules?: string[] } & (
  | { via: 'addressed'; addressed: 'mention' | 'direct' }
  | { via: 'followup'; authority?: string }
  | { via: 'admission'; cell: AdmissionCell; addressed?: 'mention' | 'direct'; observation?: { mode: AcceptMode } }
  | { via: 'listed'; addressed?: 'mention' | 'direct'; observation?: { mode?: AcceptMode }; authority?: string }
  /** A message of a bot on its Source's bot list: an inferred candidate at most, never an explicit request or a stop. */
  | { via: 'bot'; addressed?: 'mention' | 'direct'; observation: { mode: AcceptMode } }
  /**
   * A Ticket its Project's PM created through the internal Source: the PM Mandate authorizes it, so revalidation accepts
   * it without looking at an external allowed list.
   */
  | { via: 'delegated'; projectId: string; pmSessionId?: string }
)

/** Immutable authorization produced by an accept decision; execution is bounded by it and it never changes. */
export interface Mandate {
  strength: Strength
  policyVersion: string
  /** How the gate admitted it, for re-validation and audit. */
  basis: MandateBasis
  actor: ActorRef
  scope: string
  /**
   * The Executor tools this work may use, a subset of WORK_TOOLS; absent means every work tool. It narrows tool
   * visibility only: it is not a filesystem or permission sandbox.
   */
  allowTools?: string[]
}
/**
 * The work tools an Executor Session may hold: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. `Mandate.allowTools` may only narrow this set, and an Executor's subagents inherit the same narrowing.
 */
export const WORK_TOOLS: readonly string[] = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output',
  'job_list', 'job_kill', 'web_search', 'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message',
  'list_agents', 'interrupt_agent']
/**
 * What the Router delegates to a Project's PM: a project-level Mandate, not a Ticket's. It carries the same gate
 * authorization as a Ticket Mandate, and names the Project it manages and the goal it is for.
 */
export interface PMMandate extends Mandate {
  /** The Project whose management this Mandate delegates. */
  projectId: string
  /** What the Project is to achieve, as the Router stated it when it created the Project. */
  goal: string
}
/** A PM's latest report on its Project, kept until its next report. */
export interface ProjectReport { summary: string; at: string }
/** A Project-level note for its PM's next turn: a child Worker Session archive/restore, or recovery from a hard pause. */
export interface ProjectNote {
  id: string
  at: string
  kind: 'workerArchived' | 'workerRestored' | 'resumedFromHard'
  ticketId?: string
  sessionId?: string
  text: string
}
/**
 * A Project the Router created from one of its Triggers, and the PM Session that manages it: a small Router inside the
 * Project. It has a goal, its PM Mandate, the PM's latest report, and the Tickets its PM created (by `projectId`).
 */
export interface ProjectProfile {
  id: string
  title: string
  goal: string
  /** Directory selected at creation for an independent control-plane Project. */
  workspace?: string
  /** Active Projects create Tickets; paused ones keep their existing Tickets but create no new one; ended ones are read-only history. */
  status: 'active' | 'paused' | 'ended' | 'archived'
  /** How a paused Project stops work: soft lets running Assignments finish, hard stops them now. */
  pauseMode?: 'soft' | 'hard'
  /** The status an archived Project returns to when it is unarchived. */
  archivedFrom?: 'active' | 'paused'
  /** The `project` Decision that created it. */
  decisionId: string
  /** The Session id of its PM, `pm-<projectId>`. */
  pmSessionId: string
  mandate: PMMandate
  /** The latest report its PM recorded, if any. */
  latestReport?: ProjectReport
  /** Notes the PM reads with its next prompt; cleared once that prompt is composed. */
  pendingNotes?: ProjectNote[]
  createdAt: string
  updatedAt: string
}
/** The PM Session id of a Project: deterministic, so a retried creation reaches the same Session. */
export const pmSessionId = (projectId: string): string => `pm-${projectId}`
/**
 * The Worker Session id of a Ticket: `worker-<ticketId>` for its first Worker, and `worker-<ticketId>-h<seq>` after
 * `seq` handoffs to a new Worker, which keep the same Ticket, Mandate and worktree.
 */
export const workerSessionId = (ticketId: string, handoff = 0): string =>
  handoff > 0 ? `worker-${ticketId}-h${handoff}` : `worker-${ticketId}`
/** The Ticket a Worker Session id names, with or without a handoff suffix, or undefined for a Session that is not a Worker's. */
export function ticketOfSession(sessionId: string): string | undefined {
  if (!sessionId.startsWith('worker-')) return undefined
  const rest = sessionId.slice('worker-'.length)
  const handedOff = /^(.*)-h\d+$/.exec(rest)
  return handedOff ? handedOff[1] : rest
}
/**
 * The Session id an Assignment's Worker runs in.
 *
 * The control plane's own id is what it reads: the name the Assignment carries under `controlSessionId`, the mirrored
 * older name `sessionId` a record persisted before the rename still carries, and — for an Assignment recorded before
 * handoffs, which carries neither — the base Session it ran in.
 */
export const assignmentSessionId = (ticketId: string, assignment: Pick<Assignment, 'controlSessionId' | 'sessionId'>): string =>
  assignment.controlSessionId ?? assignment.sessionId ?? workerSessionId(ticketId)
/** The Session id of a Ticket's latest Assignment, which is the Worker's current one. */
export function latestSessionId(ticket: Pick<Ticket, 'id' | 'assignments'>): string {
  const assignment = latestAssignment(ticket)
  return assignment ? assignmentSessionId(ticket.id, assignment) : workerSessionId(ticket.id)
}
/**
 * Every Worker Session a Ticket had: its base Session and those of its Assignments and Handoffs, so archiving, pausing or
 * shutting down a Ticket reaches the old Sessions a handoff left behind.
 */
export function workerSessionsOf(ticket: Pick<Ticket, 'id' | 'assignments' | 'handoffs'>): string[] {
  const sessions = [...ticket.assignments.map(assignment => assignmentSessionId(ticket.id, assignment)),
    ...(ticket.handoffs ?? []).flatMap(handoff => [
      handoff.from.ticketId === ticket.id ? handoff.from.sessionId : undefined,
      handoff.to.ticketId === ticket.id ? handoff.to.sessionId : undefined]).filter((id): id is string => !!id)]
  return [...new Set([workerSessionId(ticket.id), ...sessions])]
}
/** The Project a PM Session id names, or undefined for a Session that is not a Project's PM. */
export const projectOfSession = (sessionId: string): string | undefined =>
  sessionId.startsWith('pm-') ? sessionId.slice('pm-'.length) : undefined
/** A Thread a child Ticket subscribes to when its PM creates it, read for context only when `contextOnly` is true. */
export interface ProjectTicketThread { key: string; contextOnly?: boolean }
/**
 * One Ticket a Project's PM asks the Engine to create: its title and goal, an optional narrower scope, a routing note, a
 * worktree name, and the external Threads it subscribes to. A request is atomic: if one task is invalid, none is created.
 */
export interface ProjectTicketTask {
  title: string
  goal: string
  scope?: string
  note?: string
  worktree_name?: string
  /** Worker tools to allow; omitted or empty means the PM Mandate's list, or every work tool when it has none. */
  allow_tools?: string[]
  threads?: ProjectTicketThread[]
}

/** Active trigger evaluation on a thread; at most one exists per thread. */
export interface Evaluation {
  id: string
  threadKey: string
  triggerIds: string[]
  /** The admissible Trigger that gave the batch its strength, which a ticket the Eval starts takes as its origin. */
  primary?: string
  strength: Strength
  /** Actor and gate basis of the strongest admissible trigger; they seed the mandate on accept. */
  actor: ActorRef
  basis: MandateBasis
  policyVersion: string
  startedAt: string
  /** Timestamp when the candidate reached the assessor's Session; it cannot expire before, and its deadline counts from then. */
  delivered?: string
  /** Expiration timestamp, counted from delivery (or from start until delivered); a processing pause shifts it forward by the pause duration. */
  deadline: string
  /** Timestamp when processing pause began; resuming shifts `deadline` forward by the pause duration; cleared on resume. */
  pausedAt?: string
}

/** Thread aggregate: consistency boundary of eval, holder of subscriptions and decision history. */
export interface Thread {
  key: string
  ref: ThreadRef
  createdAt: string
  /** Time of the newest trigger on the thread. */
  lastAt?: string
  /** Tickets subscribed to this thread; live ones receive every trigger as context through fan-out. */
  subscriptions: string[]
  /**
   * The subscribed tickets whose Executor follows the thread for read-only context, such as an Issue or another pull request
   * it found: its messages reach them, but grant nothing, and a person's message there resumes none of them that ended.
   */
  context?: string[]
  /** Keys of threads that shared a trigger with this one; context only. */
  correlated: string[]
  /** Triggers waiting for the next eval (debounce buffer). */
  pending: string[]
  evaluating?: Evaluation
  /** How many Evals of its queued Triggers expired in a row, each of which queued them again; a Decision clears it. */
  expired?: number
  /**
   * Source-native attributes needed by channels or readers (for example a Feishu thread id). Its Source may also describe
   * the thread for people: `label`, a display name, and `facts`, a {@link ThreadFacts} map.
   */
  meta: Record<string, unknown>
}
/** Text in both interface languages, or the same text in both. */
export type Text = string | { zh: string; en: string }
/** One fact a Source states about its thread, such as an issue number or a CI result; `problem` marks one that needs a person. */
export interface ThreadFact { label?: Text; value: Text; problem?: true }
/** A thread's facts by id, ordered for display; each writer owns its fact ids. */
export type ThreadFacts = Record<string, ThreadFact>

export type DecisionKind = 'ignore' | 'accept' | 'reopen' | 'stop' | 'unavailable' | 'project' | 'delegated'
/** Outcome of one eval, recorded on the thread. */
export interface Decision {
  id: string
  evalId: string
  threadKey: string
  triggerIds: string[]
  policyVersion: string
  at: string
  kind: DecisionKind
  /** Why, by code: one reason, or one for each Trigger of the batch it concerns. */
  reason: Reason[]
  strength: Strength
  /** The Ticket a `delegated` Decision created, which it requires; no other Decision kind requires it. */
  ticketId?: string
  /** The Project a `project` or `delegated` Decision belongs to; a `project` Decision has no `ticketId`. */
  projectId?: string
  /** The decision's Mandate: a Ticket's for `accept` and `delegated`, the Project's PM Mandate for `project`. */
  mandate?: Mandate
  /** Assessor-supplied audit data (rule assessments, direction, evidence). */
  audit?: Record<string, unknown>
  /** A person dismissed the problem an unavailable Decision shows. */
  dismissed?: true
}

export type AssignmentState = 'pending' | 'running' | 'ended'
/**
 * What an Assignment reports: work is in progress (`progress`), its worker waits for a Trigger (`waiting`), a result is
 * ready (`ready`), a person must act to unblock or recover it (`blocked` or `failed`), or nothing is left to do (`dropped`).
 */
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'

/**
 * One file a Worker produced, as the report names it.
 *
 * The reference is a *name*, never a path: it says which node holds the file, in which logical workspace and under which
 * relative name. It never carries an absolute path and never carries a URL, so a report cannot point a reader at a file
 * outside the workspace it belongs to.
 *
 * The size, the hash and the timestamp are the facts a reader checks the file against. The node computed them; the
 * control plane checked that they belong to the Assignment's own node and workspace.
 */
export interface WorkerArtifact {
  /** The node that holds the file. */
  nodeId: string
  /** The logical workspace the file belongs to; empty when the control plane shares a file system with the node. */
  logicalWorkspaceKey: string
  /** The name of the file, relative to the workspace root. */
  relativePath: string
  /** The size of the file in bytes. */
  sizeBytes: number
  /** The SHA-256 of the file's content, in lower-case hex. */
  sha256: string
  /** When the file was last written, as an ISO 8601 timestamp. */
  updatedAt: string
}

/** Binding between a ticket and one executor instance. */
export interface Assignment {
  id: string
  state: AssignmentState
  createdAt: string
  startedAt?: string
  endedAt?: string
  endedReason?: string
  /**
   * The control-plane Session this Assignment's Worker runs in.
   *
   * It is the control plane's own id — `worker-<ticketId>`, or `worker-<ticketId>-h<n>` after a handoff — and it stays
   * stable whatever node or backend runs the Worker's turn. Absent for Assignments recorded before handoffs.
   */
  controlSessionId?: string
  /**
   * The older name of {@link Assignment.controlSessionId}, kept as a mirrored compatibility alias.
   *
   * A record persisted before the rename still carries only this name, and it is read as if it carried
   * `controlSessionId`. A new record writes both names with the same value, so a caller that still reads `sessionId`
   * keeps working while the domain's own name stays `controlSessionId`.
   */
  sessionId?: string
  report?: { state: ReportState; summary: string; at: string; artifacts?: WorkerArtifact[] }
  /** When Inputs last reached the worker; one at or after `report.at` means the worker has been busy with Inputs since that report. */
  deliveredAt?: string
  /**
   * When a turn of its worker last ended with nothing left to run for it and nothing waiting for it: what its Session took
   * into a step before, the worker read.
   */
  idleAt?: string
  /** The latest turn was interrupted in the native UI and must not auto-resume on host restart. */
  interruptedAt?: string
}

/**
 * The Project PM's review of one Worker's result.
 *
 * A Ticket whose Worker reported `ready` waits for its PM: the review is `pending` until the PM accepts or rejects it.
 * It names the Assignment whose result is under review, so a decision never applies to another Assignment's work, and it
 * keeps the Worker's own summary of that result.
 *
 * Its `id` is the round's own identity: a decision names it, so a decision about an earlier round never decides a later
 * one. The id is durable, and a new round of the same Assignment gets a new one.
 */
export interface TicketReview {
  /** The review's own id, unique among the Ticket's reviews; it names the revision request a rejection sends. */
  id: string
  /**
   * `pending` until the PM decides; `accepted` or `rejected` after it did; `withdrawn` when the Worker reported
   * something else since, so the result under review is no longer the Ticket's latest one.
   */
  state: 'pending' | 'accepted' | 'rejected' | 'withdrawn'
  /** The Assignment whose `ready` report this review is about. */
  assignmentId: string
  /** When the review was opened. */
  at: string
  /** The Worker's own summary of the result under review. */
  summary?: string
  /** Why the PM rejected the result. */
  reason?: string
  /** When the PM decided. */
  decidedAt?: string
}

export type TicketInput =
  /** A Trigger on one of its Threads, or attached to it; `human` when a person wrote it. */
  | { id: string; kind: 'trigger'; triggerId: string; at: string; note?: string; human?: true
    /** It reached the ticket only on a Thread its Executor follows for context. */
    context?: true
    /**
     * When the worker's Session took the message that carried it into a step, from which its model reads it; `null` while
     * it waits in the Session. One delivered before reads were recorded has none, and counts as read from `deliveredAt`.
     */
    readAt?: string | null
    /** The Assignment it was last delivered to. */
    deliveredTo?: string
    /** When an earlier version handed it to the worker. */
    deliveredAt?: string }
  /** The Policy changed in a way that bears on the ticket, as `effect` says; Inputs written before effects have none. */
  | { id: string; kind: 'policy-changed'; from: string; to: string; at: string; effect?: PolicyEffect }
  /** A Decision reopened the ticket; written before ended tickets resumed on their own. */
  | { id: string; kind: 'reopen'; decisionId: string; at: string }
  /** A human's message on one of its Threads resumed the ended ticket under its unchanged Mandate. */
  | { id: string; kind: 'resumed'; triggerId: string; at: string }
  | { id: string; kind: 'text'; text: string; at: string }
  /** A fact the main Session gave the ticket from other work: context, which asks for nothing and grants nothing. */
  | { id: string; kind: 'note'; text: string; at: string }

/**
 * How a Policy change bears on a ticket: the rules it was accepted under that changed, with their instruction now, or no
 * longer apply; `proactive: false` once inferred work is no longer accepted, as when the accept mode leaves `auto`;
 * `requesterAllowed: false` once the sender it is for, `requester`, a person or a bot, may no longer start work there; and
 * `delegatedAuthority: false` once the Project PM Mandate that authorized a delegated Ticket no longer holds.
 */
export interface PolicyEffect {
  rules?: { id: string; name: string; change: 'changed' | 'disabled'; instruction?: string }[]
  proactive?: false
  requesterAllowed?: false
  requester?: ActorRef
  delegatedAuthority?: false
}

export type TicketEndBy = 'executor' | 'human'
/** How a ticket ended: with its result, with its pull request merged or closed unmerged, with nothing to do, stopped by a person, or handed to another Project. */
export type TicketOutcome = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped' | 'handedOff'
/** A question for a person; `triggerId` is the human message that raised it, whose conversation it goes back to. */
export interface Attention { id: string; question: string; triggerId?: string }
/** Set when its Project's archive made a Ticket non-executable; unarchiving the Project clears it. */
export interface TicketArchive { at: string; by: 'project'; projectId: string }
/**
 * A stop of a Ticket's Worker, kept until the stop is cleared: `worker` for a stop of this Worker alone, which only
 * a person may clear, and `project` for a stop the Project itself made — a hard pause, or the Project's PM cancelling
 * its own Worker — which the Project's resume clears so its PM may revive the Worker. A later `project` label leaves an
 * earlier `worker` label in place (see `docs/002`).
 */
export interface ManualStop {
  at: string
  scope: 'worker' | 'project'
  /** Who stopped it, such as `user` for the panel's operator or `pm` for the Project's own PM. */
  by: string
  /** The Worker Session that was stopped, when it had one. */
  sessionId?: string
  reason?: string
}
/** Whether a Handoff moved a Ticket to a new Worker (`transfer`) or split work into another Project (`split`). */
export type HandoffKind = 'transfer' | 'split'
/**
 * A cross-Project request waits for its target PM (`pending`); a transfer, split or accepted request is being started
 * (`starting`: its source Worker has stopped while the replacement or target commits), then decided (`accepted`); a
 * target may reject a `pending` request; a Handoff whose Worker cleanup or start failed, or that a host restart
 * interrupted while `starting`, is `failed`, so no accepted record claims success.
 */
export type HandoffStatus = 'pending' | 'starting' | 'accepted' | 'rejected' | 'failed'
/**
 * One side of a Handoff: its Ticket and Project, the Assignment that produced or receives the work, and that Assignment's
 * Worker Session. `assignmentId` binds the record to the exact Assignment: a request must not finalize after the source
 * Ticket was approved and revived into another Assignment in the same Session.
 */
export interface HandoffEndpoint { ticketId?: string; projectId: string; assignmentId?: string; sessionId?: string }
/**
 * Work handed from one Worker or Project to another, recorded on both Tickets. A `transfer` keeps the same Ticket, Mandate
 * and worktree and only changes the Worker Session; a `split` ends the source Ticket and asks the target Project's PM to
 * create a new, independent Ticket with a new Mandate. Neither means a parent/child Ticket: `from` and `to` are peers.
 */
export interface Handoff {
  id: string
  at: string
  kind: HandoffKind
  status: HandoffStatus
  from: HandoffEndpoint
  to: HandoffEndpoint
  /** Why the work moved; kept with the record and the new Worker's briefing. */
  reason?: string
  /** What the receiving Worker or PM needs to continue, without worktree contents or uncommitted changes. */
  summary: string
  /** The work items still open at handoff time. */
  unfinished?: string[]
  /** The target Ticket a split asks its PM to create, bounded like a Project ticket task. */
  request?: { title: string; goal: string; scope?: string; worktree_name?: string }
  approvedBy?: { kind: 'pm' | 'router'; sessionId?: string }
  decidedAt?: string
  decisionReason?: string
  /** Why a `failed` Handoff did not complete, such as a background cleanup error; the Ticket also keeps `delivery.error`. */
  failure?: string
}
/** Ticket aggregate: an authorized work item with its assignments, channels, thread bindings, and inputs. */
export interface Ticket {
  id: string
  title: string
  decisionId: string
  /** The Project it belongs to; empty for a Ticket the Router owns directly. A PM-created Ticket always has one. */
  projectId?: string
  mandate: Mandate
  /** The Channels of the messages it was accepted from, which its replies go to. */
  channels: ChannelRef[]
  /** When, by whom, and how the ticket ended, with a person's or the host's reason beyond the outcome; an open ticket has none. */
  ended?: { at: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  /** Its Project archived it: it is not executable and not open until the Project is unarchived. */
  archived?: TicketArchive
  /**
   * A person stopped this Ticket's Worker and it was not cleared since: a `worker` stop waits for a person's approval, and a
   * `project` stop for the Project's PM to revive it once the Project is active again.
   */
  manualStop?: ManualStop
  /** Open question for a person; cleared by the executor or when the ticket ends. */
  attention?: Attention
  assignments: Assignment[]
  inputs: TicketInput[]
  /** Inputs not yet handed to a running assignment. */
  undelivered: string[]
  /**
   * Threads a Source made the ticket follow, such as its pull requests': a `ready` report ends the ticket only once
   * `followsDone` holds; the close that makes it hold ends the ticket with that outcome unless its work has not finished (see
   * `Tickets.unfinished`), and then its next `ready` or `dropped` report ends it.
   */
  follows?: Follow[]
  /** People's questions the worker answered, whose answers the main Session may send. */
  answers?: string[]
  createdAt: string
  updatedAt: string
  /** The Triggers it was accepted from: the one that started it, and the batch its Eval held. */
  origin: { triggerId: string; triggerIds: string[] }
  /** Work handed to or from this Ticket, on both sides of a transfer or a cross-Project split; no parent/child link. */
  handoffs?: Handoff[]
  /** What its Executor chose: its short name, directory and assignment text. */
  execution?: Execution
  /** The latest failed delivery of an Input to its worker, until a delivery succeeds. */
  delivery?: { error: string; at: string }
  /**
   * The last attempt to stop one of its Assignments failed, so no Worker was confirmed stopped even though the Assignment
   * already ended. A successful stop clears it; an ended Ticket keeps it without becoming open again.
   */
  stopFailure?: StopFailure
  /**
   * A stop of one Assignment the node has not confirmed yet.
   *
   * The Assignment already ended in the domain, but its Worker Session may still run. The fact is written in the same
   * transaction as that end, so a control plane that stops before the node answers still knows the stop is open, and no
   * replacement Worker starts over one that may still run. A confirmed stop clears it, for that Assignment alone.
   */
  stopPending?: StopPending
  /**
   * The PM's reviews of this Ticket's results, oldest first.
   *
   * A Worker's `ready` result waits for the PM's decision instead of ending the Ticket. Each round is one review, so a
   * rejection and the result that follows it stay apart, and every review names the Assignment it was about. A decision
   * names the review's own id, so a decision about an earlier round never decides a later one.
   */
  reviews?: TicketReview[]
}
/** A stop the Executor could not confirm: the Assignment ended, but its Worker's cancellation failed. */
export interface StopFailure {
  at: string
  assignmentId: string
  /** The redacted diagnostic of the failure, bounded like `delivery.error`. */
  error: string
}
/** A stop that is still open: the Assignment ended, but nobody confirmed that its Worker Session stopped. */
export interface StopPending {
  at: string
  /** The Assignment whose stop is open. */
  assignmentId: string
}
/**
 * A Thread a ticket follows, by its key: `own` when the ticket opened it, such as its own pull request, and when and how it
 * closed. `followsDone` holds once no Thread of its own is open, or, when the ticket has no `own` Thread, once every followed
 * Thread closed; the ticket then ends unless its work has not finished (see `Tickets.unfinished`).
 */
export interface Follow { thread: string; own: boolean; closed?: { at: string; outcome: 'merged' | 'closed' } }
export interface Execution { name: string; directory: string; assignment: string }

/** Whether a ticket is open: it has not ended and is not archived. */
export const liveTicket = (ticket: Pick<Ticket, 'ended'> & Partial<Pick<Ticket, 'archived'>>): boolean =>
  !ticket.ended && !ticket.archived
/** How a ticket ended. */
export const ticketOutcome = (ticket: Pick<Ticket, 'ended'>): TicketOutcome | undefined => ticket.ended?.outcome
export const runningAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.find(assignment => assignment.state === 'running')
/**
 * Whether a Trigger reached a ticket: it started the ticket, came to it as an Input, or is on a Thread the ticket subscribes
 * to; with `context` false, not a Thread the ticket follows only for context, where its worker may read but not write.
 */
export function reached(ticket: Ticket, trigger: Trigger, thread: (key: string) => Thread | undefined, context = true): boolean {
  if (ticket.origin.triggerId === trigger.id) return true
  const input = ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === trigger.id)
  return trigger.threads.some(ref => {
    const current = thread(threadKey(ref))
    return current?.subscriptions.includes(ticket.id) === true && (context || !current.context?.includes(ticket.id))
  }) || (input && (context || !trigger.threads.every(ref => thread(threadKey(ref))?.context?.includes(ticket.id))))
}
export const latestAssignment = (ticket: Pick<Ticket, 'assignments'>): Assignment | undefined => ticket.assignments.at(-1)
/** The review that waits for the PM's decision, if the Ticket has one. */
export const pendingReview = (ticket: Pick<Ticket, 'reviews'>): TicketReview | undefined =>
  ticket.reviews?.findLast(review => review.state === 'pending')
/** The Ticket's current review: the one waiting for the PM, or the last one it decided. */
export const currentReview = (ticket: Pick<Ticket, 'reviews'>): TicketReview | undefined =>
  ticket.reviews?.findLast(review => review.state === 'pending') ?? ticket.reviews?.at(-1)
/** The review of the Ticket that carries that id, or undefined when the Ticket has no such round. */
export const reviewById = (ticket: Pick<Ticket, 'reviews'>, id: string): TicketReview | undefined =>
  ticket.reviews?.find(review => review.id === id)
export const OPERATOR_STOP = 'stoppedByOperator'
export const assignmentStopped = (assignment: Assignment | undefined): boolean =>
  assignment?.state === 'ended' && assignment.endedReason === OPERATOR_STOP
/** The latest report any of a ticket's Assignments made, which is what the ticket last said. */
export const latestReport = (ticket: Pick<Ticket, 'assignments'>): Assignment['report'] => ticket.assignments.findLast(assignment => assignment.report)?.report
/**
 * Until when a ticket's worker had a turn to read what reached it: its latest report, but a progress report when `progress`
 * is false, or the end of its latest turn, whichever is later.
 */
export function readUntil(ticket: Pick<Ticket, 'assignments'>, progress = true): string {
  const report = ticket.assignments.findLast(assignment => assignment.report && (progress || assignment.report.state !== 'progress'))?.report
  return [report?.at ?? '', ...ticket.assignments.map(assignment => assignment.idleAt ?? '')].reduce((a, b) => a > b ? a : b)
}
/**
 * Whether a ticket waits for a person: its latest Assignment reported blocked or failed, and no person's message reached it
 * since. A later report that is neither, a person's message, or a retry, which starts a new Assignment, lifts it.
 */
export function waitsForPerson(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report
  if (report?.state !== 'blocked' && report?.state !== 'failed') return false
  return !ticket.inputs.some(input => input.kind === 'trigger' && input.human && !input.context && input.at > report.at)
}
