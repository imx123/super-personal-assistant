/**
 * A backend adapter that runs in memory, for the tests that need a second backend.
 *
 * The fake is deliberately configurable in the two ways that matter for a heterogeneous node: its capability matrix, and the
 * runtime session id it hands out. Two fakes may therefore answer with the very same backend session id while offering
 * different abilities, which is exactly the case a node must keep apart.
 *
 * Everything the fake does it records, so a test can prove that one backend's launch, insertion, turn, stop and report
 * never touched the other one's.
 */
import { NODE_CAPABILITY_DELIVERY_EVIDENCE, NODE_CAPABILITY_GIT_REVIEW_DIFF, NODE_CAPABILITY_SESSION_RESUME,
  NODE_CAPABILITY_TWO_STAGE_RECEIPT, NODE_CAPABILITY_TURN_INTERRUPT, type BackendCapabilities, type BackendKind,
  type DeliveryEvidence, type NodeStatus, type RoleProfile, type RouterModel, type SessionInspection } from '../../shared/protocol.ts'
import type { BackendAdapter, BackendEnsureInput, BackendEvent } from '../adapter.ts'

/** One Session the fake backend holds. */
interface FakeSession {
  readonly sessionId: string
  readonly workspace: string
  readonly title: string
  readonly role: BackendEnsureInput['role']
  status: 'starting' | 'idle' | 'running' | 'stopped' | 'archived'
  turn?: number
  counter: number
  permission?: string
}

export interface FakeBackendAdapterOptions {
  /** The node this backend runs on. */
  readonly nodeId: string
  /** The backend's own id inside its node. */
  readonly backendId: string
  /** The kind of the backend, as the protocol names kinds; `dsh` when it is not named. */
  readonly kind?: BackendKind
  /** What this backend can really do; the fake never pretends to offer more. */
  readonly capabilities: BackendCapabilities
  /**
   * The runtime session id every Session of this backend reports.
   *
   * Two fakes may name the same one on purpose: the id is only unique inside the backend that handed it out, and the node
   * keeps every runtime Session under the whole tuple.
   */
  readonly backendSessionId?: string
  /** The protocol capability names this backend advertises; derived from the matrix when it is not given. */
  readonly protocolCapabilities?: readonly string[]
  /** The version the status reports. */
  readonly version?: string
  /** The clock of the status and the events. */
  readonly now?: () => string
}

/**
 * The capability names a matrix advertises.
 *
 * The delivery-evidence name is a promise about the node, not about the matrix: a backend that can be asked about a
 * delivery offers it even when its receipt stops at the inbox.
 */
function capabilityNamesOf(capabilities: BackendCapabilities, deliveryEvidence: boolean): string[] {
  const names: string[] = []
  if (capabilities.turnInterrupt) names.push(NODE_CAPABILITY_TURN_INTERRUPT)
  if (deliveryEvidence) names.push(NODE_CAPABILITY_DELIVERY_EVIDENCE)
  if (capabilities.twoStageReceipt) names.push(NODE_CAPABILITY_TWO_STAGE_RECEIPT)
  if (capabilities.sessionResume) names.push(NODE_CAPABILITY_SESSION_RESUME)
  if (capabilities.gitReviewDiff) names.push(NODE_CAPABILITY_GIT_REVIEW_DIFF)
  return names
}

/** A backend that runs in memory and records everything it was asked to do. */
export class FakeBackendAdapter implements BackendAdapter {
  /** The backend's id inside its node. */
  readonly backendId: string
  /** The kind of the backend, as the protocol names kinds. */
  readonly kind: BackendKind
  /** The Sessions this backend holds, by the control plane's own Session id. */
  readonly sessions = new Map<string, FakeSession>()
  /** The messages every Session received, by the control plane's own Session id. */
  readonly messages = new Map<string, string[]>()
  /** The deliveries this backend was asked to make, by Session and by their key. */
  readonly deliveries = new Map<string, Set<string>>()
  /** The operations this backend was asked to carry out, in order; a test reads it to prove independence. */
  readonly calls: string[] = []
  /** Why each Session was stopped, when it was. */
  readonly stopReasons = new Map<string, string | undefined>()
  /** The runtime session id this backend hands out for every Session it runs. */
  readonly backendSessionId: string
  /**
   * The turn interrupt, when this backend can end a turn.
   *
   * A backend that cannot end a turn does not offer the call at all: the node refuses the request with its own code
   * instead of ending the whole Session in the turn's place.
   */
  readonly interruptSession?: (sessionId: string, options: { turn?: number; reason?: string }) => Promise<void>

