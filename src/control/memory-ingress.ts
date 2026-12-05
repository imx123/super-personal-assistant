/**
 * Accepts Android memory candidates under ADR-A03. The caller authenticates the device. A separately registered
 * installation key signs the exact statement, its scope and the intent id. Only the candidate holds the text.
 *
 * The source, candidate and receipt share a control.sqlite transaction. A retry returns the original receipt,
 * including after an installation change. Permanent deletion erases the source and content association but closes
 * the opaque transport id, so an already consumed packet cannot re-create a candidate.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto'
import type { Store } from '../app/store.ts'
import { redact } from '../infra/redact.ts'
import { contentFingerprint, statementDigest, type MemoryCaller, type MemoryScope,
  type MemorySourceRecord, type SourceRefInput } from '../memory/memory-scope.ts'
import { MEMORY_CONTENT_LIMIT, type MemorySubmitRequest, type MemorySubmitResult } from '../memory/memory-service.ts'

/** The version of the ingress this control plane speaks. */
export const MEMORY_INGRESS_VERSION = 1

/**
 * The domain a signed statement belongs to.
 *
 * The signature covers this string, so a signature that was made for something else — a permission change, another
 * message, another protocol — is not a signature of a statement, whatever else it may be a signature of.
 */
export const MEMORY_STATEMENT_DOMAIN = 'superagent.memory.user-statement.v1'

/** The longest id, installation id, key id or intent id one request may carry. */
const MAX_ID = 128
/** The longest base64url text one key or one signature may carry. */
const MAX_ENCODED = 1024
/** The most bytes a DER key may hold. */
const MAX_KEY_BYTES = 512
/** The most characters a scope id may hold. */
const MAX_SCOPE_ID = 160

/**
 * The tables of the ingress.
 *
 * They live in the control plane's own file, beside the memory tables they refer to, so one snapshot of that file takes
 * the receipts, the sources and the candidates together: a receipt may never name a candidate that is not there.
 *
 * The keys are the operator's own registrations, the intents are the receipts of what a device sent, the sources
 * are the statements those intents registered, and the reviews are the link from one intent to the one candidate that
 * intent really wrote. None of them keeps the text of a memory.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_ingress_keys (
  node_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT NOT NULL DEFAULT '',
  retired_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (node_id, installation_id, key_id)
);
CREATE INDEX IF NOT EXISTS memory_ingress_keys_node ON memory_ingress_keys(node_id);
CREATE TABLE IF NOT EXISTS memory_ingress_intents (
  node_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  key_id TEXT NOT NULL DEFAULT '',
  digest TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL,
  duplicate INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (node_id, intent_id)
);
CREATE INDEX IF NOT EXISTS memory_ingress_intents_fingerprint
  ON memory_ingress_intents(scope_type, scope_id, content_fingerprint);
CREATE TABLE IF NOT EXISTS memory_ingress_sources (
  source_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  statement_digest TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_ingress_sources_fingerprint
  ON memory_ingress_sources(scope_type, scope_id, content_fingerprint);
CREATE TABLE IF NOT EXISTS memory_ingress_reviews (
  node_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  PRIMARY KEY (node_id, intent_id)
);
`

/** The kinds of source an ingress may carry. The list is closed. */
export type MemoryIngressSourceKind = 'user_statement' | 'external_event'

/** The source of one candidate, as the device names it. */
export type MemoryIngressSource =
  | { readonly kind: 'user_statement' }
  | { readonly kind: 'external_event'; readonly dispositionId: string }

/** One candidate a device sends. */
export interface MemoryIngressRequest {
  /** The id the device gave the intent it confirmed; it is stable across retries. */
  readonly intentId: string
  /** The installation of the app the statement was made in. */
  readonly installationId: string
  /** The key of that installation that signed the statement. */
  readonly keyId: string
  /** The kind of scope the fact is about. */
  readonly scopeType: string
  /** The id of that scope. */
  readonly scopeId: string
  /** The text of the statement; empty for an observation, whose text the control plane derives itself. */
  readonly content: string
  /** The signature of the statement; empty for an observation, which is no statement of the person. */
  readonly signature: string
  /** The source of the candidate. */
  readonly source: MemoryIngressSource
}

/** The state a candidate waits in. */
export type MemoryIngressStatus = 'queued' | 'pending_human_confirm'

/**
 * The receipt of one accepted intent: the least a device may learn about its own candidate.
 *
 * It says that the intent was received and where its candidate waits. It never carries the text of the candidate, its
 * sources or the id of the candidate itself: a device learns what happened to its own intent and nothing about anybody
 * else's.
 */
export interface MemoryIngressReceipt {
  /** The intent the receipt is about. */
  readonly intentId: string
  /** Where the candidate waits. */
  readonly status: MemoryIngressStatus
  /** Whether the very same fact was already in the queue. */
  readonly duplicate: boolean
}

/** Why an ingress was refused. */
export type MemoryIngressCode =
  | 'invalid_request'
  | 'node_unknown'
  | 'node_not_android'
  | 'intent_conflict'
  | 'intent_closed'
  | 'intent_not_found'
  | 'key_unknown'
  | 'key_conflict'
  | 'key_revoked'
  | 'installation_retired'
  | 'signature_invalid'
  | 'scope_not_permitted'
  | 'source_not_owned'
  | 'submit_refused'
  | 'internal_error'

