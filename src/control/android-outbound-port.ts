/**
 * The control plane's side of the Android outbound transport.
 *
 * A desktop node is *reached*: the control plane opens a connection to it. An Android node is the other way round — the
 * phone dials the control plane, and the control plane pushes the commands down the stream the phone opened. This module
 * is that downward stream and the narrow upward door beside it.
 *
 * **The phone is the client; the control plane is the server.** The phone opens `GET /v1/nodes/<id>/commands` and holds
 * it open; the control plane writes one `command` frame per command; the phone answers each one on
 * `POST /v1/nodes/<id>/observations`. A command is confirmed when the phone says so and not before: a stream that carries
 * a command is not a command that ran, and a phone that never answers leaves the outcome unknown.
 *
 * The stream carries the identity of the connection it belongs to. A new stream supersedes the old one, and the answers of
 * the old stream are refused — they name a connection that no longer carries the work.
 *
 * **An inspection is tied to the question that asked for it.** The control plane may ask the phone about one Session it
 * pinned to that node, and the phone answers with the state that Session really has. The answer is only read when it
 * names the very question that is waiting for it — the key of the command and the Session it was about — on the very
 * stream the question went out on. An answer that names no question, another Session or another stream is refused before
 * it reaches a listener or a Session record: it is not an answer to anything.
 *
 * Everything here is bounded: the commands kept for a replay, the answers remembered for a duplicate, the questions that
 * are still open, the timers that wait for an answer. A command body may hold a short-lived Session token, so it is held
 * in memory only and never written down, and a body is dropped as soon as its command is answered.
 */
import { randomUUID } from 'node:crypto'
import { NODE_PROTOCOL_VERSION, NodeRefusalError, NodeUnconfirmedError, type MultiNodeNodeRegistration, type NodeCommand,
  type NodeEvent, type NodePort, type SessionInspection } from '../shared/protocol.ts'
import { decodeObservation } from './android-wire.ts'

/** The stream a command is written to. */
export interface AndroidCommandStream {
  /** Write one frame. */
  write(chunk: string): void
  /** End the stream. */
  end(): void
}

/** How long a command waits for its answer before the outcome is unknown. */
export const DEFAULT_ANDROID_COMMAND_TIMEOUT_MS = 15_000
/** How long an inspection waits for the phone's answer before the outcome is unknown. */
export const DEFAULT_ANDROID_INSPECTION_TIMEOUT_MS = 5_000
/** How many unanswered commands are kept, so a short disconnect can be replayed. */
const DEFAULT_MAX_COMMANDS = 64
/** How many answers are remembered, so a repeated answer is recognised as the same one. */
const DEFAULT_MAX_ANSWERS = 256
/** How many questions are kept open at the same time. */
const DEFAULT_MAX_INSPECTIONS = 32
/** How many answered questions are remembered, so a repeated answer is recognised as the same one. */
const DEFAULT_MAX_SETTLED_INSPECTIONS = 64

/** The answer of one command. */
interface AckResult {
  readonly ok: boolean
  readonly code?: string
}

/** One command this control plane sent, and what became of it. */
interface OutboundCommand {
  /** The number of this command in this node's stream. */
  readonly seq: number
  /** The id the phone answers this command with. */
  readonly commandId: string
  /** The key the phone deduplicates by. */
  readonly idempotencyKey: string
  /** The command itself; it may hold a short-lived Session token and is never written down. */
  readonly command: NodeCommand
  /** The stream this command was last written to. */
  leaseId: string
  /** Whether this command is business work, rather than the greeting of a stream. */
  readonly business: boolean
  /** Whether the caller has been told how the command ended. */
  settled: boolean
  /** The answer the phone gave, once it gave one. */
  answer?: AckResult
  /** Settles the caller. */
  resolve?: () => void
  /** Refuses the caller. */
  reject?: (error: Error) => void
  /** The timer that ends the wait. */
  timer?: ReturnType<typeof setTimeout>
}

/** The greeting of one stream: the registration the phone is told about. */
interface StreamGreeting {
  readonly commandId: string
  readonly registration: MultiNodeNodeRegistration
  readonly promise: Promise<void>
}

/** The stream of one node, and what is true about it. */
interface AndroidLease {
  /** The id of this connection; it is different for every stream. */
  readonly id: string
  /** Where the commands go. */
  readonly stream: AndroidCommandStream
  /** Whether the greeting of this stream has been written. */
  greeted: boolean
  /** Whether the node named its run on this stream in a fresh, valid status: it proved itself here. */
  statusVerified: boolean
  /** Whether the node is there: the last valid status it sent on this stream said it was online. */
  online: boolean
  /** The run of the node, once it named one. */
  bootId?: string
  /** The greeting, while it is still the one of this stream. */
  greeting?: StreamGreeting
}

/**
 * One question this transport asked the phone about one Session.
 *
 * The question is tied to three things at once: the key of the command that carried it, the Session it was about and the
 * stream it went out on. An answer that does not carry all three is not an answer to this question.
 */
