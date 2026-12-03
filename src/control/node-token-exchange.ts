/**
 * The policy of the narrow `token.exchange` a node may ask for.
 *
 * A node that was disconnected for a long time holds a Session token that ran out. The ordinary refresh route may not
 * help it: that route reads the Session token itself, and a token that is too old to refresh is exactly the credential
 * the node has. The exchange is the other door, and it is deliberately narrow: the node presents **its own connection
 * credential** — the secret the control plane already holds for that node — and asks for a fresh Session token for one
 * Worker it already runs.
 *
 * The control plane's operator token never opens this door, and neither does another node's credential. The exchange is
 * not a way around the three generations: the Assignment must still be the current one, the Session must still be the
 * Worker of it, the authority must not have been withdrawn, and all three generations must be named and must be the very
 * ones the work belongs to. What the exchange changes is the *credential* and nothing else — the same Session, the same
 * role, the same permissions, the same Assignment and the same node and backend.
 *
 * The refusals are stable codes, because a node has to be able to tell them apart: a stale generation is worth another
 * try after a reconnect, a withdrawn authority never is. The node keeps a permanently refused entry in its dead-letter
 * directory and never overwrites the control plane's state with it.
 *
 * **A withdrawn authority is told apart from a stale work.** A revocation ends the Assignment and writes the stop down,
 * so the work of a revoked Session is stale as well — but the answer a node needs is "this may never be renewed", not
 * "try again after a reconnect". The authority is therefore asked before the staleness.
 */
import type { Ticket } from '../core/index.ts'
import type { NodeTokenExchangeCode, NodeTokenExchangeRequest, SessionRecord } from '../shared/protocol.ts'

export type { NodeTokenExchangeCode, NodeTokenExchangeRequest }

/**
 * What the exchange decided.
 *
 * A decision that says `ok` names the Session whose credential may be replaced. Every other decision says which stable
 * code the node is to read and why it was refused.
 */
export type NodeTokenExchangeDecision =
  | { readonly ok: true; readonly sessionId: string; readonly role: 'worker'; readonly assignmentEpoch: number }
  | { readonly ok: false; readonly status: 403 | 404 | 409; readonly code: NodeTokenExchangeCode; readonly reason: string }

/**
 * The facts the decision reads.
 *
 * The module owns no state of its own: it reads the control plane's own records and answers from them, so an exchange
 * is never granted on the strength of a request body alone.
 */
export interface NodeTokenExchangeHost {
  /** The Ticket by its own id. */
  ticket(ticketId: string): Ticket | undefined
  /** The Ticket that owns an Assignment. */
  ticketOfAssignment(assignmentId: string): Ticket | undefined
  /** The Session record, when the control plane holds one. */
  session(sessionId: string): SessionRecord | undefined
  /** The target an Assignment was pinned to, when it was pinned. */
  targetOfAssignment(assignmentId: string): { nodeId: string; backendId: string } | undefined
  /** The lifecycle generation of an Assignment of a Ticket. */
  assignmentEpochOf(ticket: Ticket, assignmentId: string): number
  /** The lifecycle generation of a Session; a Session that never ended a life is in generation `0`. */
  sessionLifecycleEpoch(sessionId: string): number
  /** The backend inside a node, when this control plane holds that node. */
  backendOfNode(nodeId: string): string | undefined
}

/**
 * Decide one exchange.
 *
 * The node that presents the credential is the authority on *which* node is talking: the body may not name another one.
 * Everything else is read from the control plane's own records, and the order of the checks is the order of the facts:
 * **who** is talking and **what** work it is about come first, then whether the authority over that work still exists,
 * and only then whether the work itself is still the life the node names.
 *
 * The authority is checked before the staleness, and that order is deliberate. A revocation ends the Assignment and writes
 * the stop down, so a revoked Session would otherwise be told that it is *stale* — a refusal that says "try again after a
 * reconnect", for a Session that may never be renewed at all. A work that is only stale — a replaced Assignment, an ended
 * Ticket — stays a `STALE_GENERATION`, because that is what it is.
 *
 * The three generations are the node's own numbers and they are checked **exactly**: `0` is a generation of its own, and
 * it is only right when the work really is in generation `0`. The exchange route is new on this branch, so no deployment
 * ever relied on a weaker shape of it: a request that does not name all three is refused rather than read as "I do not
 * know".
 */
