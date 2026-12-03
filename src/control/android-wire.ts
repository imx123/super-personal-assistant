/**
 * The inbound shapes of the Android outbound channel.
 *
 * The phone speaks two kinds of fact up this channel: an acknowledgement of one command, and an event of the protocol.
 * Both arrive as untrusted data, so they are read as data here and never as authority: every shape is checked, every
 * bound is applied, and the text of a caller never reaches a log or an answer.
 *
 * **The channel carries the facts of a running Session and nothing else.** A review diff belongs to the primary desktop
 * node, a schedule run belongs to the control plane, and a delivery proof answers a request this control plane sent — a
 * request the Android node never gets, because the command that would carry it is not part of the first slice. The one
 * exception is the inspection of a Worker's Session: the control plane asks the phone about one Session it pinned there,
 * and the phone answers with the state that Session really has. That answer is read as strictly as every other fact here,
 * and it is never more than it says: it is a fact about one Session on one node, and it grants nothing.
 *
 * A Worker that really ended says so with its durable receipt: the receipt may travel with the status, and it is then
 * held to the very same checks the durable route holds it to, or it is refused rather than believed — a terminal status
 * that arrives here without a receipt would apply a fact that no ledger holds.
 */
import { NODE_PROTOCOL_VERSION, isWorkerTerminalStatus, type NodeEvent, type NodeStatus, type SessionInspection,
  type SessionRole, type SessionStatus, type WorkerTerminalReceiptRequest, type WorkerTerminalStatus } from '../shared/protocol.ts'

/** The longest id, key or name one fact may carry. */
const MAX_ID = 128
/** The longest free text one fact may carry. */
const MAX_TEXT = 4096
/** How many capabilities a status may name. */
const MAX_CAPABILITIES = 32
/** The largest serialized body one event may carry. */
const MAX_DATA_BYTES = 64 * 1024

/** The roles a Session may have. */
const ROLES = ['pm', 'worker', 'scout', 'router', 'manager'] as const
/** The statuses a Session may be in. */
const SESSION_STATUSES = ['starting', 'idle', 'running', 'stopping', 'stopped', 'archived', 'failed'] as const
/** The kinds a Session event may have. */
const EVENT_KINDS = ['message', 'turn-start', 'turn-end', 'error', 'usage', 'guard.denial'] as const

/** The answer of a decoder: the value, or the reason the value was refused. */
export type Decoded<T> = { ok: true; value: T } | { ok: false; error: string }

/** One acknowledgement of one command. */
export interface AndroidAck {
  /** The command the phone answers. */
  readonly commandId: string
  /** Whether the phone carried the command out. */
  readonly ok: boolean
  /** The reason of a refusal; present only when the phone refused. */
  readonly error?: { readonly code: string; readonly message: string }
}

/** One fact the phone reports up the channel. */
export type AndroidObservation =
  | { readonly kind: 'ack'; ack: AndroidAck }
  | { readonly kind: 'event'; event: NodeEvent }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A bounded string: anything longer, or of another kind, is not a value of this field. */
function boundedString(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string' || value.length > limit) return undefined
  return value
}

/** A bounded list of bounded strings. */
function boundedStrings(value: unknown, count: number, limit: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > count) return undefined
  const result: string[] = []
  for (const entry of value) {
    const text = boundedString(entry, limit)
    if (text === undefined) return undefined
    result.push(text)
  }
  return result
}

/** A whole number that is not negative. */
function wholeNumber(value: unknown): number | undefined {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return undefined
  return value as number
}

function isRole(value: string): value is SessionRole {
  return (ROLES as readonly string[]).includes(value)
}

function isSessionStatus(value: string): value is SessionStatus {
  return (SESSION_STATUSES as readonly string[]).includes(value)
}

function isEventKind(value: string): value is (typeof EVENT_KINDS)[number] {
  return (EVENT_KINDS as readonly string[]).includes(value)
}