/** The answer of the ingress. */
export type MemoryIngressOutcome =
  | { readonly ok: true; readonly receipt: MemoryIngressReceipt; readonly replayed: boolean }
  | { readonly ok: false; readonly code: MemoryIngressCode; readonly reason: string }

/**
 * What became of the review of one intent.
 *
 * The list is closed, and it is the list of this door and not the list of the memory service:
 *
 * - `pending` — the candidate still waits for a decision, whoever is to take it;
 * - `approved` — a person decided for it and it became a memory;
 * - `rejected` — a person decided against it;
 * - `unknown` — this control plane cannot say: the intent wrote no candidate of its own (the fact was already in the
 *   queue), or the candidate is not there any more, or it stands in a state this door does not name.
 *
 * **A receipt is not a review.** `queued` and `pending_human_confirm` say that a candidate was received and where it
 * waits; only this answer says what was decided about it, and it says nothing when nothing was.
 */
export type MemoryIngressReviewState = 'pending' | 'approved' | 'rejected' | 'unknown'

/** The review of one intent, as the device that sent it may read it. */
export interface MemoryIngressReview {
  /** The intent the review is about. */
  readonly intentId: string
  /** What became of it. */
  readonly state: MemoryIngressReviewState
}

/** The answer of the ingress to a question about the review of one intent. */
export type MemoryIngressReviewOutcome =
  | { readonly ok: true; readonly review: MemoryIngressReview }
  | { readonly ok: false; readonly code: MemoryIngressCode; readonly reason: string }

/** One registered key, as the operator reads it. */
export interface MemoryIngressKeyView {
  readonly nodeId: string
  readonly installationId: string
  readonly keyId: string
  readonly createdAt: string
  /** When the key was taken away; empty while it is in force. */
  readonly revokedAt: string
  /** When the installation was replaced by a newer one; empty while it is the current one. */
  readonly retiredAt: string
}

/**
 * One external observation, as the control plane derived it.
 *
 * The payload of the event never reached this control plane: what is here are the fields the disposition record is
 * allowed to keep, plus the Project the observation counts against.
 */
export interface MemoryIngressObservation {
  /** The disposition that recorded the observation. */
  readonly dispositionId: string
  /** The source the observation came from. */
  readonly sourceId: string
  /** The kind of the event. */
  readonly eventType: string
  /** The id of the event. */
  readonly eventId: string
  /** When the disposition was written. */
  readonly at: string
  /** What became of the observation. */
  readonly status: string
  /** The Project the observation counts against, when it counts against one. */
  readonly projectId: string
}

/** The facts the ingress reads from the control plane it belongs to. */
export interface MemoryIngressHost {
  /** The clock of the ingress's own facts. */
  now(): string
  /** Whether this control plane has that node at all. */
  nodeExists(nodeId: string): boolean
  /** Whether that node is an Android node; only an Android node has this door. */
  isAndroidNode(nodeId: string): boolean
  /**
   * Whether that device may state a fact about that Project.
   *
   * The answer comes from the authoritative business records: a Session of that Project that really runs on that
   * device, or an Assignment of that Project bound to it. A device that no record of this control plane ties to that
   * Project may not speak about it.
   */
  projectAllows(nodeId: string, projectId: string): boolean
  /**
   * The observation of one external event, when this control plane holds it and it belongs to that device.
   *
   * The answer is nothing at all when the disposition is not there and when it does not prove which device it belongs
   * to: a device may not say that an observation of another device is its own.
   */
  externalObservation(dispositionId: string, nodeId: string): MemoryIngressObservation | undefined
  /** Write one candidate into the queue of the control plane. */
  submitCandidate(request: MemorySubmitRequest): MemorySubmitResult
}

/** One registered key, as the table holds it. */
interface KeyRow {
  readonly nodeId: string
  readonly installationId: string
  readonly keyId: string
  readonly publicKey: string
  readonly createdAt: string
  readonly revokedAt: string
  readonly retiredAt: string
}

/** One receipt of an intent, as the table holds it. */
interface IntentRow {
  readonly digest: string
  readonly receipt: MemoryIngressReceipt
}

/** A refusal that rolls the whole transaction back. */
class IngressRefusal extends Error {
  constructor(readonly code: MemoryIngressCode, message: string) {
    super(message)
    this.name = 'IngressRefusal'
  }
}

/**
 * The bytes a device signs.
 *
 * The form is fixed: a JSON tuple of the version, the domain and the facts the statement is about, in one order. The
 * separator of a JSON tuple is unambiguous — every part is a JSON string, and a string that holds a separator holds it
 * escaped — so no two different statements share one signature, and a signature of one statement may never be carried
 * by another.
 */
export function canonicalStatementInput(binding: {
  readonly nodeId: string
  readonly installationId: string
  readonly keyId: string
  readonly intentId: string
  readonly scopeType: string
  readonly scopeId: string
  readonly content: string
}): string {
  return JSON.stringify([MEMORY_INGRESS_VERSION, MEMORY_STATEMENT_DOMAIN, binding.nodeId, binding.installationId,
    binding.keyId, binding.intentId, binding.scopeType, binding.scopeId, binding.content])
}

/** The fields each kind of request may carry. The list is closed. */
const REQUEST_FIELDS: Record<MemoryIngressSourceKind, readonly string[]> = {
  user_statement: ['intentId', 'installationId', 'keyId', 'scope', 'content', 'signature', 'source'],
  external_event: ['intentId', 'installationId', 'scope', 'source'],
}

