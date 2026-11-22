/**
 * The bindings of this control plane: which node runs what.
 *
 * Two facts are written down here, and both of them are written down *before* anything acts on them.
 *
 * **The Router's binding.** The Router is the one Session that belongs to no Project and no Ticket, and it lives on one
 * node for good. The first start records the node and the backend it found the Router on, and every later start has to
 * find the same pair: a deployment that names another node is a configuration conflict, and it is reported before the
 * Router is touched — the Router's own session is never silently moved to another machine.
 *
 * **The target of every Ticket.** An independent Ticket runs on one node, and it stays on that node: its retries, its
 * later instructions and its reports all go to the machine that holds its files. The target is written before the Worker
 * is created, so a Worker that was already created finds its target again after a restart, and a command that is on its
 * way when the control plane stops knows where it was going.
 *
 * The Ticket is the durable owner of that machine, and every Assignment of it is written down as well: the Assignment is
 * what the console reads and what a retry replaces, and the Ticket is what stays when the Assignment is replaced. A
 * Ticket that was pinned to a machine is never carried to another one, not by a retry and not by a restart.
 *
 * The target is never moved. A node that is offline leaves the Assignment where it is: the work waits for the machine
 * that has its files, and it is never carried to another one.
 */
import type { Store } from '../app/store.ts'

/**
 * The tables of this control plane's own file.
 *
 * They are created idempotently and take no version number of their own, so a file that predates them keeps its rows and
 * a database that already has them is not changed.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS node_bindings (
  kind TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ticket_targets (
  ticket_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  logical_workspace_key TEXT NOT NULL,
  at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS assignment_targets (
  assignment_id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  backend_id TEXT NOT NULL,
  logical_workspace_key TEXT NOT NULL,
  at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS assignment_targets_ticket ON assignment_targets(ticket_id, assignment_id);
`

/** The kind of the one binding that is not about an Assignment: the Router's own. */
export const ROUTER_BINDING_KIND = 'router'

/** One binding of a Session that belongs to no Assignment. */
export interface NodeBindingRow {
  /** What the binding is about; `router` is the only one today. */
  readonly kind: string
  /** The node the Session runs on. */
  readonly nodeId: string
  /** The backend inside that node that runs it. */
  readonly backendId: string
  /** When the binding was written. */
  readonly at: string
}

/** The node and the backend one Assignment runs on. */
export interface AssignmentTargetRow {
  /** The Assignment the target belongs to. */
  readonly assignmentId: string
  /** The Ticket that owns the Assignment. */
  readonly ticketId: string
  /** The node the Assignment runs on. */
  readonly nodeId: string
  /** The backend inside that node that runs it. */
  readonly backendId: string
  /** The logical workspace of the Assignment, as the control plane names it. */
  readonly logicalWorkspaceKey: string
  /** When the target was written. */
  readonly at: string
}

/**
 * The target of one Assignment, as the kernel reads it.
 *
 * It is the row without its bookkeeping: the node, the backend and the logical workspace the Session runs in.
 */
export interface AssignmentTarget {
  /** The node the Assignment runs on. */
  readonly nodeId: string
  /** The backend inside that node that runs it. */
  readonly backendId: string
  /** The logical workspace of the Assignment; empty when the control plane shares a file system with the node. */
  readonly logicalWorkspaceKey: string
}

/**
 * The target of one Ticket, as the kernel reads it.
 *
 * The Ticket is the durable owner of the machine its work runs on: an Assignment is replaced when a Ticket is retried or
 * continued, and the machine does not change with it. The row is therefore written once, in the same transaction as the
 * Ticket, and every later Assignment of that Ticket finds it again.
 */
export interface TicketTargetRow {
  /** The Ticket the target belongs to. */
  readonly ticketId: string
  /** The node the Ticket's work runs on. */
  readonly nodeId: string
  /** The backend inside that node that runs it. */
  readonly backendId: string
  /** The logical workspace of the Ticket; empty when the control plane shares a file system with the node. */
  readonly logicalWorkspaceKey: string
  /** When the target was written. */
  readonly at: string
}

