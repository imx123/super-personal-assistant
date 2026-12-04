/**
 * Accepts the decisions a person made on their own phone about a permission conflict, and hands them to the hub.
 *
 * A conflict of the permission sync is not decided by arrival order and it is not decided by a device signature: a
 * device signature identifies the *device*, and a bearer token identifies a *connection*. A decision is a third thing —
 * the person of that device chose one side, or chose to keep the stricter state, on the trusted screen of the policy —
 * and this door is the only way such a choice reaches the control plane. The ordinary change door keeps refusing a
 * record that claims to resolve a conflict; nothing here loosens it.
 *
 * **Three things are needed and none of them stands in for another.** The node's own connection credential says which
 * device is talking (the HTTP layer checks it before this door is reached); the signature of the app installation, over
 * a domain label of this door's own, says what the person confirmed; and the gesture on the trusted screen is what the
 * signature was made for. The key is the one the operator already registered for that installation — the memory
 * ingress's own ledger, asked through its one verification seam — so a second, weaker rule about which key is in force
 * can never exist here.
 *
 * **What this control plane does not verify, it does not claim.** The gesture is the device's assertion, made under the
 * key the operator registered; this control plane cannot see a screen and cannot see a system authentication, so the
 * only evidence it accepts is `ui_interaction_session` and a request that claims `system_authentication` is refused
 * rather than written down as something the server checked.
 *
 * **One decision is one fact.** The same stable id offered again is answered with the receipt of what really happened,
 * and the same id with other content is a conflict that applies nothing. The receipt itself is written by the hub, in
 * the very transaction that changes the state, so a lost answer can never leave a decision without its receipt or apply
 * one twice.
 */
import { createHash } from 'node:crypto'
import type { PermissionConflictChoice, PermissionResolutionInput, PermissionResolutionOutcome } from './permission-sync.ts'
import { PERMISSION_CONFLICT_CHOICES } from './permission-sync.ts'

/** The version of this door this control plane speaks. */
export const PERMISSION_RESOLUTION_INGRESS_VERSION = 1

/**
 * The domain a signed decision belongs to.
 *
 * It is deliberately neither the domain of a memory statement nor the domain of a work intent: a signature covers this
 * string, so a signature a person made to remember something, or to hand words to the Router, is not a signature that
 * decides a permission — whatever else it may be a signature of.
 */
export const PERMISSION_RESOLUTION_DOMAIN = 'superagent.permission.conflict-resolution.v1'

/** The longest base64url text one signature may carry. */
const MAX_ENCODED = 1024

/** The longest text a scope key may carry. */
const MAX_SCOPE_KEY = 512

/** The most branches one decision may name. A conflict has two sides; the bound keeps a huge list out. */
const MAX_BRANCHES = 8

/** An instant in the one spelling this door reads: ISO-8601 in UTC with milliseconds. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** Why a decision was refused. */
export type NodePermissionResolutionCode =
  | 'invalid_request'
  | 'node_unknown'
  | 'node_not_android'
  | 'evidence_not_verifiable'
  | 'key_unknown'
  | 'key_revoked'
  | 'installation_retired'
  | 'signature_invalid'
  | 'internal_error'
  | 'conflict_not_found'
  | 'stale_conflict'
  | 'branch_mismatch'
  | 'branch_not_selectable'
  | 'target_unknown'
  | 'target_not_owned'
  | 'target_revoked'
  | 'resolution_conflict'

/** One decision a device sends. */
export interface NodePermissionResolutionRequest {
  /** The stable identity of the decision; a retry of the same decision carries the same one. */
  readonly resolutionId: string
  readonly installationId: string
  readonly keyId: string
  /** The permission object the conflict is open on. */
  readonly scopeKey: string
  readonly conflictId: string
  /** The version of the conflict the person saw. */
  readonly revision: number
  /** Every branch of the conflict, sorted, exactly as the person saw them. */
  readonly branchChangeIds: readonly string[]
  readonly choice: PermissionConflictChoice
  /** The kind of evidence the device asserts; only the gesture on the trusted screen is accepted. */
  readonly evidenceType: string
  /** The instant the person confirmed the decision on the device. */
  readonly createdAt: string
  readonly signature: string
}

/** The answer of the door. */
export type NodePermissionResolutionOutcome =
  | { readonly ok: true; readonly receipt: Extract<PermissionResolutionOutcome, { ok: true }>['receipt']; readonly replayed: boolean }
  | { readonly ok: false; readonly code: NodePermissionResolutionCode; readonly reason: string }

