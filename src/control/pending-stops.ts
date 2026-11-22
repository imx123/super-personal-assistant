/**
 * The stops that are waiting for a node to confirm them.
 *
 * A stop that was asked for while its node was away is not lost and it is not a failure either: the Assignment ended, the
 * operator's intent is on the record, and the node still has to confirm that the Worker Session really stopped. Until it
 * does, every path that would start a new Worker over that one is refused — the work waits for the machine that holds its
 * files, and it is never carried to another one.
 *
 * This table is the list of those waits. It says which node has to confirm what, so the control plane can ask that node
 * again when it comes back — and only that node. The Ticket's own facts stay the authority: the table names the wait, the
 * Ticket says whether it is still open.
 *
 * The table is created idempotently and takes no migration number of its own, so a control plane whose file predates it
 * keeps every row it has.
 */
import type { Store } from '../app/store.ts'

/**
 * The tables of this control plane's own file.
 *
 * They are created idempotently and take no version number of their own.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS pending_node_stops (
  ticket_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, assignment_id));
CREATE INDEX IF NOT EXISTS pending_node_stops_node ON pending_node_stops(node_id);
`

/** One stop that waits for a node. */
export interface PendingNodeStop {
  /** The Ticket the stop is about. */
  readonly ticketId: string
  /** The Assignment the stop is about. */
  readonly assignmentId: string
  /** The node that has to confirm the stop. */
  readonly nodeId: string
  /** The backend inside that node that runs the Worker. */
  readonly backendId: string
  /** The Session that has to stop. */
  readonly sessionId: string
  /** When the stop was asked for, as an ISO 8601 timestamp. */
  readonly requestedAt: string
}

/** The clock of the waits' own facts. */
export interface PendingNodeStopsHost {
  /** The current time, as an ISO 8601 timestamp. */
  now(): string
}

/**
 * The waits for a node's confirmation.
 *
 * It owns its one table and nothing else: it writes a wait down, reads the waits of one node back, and forgets a wait
 * that is settled. It never talks to a node and never decides whether a stop is confirmed — the Ticket's own facts do.
 */
export class PendingNodeStops {
  constructor(private readonly store: Store, private readonly host: PendingNodeStopsHost) {
    this.store.db.exec(SCHEMA)
  }

  /**
   * Write one wait down.
   *
   * The same wait is written again when it is asked for a second time: the entry names the Assignment and the node that
   * has to confirm it, and there is never more than one entry per Assignment.
   */
  record(stop: PendingNodeStop): void {
    this.store.db.prepare('INSERT OR REPLACE INTO pending_node_stops '
      + '(ticket_id, assignment_id, node_id, backend_id, session_id, requested_at) VALUES (?,?,?,?,?,?)')
      .run(stop.ticketId, stop.assignmentId, stop.nodeId, stop.backendId, stop.sessionId, stop.requestedAt)
  }

  /** Forget one wait: the node confirmed the stop, or the wait no longer belongs to the Ticket's current Assignment. */
  clear(ticketId: string, assignmentId: string): void {
    this.store.db.prepare('DELETE FROM pending_node_stops WHERE ticket_id = ? AND assignment_id = ?')
      .run(ticketId, assignmentId)
  }

  /** The waits of one node, oldest first. */
  ofNode(nodeId: string): PendingNodeStop[] {
    const rows = this.store.db.prepare(
      'SELECT * FROM pending_node_stops WHERE node_id = ? ORDER BY requested_at, assignment_id').all(nodeId) as
      Record<string, unknown>[]
    return rows.map(row => this.readRow(row))
  }

  /** Every wait, oldest first. */
  all(): PendingNodeStop[] {
    const rows = this.store.db.prepare(
      'SELECT * FROM pending_node_stops ORDER BY requested_at, assignment_id').all() as Record<string, unknown>[]
    return rows.map(row => this.readRow(row))
  }

  /** One row of the waits table, as this module reads it. */
  private readRow(row: Record<string, unknown>): PendingNodeStop {
    return {
      ticketId: String(row.ticket_id ?? ''),
      assignmentId: String(row.assignment_id ?? ''),
      nodeId: String(row.node_id ?? ''),
      backendId: String(row.backend_id ?? ''),
      sessionId: String(row.session_id ?? ''),
      requestedAt: String(row.requested_at ?? ''),
    }
  }
}