/**
 * Read one observation body.
 *
 * The body is one of two shapes: an acknowledgement of a command, and an event of the protocol. A body of another shape
 * is refused outright — the answer says what was expected and never repeats what the caller sent.
 *
 * An event is read against the identity of the node this channel belongs to, so the check is the same one the
 * acknowledgement path uses: the envelope and the status must both name this node.
 */
export function decodeObservation(value: unknown, nodeId: string, backendId: string): Decoded<AndroidObservation> {
  if (!isRecord(value)) return { ok: false, error: 'The observation body must be a JSON object' }
  const kind = value.kind
  if (kind === 'ack') return decodeAck(value)
  if (kind === 'event') {
    const event = decodeEvent(value.event, nodeId, backendId)
    if (!event.ok) return event
    return { ok: true, value: { kind: 'event', event: event.value } }
  }
  return { ok: false, error: 'The observation body must name an acknowledgement or an event' }
}

/** Read one acknowledgement of one command. */
function decodeAck(value: Record<string, unknown>): Decoded<AndroidObservation> {
  const commandId = boundedString(value.commandId, MAX_ID)
  if (commandId === undefined || commandId === '') {
    return { ok: false, error: 'An acknowledgement must name the command it answers' }
  }
  if (value.ok === true) return { ok: true, value: { kind: 'ack', ack: { commandId, ok: true } } }
  if (value.ok !== false) return { ok: false, error: 'An acknowledgement must say whether the command was carried out' }
  const error = value.error
  if (!isRecord(error)) return { ok: false, error: 'A refusal must carry its reason' }
  const code = boundedString(error.code, MAX_ID)
  const message = boundedString(error.message, MAX_TEXT)
  if (code === undefined || code === '' || message === undefined) {
    return { ok: false, error: 'A refusal must carry a code and a message' }
  }
  return { ok: true, value: { kind: 'ack', ack: { commandId, ok: false, error: { code, message } } } }
}

/**
 * Read one event of the protocol, as the Android channel may carry it.
 *
 * The event is rebuilt from the fields that are known, so nothing the caller added travels further than this function.
 * The identity is checked here as well: the envelope and the status must both name the node this channel belongs to,
 * and the status must name the backend and the backend id this control plane configured. A status that names another
 * machine is not a fact about this one.
 */
export function decodeEvent(value: unknown, nodeId: string, backendId: string): Decoded<NodeEvent> {
  if (!isRecord(value)) return { ok: false, error: 'An event must be a JSON object' }
  if (value.protocolVersion !== NODE_PROTOCOL_VERSION) {
    return { ok: false, error: `The event must speak protocol version ${NODE_PROTOCOL_VERSION}` }
  }
  const type = value.type
  if (type === 'node.status') return decodeNodeStatus(value, nodeId, backendId)
  if (type === 'session.status') return decodeSessionStatus(value, nodeId, backendId)
  if (type === 'session.event') return decodeSessionEvent(value, nodeId)
  if (type === 'session.inspected') return decodeSessionInspected(value, nodeId)
  // A review diff belongs to the primary desktop node, a schedule run belongs to the control plane, a delivery proof
  // answers a request of the control plane, and a tool fact of another backend is not a fact of this work. None of them
  // is carried here, and the answer says so without repeating the caller's text.
  return { ok: false, error: 'This event is not carried by the Android channel' }
}

/** The envelope every event carries. */
interface EventEnvelope {
  readonly protocolVersion: typeof NODE_PROTOCOL_VERSION
  readonly nodeId: string
  readonly sessionId: string
  readonly projectId: string
  readonly assignmentId?: string
  readonly role: SessionRole
  readonly seq: number
  readonly at: string
}