/** The facts the door reads from the control plane it belongs to. */
export interface NodePermissionResolutionHost {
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
  /** Write the decision down. The hub checks the conflict, the version, the branches and the owner, and writes the receipt. */
  resolve(deviceId: string, input: PermissionResolutionInput, digest: string): PermissionResolutionOutcome
}

/**
 * The bytes a device signs.
 *
 * The form is fixed: a JSON tuple of the version, the domain and the facts of the decision, in one order. Every part
 * that may hold a separator is a JSON string, so no two different decisions share one signature and a signature of one
 * decision may never be carried by another.
 *
 * The scope key, the conflict, the version of the conflict, every branch and the choice are all part of it: a
 * signature that was kept cannot be replayed for another conflict, for another version of the same conflict, for
 * another set of branches or for another choice. The instant is part of it as well, so it cannot be replayed later as a
 * fresh decision, and the node is part of it, so a signature of one device is not a signature of another.
 */
export function canonicalPermissionResolutionInput(binding: {
  readonly nodeId: string
  readonly installationId: string
  readonly keyId: string
  readonly resolutionId: string
  readonly scopeKey: string
  readonly conflictId: string
  readonly revision: number
  readonly branchChangeIds: readonly string[]
  readonly choice: string
  readonly evidenceType: string
  readonly createdAt: string
}): string {
  return JSON.stringify([PERMISSION_RESOLUTION_INGRESS_VERSION, PERMISSION_RESOLUTION_DOMAIN, binding.nodeId,
    binding.installationId, binding.keyId, binding.resolutionId, binding.scopeKey, binding.conflictId, binding.revision,
    binding.branchChangeIds, binding.choice, binding.evidenceType, binding.createdAt])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** An id: a short, safe name of a thing. */
function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^\w.:@-]/.test(value) ? value : undefined
}

/** A refusal, in the shape the door answers in. */
function refused(code: NodePermissionResolutionCode, reason: string):
{ ok: false; code: NodePermissionResolutionCode; reason: string } {
  return { ok: false, code, reason }
}

/** The fields one request may carry. The list is closed. */
const REQUEST_FIELDS = ['resolutionId', 'installationId', 'keyId', 'scopeKey', 'conflictId', 'revision', 'branchChangeIds',
  'choice', 'userActionEvidence', 'createdAt', 'signature'] as const

/**
 * Read one request of a device.
 *
 * The schema is closed: a request that carries a field this protocol does not know is refused rather than read, so a
 * device may not smuggle a target, a capability, a role or a state of its own making past a door that was written for
 * one thing.
 */
function decodeRequest(body: unknown): { ok: true; value: NodePermissionResolutionRequest } | { ok: false; reason: string } {
  if (!isRecord(body)) return { ok: false, reason: 'The request must be a JSON object' }
  for (const key of Object.keys(body)) {
    if (!(REQUEST_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: 'The request carries a field this protocol does not know' }
    }
  }
  for (const key of REQUEST_FIELDS) {
    if (body[key] === undefined) return { ok: false, reason: `The request must carry ${key}` }
  }
  const resolutionId = identifier(body.resolutionId)
  const installationId = identifier(body.installationId)
  const keyId = identifier(body.keyId)
  const conflictId = identifier(body.conflictId)
  if (resolutionId === undefined || installationId === undefined || keyId === undefined || conflictId === undefined) {
    return { ok: false, reason: 'The request must name its decision, its installation, its key and the conflict' }
  }
  if (typeof body.scopeKey !== 'string' || body.scopeKey === '' || body.scopeKey.length > MAX_SCOPE_KEY) {
    return { ok: false, reason: 'The request must name the permission object of the conflict' }
  }
  if (!Number.isSafeInteger(body.revision) || (body.revision as number) < 0) {
    return { ok: false, reason: 'The request must name the version of the conflict the person saw' }
  }
  const branches = body.branchChangeIds
  if (!Array.isArray(branches) || branches.length === 0 || branches.length > MAX_BRANCHES
    || branches.some(branch => identifier(branch) === undefined)) {
    return { ok: false, reason: 'The request must name every branch of the conflict' }
  }
  const choice = body.choice
  if (typeof choice !== 'string' || !PERMISSION_CONFLICT_CHOICES.includes(choice as PermissionConflictChoice)) {
    return { ok: false, reason: 'The choice is one side of the conflict or the stricter state' }
  }
  const evidence = body.userActionEvidence
  if (!isRecord(evidence) || Object.keys(evidence).length !== 1 || typeof evidence.type !== 'string') {
    return { ok: false, reason: 'The request must carry the evidence of the person who decided' }
  }
  if (typeof body.createdAt !== 'string' || !INSTANT.test(body.createdAt) || !Number.isFinite(Date.parse(body.createdAt))
    || new Date(body.createdAt).toISOString() !== body.createdAt) {
    return { ok: false, reason: 'The creation instant is an ISO-8601 instant in UTC with milliseconds' }
  }
  if (typeof body.signature !== 'string' || body.signature.length === 0 || body.signature.length > MAX_ENCODED) {
    return { ok: false, reason: 'The request must carry the signature of the confirmation' }
  }
  return {
    ok: true,
    value: {
      resolutionId, installationId, keyId, scopeKey: body.scopeKey, conflictId, revision: body.revision as number,
      branchChangeIds: branches.map(String), choice: choice as PermissionConflictChoice, evidenceType: evidence.type,
      createdAt: body.createdAt, signature: body.signature,
    },
  }
}