/** The fields the source of each kind may carry. */
const SOURCE_FIELDS: Record<MemoryIngressSourceKind, readonly string[]> = {
  user_statement: ['kind'],
  external_event: ['kind', 'dispositionId'],
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** An id: a short, safe name of a thing. */
function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID && !/[^\w.:@-]/.test(value)
    ? value
    : undefined
}

/** A refusal, in the shape the door answers in. */
function refused(code: MemoryIngressCode, reason: string): { ok: false; code: MemoryIngressCode; reason: string } {
  return { ok: false, code, reason }
}

/**
 * The bytes of one base64url text, when it is one.
 *
 * The text has to be the canonical form: the same bytes written the same way. A text that carries padding, a character
 * outside the alphabet or bits that no byte stands for is not a text this control plane reads.
 */
function decodeBase64Url(value: string): Buffer | undefined {
  if (value.length === 0 || value.length > MAX_ENCODED) return undefined
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  if (value.length % 4 === 1) return undefined
  let decoded: Buffer
  try {
    decoded = Buffer.from(value, 'base64url')
  } catch {
    return undefined
  }
  if (decoded.toString('base64url') !== value) return undefined
  return decoded
}

/**
 * The public key of an installation, when it is one this control plane accepts.
 *
 * Only a P-256 key in the SPKI form is accepted: that is what an Android Keystore holds, and a key of another curve or
 * another form is refused rather than read in some other way.
 */
function parsePublicKey(value: string): { ok: true; der: Buffer } | { ok: false; reason: string } {
  const der = decodeBase64Url(value)
  if (der === undefined) return { ok: false, reason: 'The key must be the base64url form of an SPKI public key' }
  if (der.length > MAX_KEY_BYTES) return { ok: false, reason: 'The key is longer than this control plane accepts' }
  let key: KeyObject
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    return { ok: false, reason: 'The key must be an SPKI public key' }
  }
  if (key.asymmetricKeyType !== 'ec') {
    return { ok: false, reason: 'The key must be an elliptic curve key' }
  }
  const details = key.asymmetricKeyDetails
  if (details === undefined || details.namedCurve !== 'prime256v1') {
    return { ok: false, reason: 'The key must be a P-256 key' }
  }
  return { ok: true, der }
}

/**
 * Whether a signature is the signature of a statement under a key.
 *
 * The signature is the DER form of a SHA256withECDSA signature, as the base64url of its bytes. It is checked here and
 * nowhere else, and it is dropped as soon as it was checked.
 */
function verifyStatement(publicKey: Buffer, signature: string, input: string): boolean {
  const der = decodeBase64Url(signature)
  if (der === undefined || der.length === 0) return false
  let key: KeyObject
  try {
    key = createPublicKey({ key: publicKey, format: 'der', type: 'spki' })
  } catch {
    return false
  }
  try {
    return verify('sha256', Buffer.from(input, 'utf8'), key, der)
  } catch {
    return false
  }
}

/**
 * Read one request of a device.
 *
 * The schema is closed: a request that carries a field this protocol does not know is refused rather than read, so a
 * device may not smuggle a role, a trust, a session, a source of its own making or a payload into it. The kind of the
 * source decides which fields exist at all: an observation carries no text and no signature, because the text of an
 * observation is not the device's to say.
 */
function decodeRequest(body: unknown): { ok: true; value: MemoryIngressRequest } | { ok: false; reason: string } {
  if (!isRecord(body)) return { ok: false, reason: 'The request must be a JSON object' }
  const source = body.source
  if (!isRecord(source)) return { ok: false, reason: 'The request must name the source of the candidate' }
  const kind = source.kind
  if (kind !== 'user_statement' && kind !== 'external_event') {
    return { ok: false, reason: 'The source of a candidate is one this protocol knows' }
  }
  const allowed = REQUEST_FIELDS[kind]
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) return { ok: false, reason: 'The request carries a field this protocol does not know' }
  }
  for (const key of allowed) {
    if (body[key] === undefined) return { ok: false, reason: `The request must carry ${key}` }
  }
  for (const key of Object.keys(source)) {
    if (!SOURCE_FIELDS[kind].includes(key)) {
      return { ok: false, reason: 'The source carries a field this protocol does not know' }
    }
  }
  const intentId = identifier(body.intentId)
  const installationId = identifier(body.installationId)
  if (intentId === undefined || installationId === undefined) {
    return { ok: false, reason: 'The request must name its intent and its installation' }
  }
  const scope = body.scope
  if (!isRecord(scope)) return { ok: false, reason: 'The request must name the scope of the candidate' }
  const scopeKeys = Object.keys(scope)
  if (scopeKeys.length !== 2 || scope.type === undefined || scope.id === undefined) {
    return { ok: false, reason: 'A scope names its kind and its id, and nothing else' }
  }
  if (typeof scope.type !== 'string' || typeof scope.id !== 'string') {
    return { ok: false, reason: 'The scope of a candidate names its kind and its id' }
  }
  if (scope.type.length === 0 || scope.type.length > 64 || scope.id.length > MAX_SCOPE_ID) {
    return { ok: false, reason: 'The scope of a candidate is too long' }
  }
  if (kind === 'external_event') {
    const dispositionId = identifier(source.dispositionId)
    if (dispositionId === undefined) {
      return { ok: false, reason: 'An observation must name the disposition that recorded it' }
    }
    return {
      ok: true,
      value: {
        intentId, installationId, keyId: '', scopeType: scope.type, scopeId: scope.id, content: '', signature: '',
        source: { kind, dispositionId },
      },
    }
  }
  const keyId = identifier(body.keyId)
  if (keyId === undefined) return { ok: false, reason: 'A statement must name the key that signed it' }
  if (typeof body.content !== 'string') return { ok: false, reason: 'A statement must carry its text' }
  const content = body.content
  if (content === '' || content.length > MEMORY_CONTENT_LIMIT) {
    return { ok: false, reason: `A statement says something and holds at most ${MEMORY_CONTENT_LIMIT} characters` }
  }
  if (content.trim() !== content) {
    return { ok: false, reason: 'Confirm and sign the statement after trimming outer whitespace' }
  }
  if (typeof body.signature !== 'string' || body.signature.length === 0 || body.signature.length > MAX_ENCODED) {
    return { ok: false, reason: 'A statement must carry its signature' }
  }
  return {
    ok: true,
    value: {
      intentId, installationId, keyId, scopeType: scope.type, scopeId: scope.id, content, signature: body.signature,
      source: { kind },
    },
  }
}