/** Read the envelope every event carries. */
function decodeEnvelope(value: Record<string, unknown>, nodeId: string): Decoded<EventEnvelope> {
  if (value.nodeId !== nodeId) return { ok: false, error: 'The event does not name the node this channel belongs to' }
  const sessionId = boundedString(value.sessionId, MAX_ID)
  const projectId = boundedString(value.projectId, MAX_ID)
  const role = boundedString(value.role, MAX_ID)
  const at = boundedString(value.at, MAX_TEXT)
  if (sessionId === undefined || projectId === undefined || role === undefined || at === undefined) {
    return { ok: false, error: 'The event must carry its Session, its Project, its role and its moment' }
  }
  if (!isRole(role)) return { ok: false, error: 'The event names a role the protocol does not know' }
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 1) {
    return { ok: false, error: 'The event must carry a positive sequence number' }
  }
  const assignmentId = boundedString(value.assignmentId, MAX_ID)
  return {
    ok: true,
    value: {
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId,
      sessionId,
      projectId,
      ...(assignmentId === undefined ? {} : { assignmentId }),
      role,
      seq: value.seq as number,
      at,
    },
  }
}

/** Read the status a node reports about itself. */
function decodeNodeStatus(value: Record<string, unknown>, nodeId: string, backendId: string): Decoded<NodeEvent> {
  const envelope = decodeEnvelope(value, nodeId)
  if (!envelope.ok) return envelope
  const status = value.status
  if (!isRecord(status)) return { ok: false, error: 'A node status must carry the status of the node' }
  if (status.nodeId !== nodeId) return { ok: false, error: 'The status does not name the node this channel belongs to' }
  if (status.backend !== 'android') return { ok: false, error: 'The status must name the Android backend' }
  if (status.backendId !== backendId) {
    return { ok: false, error: 'The status must name the backend this control plane configured for the node' }
  }
  const bootId = boundedString(status.bootId, MAX_ID)
  if (bootId === undefined || bootId === '') return { ok: false, error: 'The status must name the run of the node' }
  const version = boundedString(status.version, MAX_ID)
  if (version === undefined || version === '') return { ok: false, error: 'The status must name the version of the node' }
  if (typeof status.online !== 'boolean') return { ok: false, error: 'The status must say whether the node is there' }
  const at = boundedString(status.at, MAX_TEXT)
  if (at === undefined) return { ok: false, error: 'The status must carry the moment it was taken' }
  const capabilities = status.capabilities === undefined ? [] : boundedStrings(status.capabilities,
    MAX_CAPABILITIES, MAX_ID)
  if (capabilities === undefined) return { ok: false, error: 'The status names too many capabilities' }
  const fact: NodeStatus = { nodeId, backend: 'android', backendId, version, online: status.online, at, capabilities,
    bootId }
  const event: NodeEvent = { ...envelope.value, type: 'node.status', status: fact }
  return { ok: true, value: event }
}

/** Read the status a node reports about one Session. */
function decodeSessionStatus(value: Record<string, unknown>, nodeId: string, backendId: string): Decoded<NodeEvent> {
  const envelope = decodeEnvelope(value, nodeId)
  if (!envelope.ok) return envelope
  const status = boundedString(value.status, MAX_ID)
  if (status === undefined || !isSessionStatus(status)) {
    return { ok: false, error: 'The status of the Session is not one the protocol knows' }
  }
  // A Worker that really ended says so with its durable receipt. A terminal status of a Worker that arrives here
  // without its receipt would apply a fact no ledger holds, so it is refused rather than believed — and a receipt that
  // is carried here is checked field by field and then held to the very same durable checks the receipt route holds it
  // to, so the two ways of saying the same thing stay one fact.
  const receipt = value.receipt
  if (isWorkerTerminalStatus(status) && envelope.value.role === 'worker') {
    if (receipt === undefined) {
      return { ok: false, error: 'A terminal status of a Worker must carry its receipt' }
    }
    const decoded = decodeReceipt(receipt, nodeId, backendId, status, envelope.value.sessionId)
    if (!decoded.ok) return decoded
    const receiptId = boundedString(value.receiptId, MAX_ID)
    if (receiptId !== decoded.value.receiptId) {
      return { ok: false, error: 'The receipt and the event must name the same fact' }
    }
    const event: NodeEvent = { ...envelope.value, type: 'session.status', status, receiptId, receipt: decoded.value }
    return { ok: true, value: event }
  }
  if (receipt !== undefined) {
    return { ok: false, error: 'A receipt is only carried with the terminal status of a Worker' }
  }
  const event: NodeEvent = { ...envelope.value, type: 'session.status', status }
  return { ok: true, value: event }
}

