/**
 * The DSH backend adapter: the node's own view of a DSH host.
 *
 * Everything the node needs to know about DSH lives here — the narrow calls the host offers and the capabilities the host
 * really has — so the node's own port (`src/node/dsh-port.ts`) speaks only the adapter's vocabulary and never names DSH.
 *
 * The capabilities are the host's own answers, not a list somebody wrote down: a host that offers no interrupt cannot end
 * a turn, and a host that cannot prove that a turn read a message says so instead of borrowing another backend's proof.
 */
import { trialM4Capability } from '../../shared/trial-model.ts'
import { type BackendCapabilities, type DeliveryEvidence, type NodeStatus, type RouterModel,
  type SessionInspection } from '../../shared/protocol.ts'
import { dshProtocolCapabilities, type BackendAdapter, type BackendEnsureInput, type BackendEvent } from '../adapter.ts'

/**
 * The part of DSH a node uses, as narrow calls.
 *
 * The contract is deliberately small: it never names a DSH type, so a test can supply just these calls instead of building
 * a whole runtime. `ensure` returns whatever the backend created; when it is a DSH Agent with a scoped tool registry, the
 * host registers its control-plane proxy tools there.
 */
export interface DshPortHost {
  /**
   * Resolve, resume or create the Session and prepare it for its role.
   *
   * The full `RoleProfile` crosses the seam so a node-only backend can choose the role's preset and model while it has
   * the creation call in hand. A backend that manages its own decoration (the control plane's in-process `Sessions`)
   * ignores it; the host applies the profile's permission itself in either case.
   */
  ensureSession(input: BackendEnsureInput): Promise<void>
  /**
   * Deliver `text` to the Session's next turn, once per idempotency key; rejects when the backend refused it.
   *
   * A `sessionToken` is the control plane's latest token for the Session. The node has no signing secret, so this is a
   * pass-through, not a local verification: the control plane's tool routes remain the verifier.
   */
  promptSession(sessionId: string, idempotencyKey: string, text: string, sessionToken?: string,
    inputIds?: readonly string[], routerModel?: RouterModel): Promise<void>
  /** Cancel the Session's current turn and resolve once that turn has settled; keep unclaimed messages. */
  cancelSession(sessionId: string, reason?: string): Promise<void>
  /**
   * Interrupt the Session's current turn, and only that turn.
   *
   * The host resolves after it saw that turn end: the confirmation is the turn's own end, never the Session's idleness —
   * an idle Session may still have work queued behind it, and `whenIdle` would follow that work instead of the turn.
   *
   * `turn` names the turn the caller believes is running; a host that is already running another turn refuses instead of
   * ending that one.
   *
   * The call is optional, because a host that does not offer it is an older node: the port refuses the command with a
   * plain reason instead of pretending the turn ended.
   */
  interruptSession?(sessionId: string, options: { turn?: number; reason?: string }): Promise<void>
  /** Archive the Session with the host; rejects when the archive did not happen. */
  archiveSession(sessionId: string): Promise<void>
  /** Report what the host knows about one Session, without changing it. */
  inspectSession(sessionId: string, routerDetails?: true): Promise<SessionInspection>
  /**
   * What the host can prove about one delivery.
   *
   * The question names the Session and the exact key, and the answer is what the host can prove from the Session's own
   * persisted history. The call is optional, because a host that cannot answer is an older node: the port then says
   * plainly that the outcome is unknown instead of claiming the message never arrived.
   */
  evidenceSession?(sessionId: string, deliveryKey: string): Promise<DeliveryEvidence>
  /** Set the Session's permission preset by name. */
  setPermission(sessionId: string, permission: string): void
  /** Report the Session events the host observes; returns the disposer that stops reporting. */
  onEvent(listener: (event: BackendEvent) => void): () => void
  /** The node's live status, which the port stamps `online` and `at` on when a command asks for it. */
  nodeStatus(): NodeStatus
}