/**
 * The identity of one intent: what it was about.
 *
 * The signature itself is not part of it: a signature of the same statement is not the same bytes twice — ECDSA is
 * randomized — and the evidence of a statement is the key that signed it together with the text it covers.
 */
function digestOf(request: MemoryIngressRequest): string {
  const source = request.source.kind === 'user_statement'
    ? ['user_statement']
    : ['external_event', request.source.dispositionId]
  return createHash('sha256').update(JSON.stringify([
    request.scopeType, request.scopeId, request.content, request.installationId, request.keyId, ...source,
  ])).digest('hex')
}

/**
 * The source a statement registers.
 *
 * The id is derived from the device and the intent, so the same intent always names the same source and no source may
 * be lent to another statement.
 */
function sourceIdOf(nodeId: string, intentId: string): string {
  return `android-stmt-${createHash('sha256').update(`${nodeId}\n${intentId}`).digest('hex').slice(0, 32)}`
}

/** The text of an observation, as the control plane derives it. */
function observationContent(observation: MemoryIngressObservation): string {
  return `外部观察事件 ${observation.sourceId}/${observation.eventType}/${observation.eventId}，处置记录 `
    + `${observation.dispositionId}（${observation.status}，${observation.at}）`
}

/**
 * The ingress of one control plane.
 *
 * It owns the keys the operator registered, the receipts of the intents the devices sent and the sources those
 * intents registered. It writes candidates through the memory service of this control plane and never writes a memory
 * of its own.
 */
export class MemoryIngressHub {
  constructor(private readonly store: Store, private readonly host: MemoryIngressHost,
    private readonly onError: (error: unknown) => void = () => {}) {
    this.store.db.exec(SCHEMA)
  }

  /**
   * Register the key of an installation.
   *
   * The operator does this and nobody else: a device may not name its own key here, and a key that was never registered
   * signs nothing. The registration is fenced by the node, the installation and the key id, so a key of one device may
   * never sign for another and a key of an old installation may not sign for the current one.
   *
   * **A new key of an installation takes the old one away, and a new installation retires the old one.** Both happen
   * in this very transaction: there is no moment in which two keys of one installation are in force, and there is no
   * moment in which the evidence of a replaced installation may still buy a statement.
   */
  registerKey(nodeId: string, input: { installationId: string; keyId: string; publicKey: string }):
    { ok: true; key: MemoryIngressKeyView } | { ok: false; code: MemoryIngressCode; reason: string } {
    const refusal = this.nodeRefusal(nodeId)
    if (refusal !== undefined) return refusal
    const installationId = identifier(input.installationId)
    const keyId = identifier(input.keyId)
    if (installationId === undefined || keyId === undefined) {
      return refused('invalid_request', 'A key names the installation it belongs to and an id of its own')
    }
    const parsed = parsePublicKey(input.publicKey)
    if (!parsed.ok) return refused('invalid_request', parsed.reason)
    const now = this.host.now()
    try {
      return this.store.atomic(() => {
        const existing = this.keyOf(nodeId, installationId, keyId)
        if (existing !== undefined) {
          if (existing.publicKey !== input.publicKey) {
            throw new IngressRefusal('key_conflict', 'That key id already names another key')
          }
          return { ok: true, key: this.keyView(existing) }
        }
        const retired = this.store.db.prepare(
          "SELECT 1 FROM memory_ingress_keys WHERE node_id = ? AND installation_id = ? AND retired_at != '' LIMIT 1")
          .get(nodeId, installationId)
        if (retired !== undefined) {
          throw new IngressRefusal('installation_retired', 'Use the current or a new installation to register a key')
        }
        // The rotation of the installation: the key that was in force is taken away, and the installations that are not
        // the current one are retired. Both are written here, in this transaction, or neither is.
        this.store.db.prepare(
          'UPDATE memory_ingress_keys SET revoked_at = ? WHERE node_id = ? AND installation_id = ? AND key_id != ? '
          + 'AND revoked_at = ?').run(now, nodeId, installationId, keyId, '')
        this.store.db.prepare(
          'UPDATE memory_ingress_keys SET retired_at = ? WHERE node_id = ? AND installation_id != ? AND retired_at = ?')
          .run(now, nodeId, installationId, '')
        this.store.db.prepare(
          'INSERT INTO memory_ingress_keys (node_id, installation_id, key_id, public_key, created_at, revoked_at, retired_at) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?)').run(nodeId, installationId, keyId, input.publicKey, now, '', '')
        return {
          ok: true,
          key: { nodeId, installationId, keyId, createdAt: now, revokedAt: '', retiredAt: '' },
        }
      })
    } catch (error) {
      if (error instanceof IngressRefusal) return refused(error.code, error.message)
      this.onError(error)
      return refused('internal_error', 'The key could not be registered.')
    }
  }