interface OutstandingInspection {
  /** The key of the command the phone answers; it is the request id of the answer. */
  readonly requestId: string
  /** The Session the question was about. */
  readonly sessionId: string
  /** The stream the question went out on. */
  readonly leaseId: string
  /** Whether the caller has been told how the question ended. */
  settled: boolean
  /** Settles the caller. */
  resolve?: (inspection: SessionInspection) => void
  /** Refuses the caller. */
  reject?: (error: Error) => void
  /** The timer that ends the wait. */
  timer?: ReturnType<typeof setTimeout>
}

/**
 * One question that is over.
 *
 * `answered` says whether the phone ever answered it. A question that was answered may be answered again — the very same
 * fact — while a question that ended without an answer stays unanswered: a late answer of it is stale and is refused.
 */
interface SettledInspection {
  /** The Session the question was about. */
  readonly sessionId: string
  readonly leaseId: string
  /** Whether the phone ever answered the question. */
  readonly answered: boolean
}

/** What one request of the phone was answered with. */
export type AndroidRefusal =
  | { readonly ok: true }
  | {
    readonly ok: false
    readonly status: 400 | 409
    readonly code: string
    readonly error: string
    readonly resumeFrom?: string
  }

export interface AndroidOutboundPortOptions {
  /** The node this stream belongs to. */
  readonly nodeId: string
  /** The backend inside the node, as this control plane configured it. */
  readonly backendId: string
  /** The generation of this stream's numbering; a cursor of another generation is stale. */
  readonly epoch?: string
  /** How long a command waits for its answer. */
  readonly commandTimeoutMs?: number
  /** How long an inspection waits for the phone's answer. */
  readonly inspectionTimeoutMs?: number
  /** How many unanswered commands are kept for a replay. */
  readonly maxCommands?: number
  /** How many answers are remembered for a duplicate. */
  readonly maxAnswers?: number
  /** How many questions are kept open at the same time. */
  readonly maxInspections?: number
  /** The clock of the transport's own facts. */
  readonly now?: () => string
}

/** Whether two registrations say the same thing. */
function sameRegistration(left: MultiNodeNodeRegistration, right: MultiNodeNodeRegistration): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** Whether two answers say the same thing. */
function sameAnswer(left: AckResult, right: AckResult): boolean {
  return left.ok === right.ok && left.code === right.code
}

/**
 * The transport of one Android node, seen from the control plane.
 *
 * The kernel talks to it exactly as it talks to any other node: {@link send} carries a command and waits for the node to
 * answer it, and {@link subscribe} delivers the facts the node reports. What differs is where the connection comes from.
 */
export class AndroidOutboundPort implements NodePort {
  private readonly nodeId: string
  private readonly backendId: string
  private readonly commandTimeoutMs: number
  private readonly inspectionTimeoutMs: number
  private readonly maxCommands: number
  private readonly maxAnswers: number
  private readonly maxInspections: number
  private readonly now: () => string
  /** The generation of this stream's numbering; a cursor of another generation is stale. */
  readonly epoch: string
  /** The number of the last command written; it only moves forward. */
  private sequence = 0
  /** The highest sequence whose command was forgotten; a cursor below it names a command this server cannot serve. */
  private forgottenThrough = 0
  /** The stream of this node, when one is open. */
  private lease?: AndroidLease
  /** The run of the node, as the last stream proved it. */
  private verifiedBootId?: string
  /**
   * The run this transport remembers, and the last event number it accepted for that run.
   *
   * The numbering belongs to the run, not to the stream: a phone that reconnects carries its own numbers on, and a
   * number this transport already has is a replay of a fact it knows. The high water is kept across connections, so a
   * status that repeats an old number says nothing new — not even on a stream that has not proved itself yet.
   */
  private rememberedBootId?: string
  private rememberedSeq = 0
  /** The registration the phone is told about when a stream opens. */
  private registration?: MultiNodeNodeRegistration
  /** The commands that were sent and are not answered yet; their bodies are held for a replay and dropped when answered. */
  private readonly commands = new Map<string, OutboundCommand>()
  /** The answers already given; a repeated answer is recognised by these, and no body is kept. */
  private readonly answers = new Map<string, AckResult>()
  /** The questions this transport asked and that are still open, by the key of the command that carried them. */
  private readonly inspections = new Map<string, OutstandingInspection>()
  /** The questions that are over; a repeated answer is recognised by these, and no body is kept. */
  private readonly settledInspections = new Map<string, SettledInspection>()
  /** The listeners of the facts this node reports. */
  private readonly listeners = new Set<(event: NodeEvent) => void>()
  /** Called when a new stream of this node is open. */
  onOpen?: () => void
  /** Called when the stream of this node ended. */
  onDisconnect?: () => void
  private closed = false

