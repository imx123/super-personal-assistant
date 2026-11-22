/**
 * The durable receipt of one terminal fact about a Worker Session.
 *
 * A node's live stream is a transport, not a ledger: it carries the events of the moment, and a node that restarts has
 * nothing to replay. A Worker that really ended is a fact that must not be lost with it — the control plane has to learn
 * that the Session is gone even when the machine that ran it went away before the stream could say so.
 *
 * This module builds that receipt. It is deliberately narrow:
 *
 * - **only a Worker.** A PM, the Router and the memory manager are not bound to an Assignment, and their lives are the
 *   control plane's own business; a receipt of theirs would prove nothing about any work.
 * - **only a terminal status.** The terminal statuses are the protocol's own list (`stopped`, `archived`, `failed`); a
 *   status that is not one of them is a moment in the life of a Session and may be replaced by the next one.
 * - **only what the node knows.** The node, the backend, the Ticket, the Assignment, the Session and the generations are
 *   the facts the `worker.create` command carried; the node never makes a number up and never guesses a name.
 *
 * **The identity is a digest of the fact and of the event that carried it.** Two deliveries of the very same receipt carry
 * the very same identity, so the control plane recognises them as one receipt; the same identity with another body is a
 * conflict and is refused. The node's own run (`bootId`) and the number of the event (`eventId`) are part of it, so two
 * different terminal events stay two facts.
 */
import { createHash } from 'node:crypto'
import { isWorkerTerminalStatus, type WorkerTerminalReceiptRequest, type WorkerTerminalStatus } from '../shared/protocol.ts'

/**
 * What the node knows about one Worker Session, as the `worker.create` command carried it.
 *
 * Every field is captured once, when the Session was created, and never changed: the work belongs to the Assignment it was
 * created for, and the generations are the life it was dispatched under.
 */
export interface WorkerTerminalFacts {
  /** The node that runs the Worker. */
  readonly nodeId: string
  /** The backend inside that node that runs the Worker. */
  readonly backendId: string
  /** The Ticket the Worker runs. */
  readonly ticketId: string
  /** The Assignment the Worker runs. */
  readonly assignmentId: string
  /** The control-plane Session of the Worker. */
  readonly controlSessionId: string
  /** The lifecycle generation of the Assignment the work was dispatched under. */
  readonly assignmentEpoch: number
  /** The lifecycle generation of the Session the work was dispatched under. */
  readonly sessionLifecycleEpoch: number
}

/**
 * The stable identity of one terminal receipt.
 *
 * It is a digest of the fact **and of the event that carried it**: the node, the backend, the work, the life of that work,
 * the status that ended it, the run of the node and the node's own number of the event. The last two say *which* event it
 * was, and they are what makes the identity stable for the one event it names: the very same receipt handed over twice
 * carries the very same identity, while two different terminal events stay two facts.
 */
export function terminalReceiptId(facts: WorkerTerminalFacts, event: {
  readonly status: WorkerTerminalStatus
  readonly bootId: string
  readonly eventId: number
}): string {
  return createHash('sha256')
    .update(JSON.stringify([facts.nodeId, facts.backendId, facts.ticketId, facts.assignmentId,
      facts.controlSessionId, facts.assignmentEpoch, facts.sessionLifecycleEpoch, event.status, event.bootId, event.eventId]))
    .digest('hex')
    .slice(0, 32)
}

/**
 * The receipt of one terminal event of one Worker Session.
 *
 * It is `undefined` when the event is not a terminal fact about a Worker: an ordinary status, a Session of another role, or
 * a Session the node was never told the work of. A node that cannot name the work never writes a receipt down — it has
 * nothing to prove.
 */
export function workerTerminalReceipt(facts: WorkerTerminalFacts, event: {
  readonly status: string
  readonly at: string
  readonly bootId: string
  readonly eventId: number
}): WorkerTerminalReceiptRequest | undefined {
  const status = event.status
  if (!isWorkerTerminalStatus(status)) return undefined
  if (facts.ticketId === '' || facts.assignmentId === '' || facts.controlSessionId === '') return undefined
  return {
    nodeId: facts.nodeId,
    backendId: facts.backendId,
    ticketId: facts.ticketId,
    assignmentId: facts.assignmentId,
    controlSessionId: facts.controlSessionId,
    status,
    at: event.at,
    bootId: event.bootId,
    eventId: event.eventId,
    receiptId: terminalReceiptId(facts, { status, bootId: event.bootId, eventId: event.eventId }),
    assignmentEpoch: facts.assignmentEpoch,
    sessionLifecycleEpoch: facts.sessionLifecycleEpoch,
  }
}
