/** Engine's Executor port over the control plane's NodePort: one Worker Session per Assignment. */
import { key } from '../core/ids.ts'
import type { Assignment, Executor, Ticket, TicketInput } from '../core/index.ts'

/**
 * What the Executor asks of the control plane. The callbacks keep this module free of a ControlPlane import, so the
 * domain and the standalone kernel can be composed without a dependency cycle.
 */
export interface NodeExecutorHost {
  /** Create the Worker Session for an Assignment; resolves with its control-plane Session id. */
  createWorkerSession(projectId: string | undefined, assignmentId: string, ticketId: string, prompt: string):
    Promise<{ sessionId: string }>
  /**
   * Deliver one message to a Worker Session, naming the Inputs it carries.
   *
   * The idempotency key names the delivery itself: the same Inputs of the same Assignment are one message, so a delivery
   * that is repeated — because the transport lost the answer, or because the node was restarted — is executed by the node
   * at most once.
   */
  sendMessage(sessionId: string, text: string, inputIds?: readonly string[], idempotencyKey?: string): Promise<void>
  /** Cancel a Worker Session's turn; a failure propagates to the caller that waits for the cleanup. */
  cancelSession(sessionId: string, reason: string): Promise<void>
  /** The Engine's fact that the Assignment runs. */
  assignmentStarted(ticketId: string, assignmentId: string): void
  /** The Engine's fact that launching or delivering to the Assignment failed. */
  assignmentFailed(ticketId: string, assignmentId: string, error: string): void
  /** The brief a Worker Session starts from: the Ticket, its task facts, and the source request. */
  taskPrompt(ticket: Ticket): string
  /** The Engine's fact that `inputIds` reached the Assignment's Worker Session. */
  inputsDelivered(ticketId: string, assignmentId: string, inputIds: string[]): void
  /** The Session id `createWorkerSession` gives this Assignment. */
  workerSessionId(ticketId: string, assignmentId: string): string
  /**
   * Run the launch of a Worker once the transaction that created its Assignment has settled.
   *
   * The Engine calls `start` inside a domain transaction, and the target of an Assignment is written in that very
   * transaction: a Worker that was created before the target was written down would look for its target, find none, and
   * fall back to another machine. The host therefore defers the launch to the end of the transaction — the transaction's
   * own commit hook, when it has one — and the launch finds the target that was written with the Assignment.
   *
   * The hook is optional: a host without one runs the launch right away, exactly as it always did.
   */
  deferLaunch?(run: () => void): void
  /**
   * The text one Input contributes to a delivery. A `text` or `note` Input carries its own; a `trigger` Input names only
   * its Trigger, so the host resolves the Trigger's message (and its newest title, goal, scope and note) from its store.
   * Returns undefined when the Input carries no text this host can resolve.
   */
  inputText(input: TicketInput): string | undefined
}

/**
 * The text of one delivery's Inputs, each resolved through the host. A Trigger Input holds only an id in the Ticket, so
 * without the host's resolution its message could never reach the Worker.
 */
function waitingText(host: NodeExecutorHost, ticket: Ticket, inputIds: readonly string[]): string | undefined {
  const byId = new Map(ticket.inputs.map(input => [input.id, input]))
  const texts = inputIds.flatMap(id => {
    const input = byId.get(id)
    if (!input) return []
    let text: string | undefined
    try {
      text = host.inputText(input)
    } catch {
      // A host that cannot resolve this Input must not fail the delivery of the others.
      return []
    }
    return text ? [text] : []
  })
  return texts.join('\n\n').trim() || undefined
}

/** The useful text of a failure, which the Engine records on the Ticket. */
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Sent when the waiting Inputs carry no text of their own, so the Worker still learns that there is new input. */
const NO_TEXT = 'New input for this Assignment'

/** How many deliveries of one Assignment are remembered, so an answer about an older message is still readable. */
const MAX_DELIVERIES_PER_ASSIGNMENT = 8

/**
 * What one delivery to a Worker Session really did.
 *
 * `delivered` is the node's own answer: the message reached the Worker's Session. A failure carries the reason, so a
 * caller that must report the delivery honestly says that the message was refused instead of claiming it arrived.
 */
export interface DeliveryOutcome {
  /** Whether the node took the message. */
  delivered: boolean
  /** Why the message did not reach the Worker, when it did not. */
  error?: string
}

/**
 * One delivery of Inputs to a Worker Session.
 *
 * It settles when the node answered or refused the message: a caller that must report whether a message really went out
 * waits for it. The promise never rejects: a failed delivery is recorded on the Ticket, not thrown at the waiter.
 */
export interface Delivery {
  /** What the node did with the message; it settles when the node answered or refused. */
  outcome: Promise<DeliveryOutcome>
  /** The Input ids this delivery carries. */
  inputIds: string[]
}

/**
 * Executor for the standalone control plane: it maps the Engine's Assignment lifecycle calls onto the Worker Sessions that
 * a NodePort runs. The Engine calls these methods inside a domain transaction, so `start` and `deliver` begin their
 * asynchronous work without awaiting it; they report completion through `assignmentStarted` / `assignmentFailed` and never
 * hold the transaction open or throw into it.
 */
export class NodeExecutor implements Executor {
  /** Input ids a send has already started for an Assignment, so a second delivery in flight never repeats them. */
  private readonly sending = new Map<string, Set<string>>()
  /**
   * The deliveries of one Assignment, newest last.
   *
   * The list is bounded, and it keeps more than the newest one: two messages sent at the same time have two deliveries,
   * and the answer about the first one must not be read from the second.
   */
  private readonly deliveries = new Map<string, Delivery[]>()