  /**
   * Take a key away.
   *
   * The key stays in the ledger — the fact that it was there is a fact of this control plane — but it signs nothing any
   * more, and the statements it signed earlier keep the trust they were given.
   */
  revokeKey(nodeId: string, input: { installationId: string; keyId: string }):
    { ok: true; key: MemoryIngressKeyView } | { ok: false; code: MemoryIngressCode; reason: string } {
    const refusal = this.nodeRefusal(nodeId)
    if (refusal !== undefined) return refusal
    const installationId = identifier(input.installationId)
    const keyId = identifier(input.keyId)
    if (installationId === undefined || keyId === undefined) {
      return refused('invalid_request', 'A key names the installation it belongs to and an id of its own')
    }
    const now = this.host.now()
    try {
      return this.store.atomic(() => {
        const existing = this.keyOf(nodeId, installationId, keyId)
        if (existing === undefined) {
          throw new IngressRefusal('key_unknown', 'There is no such key')
        }
        if (existing.revokedAt === '') {
          this.store.db.prepare(
            'UPDATE memory_ingress_keys SET revoked_at = ? WHERE node_id = ? AND installation_id = ? AND key_id = ?')
            .run(now, nodeId, installationId, keyId)
        }
        return { ok: true, key: { ...this.keyView(existing), revokedAt: existing.revokedAt === '' ? now : existing.revokedAt } }
      })
    } catch (error) {
      if (error instanceof IngressRefusal) return refused(error.code, error.message)
      this.onError(error)
      return refused('internal_error', 'The key could not be taken away.')
    }
  }

  /**
   * Take one candidate of one device.
   *
   * The order of the checks is the order of the facts: which device is talking comes first, then what was already made
   * of this intent, then the scope the fact is about, and only then the evidence and the candidate itself.
   */
  submit(nodeId: string, body: unknown): MemoryIngressOutcome {
    const refusal = this.nodeRefusal(nodeId)
    if (refusal !== undefined) return refusal
    const decoded = decodeRequest(body)
    if (!decoded.ok) return refused('invalid_request', decoded.reason)
    const request = decoded.value

    // The receipt of an intent that was already accepted comes first. An intent in the ledger is a fact of this control
    // plane, and the device may ask for it again: it finds the very answer it got then, and it may not write a second
    // fact under it.
    const recorded = this.intentOf(nodeId, request.intentId)
    if (recorded !== undefined) {
      if (recorded.digest === '') return refused('intent_closed', 'That intent is closed')
      if (recorded.digest !== digestOf(request)) {
        return refused('intent_conflict', 'That intent was already used for another statement')
      }
      return { ok: true, receipt: recorded.receipt, replayed: true }
    }

    // The evidence of the statement, or the observation the control plane holds.
    const source = this.sourceOf(nodeId, request)
    if (!source.ok) return refused(source.code, source.reason)

    // The scope the fact is about.
    const scoped = this.scopeOf(nodeId, request, source.observation)
    if (!scoped.ok) return refused(scoped.code, scoped.reason)

    const scope = scoped.value
    const caller: MemoryCaller = {
      role: 'node',
      sessionId: '',
      nodeId,
      ...(scoped.projectId === '' ? {} : { projectId: scoped.projectId }),
      ticketId: undefined,
    }
    const now = this.host.now()
    const receipt: MemoryIngressReceipt = { intentId: request.intentId, status: 'queued', duplicate: false }
    // The digest of the statement and the fingerprint of the words are computed over the scope this control plane
    // accepted, never over the scope the request named: the two are the same string here, and only the accepted one may
    // be written down.
    const statementDigestOfSource = source.statement === undefined ? '' : statementDigest(scope, source.content)
    const fingerprint = fingerprintOf(source.content, scope)
    try {
      return this.store.atomic(() => {
        // The source is registered before the candidate is written: the memory service checks the statement against the
        // source that vouches for it, and a source that was left behind without its candidate would be a high-trust
        // source that vouches for nothing.
        if (source.statement !== undefined) {
          this.store.db.prepare(
            'INSERT INTO memory_ingress_sources (source_id, node_id, installation_id, intent_id, statement_digest, '
            + 'scope_type, scope_id, content_fingerprint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(source.statement.sourceId, nodeId, request.installationId, request.intentId,
              statementDigestOfSource, scope.scopeType, scope.scopeId, fingerprint, now)
        }
        const result = this.host.submitCandidate({
          caller,
          content: source.content,
          scope: { scopeType: scope.scopeType, scopeId: scope.scopeId },
          sourceRefs: source.sourceRefs,
        })
        if (!result.ok) {
          // The candidate could not be written, and the transaction takes the source and the receipt with it: nothing of
          // this statement is left behind but the answer.
          throw new IngressRefusal('submit_refused', result.reason)
        }
        if (result.duplicate && source.statement !== undefined) {
          this.store.db.prepare('DELETE FROM memory_ingress_sources WHERE source_id = ?').run(source.statement.sourceId)
        }
        const status = statusOf(result, scope, request.source.kind)
        this.store.db.prepare(
          'INSERT INTO memory_ingress_intents (node_id, intent_id, installation_id, key_id, digest, scope_type, scope_id, '
          + 'content_fingerprint, status, duplicate, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(nodeId, request.intentId, request.installationId, request.keyId, digestOf(request), scope.scopeType,
            scope.scopeId, fingerprint, status, result.duplicate ? 1 : 0, now)
        // The link to the candidate this intent really wrote, so a later question about the review of this intent reads
        // that one candidate and no other. A fact that was already in the queue is not this device's candidate: nothing
        // is linked for it, and the answer about its review stays unknown.
        if (!result.duplicate && result.candidate !== undefined) {
          this.store.db.prepare(
            'INSERT INTO memory_ingress_reviews (node_id, intent_id, candidate_id) VALUES (?, ?, ?)')
            .run(nodeId, request.intentId, result.candidate.candidateId)
        }
        return { ok: true, receipt: { ...receipt, status, duplicate: result.duplicate }, replayed: false }
      })
    } catch (error) {
      if (error instanceof IngressRefusal) return refused(error.code, error.message)
      this.onError(error)
      return refused('internal_error', 'The candidate could not be written.')
    }
  }