/** Read the durable receipt of a terminal fact, and check that it agrees with the event that carries it. */
function decodeReceipt(value: unknown, nodeId: string, backendId: string, status: WorkerTerminalStatus, sessionId: string):
Decoded<WorkerTerminalReceiptRequest> {
  if (!isRecord(value)) return { ok: false, error: 'A receipt must be a JSON object' }
  if (value.nodeId !== nodeId) return { ok: false, error: 'The receipt does not name the node this channel belongs to' }
  if (value.backendId !== backendId) {
    return { ok: false, error: 'The receipt does not name the backend this control plane configured for the node' }
  }
  if (value.controlSessionId !== sessionId) {
    return { ok: false, error: 'The receipt does not name the Session of the event' }
  }
  if (value.status !== status) return { ok: false, error: 'The receipt and the event must name the same status' }
  const ticketId = boundedString(value.ticketId, MAX_ID)
  const assignmentId = boundedString(value.assignmentId, MAX_ID)
  const at = boundedString(value.at, MAX_TEXT)
  const bootId = boundedString(value.bootId, MAX_ID)
  const receiptId = boundedString(value.receiptId, MAX_ID)
  if (ticketId === undefined || ticketId === '' || assignmentId === undefined || assignmentId === '') {
    return { ok: false, error: 'The receipt must name the Ticket and the Assignment of the work' }
  }
  if (at === undefined || bootId === undefined || bootId === '' || receiptId === undefined || receiptId === '') {
    return { ok: false, error: 'The receipt must name the moment, the run and the identity of the fact' }
  }
  if (!Number.isSafeInteger(value.eventId) || (value.eventId as number) < 1) {
    return { ok: false, error: 'The receipt must name the event that ended the Session' }
  }
  const assignmentEpoch = wholeNumber(value.assignmentEpoch)
  const sessionLifecycleEpoch = wholeNumber(value.sessionLifecycleEpoch)
  if (assignmentEpoch === undefined || sessionLifecycleEpoch === undefined) {
    return { ok: false, error: 'The receipt must name the generations of the work' }
  }
  return {
    ok: true,
    value: {
      nodeId,
      backendId,
      ticketId,
      assignmentId,
      controlSessionId: sessionId,
      status,
      at,
      bootId,
      eventId: value.eventId as number,
      receiptId,
      assignmentEpoch,
      sessionLifecycleEpoch,
    },
  }
}

/** Read one event of a Session's life. */
function decodeSessionEvent(value: Record<string, unknown>, nodeId: string): Decoded<NodeEvent> {
  const envelope = decodeEnvelope(value, nodeId)
  if (!envelope.ok) return envelope
  const kind = boundedString(value.kind, MAX_ID)
  if (kind === undefined || !isEventKind(kind)) {
    return { ok: false, error: 'The event of the Session is not one the protocol knows' }
  }
  const data = value.data
  if (data !== undefined) {
    let size = 0
    try {
      size = Buffer.byteLength(JSON.stringify(data), 'utf8')
    } catch {
      return { ok: false, error: 'The event carries something that cannot be read' }
    }
    if (size > MAX_DATA_BYTES) return { ok: false, error: 'The event carries more than this channel accepts' }
  }
  const event: NodeEvent = {
    ...envelope.value,
    type: 'session.event',
    kind,
    ...(data === undefined ? {} : { data }),
  }
  return { ok: true, value: event }
}

