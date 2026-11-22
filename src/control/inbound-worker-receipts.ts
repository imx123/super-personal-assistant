/**
 * The control plane's own ledger of the terminal receipts that arrived from a node.
 *
 * A terminal receipt is a fact about the end of a Worker: the node that ran it says the Session is gone, and the control
 * plane has to learn that even when the machine went away before its live stream could say so. A fact that arrives twice
 * is one fact, and this ledger is what says which receipts the control plane already holds.
 *
 * **It is a ledger of its own, not the ledger of the reports.** A report says what the work produced; a receipt says that
 * the work is over. They are different facts with different shapes, different lifetimes and different readers, and the
 * table below keeps them apart: the report ledger (`inbound_report_dedup`) knows nothing about a receipt, and this one
 * knows nothing about a report.
 *
 * **The key is the receipt's own identity.** The node names the fact, and the same identity with the same body is a
 * replay — accepted and applied once — while the same identity with another body is a conflict and is refused rather than
 * written over the first one.
 *
 * **The live stream and the durable channel are one fact.** A node that published a terminal fact carries the whole
 * receipt on the event itself, so the control plane sees the very same body on both channels and records the same hash:
 * the fact was applied once, whichever channel carried it, and a body that differs from the one already recorded is a
 * conflict on either of them.
 *
 * The table is created idempotently and takes no migration number of its own, so a control plane whose file predates it
 * keeps every row it has and a file that already has the table is not changed.
 */
import { createHash } from 'node:crypto'
import type { Store } from '../app/store.ts'
import type { WorkerTerminalReceiptRequest } from '../shared/protocol.ts'

/**
 * The tables of this control plane's own file.
 *
 * They are created idempotently and take no version number of their own, so a file that predates them keeps its rows and
 * a database that already has them is not changed.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbound_worker_receipts (
  ticket_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  node_id TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  status TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, assignment_id, receipt_id));
`

/** One recorded terminal receipt. */
export interface InboundWorkerReceiptRow {
  /** The Ticket the receipt was about. */
  readonly ticketId: string
  /** The Assignment the receipt was about. */
  readonly assignmentId: string
  /** The identity the node gave the receipt. */
  readonly receiptId: string
  /** The hash of the body the receipt carried. */
  readonly payloadHash: string
  /** The node the receipt came from. */
  readonly nodeId: string
  /** The backend the receipt came from. */
  readonly backendId: string
  /** The terminal status the receipt carried. */
  readonly status: string
  /**
   * Whether this receipt has been dealt with.
   *
   * It was either applied to the control plane's state, or recognised as too old to apply — in both cases the receipt will
   * not change anything any more, and a delivery of it again changes nothing either.
   */
  readonly applied: boolean
  /** When the receipt was recorded, as an ISO 8601 timestamp. */
  readonly at: string
}

/**
 * What a claim on one receipt identity ended with.
 *
 * A fresh identity is a new fact and is carried out. An identity that is already there with the same body is a replay: it
 * changes nothing and is answered as the receipt it was. An identity that is already there with another body is a
 * conflict, and a conflict is refused rather than written over the first one.
 */
export type InboundWorkerReceiptClaim =
  | { readonly ok: true; readonly replay: false }
  | { readonly ok: true; readonly replay: true; readonly prior: InboundWorkerReceiptRow }
  | { readonly ok: false; readonly reason: string }

/** The clock of the ledger's own facts. */
export interface InboundWorkerReceiptsHost {
  /** The current time, as an ISO 8601 timestamp. */
  now(): string
}

/**
 * The hash of the body of one receipt.
 *
 * The control plane computes it itself, over the very fields the receipt carries, so it compares the body the node sent
 * with the body it recorded without trusting the node's own arithmetic.
 */
export function workerTerminalReceiptHash(receipt: WorkerTerminalReceiptRequest): string {
  return createHash('sha256')
    .update(JSON.stringify([receipt.nodeId, receipt.backendId, receipt.ticketId, receipt.assignmentId,
      receipt.controlSessionId, receipt.status, receipt.at, receipt.bootId, receipt.eventId, receipt.receiptId,
      receipt.assignmentEpoch, receipt.sessionLifecycleEpoch]))
    .digest('hex')
}

