/**
 * Accepts the intents a person typed on their own phone and asked to hand to the control plane.
 *
 * This is the door of ADR-A02 §3.7.4. It is **not** a memory statement and it is not a task of the phone's own worker:
 * the words are the person's own, typed on a trusted screen, confirmed there, signed there, and this control plane
 * hands them to the very Router path a person in front of the console uses. Nothing is pre-made here — no Ticket, no
 * Assignment, no model turn — and nothing a model or a node wrote may come in through it.
 *
 * Two credentials, two facts, exactly as at the memory ingress: the node's own connection credential says *which
 * device* is talking, and the signature of the app installation says *what the person confirmed*. The device bearer
 * alone is not enough. The key is the one the operator already registered for that installation — the same ledger, the
 * same `active` / `retired` rules — and the signature is made over a **domain label of its own**, so a signature that
 * was made for a memory statement can never be replayed here as a work intent.
 *
 * One intent is one fact: the same UUID offered again is answered with the receipt of what really happened, read from
 * the Router's own durable data, and the same UUID offered with other words is a conflict that delivers nothing. A
 * lost answer can therefore never make the Router read the words twice or create a second Ticket.
 */
import { createHash } from 'node:crypto'
import type { Store } from '../app/store.ts'

/** The version of this ingress this control plane speaks. */
export const WORK_INTENT_INGRESS_VERSION = 1

/**
 * The domain a signed work intent belongs to.
 *
 * It is deliberately **not** the domain of a memory statement: a signature covers this string, so a signature a person
 * made to remember something is not a signature to hand words to the Router, whatever else it may be a signature of.
 */
export const WORK_INTENT_DOMAIN = 'superagent.control.work-intent.v1'

/** The most characters the person's own words may hold. */
export const WORK_INTENT_TEXT_LIMIT = 4000

/** The longest base64url text one signature may carry. */
const MAX_ENCODED = 1024

/** A UUID, in the one spelling this door reads: lower-case hexadecimal with the dashes. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** An instant in the one spelling this door reads: ISO-8601 in UTC with milliseconds. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/**
 * The table of the ingress.
 *
 * It lives in the control plane's own file. **It keeps no words**: the identity of an intent is the digest of what was
 * signed, and the words themselves live exactly once, in the Router's own durable queue. A receipt can therefore never
 * be read back into a second copy of what the person said.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS node_work_intents (
  node_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  router_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (node_id, intent_id)
);
CREATE INDEX IF NOT EXISTS node_work_intents_router ON node_work_intents(router_id);
`

/** Why a work intent was refused. */
export type WorkIntentCode =
  | 'invalid_request'
  | 'node_unknown'
  | 'node_not_android'
  | 'intent_conflict'
  | 'intent_not_found'
  | 'key_unknown'
  | 'key_revoked'
  | 'installation_retired'
  | 'signature_invalid'
  | 'router_refused'
  | 'router_failed'
  | 'internal_error'

/**
 * How far one intent got, as the Router's own durable data says.
 *
 * The distinction the phone shows is the one that matters to a person: `pending` means the control plane holds the
 * words and nothing has been handed to any Session or any work yet; `dispatched` means the Router Session took them
 * into its inbox or a turn read them, or the control plane's own rules carried them out to their target. `failed` and
 * `unconfirmed` are the control plane's own facts about a delivery it could not make or could not confirm, and
 * `unknown` is said out loud whenever the durable data does not say — it is never rounded to a nicer word.
 *
 * **`dispatched` never means that a Ticket or an Assignment exists.** A Ticket exists only when the receipt names one.
 */
export type WorkIntentDispatch = 'pending' | 'dispatched' | 'failed' | 'unconfirmed' | 'unknown'

/** Which way the words went: the control plane's own rules, the Router's model, or nothing that says. */
export type WorkIntentPath = 'fast' | 'model' | 'unknown'

/**
 * The receipt of one accepted intent: the least a device may learn about its own words.
 *
 * It never carries the text, never carries anything about another device, and never carries a Ticket, an Assignment or
 * a Session of anybody. What it carries is the state the Router's own durable data really holds for this very intent.
 */