/**
 * Read the answer of the phone about one Worker's Session.
 *
 * The answer is rebuilt from the fields that are known, so nothing the caller added travels further than this function:
 * an inspection is a fact about one Session, and it carries nothing else.
 *
 * The identity is checked here as well. The envelope and the inspection must name the very same Session, the role must
 * be the one of a Worker, and the request id must be there: an answer that names no question belongs to no question.
 *
 * **A Worker that is not there is a fact of its own.** It carries the Session and the fact that it was not found, and
 * nothing else: a status, a turn or a backend id of a Session that does not exist would be a claim about nothing.
 */
function decodeSessionInspected(value: Record<string, unknown>, nodeId: string): Decoded<NodeEvent> {
  const envelope = decodeEnvelope(value, nodeId)
  if (!envelope.ok) return envelope
  if (envelope.value.role !== 'worker') {
    return { ok: false, error: 'The inspection of a Session belongs to a Worker' }
  }
  const requestId = boundedString(value.requestId, MAX_ID)
  if (requestId === undefined || requestId === '') {
    return { ok: false, error: 'The inspection must name the request it answers' }
  }
  const body = value.inspection
  if (!isRecord(body)) return { ok: false, error: 'The inspection must carry what it found' }
  const sessionId = boundedString(body.sessionId, MAX_ID)
  if (sessionId === undefined || sessionId === '') {
    return { ok: false, error: 'The inspection must name the Session it looked at' }
  }
  if (sessionId !== envelope.value.sessionId) {
    return { ok: false, error: 'The inspection and the event must name the same Session' }
  }
  if (typeof body.found !== 'boolean') {
    return { ok: false, error: 'The inspection must say whether it found the Session' }
  }
  if (!body.found) {
    // The Worker is not there: the answer is the Session and the fact that it was not found, and nothing else.
    const event: NodeEvent = { ...envelope.value, type: 'session.inspected', requestId,
      inspection: { sessionId, found: false } }
    return { ok: true, value: event }
  }
  // A Worker that is there is described by its own state: the status the protocol knows, the turn that runs right now
  // and the backend's own id of the Session. Every one of them is bounded and of the kind it claims to be.
  const status = boundedString(body.status, MAX_ID)
  if (status === undefined) {
    return { ok: false, error: 'The inspected Session must carry the status it really has' }
  }
  if (!isSessionStatus(status)) {
    return { ok: false, error: 'The status of the inspected Session is not one the protocol knows' }
  }
  let turn: number | undefined
  if (body.turn !== undefined && body.turn !== null) {
    const number = wholeNumber(body.turn)
    if (number === undefined || number < 1) {
      return { ok: false, error: 'The turn of the inspected Session is not a whole number above zero' }
    }
    turn = number
  }
  let backendSessionId: string | undefined
  if (body.backendSessionId !== undefined && body.backendSessionId !== null) {
    const text = boundedString(body.backendSessionId, MAX_ID)
    if (text === undefined) {
      return { ok: false, error: 'The backend id of the inspected Session is too long' }
    }
    backendSessionId = text
  }
  let ready: boolean | undefined
  if (body.ready !== undefined && body.ready !== null) {
    if (typeof body.ready !== 'boolean') {
      return { ok: false, error: 'The readiness of the inspected Session is not a yes or a no' }
    }
    ready = body.ready
  }
  const inspection: SessionInspection = {
    sessionId,
    found: true,
    status,
    ...(turn === undefined ? {} : { turn }),
    ...(backendSessionId === undefined ? {} : { backendSessionId }),
    ...(ready === undefined ? {} : { ready }),
  }
  const event: NodeEvent = { ...envelope.value, type: 'session.inspected', requestId, inspection }
  return { ok: true, value: event }
}