  private readonly options: FakeBackendAdapterOptions
  private readonly listeners = new Set<(event: BackendEvent) => void>()
  private readonly pending = new Map<string, { text: string; key: string }[]>()

  constructor(options: FakeBackendAdapterOptions) {
    this.options = options
    this.backendId = options.backendId
    this.kind = options.kind ?? 'dsh'
    this.backendSessionId = options.backendSessionId ?? ('backend-' + options.backendId)
    if (options.capabilities.turnInterrupt) {
      this.interruptSession = async (sessionId: string, interrupt: { turn?: number; reason?: string }): Promise<void> => {
        this.calls.push('interrupt:' + sessionId)
        const session = this.requireSession(sessionId)
        if (session.turn === undefined) throw new Error('Session ' + sessionId + ' has no running turn to interrupt')
        if (interrupt.turn !== undefined && interrupt.turn !== session.turn) {
          throw new Error('Session ' + sessionId + ' is running turn ' + session.turn + ', not turn ' + interrupt.turn
            + '; it was not interrupted')
        }
        const turn = session.turn
        session.turn = undefined
        session.status = 'idle'
        this.publish({ type: 'session.event', sessionId, kind: 'turn-end', data: { turn, reason: 'aborted', cause: 'user' } })
        this.runPending(session)
      }
    }
  }

  /** What this backend can really do: the matrix it was given, and nothing more. */
  capabilities(): BackendCapabilities {
    return { ...this.options.capabilities }
  }

  /** The capability names this backend advertises. */
  protocolCapabilities(): readonly string[] {
    return this.options.protocolCapabilities
      ?? capabilityNamesOf(this.capabilities(), this.options.capabilities.turnInterrupt)
  }

  /** The backend's own status. */
  nodeStatus(): NodeStatus {
    return { nodeId: this.options.nodeId, backend: this.kind, version: this.options.version ?? '0.1.0',
      online: true, at: this.now(), capabilities: this.protocolCapabilities() }
  }

  /** Open a turn the Session keeps running, and report the turn's number. */
  holdTurn(sessionId: string): number {
    const session = this.requireSession(sessionId)
    const turn = ++session.counter
    session.turn = turn
    session.status = 'running'
    this.calls.push('hold:' + sessionId)
    this.publish({ type: 'session.event', sessionId, kind: 'turn-start', data: { turn } })
    return turn
  }

  /** End the turn the Session runs, as a turn that completed on its own. */
  releaseTurn(sessionId: string): void {
    const session = this.requireSession(sessionId)
    if (session.turn === undefined) return
    const turn = session.turn
    session.turn = undefined
    session.status = 'idle'
    this.calls.push('release:' + sessionId)
    this.publish({ type: 'session.event', sessionId, kind: 'turn-end', data: { turn, reason: 'completed' } })
    this.runPending(session)
  }

  /** The turn the Session runs right now, when it runs one. */
  turnOf(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.turn
  }

  async ensureSession(input: BackendEnsureInput): Promise<void> {
    this.calls.push('ensure:' + input.sessionId)
    this.sessions.set(input.sessionId, { sessionId: input.sessionId, workspace: input.workspace, title: input.title,
      role: input.role, status: 'idle', counter: 0 })
    this.publish({ type: 'session.status', sessionId: input.sessionId, status: 'idle' })
  }