  constructor(options: AndroidOutboundPortOptions) {
    this.nodeId = options.nodeId
    this.backendId = options.backendId
    const timeout = options.commandTimeoutMs ?? DEFAULT_ANDROID_COMMAND_TIMEOUT_MS
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new Error('The Android command timeout must be a positive finite number of milliseconds')
    }
    this.commandTimeoutMs = timeout
    const inspectionTimeout = options.inspectionTimeoutMs ?? DEFAULT_ANDROID_INSPECTION_TIMEOUT_MS
    if (!Number.isFinite(inspectionTimeout) || inspectionTimeout <= 0) {
      throw new Error('The Android inspection timeout must be a positive finite number of milliseconds')
    }
    this.inspectionTimeoutMs = inspectionTimeout
    this.maxCommands = Math.max(1, options.maxCommands ?? DEFAULT_MAX_COMMANDS)
    this.maxAnswers = Math.max(1, options.maxAnswers ?? DEFAULT_MAX_ANSWERS)
    this.maxInspections = Math.max(1, options.maxInspections ?? DEFAULT_MAX_INSPECTIONS)
    this.now = options.now ?? (() => new Date().toISOString())
    this.epoch = options.epoch ?? randomUUID()
  }

  /** The node this stream belongs to. */
  get node(): string {
    return this.nodeId
  }

  /** The number of the last command written. */
  get lastSequence(): number {
    return this.sequence
  }

  /** Whether a stream of this node is open. */
  get connected(): boolean {
    return this.lease !== undefined
  }

  /** Whether the node proved itself on the open stream, and is there. */
  get verified(): boolean {
    const lease = this.lease
    return lease !== undefined && lease.statusVerified && lease.online
  }

  /**
   * The registration the phone is told about when a stream opens.
   *
   * The kernel states it once and the transport keeps it: every new stream starts with the same registration, so the phone
   * learns who this control plane is before it is asked to do anything.
   */
  setRegistration(registration: MultiNodeNodeRegistration): void {
    if (this.registration !== undefined && sameRegistration(this.registration, registration)) return
    this.registration = registration
    this.greet()
  }

  /**
   * Carry one command to the phone and wait for its answer.
   *
   * The answer is the only confirmation: the command is confirmed when the phone says it carried it out, refused when the
   * phone says it did not, and unknown when the stream dies, the wait runs out or the phone answers something else.
   */
  send(command: NodeCommand): Promise<void> {
    if (this.closed) {
      return Promise.reject(new NodeUnconfirmedError(`The node ${this.nodeId} is no longer reachable`))
    }
    const lease = this.lease
    if (lease === undefined) {
      return Promise.reject(new NodeUnconfirmedError(`The node ${this.nodeId} has no open command stream`))
    }
    if (command.type === 'node.register') {
      // The greeting travels once per stream: a second registration on the same stream would only repeat that fact.
      this.setRegistration(command.registration)
      if (lease.greeting === undefined) {
        return Promise.reject(new NodeUnconfirmedError(
          `The node ${this.nodeId} was not greeted on this stream`))
      }
      return lease.greeting.promise
    }
    if (!lease.greeted) {
      return Promise.reject(new NodeUnconfirmedError(
        `The node ${this.nodeId} has not been registered on this stream`))
    }
    if (!lease.statusVerified || !lease.online) {
      // The node has not proved itself on this stream yet: a command would go out to a machine that has not said who it
      // is, and the phone may not even be listening for it yet.
      return Promise.reject(new NodeUnconfirmedError(
        `The node ${this.nodeId} has not reported itself on this stream`))
    }
    return this.write(lease, command, true).promise
  }

  /** Listen to the facts this node reports. */
  subscribe(listener: (event: NodeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Ask the phone about one Session it holds.
   *
   * The question is the ordinary `session.inspect` command, and the answer is the ordinary `session.inspected` event: the
   * phone acknowledges the command first and then reports the state of the Session. The answer is only read when it names
   * this very question — the key of the command and the Session it was about — on the very stream the question went out
   * on, so a reply of another question, of another Session or of a stream that is gone is refused instead of believed.
   *
   * **The outcome is unknown when the phone does not answer.** A question that ran out of time, a stream that died and a
   * phone that answered about something else all leave one thing certain: the control plane does not know what the Session
   * is doing. An inspection never grants a right of its own, and an unknown answer never stands in for a fact.
   */
  async inspect(sessionId: string): Promise<SessionInspection> {
    if (this.closed) {
      throw new NodeUnconfirmedError(`The node ${this.nodeId} is no longer reachable`)
    }
    const lease = this.lease
    if (lease === undefined) {
      throw new NodeUnconfirmedError(`The node ${this.nodeId} has no open command stream`)
    }
    if (!lease.greeted) {
      throw new NodeUnconfirmedError(`The node ${this.nodeId} has not been registered on this stream`)
    }
    if (!lease.statusVerified || !lease.online) {
      // The node has not proved itself on this stream yet: a question would go out to a machine that has not said who it
      // is, and the phone may not even be listening for it yet.
      throw new NodeUnconfirmedError(`The node ${this.nodeId} has not reported itself on this stream`)
    }
    const requestId = `session-inspect:${sessionId}:${randomUUID()}`
    const command: NodeCommand = {
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: this.nodeId,
      idempotencyKey: requestId,
      at: this.now(),
      type: 'session.inspect',
      sessionId,
    }
    const written = this.write(lease, command, true)
    if (written.inspection === undefined) {
      throw new NodeUnconfirmedError(`The node ${this.nodeId} did not take the inspection of ${sessionId}`)
    }
    return written.inspection.answer
  }

  /**
   * Open a new stream of commands, superseding the one that was open.
   *
   * The previous stream is closed and the commands it carried are left unconfirmed: the phone may have carried them out
   * and may not have, and only the phone can say. The new stream starts the greeting again, and the answers of the old
   * stream are refused — they name a connection that no longer carries the work.
   */
  openStream(connectionId: string, stream: AndroidCommandStream): void {
    if (connectionId === '') throw new Error('A command stream needs an id of its own')
    const previous = this.lease
    const lease: AndroidLease = { id: connectionId, stream, greeted: false, statusVerified: false, online: false }
    this.lease = lease
    if (previous !== undefined) {
      this.lose(previous, new Error('The command stream was replaced'))
      try { previous.stream.end() } catch { /* an already-broken stream needs no ending */ }
      // The node that was there is not there any more: the owner is told at once, before the new stream is greeted.
      // The old stream's own close is ignored afterwards — it names a connection that no longer carries the work.
      this.notifyDisconnect()
    }
    // The greeting is the first frame of every stream: the phone is told who this control plane is before it is asked to
    // do anything, and no business command may precede it.
    this.greet()
    try {
      this.onOpen?.()
    } catch (error) {
      process.stderr.write(`superagent android node open handler failed: ${
        error instanceof Error ? error.message : String(error)}\n`)
    }
  }

  /** The stream of this node ended. */
  closeStream(connectionId: string): void {
    const lease = this.lease
    if (lease === undefined || lease.id !== connectionId) return
    this.lease = undefined
    this.lose(lease, new Error('The command stream ended'))
    this.notifyDisconnect()
  }

  /** The old credential must neither keep its stream nor replay unconfirmed commands into the new lease. */
  retireCredential(): void {
    const lease = this.lease
    if (lease !== undefined) {
      this.closeStream(lease.id)
      try { lease.stream.end() } catch { /* already closed */ }
    }
    this.commands.clear()
  }

  /** Tell the owner that this node is not there: it is offline until it dials in again. */
  private notifyDisconnect(): void {
    try {
      this.onDisconnect?.()
    } catch (error) {
      process.stderr.write(`superagent android node disconnect handler failed: ${
        error instanceof Error ? error.message : String(error)}\n`)
    }
  }

  /**
   * Whether a cursor of the phone still fits this stream's numbering.
   *
   * The cursor names the last command the phone saw. It says nothing about what the phone carried out — only an answer
   * does that — so a cursor of another generation is refused rather than believed, and the phone is told where to go on.
   */
  checkCursor(cursor: string | undefined | null): AndroidRefusal {
    const text = (cursor ?? '').trim()
    if (text === '') return { ok: true }
    const separator = text.indexOf(':')
    // The epoch is the name of this run of the control plane; the number is the command it names. The number is a whole,
    // canonical decimal: `0`, or a number that starts with a digit and carries nothing but digits. `1e2`, `+1`, ` 1` and
    // an empty tail are not numbers this server ever wrote, so a cursor that carries one names no command at all.
    const epoch = separator < 0 ? '' : text.slice(0, separator)
    const digits = separator < 0 ? '' : text.slice(separator + 1)
    if (separator <= 0 || epoch === '' || !/^(?:0|[1-9][0-9]*)$/.test(digits)
      || !Number.isSafeInteger(Number(digits))) {
      return { ok: false, status: 400, code: 'INVALID_CURSOR', error: 'The cursor is not a command id' }
    }
    const seq = Number(digits)
    if (epoch !== this.epoch) {
      // The cursor belongs to a run of this control plane that is gone: nothing it names can be carried over, and the
      // phone is told where this run stands.
      return {
        ok: false,
        status: 409,
        code: 'CURSOR_GAP',
        error: 'The cursor belongs to a stream that is no longer available',
        resumeFrom: `${this.epoch}:${this.sequence}`,
      }
    }
    if (seq > this.sequence) {
      // The phone saw a command this server never wrote: the two are not talking about the same stream.
      return {
        ok: false,
        status: 409,
        code: 'CURSOR_GAP',
        error: 'The cursor belongs to a stream that is no longer available',
        resumeFrom: `${this.epoch}:${this.sequence}`,
      }
    }
    if (seq < this.forgottenThrough) {
      // The commands between the cursor and here were forgotten before they were answered: the phone may have missed one,
      // and this server can no longer say which.
      return {
        ok: false,
        status: 409,
        code: 'CURSOR_GAP',
        error: 'The cursor names commands this server can no longer serve',
        resumeFrom: `${this.epoch}:${this.forgottenThrough}`,
      }
    }
    return { ok: true }
  }

  /**
   * Take one observation of the phone.
   *
   * The observation names the connection it belongs to, and a connection that is no longer the one carrying the work is
   * refused: its answer belongs to a stream that has been replaced. The check runs before the body is read into the state
   * of the node, so an answer of an old stream cannot touch the lease that replaced it.
   */
  observe(connectionId: string, body: unknown): AndroidRefusal {
    const lease = this.lease
    if (lease === undefined || lease.id !== connectionId) {
      return { ok: false, status: 409, code: 'STALE_CONNECTION', error: 'This connection is no longer the active one' }
    }
    const decoded = decodeObservation(body, this.nodeId, this.backendId)
    if (!decoded.ok) {
      return { ok: false, status: 400, code: 'INVALID_OBSERVATION', error: decoded.error }
    }
    if (decoded.value.kind === 'ack') return this.answer(decoded.value.ack)
    return this.report(lease, decoded.value.event)
  }

  /** Close the transport: every command that is still open ends as unknown. */
  close(): void {
    if (this.closed) return
    this.closed = true
    const lease = this.lease
    this.lease = undefined
    if (lease !== undefined) {
      this.lose(lease, new Error('The transport was closed'))
      try { lease.stream.end() } catch { /* an already-broken stream needs no ending */ }
    }
    this.commands.clear()
    this.answers.clear()
    this.inspections.clear()
    this.settledInspections.clear()
    this.listeners.clear()
  }

  /** Write the greeting of the open stream, when there is one and it has not been written yet. */
  private greet(): void {
    const lease = this.lease
    const registration = this.registration
    if (lease === undefined || registration === undefined) return
    if (lease.greeting !== undefined && sameRegistration(lease.greeting.registration, registration)) return
    const command: NodeCommand = {
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: this.nodeId,
      idempotencyKey: `node-register:${this.nodeId}:${randomUUID()}`,
      at: this.now(),
      type: 'node.register',
      registration,
    }
    const written = this.write(lease, command, false)
    lease.greeted = true
    lease.greeting = { commandId: written.commandId, registration, promise: written.promise }
  }

  /** Write one command to the stream and wait for its answer. */
  private write(lease: AndroidLease, command: NodeCommand, business: boolean):
  { commandId: string; promise: Promise<void>; inspection?: { answer: Promise<SessionInspection> } } {
    const seq = ++this.sequence
    const commandId = `${this.epoch}:${seq}`
    // A question about a Session is open from the moment it goes out: the phone answers it with an event, and the event
    // is only read when it names this question.
    const inspection = command.type === 'session.inspect'
      ? this.openInspection(command.idempotencyKey, command.sessionId, lease.id)
      : undefined
    const promise = new Promise<void>((resolve, reject) => {
      const entry: OutboundCommand = {
        seq,
        commandId,
        idempotencyKey: command.idempotencyKey,
        command,
        leaseId: lease.id,
        business,
        settled: false,
        resolve,
        reject,
      }
      entry.timer = setTimeout(() => { this.timeout(commandId) }, this.commandTimeoutMs)
      entry.timer.unref?.()
      this.remember(entry)
      try {
        lease.stream.write(`event: command\nid: ${commandId}\ndata: ${JSON.stringify(command)}\n\n`)
      } catch (error) {
        this.clearTimer(entry)
        this.settleUnknown(entry, error instanceof Error ? error : new Error(String(error)))
      }
    })
    // The promise is settled by the answer of the phone, and the caller may not be interested in it (a greeting nobody
    // waits for); the rejection is therefore consumed here and never surfaces as an unhandled one.
    promise.catch(() => {})
    if (inspection !== undefined) {
      // A command the phone refused or never answered leaves the question without an answer: the caller is told that the
      // outcome is unknown, and a later reply of the phone is stale rather than the answer of an open question.
      promise.catch((error: unknown) => {
        this.failInspection(command.idempotencyKey, error instanceof Error ? error : new Error(String(error)))
      })
    }
    return { commandId, promise, ...(inspection === undefined ? {} : { inspection }) }
  }

  /** Keep the command, and drop the oldest one when the bound is reached. */
  private remember(entry: OutboundCommand): void {
    this.commands.set(entry.commandId, entry)
    while (this.commands.size > this.maxCommands) {
      const oldest = this.commands.keys().next()
      if (oldest.done) break
      const dropped = this.commands.get(oldest.value)
      this.commands.delete(oldest.value)
      if (dropped === undefined) continue
      // The command is forgotten before it was answered: the phone may never have got it, and this server can no longer
      // say so. The caller is told the outcome is unknown, and the wait for an answer ends with it.
      this.forgottenThrough = Math.max(this.forgottenThrough, dropped.seq)
      this.clearTimer(dropped)
      this.settleUnknown(dropped, new NodeUnconfirmedError(
        `The command ${dropped.command.type} was forgotten before it was answered`))
    }
  }

  /** Remember an answer, so a repeated one is recognised as the same one. */
  private rememberAnswer(commandId: string, answer: AckResult): void {
    this.answers.set(commandId, answer)
    while (this.answers.size > this.maxAnswers) {
      const oldest = this.answers.keys().next()
      if (oldest.done) break
      this.answers.delete(oldest.value)
    }
  }

  /** Stop the wait of one command. */
  private clearTimer(entry: OutboundCommand): void {
    if (entry.timer === undefined) return
    clearTimeout(entry.timer)
    entry.timer = undefined
  }

  /** The wait for an answer ran out: the outcome is unknown. */
  private timeout(commandId: string): void {
    const entry = this.commands.get(commandId)
    if (entry === undefined || entry.answer !== undefined) return
    this.clearTimer(entry)
    this.settleUnknown(entry, new NodeUnconfirmedError(
      `The node ${this.nodeId} did not answer ${entry.command.type} within ${this.commandTimeoutMs} ms`))
  }

  /** One stream lost its commands: every command it carried ends as unknown. */
  private lose(lease: AndroidLease, error: Error): void {
    for (const entry of [...this.commands.values()]) {
      if (entry.leaseId !== lease.id) continue
      this.clearTimer(entry)
      if (entry.business && entry.command.type !== 'session.inspect') {
        // The command may have reached the phone or may not have: only the phone can say, and it has not. The command is
        // kept, so a stream of the same run may carry it again.
        this.settleUnknown(entry, error)
        continue
      }
      // The greeting of a stream that is gone is not a question any more: the next stream greets again.
      this.commands.delete(entry.commandId)
      this.settleUnknown(entry, error)
    }
    // The questions of that stream are unknown as well: the phone may answer them on a stream that is gone, and a later
    // answer of it is stale rather than the answer of an open question.
    for (const entry of [...this.inspections.values()]) {
      if (entry.leaseId !== lease.id) continue
      this.failInspection(entry.requestId, error)
    }
  }

  /** Tell the caller that the outcome of this command is unknown. */
  private settleUnknown(entry: OutboundCommand, error: Error): void {
    if (entry.settled) return
    entry.settled = true
    const reason = error instanceof NodeUnconfirmedError ? error : new NodeUnconfirmedError(error.message, { cause: error })
    entry.reject?.(reason)
  }

  /** Take the answer of one command. */
  private answer(ack: { commandId: string; ok: boolean; error?: { code: string; message: string } }): AndroidRefusal {
    const result: AckResult = ack.ok ? { ok: true } : { ok: false, code: ack.error?.code }
    const entry = this.commands.get(ack.commandId)
    if (entry === undefined) {
      // The command is not waiting any more: it was answered before, and the answer says whether this one agrees with
      // it. A command that was never sent is not an answer at all.
      const known = this.answers.get(ack.commandId)
      if (known === undefined) {
        return { ok: false, status: 409, code: 'UNKNOWN_COMMAND', error: 'No command with that id is waiting for an answer' }
      }
      if (sameAnswer(known, result)) return { ok: true }
      return { ok: false, status: 409, code: 'CONFLICTING_ANSWER', error: 'That command was already answered differently' }
    }
    if (entry.answer !== undefined) {
      if (sameAnswer(entry.answer, result)) return { ok: true }
      return { ok: false, status: 409, code: 'CONFLICTING_ANSWER', error: 'That command was already answered differently' }
    }
    // The answer belongs to the stream that carried the work. An answer that names a command of a stream that is gone
    // confirms nothing — that command was carried by a connection this one replaced — and an answer that arrives before
    // the node proved itself on this stream is not yet about work this control plane may trust. The greeting is the one
    // exception: it is answered on the stream it was written to, before the node proved itself on it.
    const lease = this.lease
    if (lease === undefined || lease.id !== entry.leaseId) {
      return { ok: false, status: 409, code: 'STALE_ANSWER',
        error: 'That command was carried by a stream that is no longer the active one' }
    }
    if (entry.business && !lease.statusVerified) {
      return { ok: false, status: 409, code: 'NOT_VERIFIED',
        error: 'The node has not proved itself on this stream yet' }
    }
    entry.answer = result
    this.clearTimer(entry)
    // The body of a finished command is dropped: only the answer is kept, so a repeated one can be recognised.
    this.commands.delete(entry.commandId)
    this.rememberAnswer(entry.commandId, result)
    if (!entry.settled) {
      entry.settled = true
      if (ack.ok) entry.resolve?.()
      else entry.reject?.(new NodeRefusalError(ack.error?.code, ack.error?.message ?? 'The node refused the command'))
    }
    return { ok: true }
  }

  /**
   * Open one question about one Session.
   *
   * The question is tied to the key of the command that carries it, to the Session it is about and to the stream it goes
   * out on. It waits for a bounded time, and it is over when the phone answers it, when the command is refused, or when
   * the wait runs out.
   */
  private openInspection(requestId: string, sessionId: string, leaseId: string):
  { answer: Promise<SessionInspection> } {
    let resolve!: (inspection: SessionInspection) => void
    let reject!: (error: Error) => void
    const answer = new Promise<SessionInspection>((res, rej) => { resolve = res; reject = rej })
    const entry: OutstandingInspection = { requestId, sessionId, leaseId, settled: false, resolve, reject }
    entry.timer = setTimeout(() => { this.timeoutInspection(requestId) }, this.inspectionTimeoutMs)
    entry.timer.unref?.()
    this.inspections.set(requestId, entry)
    while (this.inspections.size > this.maxInspections) {
      const oldest = this.inspections.keys().next()
      if (oldest.done) break
      // The oldest question is forgotten before it was answered: the phone may never answer it, and this transport can
      // no longer say so. The caller is told that the outcome is unknown.
      this.failInspection(oldest.value, new NodeUnconfirmedError(
        `The inspection of a Session was forgotten before the node ${this.nodeId} answered it`))
    }
    // The answer settles on its own; nobody has to wait for it.
    answer.catch(() => {})
    return { answer }
  }

  /** Stop the wait of one question. */
  private clearInspectionTimer(entry: OutstandingInspection): void {
    if (entry.timer === undefined) return
    clearTimeout(entry.timer)
    entry.timer = undefined
  }

  /** Remember that one question is over, so a repeated answer is recognised as the same one. */
  private rememberSettledInspection(entry: OutstandingInspection, answered: boolean): void {
    this.settledInspections.set(entry.requestId, { sessionId: entry.sessionId, leaseId: entry.leaseId, answered })
    while (this.settledInspections.size > DEFAULT_MAX_SETTLED_INSPECTIONS) {
      const oldest = this.settledInspections.keys().next()
      if (oldest.done) break
      this.settledInspections.delete(oldest.value)
    }
  }

  /** The phone answered the question: the caller is told what the Session really is. */
  private settleInspection(entry: OutstandingInspection, inspection: SessionInspection): void {
    this.clearInspectionTimer(entry)
    this.inspections.delete(entry.requestId)
    this.rememberSettledInspection(entry, true)
    if (entry.settled) return
    entry.settled = true
    entry.resolve?.(inspection)
  }

  /** The question ended without an answer: the caller is told that the outcome is unknown. */
  private failInspection(requestId: string, error: Error): void {
    const entry = this.inspections.get(requestId)
    if (entry === undefined) return
    this.clearInspectionTimer(entry)
    this.inspections.delete(requestId)
    this.rememberSettledInspection(entry, false)
    if (entry.settled) return
    entry.settled = true
    // A refusal is the phone's own word that the question was not carried out; anything else leaves the outcome unknown.
    const reason = error instanceof NodeRefusalError || error instanceof NodeUnconfirmedError
      ? error
      : new NodeUnconfirmedError(error.message, { cause: error })
    entry.reject?.(reason)
  }

  /** The wait for an answer ran out: the outcome is unknown. */
  private timeoutInspection(requestId: string): void {
    const entry = this.inspections.get(requestId)
    if (entry === undefined) return
    this.failInspection(requestId, new NodeUnconfirmedError(
      `The node ${this.nodeId} did not answer the inspection of ${entry.sessionId} within ${this.inspectionTimeoutMs} ms`))
  }

  /**
   * Take the answer of one inspection.
   *
   * The answer is only an answer when it names the question that is waiting for it: the key of the command that asked,
   * the Session it was about and the stream it went out on. An answer that names no open question is refused; one that
   * names another Session or another stream is refused as well. Nothing is published and no Session record is touched
   * before all three hold.
   */
  private answerInspection(lease: AndroidLease, event: Extract<NodeEvent, { type: 'session.inspected' }>): AndroidRefusal {
    const entry = this.inspections.get(event.requestId)
    if (entry === undefined) {
      // The very same answer again is the very same fact: it is acknowledged and it changes nothing. An answer of a
      // question that was never asked, or of one that ended without an answer, is stale and is refused.
      const settled = this.settledInspections.get(event.requestId)
      if (settled?.answered && settled.leaseId === lease.id && settled.sessionId === event.inspection.sessionId) {
        return { ok: true }
      }
      return { ok: false, status: 409, code: 'UNSOLICITED_INSPECTION',
        error: 'No inspection of this node is waiting for that answer' }
    }
    if (entry.leaseId !== lease.id) {
      // The question went out on a stream that no longer carries the work: the answer names a connection that is gone.
      return { ok: false, status: 409, code: 'STALE_INSPECTION',
        error: 'That answer belongs to a stream that is no longer the active one' }
    }
    if (entry.sessionId !== event.inspection.sessionId) {
      // The answer is about another Session than the one that was asked about.
      return { ok: false, status: 409, code: 'INSPECTION_MISMATCH',
        error: 'That answer is about another Session' }
    }
    this.settleInspection(entry, event.inspection)
    this.rememberSeq(event.seq)
    this.publish(event)
    return { ok: true }
  }

  /** Take one fact of the node. */
  private report(lease: AndroidLease, event: NodeEvent): AndroidRefusal {
    if (event.type === 'node.status') {
      const status = event.status
      if (status.nodeId !== this.nodeId || status.backendId !== this.backendId || status.backend !== 'android'
        || typeof status.bootId !== 'string' || status.bootId === '') {
        return { ok: false, status: 400, code: 'INVALID_NODE_STATUS',
          error: 'The status does not name the node and the backend this channel belongs to' }
      }
      if (lease.bootId !== undefined && lease.bootId !== status.bootId) {
        // One stream carries one run of the node: a second run on the same stream is a contradiction, not a fact.
        return { ok: false, status: 400, code: 'BOOT_CHANGED',
          error: 'The run of the node changed while the stream was open' }
      }
      if (this.rememberedBootId === status.bootId && event.seq <= this.rememberedSeq) {
        // A status that repeats a number this transport already took is a replay of a fact it knows: it is answered
        // again, and it changes nothing — neither the proof of this stream, nor the commands carried again.
        return { ok: true }
      }
      lease.bootId = status.bootId
      lease.statusVerified = true
      lease.online = status.online
      if (this.rememberedBootId !== status.bootId) {
        // A new run of the node counts its events from 1 again: the high water of the old run does not apply to it.
        this.rememberedBootId = status.bootId
        this.rememberedSeq = 0
      }
      this.rememberedSeq = Math.max(this.rememberedSeq, event.seq)
      if (status.online) {
        if (this.verifiedBootId !== undefined && this.verifiedBootId !== status.bootId) {
          // A new run of the node knows nothing of what the old one was asked to do: the commands are not carried over,
          // and the kernel reconciles what became of them.
          for (const entry of [...this.commands.values()]) {
            if (!entry.business || entry.answer !== undefined) continue
            this.clearTimer(entry)
            this.settleUnknown(entry, new NodeUnconfirmedError(
              `The node ${this.nodeId} restarted before it answered ${entry.command.type}`))
            this.commands.delete(entry.commandId)
          }
          // The same is true of the questions: the old run's answer would be about work the new run never did, so the
          // question is over and its outcome is unknown.
          for (const entry of [...this.inspections.values()]) {
            this.failInspection(entry.requestId, new NodeUnconfirmedError(
              `The node ${this.nodeId} restarted before it answered the inspection of ${entry.sessionId}`))
          }
        }
        this.verifiedBootId = status.bootId
      }
      // The registry hears the node before the commands are carried again: it is the registry that decides whether
      // this node may be sent work.
      this.publish(event)
      if (status.online) this.replay(lease)
      return { ok: true }
    }
    // A fact of a Session is only taken from a stream whose node has proved itself: a node that has not named its run
    // is a node this control plane cannot act on yet, and the phone is told to say who it is and try again.
    if (!lease.statusVerified) {
      return { ok: false, status: 409, code: 'NOT_VERIFIED',
        error: 'The node has not proved itself on this stream yet' }
    }
    if (!lease.online) {
      return { ok: false, status: 409, code: 'NODE_OFFLINE',
        error: 'The node has said that it is not there' }
    }
    // The answer to a question is not read by its number but by the question it names: it is settled against the open
    // question, and only a question that is still open may be answered at all.
    if (event.type === 'session.inspected') return this.answerInspection(lease, event)
    if (this.rememberedBootId !== undefined && event.seq <= this.rememberedSeq) {
      // A number this transport already took is a replay of a fact it knows: it is answered again and changes nothing.
      return { ok: true }
    }
    this.rememberedSeq = Math.max(this.rememberedSeq, event.seq)
    this.publish(event)
    return { ok: true }
  }

  /** Move the high water of the numbers this transport takes for the current run of the node. */
  private rememberSeq(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 1) return
    this.rememberedSeq = Math.max(this.rememberedSeq, seq)
  }

  /** Hand one fact of the node to the listeners of this transport. */
  private publish(event: NodeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (error) {
        process.stderr.write(`superagent android node listener failed: ${
          error instanceof Error ? error.message : String(error)}\n`)
      }
    }
  }

  /**
   * Carry the commands that are still unanswered to the phone again.
   *
   * Only the commands of the run that is still proved are carried over: a new run of the node knows nothing of them, and
   * asking it to do them again would be a guess. The command keeps its id and its key, so the phone recognises it as the
   * very same command and carries it out at most once.
   */
  private replay(lease: AndroidLease): void {
    for (const entry of [...this.commands.values()]) {
      if (!entry.business || entry.answer !== undefined) continue
      if (entry.leaseId === lease.id) continue
      entry.leaseId = lease.id
      entry.timer = setTimeout(() => { this.timeout(entry.commandId) }, this.commandTimeoutMs)
      entry.timer.unref?.()
      try {
        lease.stream.write(`event: command\nid: ${entry.commandId}\ndata: ${JSON.stringify(entry.command)}\n\n`)
      } catch {
        this.lose(lease, new Error('The command stream could not be written to'))
      }
    }
  }
}