export interface NodeWorkIntentReceipt {
  /** The UUID the device gave the intent; it is stable across retries. */
  readonly intentId: string
  /** The Router request this intent became. */
  readonly requestId: string
  /** The control plane holds this intent. It says nothing about what became of it — `dispatch` does. */
  readonly accepted: true
  /** How far it got. */
  readonly dispatch: WorkIntentDispatch
  /** Which way it went. */
  readonly path: WorkIntentPath
  /** The Router's own durable state word, or `unknown` when the durable data does not say. */
  readonly queue: string
  /** The Ticket the control plane's own rules created or addressed, when there really is one. */
  readonly ticketId?: string
  /** When this control plane took the intent. */
  readonly at: string
  /** Whether this answer came from the ledger instead of a fresh acceptance. */
  readonly replayed: boolean
}

/** The answer of the ingress. */
export type NodeWorkIntentOutcome =
  | { readonly ok: true; readonly receipt: NodeWorkIntentReceipt }
  | { readonly ok: false; readonly code: WorkIntentCode; readonly reason: string }

/** What the Router's durable data says about one message, as the host reads it. */
export interface WorkIntentRouterFacts {
  /** The row of the Router's queue, when there is one. */
  readonly message?: { readonly state: string }
  /** The row of a routing the rules recorded, when there is one; `claimed` says whether the rules carried it out. */
  readonly claim?: { readonly claimed: boolean; readonly stage: string; readonly ticketId: string }
}

/** How far one intent got, read from the facts the host passed. */
export interface WorkIntentDelivery {
  readonly dispatch: WorkIntentDispatch
  readonly path: WorkIntentPath
  readonly queue: string
  readonly ticketId?: string
}

/** One intent a device sends. */
export interface NodeWorkIntentRequest {
  readonly intentId: string
  readonly installationId: string
  readonly keyId: string
  /** The person's own words, exactly as they were confirmed and signed. */
  readonly text: string
  /** The instant the person confirmed them on the device. */
  readonly createdAt: string
  readonly signature: string
}

/** The facts the ingress reads from the control plane it belongs to. */
export interface NodeWorkIntentHost {
  /** The clock of the ingress's own facts. */
  now(): string
  /** Whether this control plane has that node at all. */
  nodeExists(nodeId: string): boolean
  /** Whether that node is an Android node; only an Android node has this door. */
  isAndroidNode(nodeId: string): boolean
  /**
   * Whether the confirmation is really the person's: the key of that installation, in force, signed those bytes.
   *
   * It is the memory ingress's own rule, asked through its one verification seam — never a second, weaker copy.
   */
  verify(nodeId: string, input: {
    readonly installationId: string
    readonly keyId: string
    readonly canonicalInput: string
    readonly signature: string
  }): { ok: true } | { ok: false; code: string; reason: string }
  /**
   * Hand the words to the approved Router path under this stable id.
   *
   * The id makes a repeated delivery the same message, so a second call can neither make the Router read the words
   * twice nor create a second Ticket. A refusal is the Router path's own answer and delivers nothing new.
   */
  deliver(text: string, routerId: string): Promise<{ ok: true } | { ok: false; code: 'router_refused' | 'router_failed'; reason: string }>
  /**
   * What the Router's durable data holds for this id, read and nothing else.
   *
   * A read must never deliver: it looks at rows that are already there and starts no pump, no Session and no turn.
   */
  read(routerId: string): WorkIntentRouterFacts
}

/** One intent of the ledger, as the table holds it. */
interface IntentRow {
  readonly nodeId: string
  readonly intentId: string
  readonly installationId: string
  readonly keyId: string
  readonly digest: string
  readonly routerId: string
  readonly requestId: string
  readonly createdAt: string
  readonly acceptedAt: string
}

/**
 * The bytes a device signs.
 *
 * The form is fixed: a JSON tuple of the version, the domain and the facts of the intent, in one order. The separator
 * of a JSON tuple is unambiguous — every part is a JSON string, and a string that holds a separator holds it escaped —
 * so no two different intents share one signature and a signature of one intent may never be carried by another.
 *
 * The creation instant is part of it, so a signature cannot be kept and replayed later as a fresh intent, and the node
 * is part of it, so a signature of one device is not a signature of another.
 */