export function decideNodeTokenExchange(authenticatedNodeId: string, request: NodeTokenExchangeRequest,
  host: NodeTokenExchangeHost): NodeTokenExchangeDecision {
  // The credential names the node; the body may only agree with it.
  if (request.nodeId !== authenticatedNodeId) {
    return refuse(403, 'PERMISSION_REVOKED',
      `This credential belongs to the node ${authenticatedNodeId}, not to the node ${request.nodeId}`)
  }
  const ticket = host.ticket(request.ticketId)
  if (ticket === undefined) {
    return refuse(404, 'TARGET_NOT_FOUND', `There is no Ticket ${request.ticketId}`)
  }
  const owned = host.ticketOfAssignment(request.assignmentId)
  if (owned === undefined || owned.id !== request.ticketId) {
    return refuse(404, 'TARGET_NOT_FOUND',
      `The Assignment ${request.assignmentId} does not belong to the Ticket ${request.ticketId}`)
  }
  const assignments = ticket.assignments
  const index = assignments.findIndex(item => item.id === request.assignmentId)
  if (index < 0) {
    return refuse(404, 'TARGET_NOT_FOUND',
      `The Assignment ${request.assignmentId} does not belong to the Ticket ${request.ticketId}`)
  }
  // The machine and the backend must be the ones the Assignment was pinned to. A Ticket is never carried to another
  // machine, so a report of another node is not a fact about this work.
  const target = host.targetOfAssignment(request.assignmentId)
  if (target !== undefined && (target.nodeId !== request.nodeId || target.backendId !== request.backendId)) {
    return refuse(403, 'PERMISSION_REVOKED',
      `The Assignment ${request.assignmentId} runs on the node ${target.nodeId} and the backend ${target.backendId}`)
  }
  // The backend inside the node must be the one the deployment configured for it.
  const configured = host.backendOfNode(request.nodeId)
  if (configured !== undefined && configured !== '' && configured !== request.backendId) {
    return refuse(403, 'PERMISSION_REVOKED',
      `The node ${request.nodeId} runs the backend ${configured}, not the backend ${request.backendId}`)
  }
  // The Session must be the Worker of that Assignment, on that node.
  const record = host.session(request.controlSessionId)
  if (record === undefined) {
    return refuse(404, 'TARGET_NOT_FOUND', `There is no Session ${request.controlSessionId}`)
  }
  if (record.role !== 'worker') {
    return refuse(403, 'PERMISSION_REVOKED', `The Session ${request.controlSessionId} is not a Worker`)
  }
  if (record.assignmentId !== request.assignmentId) {
    return refuse(403, 'PERMISSION_REVOKED',
      `The Session ${request.controlSessionId} does not run the Assignment ${request.assignmentId}`)
  }
  if (record.nodeId !== '' && record.nodeId !== request.nodeId) {
    return refuse(403, 'PERMISSION_REVOKED',
      `The Session ${request.controlSessionId} runs on the node ${record.nodeId}, not on the node ${request.nodeId}`)
  }
  // The authority: a revoked Session has none left, and a Session an operator stopped may not be brought back by a node
  // that comes back late. This is asked **before** the work is called stale: a revocation ends the Assignment and writes
  // the stop down, and a node that hears "stale" would try again — for a Session that may never be renewed at all.
  if (record.revokedAt) {
    return refuse(403, 'PERMISSION_REVOKED', `The Session ${request.controlSessionId} was revoked`)
  }
  if (record.androidProcessLost) {
    return refuse(403, 'PERMISSION_REVOKED', `The Android Worker ${request.controlSessionId} was lost`)
  }
  if (record.operatorStop !== undefined) {
    return refuse(403, 'PERMISSION_REVOKED',
      `The Session ${request.controlSessionId} was stopped by an operator; it opens nothing until it is resumed`)
  }
  if (ticket.manualStop !== undefined) {
    return refuse(403, 'PERMISSION_REVOKED', `The Ticket ${ticket.id} was stopped by an operator`)
  }
  if (ticket.stopPending?.assignmentId === request.assignmentId) {
    return refuse(403, 'PERMISSION_REVOKED', `The stop of Assignment ${request.assignmentId} is still open`)
  }
  if (ticket.stopFailure?.assignmentId === request.assignmentId) {
    return refuse(403, 'PERMISSION_REVOKED', `The stop of Assignment ${request.assignmentId} was not confirmed`)
  }
  // The Assignment must still be the current one: a replaced Assignment is a life that is over, and its Worker may not
  // speak for the work any more, however long it was disconnected.
  const current = assignments.at(-1)
  if (current === undefined || current.id !== request.assignmentId) {
    return refuse(409, 'STALE_GENERATION',
      `The Assignment ${request.assignmentId} was replaced by ${current?.id ?? 'another one'}`)
  }
  if (current.state === 'ended') {
    return refuse(409, 'STALE_GENERATION', `The Assignment ${request.assignmentId} has ended`)
  }
  if (ticket.ended !== undefined || ticket.archived) {
    return refuse(409, 'STALE_GENERATION', `The Ticket ${ticket.id} is over`)
  }
  // The generation the node named must be the one the Ticket is in.
  //
  // Every one of the three numbers is held to exactly: `0` is a generation of its own, and it is only right when the work
  // really is in generation `0`. A node that does not know them cannot use this door at all — the door is new, and a
  // request that leaves a number out is a request that says nothing about the life it is about.
  const epoch = host.assignmentEpochOf(ticket, request.assignmentId)
  if (request.assignmentEpoch !== epoch) {
    return refuse(409, 'STALE_GENERATION',
      `The Assignment ${request.assignmentId} is in generation ${epoch}, not in generation ${request.assignmentEpoch}`)
  }
  // The life of the Session itself: a Session that was ended and started again is another life, and the work of the
  // old one may not be carried by the new one.
  const lifecycle = host.sessionLifecycleEpoch(request.controlSessionId)
  if (request.sessionLifecycleEpoch !== lifecycle) {
    return refuse(409, 'STALE_GENERATION',
      `The Session ${request.controlSessionId} is in lifecycle ${lifecycle}, `
      + `not in lifecycle ${request.sessionLifecycleEpoch}`)
  }
  // The credential generation: a node that holds a generation the record does not know is talking about another Session.
  //
  // An **earlier** generation is not a problem: the credential of a piece of work that was produced under an older token
  // is still a fact about that work, and a durable report has to survive the rotation of the token that carried it. The
  // generations above are what make that safe — the Assignment and the life of the Session are the very ones the work
  // belongs to, and only then may the older credential speak for it.
  const currentVersion = record.tokenVersion ?? 0
  if (request.toolTokenVersion > currentVersion) {
    return refuse(409, 'STALE_GENERATION',
      `The Session ${request.controlSessionId} is at credential generation ${currentVersion}, `
      + `not at generation ${request.toolTokenVersion}`)
  }
  return { ok: true, sessionId: record.sessionId, role: 'worker', assignmentEpoch: epoch }
}

/** One refusal, with its stable code. */
function refuse(status: 403 | 404 | 409, code: NodeTokenExchangeCode, reason: string): NodeTokenExchangeDecision {
  return { ok: false, status, code, reason }
}