  /**
   * The receipt of one intent of one device.
   *
   * An intent of another device is not there, and an intent that was never given is not there either: the answer does
   * not say which of the two it was.
   */
  receiptOf(nodeId: string, intentId: string): MemoryIngressOutcome {
    const refusal = this.nodeRefusal(nodeId)
    if (refusal !== undefined) return refusal
    const id = identifier(intentId)
    if (id === undefined) return refused('invalid_request', 'An intent id is a short name of its own')
    const recorded = this.intentOf(nodeId, id)
    if (recorded === undefined || recorded.digest === '') return refused('intent_not_found', 'There is no such intent')
    return { ok: true, receipt: recorded.receipt, replayed: true }
  }

  /**
   * Check one user confirmation of one device against the key the operator registered for its installation.
   *
   * This is the *only* way another door may ask whether a signature of a person is really theirs: the rules about which
   * key is in force, which installation is the current one and which node may speak at all live here, beside the
   * registrations they are about, so a second door can never quietly keep a weaker rule of its own.
   *
   * The caller builds the bytes that were signed — its own domain label included — and this method checks the signature
   * over exactly those bytes. It writes nothing: it is a question about evidence, not an acceptance.
   *
   * The order of the checks is the order of the facts: which device is talking, then whether the key of that
   * installation is registered, then whether it is still the current one and still in force, and only then the
   * signature itself.
   */
  verifyUserConfirmation(nodeId: string, input: {
    readonly installationId: string
    readonly keyId: string
    readonly canonicalInput: string
    readonly signature: string
  }): { ok: true } | { ok: false; code: MemoryIngressCode; reason: string } {
    const refusal = this.nodeRefusal(nodeId)
    if (refusal !== undefined) return refusal
    const installationId = identifier(input.installationId)
    const keyId = identifier(input.keyId)
    if (installationId === undefined || keyId === undefined) {
      return refused('invalid_request', 'A confirmation names the installation it was made in and the key that signed it')
    }
    const key = this.keyOf(nodeId, installationId, keyId)
    if (key === undefined) {
      return refused('key_unknown', 'That key is not registered for that installation')
    }
    if (key.retiredAt !== '') {
      return refused('installation_retired', 'That installation is not the current one any more')
    }
    if (key.revokedAt !== '') {
      return refused('key_revoked', 'That key was taken away')
    }
    if (typeof input.canonicalInput !== 'string' || input.canonicalInput === ''
      || typeof input.signature !== 'string' || input.signature.length === 0 || input.signature.length > MAX_ENCODED) {
      return refused('invalid_request', 'A confirmation carries the bytes it signed and the signature over them')
    }
    if (!verifyStatement(Buffer.from(key.publicKey, 'base64url'), input.signature, input.canonicalInput)) {
      return refused('signature_invalid', 'The signature does not match the confirmation')
    }
    return { ok: true }
  }

  /** Check only whether the previously verified installation key is still trusted, without re-verifying data. */
  currentInstallationKey(nodeId: string, installationId: string, keyId: string): boolean {
    if (this.nodeRefusal(nodeId) !== undefined) return false
    const key = this.keyOf(nodeId, installationId, keyId)
    return key !== undefined && key.retiredAt === '' && key.revokedAt === ''
  }