export function canonicalWorkIntentInput(binding: {
  readonly nodeId: string
  readonly installationId: string
  readonly keyId: string
  readonly intentId: string
  readonly text: string
  readonly createdAt: string
}): string {
  return JSON.stringify([WORK_INTENT_INGRESS_VERSION, WORK_INTENT_DOMAIN, binding.nodeId, binding.installationId,
    binding.keyId, binding.intentId, binding.text, binding.createdAt])
}

/**
 * The id the Router knows this intent by.
 *
 * It is derived from the node and the intent's UUID and from nothing else, so it is the same for every try of one
 * intent — that is what makes a lost answer safe — and it can never be the id of another device's intent. It is
 * written in the shape of a UUID because the Router's own path reads its message id as one.
 */
export function scopedRouterId(nodeId: string, intentId: string): string {
  const bytes = createHash('sha256').update(`superagent.work-intent.router.v1\n${nodeId}\n${intentId}`).digest()
  // The version and the variant bits of a name-based UUID: the shape the Router's path checks, over our own digest.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * How far one intent got, from the facts the Router's durable data holds.
 *
 * A routing the rules claimed is the control plane's own work, so its stage is the truth and the queue row only says
 * that the message will never reach the Router's model. Anything else travels through the Router's queue, and the
 * state of that row is the truth. When neither is there, the answer is `unknown` and is said so.
 */
export function workIntentDelivery(facts: WorkIntentRouterFacts): WorkIntentDelivery {
  if (facts.claim?.claimed === true) {
    return {
      dispatch: dispatchOf(facts.claim.stage),
      path: 'fast',
      queue: facts.claim.stage,
      ...(facts.claim.ticketId === '' ? {} : { ticketId: facts.claim.ticketId }),
    }
  }
  if (facts.message !== undefined) {
    const state = facts.message.state
    return { dispatch: state === 'routed' ? 'unknown' : dispatchOf(state), path: 'model', queue: state }
  }
  if (facts.claim !== undefined) {
    // A message the rules read and left alone: it waits for the Router's own model, and nothing says how far it got.
    return { dispatch: dispatchOf(facts.claim.stage), path: 'model', queue: facts.claim.stage }
  }
  return { dispatch: 'unknown', path: 'unknown', queue: 'unknown' }
}

/** How far a durable state word says the intent got. */
function dispatchOf(state: string): WorkIntentDispatch {
  switch (state) {
    case 'queued':
    case 'sending':
    case 'accepted':
    case 'routing':
    case 'model':
    case 'escalated':
      return 'pending'
    case 'sent':
    case 'read':
    case 'assigned':
      return 'dispatched'
    case 'failed':
      return 'failed'
    case 'unconfirmed':
      return 'unconfirmed'
    default:
      return 'unknown'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** An id: a short, safe name of a thing. */
function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^\w.:@-]/.test(value)
    ? value
    : undefined
}

/** A refusal, in the shape the door answers in. */
function refused(code: WorkIntentCode, reason: string): { ok: false; code: WorkIntentCode; reason: string } {
  return { ok: false, code, reason }
}

/** The fields one request may carry. The list is closed. */
const REQUEST_FIELDS = ['intentId', 'installationId', 'keyId', 'text', 'createdAt', 'signature'] as const

/**
 * Read one request of a device.
 *
 * The schema is closed: a request that carries a field this protocol does not know is refused rather than read, so a
 * device may not smuggle a target, a Project, a model, an attachment or a role of its own making past a door that was
 * written for one thing. The words must already be trimmed, so the text that was confirmed is exactly the text that is
 * signed and exactly the text the Router reads.
 */
function decodeRequest(body: unknown): { ok: true; value: NodeWorkIntentRequest } | { ok: false; reason: string } {
  if (!isRecord(body)) return { ok: false, reason: 'The request must be a JSON object' }
  for (const key of Object.keys(body)) {
    if (!(REQUEST_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: 'The request carries a field this protocol does not know' }
    }
  }
  for (const key of REQUEST_FIELDS) {
    if (body[key] === undefined) return { ok: false, reason: `The request must carry ${key}` }
  }
  const intentId = body.intentId
  if (typeof intentId !== 'string' || !UUID.test(intentId)) {
    return { ok: false, reason: 'The intent of a work intent is a UUID in lower-case hexadecimal' }
  }
  const installationId = identifier(body.installationId)
  const keyId = identifier(body.keyId)
  if (installationId === undefined || keyId === undefined) {
    return { ok: false, reason: 'The request must name its installation and the key that signed it' }
  }
  if (typeof body.text !== 'string') return { ok: false, reason: 'The request must carry the words of the person' }
  const text = body.text
  if (text === '' || text.length > WORK_INTENT_TEXT_LIMIT) {
    return { ok: false, reason: `The words say something and hold at most ${WORK_INTENT_TEXT_LIMIT} characters` }
  }
  if (text.trim() !== text) {
    return { ok: false, reason: 'Confirm and sign the words after trimming outer whitespace' }
  }
  if (text.includes('\0')) return { ok: false, reason: 'The words may not hold a NUL character' }
  if (typeof body.createdAt !== 'string' || !INSTANT.test(body.createdAt)
    || !Number.isFinite(Date.parse(body.createdAt)) || new Date(body.createdAt).toISOString() !== body.createdAt) {
    return { ok: false, reason: 'The creation instant is an ISO-8601 instant in UTC with milliseconds' }
  }
  if (typeof body.signature !== 'string' || body.signature.length === 0 || body.signature.length > MAX_ENCODED) {
    return { ok: false, reason: 'The request must carry the signature of the confirmation' }
  }
  return { ok: true, value: { intentId, installationId, keyId, text, createdAt: body.createdAt, signature: body.signature } }
}

/**
 * The identity of one intent: what it was about.
 *
 * The signature itself is not part of it — ECDSA is randomized, so the same confirmation signed twice is not the same
 * bytes twice — and the evidence of a confirmation is the key that signed it together with the words and the instant
 * it covers.
 */
function digestOf(request: NodeWorkIntentRequest): string {
  return createHash('sha256').update(JSON.stringify([
    request.installationId, request.keyId, request.text, request.createdAt,
  ])).digest('hex')
}

/**
 * The ingress of the work intents of one control plane.
 *
 * It owns the ledger of the intents the devices sent. It writes no Ticket and no Assignment of its own: the words go
 * to the Router path a person in front of the console uses, and what becomes of them is the Router's own business.
 */
export class NodeWorkIntentHub {
  constructor(private readonly store: Store, private readonly host: NodeWorkIntentHost,
    private readonly onError: (error: unknown) => void = () => {}) {
    this.store.db.exec(SCHEMA)
  }

  /**
   * Take one intent of one device.
   *
   * The order of the checks is the order of the facts: which device is talking comes first, then what was already made
   * of this very intent, and only then the evidence of the confirmation and the delivery.
   *
   * **An intent that is already in the ledger is answered from the ledger and is never delivered again.** That is what
   * makes a lost answer harmless: the device asks again with the same UUID and gets the receipt of what really
   * happened, read from the Router's durable data, instead of a second message.
   */
  async submit(nodeId: string, body: unknown): Promise<NodeWorkIntentOutcome> {
    const nodeRefusal = this.nodeRefusal(nodeId)
    if (nodeRefusal !== undefined) return nodeRefusal
    const decoded = decodeRequest(body)
    if (!decoded.ok) return refused('invalid_request', decoded.reason)
    const request = decoded.value

    const recorded = this.intentOf(nodeId, request.intentId)
    if (recorded !== undefined) {
      if (recorded.digest !== digestOf(request)) {
        return refused('intent_conflict', 'That intent was already used for other words')
      }
      return { ok: true, receipt: this.receiptOfRow(recorded, true) }
    }

    const evidence = this.host.verify(nodeId, {
      installationId: request.installationId,
      keyId: request.keyId,
      canonicalInput: canonicalWorkIntentInput({ nodeId, ...request }),
      signature: request.signature,
    })
    if (!evidence.ok) return refused(evidence.code as WorkIntentCode, evidence.reason)

    const routerId = scopedRouterId(nodeId, request.intentId)
    // The delivery comes first and the ledger second, and that order is safe in both directions: a control plane that
    // died between the two leaves a message the Router already holds under this very id, and the next try is answered
    // by the Router's own idempotency instead of becoming a second message.
    const delivered = await this.host.deliver(request.text, routerId)
    if (!delivered.ok) return refused(delivered.code, delivered.reason)

    const now = this.host.now()
    try {
      return this.store.atomic((): NodeWorkIntentOutcome => {
        this.store.db.prepare(
          'INSERT OR IGNORE INTO node_work_intents (node_id, intent_id, installation_id, key_id, digest, router_id, '
          + 'request_id, created_at, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(nodeId, request.intentId, request.installationId, request.keyId, digestOf(request), routerId,
            `router-req-${routerId}`, request.createdAt, now)
        const row = this.intentOf(nodeId, request.intentId)
        if (row === undefined) throw new Error('The intent was not written')
        // Two copies of one UUID that reached the Router with different words: the Router refused the second one, and
        // the ledger says which words the first one was. The second is a conflict and is told so.
        if (row.digest !== digestOf(request)) {
          return refused('intent_conflict', 'That intent was already used for other words')
        }
        return { ok: true, receipt: this.receiptOfRow(row, false) }
      })
    } catch (error) {
      this.onError(error)
      return refused('internal_error', 'The intent could not be written down.')
    }
  }

  /**
   * The receipt of one intent of one device.
   *
   * An intent of another device is not there, and an intent that was never given is not there either: the answer does
   * not say which of the two it was. The read touches no delivery: it looks at the ledger and at the Router's durable
   * rows, and starts nothing.
   */
  receiptOf(nodeId: string, intentId: string): NodeWorkIntentOutcome {
    const nodeRefusal = this.nodeRefusal(nodeId)
    if (nodeRefusal !== undefined) return nodeRefusal
    if (typeof intentId !== 'string' || !UUID.test(intentId)) {
      return refused('invalid_request', 'The intent of a work intent is a UUID in lower-case hexadecimal')
    }
    const row = this.intentOf(nodeId, intentId)
    if (row === undefined) return refused('intent_not_found', 'There is no such intent')
    return { ok: true, receipt: this.receiptOfRow(row, true) }
  }

  /** The receipt of one row of the ledger, with the state the Router's durable data holds right now. */
  private receiptOfRow(row: IntentRow, replayed: boolean): NodeWorkIntentReceipt {
    const delivery = workIntentDelivery(this.host.read(row.routerId))
    return {
      intentId: row.intentId,
      requestId: row.requestId,
      accepted: true,
      dispatch: delivery.dispatch,
      path: delivery.path,
      queue: delivery.queue,
      ...(delivery.ticketId === undefined ? {} : { ticketId: delivery.ticketId }),
      at: row.acceptedAt,
      replayed,
    }
  }

  /** The refusal of a node this door does not open for. */
  private nodeRefusal(nodeId: string): { ok: false; code: WorkIntentCode; reason: string } | undefined {
    if (!this.host.nodeExists(nodeId)) {
      return refused('node_unknown', 'This control plane has no node of that name')
    }
    if (!this.host.isAndroidNode(nodeId)) {
      return refused('node_not_android', 'Only an Android node may hand a work intent to this control plane here')
    }
    return undefined
  }

  /** One intent of the ledger, as the table holds it. */
  private intentOf(nodeId: string, intentId: string): IntentRow | undefined {
    const row = this.store.db.prepare('SELECT * FROM node_work_intents WHERE node_id = ? AND intent_id = ?')
      .get(nodeId, intentId) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return {
      nodeId: String(row.node_id ?? ''),
      intentId: String(row.intent_id ?? ''),
      installationId: String(row.installation_id ?? ''),
      keyId: String(row.key_id ?? ''),
      digest: String(row.digest ?? ''),
      routerId: String(row.router_id ?? ''),
      requestId: String(row.request_id ?? ''),
      createdAt: String(row.created_at ?? ''),
      acceptedAt: String(row.accepted_at ?? ''),
    }
  }
}