/**
 * The refusal of a binding that may not be written.
 *
 * A binding that already exists is not a fact that may be changed: the Router's node and an Assignment's node are
 * decided once, and a second attempt with another value is a conflict and not an update.
 */
export class NodeBindingConflictError extends Error {
  constructor(readonly code: 'router_binding_conflict' | 'ticket_target_conflict' | 'assignment_target_conflict', message: string) {
    super(message)
    this.name = 'NodeBindingConflictError'
  }
}

/** The clock of the bindings' own facts. */
export interface NodeBindingsHost {
  /** The current time, as an ISO 8601 timestamp. */
  now(): string
}

/**
 * The bindings of this control plane.
 *
 * It owns the two tables and nothing else: it writes a fact down, reads it back and refuses a change. It never talks to a
 * node and never decides where work goes — the control plane decides that and asks this module to remember it.
 */
export class NodeBindings {
  constructor(private readonly store: Store, private readonly host: NodeBindingsHost) {
    this.store.db.exec(SCHEMA)
  }

  /** The binding of one kind, when this control plane has written it. */
  binding(kind: string): NodeBindingRow | undefined {
    const row = this.store.db.prepare('SELECT * FROM node_bindings WHERE kind = ?').get(kind)
    if (row === undefined) return undefined
    return this.bindingRow(row as Record<string, unknown>)
  }

  /** The Router's own binding, when it has one. */
  routerBinding(): NodeBindingRow | undefined {
    return this.binding(ROUTER_BINDING_KIND)
  }

  /**
   * Write the Router's binding down, once.
   *
   * The first call writes it. A later call with the same node and the same backend is the same fact and is accepted; a
   * later call with another one is a conflict: the Router does not move to another machine behind the operator's back, and
   * the configuration is refused before the Router is touched.
   */
  bindRouter(nodeId: string, backendId: string): NodeBindingRow {
    const existing = this.routerBinding()
    if (existing !== undefined) {
      if (existing.nodeId === nodeId && existing.backendId === backendId) return existing
      throw new NodeBindingConflictError('router_binding_conflict',
        `The Router of this control plane is bound to the node ${existing.nodeId} and the backend ${existing.backendId}; `
        + `the configuration names the node ${nodeId} and the backend ${backendId}.`)
    }
    const row: NodeBindingRow = { kind: ROUTER_BINDING_KIND, nodeId, backendId, at: this.host.now() }
    this.store.db.prepare('INSERT INTO node_bindings (kind, node_id, backend_id, at) VALUES (?,?,?,?)')
      .run(row.kind, row.nodeId, row.backendId, row.at)
    return row
  }

  /** The target of one Assignment, when this control plane has written it. */
  target(assignmentId: string): AssignmentTargetRow | undefined {
    const row = this.store.db.prepare('SELECT * FROM assignment_targets WHERE assignment_id = ?').get(assignmentId)
    if (row === undefined) return undefined
    return this.targetRow(row as Record<string, unknown>)
  }

  /** The target of one Ticket, when this control plane has written it. */
  ticketTarget(ticketId: string): TicketTargetRow | undefined {
    if (ticketId === '') return undefined
    const row = this.store.db.prepare('SELECT * FROM ticket_targets WHERE ticket_id = ?').get(ticketId)
    if (row === undefined) return undefined
    return {
      ticketId: String(row.ticket_id ?? ''),
      nodeId: String(row.node_id ?? ''),
      backendId: String(row.backend_id ?? ''),
      logicalWorkspaceKey: String(row.logical_workspace_key ?? ''),
      at: String(row.at ?? ''),
    }
  }