  /**
   * The review of one intent of one device.
   *
   * The question is fenced three times, and each fence is a fact this control plane holds itself: the credential named
   * the node, the intent has to be an intent of that node, and the installation the question names has to be the
   * installation that sent that intent. An intent of another device, an intent that was never given, an intent of
   * another installation of this device and a closed intent are all answered the same way — there is no such intent —
   * so the answer never says which of them it was.
   *
   * The answer carries the state of the review and nothing else: no text of the candidate, no note of the reviewer, no
   * id of the candidate, no id of a memory and nothing about any other device.
   */
  reviewOf(nodeId: string, intentId: string, installationId: string): MemoryIngressReviewOutcome {
    const refusal = this.nodeRefusal(nodeId)
    if (refusal !== undefined) return refusal
    const id = identifier(intentId)
    const installation = identifier(installationId)
    if (id === undefined || installation === undefined) {
      return refused('invalid_request', 'An intent id and an installation id are short names of their own')
    }
    const recorded = this.store.db.prepare(
      'SELECT installation_id, digest FROM memory_ingress_intents WHERE node_id = ? AND intent_id = ?')
      .get(nodeId, id) as { installation_id?: unknown; digest?: unknown } | undefined
    if (recorded === undefined || String(recorded.digest ?? '') === ''
      || String(recorded.installation_id ?? '') !== installation) {
      return refused('intent_not_found', 'There is no such intent')
    }
    const link = this.store.db.prepare(
      'SELECT candidate_id FROM memory_ingress_reviews WHERE node_id = ? AND intent_id = ?')
      .get(nodeId, id) as { candidate_id?: unknown } | undefined
    const candidateId = link === undefined ? '' : String(link.candidate_id ?? '')
    if (candidateId === '') return { ok: true, review: { intentId: id, state: 'unknown' } }
    const candidate = this.store.db.prepare('SELECT status FROM memory_candidates WHERE candidate_id = ?')
      .get(candidateId) as { status?: unknown } | undefined
    if (candidate === undefined) return { ok: true, review: { intentId: id, state: 'unknown' } }
    return { ok: true, review: { intentId: id, state: reviewStateOf(String(candidate.status ?? '')) } }
  }

  /**
   * The record of a statement, as the memory service reads it.
   *
   * It keeps the digest of the statement and not the statement: a fact that leans on it has to be that very text in
   * that very scope, and the text itself is never written down a second time.
   */
  sourceRecord(sourceId: string): MemorySourceRecord | undefined {
    const row = this.store.db.prepare('SELECT * FROM memory_ingress_sources WHERE source_id = ?')
      .get(sourceId) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    const scopeType = String(row.scope_type ?? '')
    const scopeId = String(row.scope_id ?? '')
    return {
      at: String(row.created_at ?? ''),
      authoritative: false,
      tainted: false,
      statementDigest: String(row.statement_digest ?? ''),
      nodeId: String(row.node_id ?? ''),
      ...(scopeType === 'project' ? { projectId: scopeId.replace(/^project:/, '') } : {}),
    }
  }

  /** The refusal of a node this door does not open for. */
  private nodeRefusal(nodeId: string): { ok: false; code: MemoryIngressCode; reason: string } | undefined {
    if (!this.host.nodeExists(nodeId)) {
      return refused('node_unknown', 'This control plane has no node of that name')
    }
    if (!this.host.isAndroidNode(nodeId)) {
      return refused('node_not_android', 'Only an Android node may send memory candidates here')
    }
    return undefined
  }

  /**
   * The evidence of one request: the statement the person confirmed, or the observation the control plane holds.
   */
  private sourceOf(nodeId: string, request: MemoryIngressRequest):
    { ok: true; content: string; sourceRefs: readonly SourceRefInput[]; statement?: {
      sourceId: string
    }; observation?: MemoryIngressObservation } |
    { ok: false; code: MemoryIngressCode; reason: string } {
    if (request.source.kind === 'external_event') {
      const current = this.store.db.prepare(
        "SELECT 1 FROM memory_ingress_keys WHERE node_id = ? AND installation_id = ? AND retired_at = '' "
        + "AND revoked_at = '' LIMIT 1").get(nodeId, request.installationId)
      if (current === undefined) {
        return refused('installation_retired', 'Use a registered, current installation to submit a candidate')
      }
      // An observation is what the control plane recorded, not what the device says: the payload of the event never
      // reached this control plane, and the text of the candidate is derived here from the fields the disposition is
      // allowed to keep.
      const observation = this.host.externalObservation(request.source.dispositionId, nodeId)
      if (observation === undefined) {
        return refused('source_not_owned', 'That disposition does not prove which device it belongs to')
      }
      return {
        ok: true,
        content: observationContent(observation),
        sourceRefs: [{ kind: 'external_event', id: request.source.dispositionId }],
        observation,
      }
    }
    const key = this.keyOf(nodeId, request.installationId, request.keyId)
    if (key === undefined) {
      return refused('key_unknown', 'That key is not registered for that installation')
    }
    if (key.retiredAt !== '') {
      return refused('installation_retired', 'That installation is not the current one any more')
    }
    if (key.revokedAt !== '') {
      return refused('key_revoked', 'That key was taken away')
    }
    const input = canonicalStatementInput({
      nodeId,
      installationId: request.installationId,
      keyId: request.keyId,
      intentId: request.intentId,
      scopeType: request.scopeType,
      scopeId: request.scopeId,
      content: request.content,
    })
    if (!verifyStatement(Buffer.from(key.publicKey, 'base64url'), request.signature, input)) {
      return refused('signature_invalid', 'The signature does not match the statement')
    }
    const scope = scopeOfRequest(request)
    if (scope === undefined) {
      return refused('scope_not_permitted', 'A memory belongs to the global scope, to one machine or to one project')
    }
    const sourceId = sourceIdOf(nodeId, request.intentId)
    return {
      ok: true,
      content: request.content,
      sourceRefs: [{ kind: 'operator_message', id: sourceId }],
      statement: { sourceId },
    }
  }