  async promptSession(sessionId: string, idempotencyKey: string, text: string, _sessionToken?: string,
    _inputIds?: readonly string[], _routerModel?: RouterModel): Promise<void> {
    this.calls.push('prompt:' + sessionId)
    const session = this.requireSession(sessionId)
    const texts = this.messages.get(sessionId) ?? []
    texts.push(text)
    this.messages.set(sessionId, texts)
    const keys = this.deliveries.get(sessionId) ?? new Set<string>()
    keys.add(idempotencyKey)
    this.deliveries.set(sessionId, keys)
    // A Session that runs a turn takes the message for the next one: the message waits in the inbox and the turn that
    // follows reads it.
    if (session.turn !== undefined) {
      const waiting = this.pending.get(sessionId) ?? []
      waiting.push({ text, key: idempotencyKey })
      this.pending.set(sessionId, waiting)
      return
    }
    this.publish({ type: 'session.event', sessionId, kind: 'message', data: { text } })
  }

  async cancelSession(sessionId: string, reason?: string): Promise<void> {
    this.calls.push('cancel:' + sessionId)
    const session = this.sessions.get(sessionId)
    if (!session || session.status === 'stopped' || session.status === 'archived') return
    session.status = 'stopped'
    session.turn = undefined
    this.stopReasons.set(sessionId, reason)
    this.publish({ type: 'session.status', sessionId, status: 'stopped' })
  }

  async archiveSession(sessionId: string): Promise<void> {
    this.calls.push('archive:' + sessionId)
    const session = this.sessions.get(sessionId)
    if (!session || session.status === 'archived') return
    session.status = 'archived'
    this.publish({ type: 'session.status', sessionId, status: 'archived' })
  }

  async inspectSession(sessionId: string, routerDetails?: true): Promise<SessionInspection> {
    void routerDetails
    const session = this.sessions.get(sessionId)
    if (!session) return { sessionId, found: false }
    return {
      sessionId,
      found: true,
      status: session.status,
      ...(session.turn === undefined ? {} : { turn: session.turn }),
      backendSessionId: this.backendSessionId,
    }
  }

  async evidenceSession(sessionId: string, deliveryKey: string): Promise<DeliveryEvidence> {
    if (!this.sessions.has(sessionId)) {
      return { state: 'unknown', reason: 'this backend holds no Session with that id' }
    }
    if (this.deliveries.get(sessionId)?.has(deliveryKey)) {
      return { state: 'inbox', reason: 'the message is in the Session inbox' }
    }
    return { state: 'unknown', reason: 'this backend cannot prove that the message never arrived' }
  }

  setPermission(sessionId: string, permission: string): void {
    this.calls.push('permission:' + sessionId)
    const session = this.sessions.get(sessionId)
    if (session) session.permission = permission
  }

  onEvent(listener: (event: BackendEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Run the messages that waited behind a turn, in the turn that follows it. */
  private runPending(session: FakeSession): void {
    const waiting = this.pending.get(session.sessionId)
    if (!waiting || waiting.length === 0) return
    this.pending.delete(session.sessionId)
    const turn = ++session.counter
    session.turn = turn
    session.status = 'running'
    this.publish({ type: 'session.event', sessionId: session.sessionId, kind: 'turn-start', data: { turn } })
    for (const message of waiting) {
      this.publish({ type: 'session.event', sessionId: session.sessionId, kind: 'message', data: { text: message.text } })
    }
    session.turn = undefined
    session.status = 'idle'
    this.publish({ type: 'session.event', sessionId: session.sessionId, kind: 'turn-end',
      data: { turn, reason: 'completed' } })
  }

  /** The Session the fake holds, or a refusal. */
  private requireSession(sessionId: string): FakeSession {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error('unknown session: ' + sessionId)
    return session
  }

  /** Hand one event of this backend to every listener that is attached. */
  private publish(event: BackendEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // A broken listener must not fail the operation that produced the event.
      }
    }
  }

  private now(): string {
    return this.options.now?.() ?? new Date().toISOString()
  }
}

/** The role profile a fake backend is given when a test does not care about the tools. */
export function fakeProfile(name = 'fake-profile'): RoleProfile {
  return { name, prompt: '', tools: [], deny: [], permission: 'read-only' }
}