  constructor(private readonly host: NodeExecutorHost) {}

  /**
   * The newest delivery of one Assignment, if any.
   *
   * Its outcome settles when the node answered or refused the message: a caller that must report whether a message really
   * went out waits for it. The promise never rejects: a failed delivery is recorded on the Ticket, not thrown at the waiter.
   */
  deliveryInFlight(assignmentId: string): Delivery | undefined {
    return this.deliveries.get(assignmentId)?.at(-1)
  }

  /**
   * The delivery of one Assignment that carries a given Input, if there is one.
   *
   * It is the delivery a caller waits for when it knows which Input its message became: the newest delivery may be
   * another message's.
   */
  deliveryOf(assignmentId: string, inputId: string): Delivery | undefined {
    return this.deliveries.get(assignmentId)?.find(delivery => delivery.inputIds.includes(inputId))
  }

  /**
   * Create the Assignment's Worker Session without blocking the Engine transaction that queued it.
   *
   * The launch waits for the transaction that created the Assignment when the host says so: the Assignment's target is
   * written in that transaction, and a Worker that started before it was written down would run on the wrong machine.
   * Everything after the launch stays the same — the node round trip runs asynchronously, and its continuation, not this
   * call, reports back.
   */
  start(ticket: Ticket, assignment: Assignment): void {
    const launch = (): void => {
      try {
        // No await: the node round trip runs asynchronously, and its continuation, not this call, reports back.
        const prompt = this.host.taskPrompt(ticket)
        void this.host.createWorkerSession(ticket.projectId, assignment.id, ticket.id, prompt)
          .then(() => { this.host.assignmentStarted(ticket.id, assignment.id) })
          .catch(error => { this.fail(ticket.id, assignment.id, errorText(error)) })
      } catch (error) {
        this.fail(ticket.id, assignment.id, errorText(error))
      }
    }
    const defer = this.host.deferLaunch
    if (defer === undefined) {
      launch()
      return
    }
    try {
      defer(launch)
    } catch (error) {
      this.fail(ticket.id, assignment.id, errorText(error))
    }
  }

  /**
   * Send the Inputs that still wait as one message. Only the current `ticket.undelivered` is read, and Inputs whose send
   * already started are left out: back-to-back notes produce two messages that never repeat one another. The Engine
   * clears exactly the ids of a successful send, so a later delivery never includes them again. A failure is recorded on
   * the Assignment and never becomes a synchronous exception inside the Engine transaction that asked for delivery.
   */
  deliver(ticket: Ticket, assignment: Assignment): void {
    const sending = this.sending.get(assignment.id) ?? new Set<string>()
    const inputIds = ticket.undelivered.filter(id => !sending.has(id))
    if (inputIds.length === 0) return
    for (const id of inputIds) sending.add(id)
    this.sending.set(assignment.id, sending)
    const text = waitingText(this.host, ticket, inputIds) ?? NO_TEXT
    const sessionId = this.host.workerSessionId(ticket.id, assignment.id)
    const settle = (): void => {
      for (const id of inputIds) sending.delete(id)
      if (sending.size === 0 && this.sending.get(assignment.id) === sending) this.sending.delete(assignment.id)
    }
    // The key names the delivery, not the attempt: the same Inputs of the same Assignment are one message, so a
    // delivery that is repeated is executed by the node at most once.
    const idempotencyKey = key('delivery', assignment.id, [...inputIds].sort().join(','))
    // The outcome answers what the node did, whoever waits for it: the promise settles exactly once, and it never rejects.
    const outcome = new Promise<DeliveryOutcome>((resolve) => {
      const finish = (result: DeliveryOutcome): void => resolve(result)
      try {
        void this.host.sendMessage(sessionId, text, inputIds, idempotencyKey)
          .then(() => {
            settle()
            finish({ delivered: true })
            // The message went out: record its Inputs before a later delivery can include them again. A host that cannot
            // record the fact must not turn a completed send into a failed Assignment.
            try { this.host.inputsDelivered(ticket.id, assignment.id, inputIds) } catch { /* delivery still happened */ }
          })
          .catch((error: unknown) => {
            settle()
            const reason = errorText(error)
            finish({ delivered: false, error: reason })
            this.fail(ticket.id, assignment.id, reason)
          })
      } catch (error) {
        settle()
        const reason = errorText(error)
        finish({ delivered: false, error: reason })
        this.fail(ticket.id, assignment.id, reason)
      }
    })
    this.deliveries.set(assignment.id,
      [...(this.deliveries.get(assignment.id) ?? []), { outcome, inputIds }].slice(-MAX_DELIVERIES_PER_ASSIGNMENT))
  }

  /** Cancel the Assignment's Worker Session; a failure propagates to the caller waiting for the Worker's cleanup. */
  async stop(ticket: Ticket, assignment: Assignment, reason: string): Promise<void> {
    await this.host.cancelSession(this.host.workerSessionId(ticket.id, assignment.id), reason)
  }

  /** Report a background failure without letting a host callback reject the promise chain it runs in. */
  private fail(ticketId: string, assignmentId: string, error: string): void {
    try {
      this.host.assignmentFailed(ticketId, assignmentId, error)
    } catch {
      // A host that cannot record the failure must not turn it into an unhandled rejection here.
    }
  }
}