  /**
   * Write the target of one Ticket down, once.
   *
   * The first call writes it. A later call with the same target is the same fact and is accepted — a retry of a dispatch
   * that was already written down finds its own target again. A later call with another target is a conflict: a Ticket
   * is not moved to another node, and the work is not carried to a machine that does not have its files.
   */
  bindTicketTarget(ticketId: string, nodeId: string, backendId: string, logicalWorkspaceKey: string): TicketTargetRow {
    const existing = this.ticketTarget(ticketId)
    if (existing !== undefined) {
      if (existing.nodeId === nodeId && existing.backendId === backendId
        && existing.logicalWorkspaceKey === logicalWorkspaceKey) return existing
      throw new NodeBindingConflictError('ticket_target_conflict',
        `The Ticket ${ticketId} already runs on the node ${existing.nodeId} and the backend ${existing.backendId}; `
        + `it is not moved to the node ${nodeId} and the backend ${backendId}.`)
    }
    const row: TicketTargetRow = {
      ticketId, nodeId, backendId, logicalWorkspaceKey, at: this.host.now(),
    }
    this.store.db.prepare('INSERT INTO ticket_targets '
      + '(ticket_id, node_id, backend_id, logical_workspace_key, at) VALUES (?,?,?,?,?)')
      .run(row.ticketId, row.nodeId, row.backendId, row.logicalWorkspaceKey, row.at)
    return row
  }

  /** The targets of one Ticket, oldest first. */
  targetsOfTicket(ticketId: string): AssignmentTargetRow[] {
    const rows = this.store.db.prepare(
      'SELECT * FROM assignment_targets WHERE ticket_id = ? ORDER BY assignment_id').all(ticketId)
    return (rows as Record<string, unknown>[]).map(row => this.targetRow(row))
  }

  /**
   * Write the target of one Assignment down, once.
   *
   * The first call writes it. A later call with the same target is the same fact and is accepted — a retry of a dispatch
   * that was already written down finds its own target again. A later call with another target is a conflict: an
   * Assignment is not moved to another node, and the work is not carried to a machine that does not have its files.
   */
  bindTarget(assignmentId: string, ticketId: string, nodeId: string, backendId: string,
    logicalWorkspaceKey: string): AssignmentTargetRow {
    const existing = this.target(assignmentId)
    if (existing !== undefined) {
      if (existing.nodeId === nodeId && existing.backendId === backendId
        && existing.logicalWorkspaceKey === logicalWorkspaceKey) return existing
      throw new NodeBindingConflictError('assignment_target_conflict',
        `The Assignment ${assignmentId} already runs on the node ${existing.nodeId} and the backend ${existing.backendId}; `
        + `it is not moved to the node ${nodeId} and the backend ${backendId}.`)
    }
    const row: AssignmentTargetRow = {
      assignmentId, ticketId, nodeId, backendId, logicalWorkspaceKey, at: this.host.now(),
    }
    this.store.db.prepare('INSERT INTO assignment_targets '
      + '(assignment_id, ticket_id, node_id, backend_id, logical_workspace_key, at) VALUES (?,?,?,?,?,?)')
      .run(row.assignmentId, row.ticketId, row.nodeId, row.backendId, row.logicalWorkspaceKey, row.at)
    return row
  }

  /** One row of the bindings table, as this module reads it. */
  private bindingRow(row: Record<string, unknown>): NodeBindingRow {
    return {
      kind: String(row.kind ?? ''),
      nodeId: String(row.node_id ?? ''),
      backendId: String(row.backend_id ?? ''),
      at: String(row.at ?? ''),
    }
  }

  /** One row of the targets table, as this module reads it. */
  private targetRow(row: Record<string, unknown>): AssignmentTargetRow {
    return {
      assignmentId: String(row.assignment_id ?? ''),
      ticketId: String(row.ticket_id ?? ''),
      nodeId: String(row.node_id ?? ''),
      backendId: String(row.backend_id ?? ''),
      logicalWorkspaceKey: String(row.logical_workspace_key ?? ''),
      at: String(row.at ?? ''),
    }
  }
}