/**
 * The identity of one decision: what it was about.
 *
 * The signature itself is not part of it — ECDSA is randomized, so the same confirmation signed twice is not the same
 * bytes twice — and the evidence of a decision is the key that signed it together with the facts it covers.
 */
function digestOf(request: NodePermissionResolutionRequest): string {
  return createHash('sha256').update(JSON.stringify([
    request.installationId, request.keyId, request.scopeKey, request.conflictId, request.revision,
    request.branchChangeIds, request.choice, request.evidenceType, request.createdAt,
  ])).digest('hex')
}

/**
 * The trusted door of the decisions about permission conflicts.
 *
 * It owns no table of its own: the ledger of the decisions and the receipts are the hub's, written in the same
 * transaction as the state they describe. This door decides only whether a request may reach the hub at all.
 */
export class NodePermissionResolutionHub {
  constructor(private readonly host: NodePermissionResolutionHost) {}

  /**
   * Take one decision of one device.
   *
   * The order of the checks is the order of the facts: which device is talking comes first, then whether the request
   * is one of this protocol, then the kind of evidence, then the evidence itself — the key of that installation, in
   * force, over exactly these bytes — and only then the hub, which checks the conflict and writes the receipt.
   */
  submit(nodeId: string, body: unknown): NodePermissionResolutionOutcome {
    const nodeRefusal = this.nodeRefusal(nodeId)
    if (nodeRefusal !== undefined) return nodeRefusal
    const decoded = decodeRequest(body)
    if (!decoded.ok) return refused('invalid_request', decoded.reason)
    const request = decoded.value
    // The gesture on the trusted screen is the device's assertion under its registered key. This control plane cannot
    // see a screen and cannot see a system authentication, so it refuses a claim of one instead of writing down that
    // it verified something it did not.
    if (request.evidenceType !== 'ui_interaction_session') {
      return refused('evidence_not_verifiable',
        'Only the gesture on the trusted screen is evidence this control plane can read; a system authentication is not')
    }
    const evidence = this.host.verify(nodeId, {
      installationId: request.installationId,
      keyId: request.keyId,
      canonicalInput: canonicalPermissionResolutionInput({ nodeId, ...request }),
      signature: request.signature,
    })
    if (!evidence.ok) {
      const code = evidence.code
      const known: readonly NodePermissionResolutionCode[] = ['key_unknown', 'key_revoked', 'installation_retired',
        'signature_invalid', 'node_unknown', 'node_not_android', 'invalid_request', 'internal_error']
      return refused(known.includes(code as NodePermissionResolutionCode) ? code as NodePermissionResolutionCode : 'invalid_request',
        evidence.reason)
    }
    const outcome = this.host.resolve(nodeId, {
      resolutionId: request.resolutionId,
      conflictId: request.conflictId,
      scopeKey: request.scopeKey,
      revision: request.revision,
      branchChangeIds: request.branchChangeIds,
      choice: request.choice,
    }, digestOf(request))
    if (!outcome.ok) return refused(outcome.code, outcome.reason)
    return { ok: true, receipt: outcome.receipt, replayed: outcome.replayed }
  }

  /** The refusal of a node this door does not open for. */
  private nodeRefusal(nodeId: string): { ok: false; code: NodePermissionResolutionCode; reason: string } | undefined {
    if (!this.host.nodeExists(nodeId)) {
      return refused('node_unknown', 'This control plane has no node of that name')
    }
    if (!this.host.isAndroidNode(nodeId)) {
      return refused('node_not_android', 'Only an Android node may hand a decision about a permission here')
    }
    return undefined
  }
}