  /**
   * The scope one request may state a fact about.
   *
   * A fact about a machine is a fact about the machine that stated it, and a fact about a Project is a fact about a
   * Project this control plane's own records tie to that device. Anything else is refused, and the refusal says which
   * boundary it was.
   */
  private scopeOf(nodeId: string, request: MemoryIngressRequest, observation: MemoryIngressObservation | undefined):
    { ok: true; value: MemoryScope; projectId: string } |
    { ok: false; code: MemoryIngressCode; reason: string } {
    const type = request.scopeType
    const id = request.scopeId
    if (type === 'user_global') {
      if (id !== 'global') {
        return refused('scope_not_permitted', 'The scope of the person is the global scope')
      }
      if (observation !== undefined) {
        // An observation from outside is not a fact of the person: it may not become a global one, and it is refused
        // here rather than waiting for a decision that may never be allowed.
        return refused('scope_not_permitted',
          'An observation from outside may not be stated as a fact of the person')
      }
      return { ok: true, value: { scopeType: 'user_global', scopeId: 'global' }, projectId: '' }
    }
    if (type === 'node_env') {
      if (id !== `node:${nodeId}`) {
        return refused('scope_not_permitted', 'A fact about a machine is a fact about the machine that stated it')
      }
      if (observation !== undefined && observation.projectId !== '') {
        return refused('scope_not_permitted', 'That observation belongs to its Project')
      }
      return { ok: true, value: { scopeType: 'node_env', scopeId: id }, projectId: '' }
    }
    if (type === 'project') {
      const projectId = id.replace(/^project:/, '')
      if (projectId === '' || id !== `project:${projectId}`) {
        return refused('scope_not_permitted', 'A fact about a Project is a fact about the Project it names')
      }
      if (!this.host.projectAllows(nodeId, projectId)) {
        return refused('scope_not_permitted',
          'This control plane holds no record that gives that device the right to state a fact about that Project')
      }
      if (observation !== undefined && observation.projectId !== '' && observation.projectId !== projectId) {
        return refused('scope_not_permitted', 'That observation belongs to another Project')
      }
      return { ok: true, value: { scopeType: 'project', scopeId: id }, projectId }
    }
    return refused('scope_not_permitted',
      'A memory belongs to the global scope, to one machine or to one project; a Ticket is not a scope of its own')
  }

  /** One registered key, as the table holds it. */
  private keyOf(nodeId: string, installationId: string, keyId: string): KeyRow | undefined {
    const row = this.store.db.prepare(
      'SELECT * FROM memory_ingress_keys WHERE node_id = ? AND installation_id = ? AND key_id = ?')
      .get(nodeId, installationId, keyId) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return {
      nodeId: String(row.node_id ?? ''),
      installationId: String(row.installation_id ?? ''),
      keyId: String(row.key_id ?? ''),
      publicKey: String(row.public_key ?? ''),
      createdAt: String(row.created_at ?? ''),
      revokedAt: String(row.revoked_at ?? ''),
      retiredAt: String(row.retired_at ?? ''),
    }
  }

  /** One receipt of an intent, as the table holds it. */
  private intentOf(nodeId: string, intentId: string): IntentRow | undefined {
    const row = this.store.db.prepare('SELECT * FROM memory_ingress_intents WHERE node_id = ? AND intent_id = ?')
      .get(nodeId, intentId) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    const status = String(row.status ?? '')
    return {
      digest: String(row.digest ?? ''),
      receipt: {
        intentId,
        status: status === 'pending_human_confirm' ? 'pending_human_confirm' : 'queued',
        duplicate: Number(row.duplicate ?? 0) === 1,
      },
    }
  }

  /** One registered key, as the operator reads it. */
  private keyView(row: KeyRow): MemoryIngressKeyView {
    return {
      nodeId: row.nodeId,
      installationId: row.installationId,
      keyId: row.keyId,
      createdAt: row.createdAt,
      revokedAt: row.revokedAt,
      retiredAt: row.retiredAt,
    }
  }
}

/** The scope of a request, as the memory service knows it. */
function scopeOfRequest(request: MemoryIngressRequest): MemoryScope | undefined {
  const type = request.scopeType
  if (type === 'user_global' && request.scopeId === 'global') {
    return { scopeType: 'user_global', scopeId: 'global' }
  }
  if (type === 'node_env' || type === 'project') {
    if (request.scopeId === '') return undefined
    return { scopeType: type, scopeId: request.scopeId }
  }
  return undefined
}

/** The fingerprint of a body in a scope: the very one the memory service computes. */
function fingerprintOf(content: string, scope: MemoryScope): string {
  return contentFingerprint(redact(content), scope)
}

/** The states of a candidate that mean it still waits for a decision. */
const REVIEW_PENDING = new Set(['queued', 'reviewing', 'pending_human_confirm', 'conflict_pending'])

/** What this door says about the review of a candidate in that state. */
function reviewStateOf(status: string): MemoryIngressReviewState {
  if (REVIEW_PENDING.has(status)) return 'pending'
  if (status === 'active') return 'approved'
  if (status === 'rejected') return 'rejected'
  return 'unknown'
}

/** Where a candidate waits. */
function statusOf(result: Extract<MemorySubmitResult, { ok: true }>, scope: MemoryScope,
  kind: MemoryIngressSourceKind): MemoryIngressStatus {
  const written = result.candidate?.status
  if (written === 'queued' || written === 'pending_human_confirm') return written
  if (scope.scopeType === 'user_global') return 'pending_human_confirm'
  if (kind === 'external_event') return 'pending_human_confirm'
  return 'queued'
}