/**
 * The ledger of the terminal receipts that arrived from a node.
 *
 * It owns its one table and nothing else: it reads an identity back, it records an identity, and it tells a replay from a
 * new fact from a conflict. It never touches the domain, never applies anything and never delivers anything — the receipt
 * and its consequences are written together with this entry.
 */
export class InboundWorkerReceipts {
  constructor(private readonly store: Store, private readonly host: InboundWorkerReceiptsHost) {
    this.store.db.exec(SCHEMA)
  }

  /** The entry of one receipt identity, when this control plane has written it. */
  lookup(ticketId: string, assignmentId: string, receiptId: string): InboundWorkerReceiptRow | undefined {
    const row = this.store.db.prepare('SELECT * FROM inbound_worker_receipts '
      + 'WHERE ticket_id = ? AND assignment_id = ? AND receipt_id = ?')
      .get(ticketId, assignmentId, receiptId)
    if (row === undefined) return undefined
    return this.readRow(row as Record<string, unknown>)
  }

  /**
   * Claim one receipt identity for a delivery.
   *
   * An identity that is already there with the same body is a replay and changes nothing. An identity that is already there
   * with another body is a conflict and is refused: the body that was recorded first is the fact, and a body that says
   * another thing may not take its place.
   */
  claim(ticketId: string, assignmentId: string, receiptId: string, payloadHash: string, nodeId: string,
    backendId: string, status: string): InboundWorkerReceiptClaim {
    const prior = this.lookup(ticketId, assignmentId, receiptId)
    if (prior !== undefined) {
      if (prior.payloadHash === payloadHash) return { ok: true, replay: true, prior }
      return { ok: false, reason: 'This receipt was already recorded with a different body; it cannot be reused' }
    }
    try {
      this.store.db.prepare('INSERT INTO inbound_worker_receipts '
        + '(ticket_id, assignment_id, receipt_id, payload_hash, node_id, backend_id, status, applied, at) '
        + 'VALUES (?,?,?,?,?,?,?,?,?)')
        .run(ticketId, assignmentId, receiptId, payloadHash, nodeId, backendId, status, 0, this.host.now())
      return { ok: true, replay: false }
    } catch (error) {
      // Another writer claimed the same identity between the read and the write. The identity is the authority: the row
      // that is there now decides whether this delivery is a replay or a conflict.
      if (!this.isUniqueViolation(error)) throw error
      const row = this.lookup(ticketId, assignmentId, receiptId)
      if (row === undefined) throw error
      if (row.payloadHash === payloadHash) return { ok: true, replay: true, prior: row }
      return { ok: false, reason: 'This receipt was already recorded with a different body; it cannot be reused' }
    }
  }

  /** Record that the fact of one receipt was applied to the control plane's state. */
  markApplied(ticketId: string, assignmentId: string, receiptId: string): void {
    this.store.db.prepare('UPDATE inbound_worker_receipts SET applied = 1 '
      + 'WHERE ticket_id = ? AND assignment_id = ? AND receipt_id = ?')
      .run(ticketId, assignmentId, receiptId)
  }

  /** How many entries this ledger holds; the console reads it to show that the ledger is alive. */
  count(): number {
    const row = this.store.db.prepare('SELECT COUNT(*) AS total FROM inbound_worker_receipts').get() as
      Record<string, unknown> | undefined
    return Number(row?.total ?? 0)
  }

  /** One row of the ledger table, as this module reads it. */
  private readRow(row: Record<string, unknown>): InboundWorkerReceiptRow {
    return {
      ticketId: String(row.ticket_id ?? ''),
      assignmentId: String(row.assignment_id ?? ''),
      receiptId: String(row.receipt_id ?? ''),
      payloadHash: String(row.payload_hash ?? ''),
      nodeId: String(row.node_id ?? ''),
      backendId: String(row.backend_id ?? ''),
      status: String(row.status ?? ''),
      applied: Number(row.applied ?? 0) !== 0,
      at: String(row.at ?? ''),
    }
  }

  /** Whether SQLite refused a write because of its unique index. */
  private isUniqueViolation(error: unknown): boolean {
    return error instanceof Error && /UNIQUE constraint failed/i.test(error.message)
  }
}