/**
 * The DSH backend, as the node that hosts it sees it.
 *
 * The adapter adds the two things the host does not have: the backend's own identity, and the capability matrix that says
 * what it can really do. Every other call goes straight through, so the DSH host keeps its own narrow surface and this
 * adapter stays a thin, honest description of it.
 */
export class DshBackendAdapter implements BackendAdapter {
  /** The backend's id inside its node. */
  readonly backendId = 'dsh'
  /** The kind of the backend, as the protocol names kinds. */
  readonly kind = 'dsh'
  /**
   * The turn interrupt, when the host behind this adapter can end a turn.
   *
   * A host without the call does not offer it: the node refuses the request with its own code instead of ending the whole
   * Session in the turn's place.
   */
  readonly interruptSession?: (sessionId: string, options: { turn?: number; reason?: string }) => Promise<void>

  constructor(private readonly host: DshPortHost,private readonly trialProvider?:string) {
    const interrupt = host.interruptSession
    if (interrupt) {
      this.interruptSession = async (sessionId: string, options: { turn?: number; reason?: string }): Promise<void> => {
        await interrupt.call(host, sessionId, options)
      }
    }
  }

  /**
   * What this DSH host can really do.
   *
   * The turn interrupt is the host's own surface: a host that does not offer the call cannot end a turn. The receipt is
   * single-stage: the DSH delivery proof stops at the inbox, because the persisted history records that a turn started or
   * ended and never which input that turn took (`src/app/delivery.ts`), so this adapter never claims that a turn read a
   * message. A DSH Session is resumed from the persistence the host itself wrote, and the node serves the read-only Git
   * review of the workspace it bound to a Project.
   */
  capabilities(): BackendCapabilities {
    return {
      turnInterrupt: typeof this.host.interruptSession === 'function',
      twoStageReceipt: false,
      sessionResume: true,
      gitReviewDiff: true,
    }
  }

  /**
   * The capability names the node advertises for this backend.
   *
   * They are the names the protocol already knows, so an older control plane reads them exactly as it read them before.
   */
  protocolCapabilities(): readonly string[] {
    return [...dshProtocolCapabilities({
      turnInterrupt: typeof this.host.interruptSession === 'function',
      deliveryEvidence: typeof this.host.evidenceSession === 'function',
      sessionResume: true,
      gitReviewDiff: true,
    }),...(this.trialProvider?[trialM4Capability(this.trialProvider)]:[])]
  }

  /** The backend's own status, with the backend's identity and the capabilities it really offers. */
  nodeStatus(): NodeStatus {
    const status = this.host.nodeStatus()
    // The backend's own id is part of the advertisement: a command that names another backend is refused, and the
    // control plane checks the id it configured against the one the node reports.
    return { ...status, backend: this.kind, backendId: this.backendId, capabilities: this.protocolCapabilities() }
  }

  async ensureSession(input: BackendEnsureInput): Promise<void> {
    await this.host.ensureSession(input)
  }

  async promptSession(sessionId: string, idempotencyKey: string, text: string, sessionToken?: string,
    inputIds?: readonly string[], routerModel?: RouterModel): Promise<void> {
    await this.host.promptSession(sessionId, idempotencyKey, text, sessionToken, inputIds, routerModel)
  }

  async cancelSession(sessionId: string, reason?: string): Promise<void> {
    await this.host.cancelSession(sessionId, reason)
  }

  async archiveSession(sessionId: string): Promise<void> {
    await this.host.archiveSession(sessionId)
  }

  async inspectSession(sessionId: string, routerDetails?: true): Promise<SessionInspection> {
    return this.host.inspectSession(sessionId, routerDetails)
  }

  async evidenceSession(sessionId: string, deliveryKey: string): Promise<DeliveryEvidence> {
    const answer = this.host.evidenceSession
    if (!answer) return { state: 'unknown', reason: 'this node cannot answer a question about a delivery' }
    return answer.call(this.host, sessionId, deliveryKey)
  }

  setPermission(sessionId: string, permission: string): void {
    this.host.setPermission(sessionId, permission)
  }

  onEvent(listener: (event: BackendEvent) => void): () => void {
    return this.host.onEvent(listener)
  }
}
