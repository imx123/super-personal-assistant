/**
 * The control plane's own ledger of the reports that arrived from a node.
 *
 * A report is a business fact, and a fact that arrives twice is one fact. The ledger says which calls have already been
 * carried out, so a node that replays a report after a lost answer — after a restart, after a long disconnection, after
 * an exchange that renewed its credential — produces one visible state change and one notification, not two.
 *
 * The key is the work itself: the Ticket, the Assignment and the id of the original call. The node and the backend are
 * written beside it, so a report that arrives from another machine under the same key is visible as what it is rather
 * than as a silent second copy.
 *
 * The table is created idempotently and takes no migration number of its own, so a control plane whose file predates it
 * keeps every row it has and a file that already has the table is not changed.
 */
import type { Store } from '../app/store.ts'

/**
 * The tables of this control plane's own file.
 *
 * They are created idempotently and take no version number of their own, so a file that predates them keeps its rows and
 * a database that already has them is not changed.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbound_report_dedup (
  ticket_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  report_idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  node_id TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  state TEXT NOT NULL,
  notified INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, assignment_id, report_idempotency_key));
`

/** One recorded report call. */
export interface InboundReportDedupRow {
  /** The Ticket the call was about. */
  readonly ticketId: string
  /** The Assignment the call was about. */
  readonly assignmentId: string
  /** The id of the original call; the same call is the same key. */
  readonly reportIdempotencyKey: string
  /** The hash of the payload the call carried. */
  readonly payloadHash: string
  /** The node the report came from. */
  readonly nodeId: string
  /** The backend the report came from. */
  readonly backendId: string
  /** The report state that was written. */
  readonly state: string
  /** Whether the superior was already woken for this call. */
  readonly notified: boolean
  /** When the call was recorded. */
  readonly at: string
}

/**
 * What a claim on one key ended with.
 *
 * A fresh key is a new fact and is carried out. A key that is already there with the same payload is a replay: it
 * changes nothing and is answered as the call it was. A key that is already there with another payload is a conflict,
 * and a conflict is refused rather than written over the first one.
 */
export type InboundReportDedupClaim =
  | { readonly ok: true; readonly replay: false }
  | { readonly ok: true; readonly replay: true; readonly prior: InboundReportDedupRow }
  | { readonly ok: false; readonly reason: string }

/** The clock of the ledger's own facts. */
export interface InboundReportDedupHost {
  /** The current time, as an ISO 8601 timestamp. */
  now(): string
}

/**
 * The ledger of the reports that arrived from a node.
 *
 * It owns its one table and nothing else: it reads a key back, it records a key, and it tells a replay from a new fact
 * from a conflict. It never touches the domain and never delivers anything — the report and its delivery are written in
 * the same transaction as this entry, so a report that was written always has its entry and an entry that exists always
 * names a report that exists.
 */
export class InboundReportDedup {
  constructor(private readonly store: Store, private readonly host: InboundReportDedupHost) {
    this.store.db.exec(SCHEMA)
  }

  /** The entry of one key, when this control plane has written it. */
  lookup(ticketId: string, assignmentId: string, reportIdempotencyKey: string): InboundReportDedupRow | undefined {
    const row = this.store.db.prepare(
      'SELECT * FROM inbound_report_dedup WHERE ticket_id = ? AND assignment_id = ? AND report_idempotency_key = ?')
      .get(ticketId, assignmentId, reportIdempotencyKey)
    if (row === undefined) return undefined
    return this.readRow(row as Record<string, unknown>)
  }

  /**
   * Claim one key for a report.
   *
   * The claim is written inside the caller's own transaction, so the entry and the report it is about are committed
   * together or not at all. A key that is already there with the same payload is a replay and is reported as one; a key
   * that is already there with another payload is a conflict and is refused.
   */
  claim(ticketId: string, assignmentId: string, reportIdempotencyKey: string, payloadHash: string, nodeId: string,
    backendId: string, state: string): InboundReportDedupClaim {
    const prior = this.lookup(ticketId, assignmentId, reportIdempotencyKey)
    if (prior !== undefined) {
      if (prior.payloadHash === payloadHash) return { ok: true, replay: true, prior }
      return { ok: false, reason: 'This report call was already recorded with a different payload; it cannot be reused' }
    }
    try {
      this.store.db.prepare('INSERT INTO inbound_report_dedup '
        + '(ticket_id, assignment_id, report_idempotency_key, payload_hash, node_id, backend_id, state, notified, at) '
        + 'VALUES (?,?,?,?,?,?,?,?,?)')
        .run(ticketId, assignmentId, reportIdempotencyKey, payloadHash, nodeId, backendId, state, 0, this.host.now())
      return { ok: true, replay: false }
    } catch (error) {
      // Another writer claimed the same key between the read and the write. The key is the authority: the row that is
      // there now decides whether this call is a replay or a conflict.
      if (!this.isUniqueViolation(error)) throw error
      const row = this.lookup(ticketId, assignmentId, reportIdempotencyKey)
      if (row === undefined) throw error
      if (row.payloadHash === payloadHash) return { ok: true, replay: true, prior: row }
      return { ok: false, reason: 'This report call was already recorded with a different payload; it cannot be reused' }
    }
  }

  /** Record that the superior was woken for one call. */
  markNotified(ticketId: string, assignmentId: string, reportIdempotencyKey: string): void {
    this.store.db.prepare('UPDATE inbound_report_dedup SET notified = 1 '
      + 'WHERE ticket_id = ? AND assignment_id = ? AND report_idempotency_key = ?')
      .run(ticketId, assignmentId, reportIdempotencyKey)
  }

  /** How many entries this ledger holds; the console reads it to show that the dedup is alive. */
  count(): number {
    const row = this.store.db.prepare('SELECT COUNT(*) AS total FROM inbound_report_dedup').get() as
      Record<string, unknown> | undefined
    return Number(row?.total ?? 0)
  }

  /** One row of the ledger table, as this module reads it. */
  private readRow(row: Record<string, unknown>): InboundReportDedupRow {
    return {
      ticketId: String(row.ticket_id ?? ''),
      assignmentId: String(row.assignment_id ?? ''),
      reportIdempotencyKey: String(row.report_idempotency_key ?? ''),
      payloadHash: String(row.payload_hash ?? ''),
      nodeId: String(row.node_id ?? ''),
      backendId: String(row.backend_id ?? ''),
      state: String(row.state ?? ''),
      notified: Number(row.notified ?? 0) !== 0,
      at: String(row.at ?? ''),
    }
  }

  /** Whether SQLite refused a write because of its unique index. */
  private isUniqueViolation(error: unknown): boolean {
    return error instanceof Error && /UNIQUE constraint failed/i.test(error.message)
  }
}
