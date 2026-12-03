/**
 * The control plane's permission sync hub.
 *
 * One user operates the whole system, and the user may change a permission on any device. The rule of the plan is that
 * the **latest explicit operation of the user is the authority**: the change takes effect on the device it was made on
 * first, and it is then distributed to every other device. This module is the hub that makes the second half of that
 * true — the place where the changes of the devices meet, are ordered by causality rather than by arrival, and are
 * handed to the other devices in one converged state.
 *
 * **The hub records; it does not enforce.** Nothing here is consulted by the role profiles, by the Mandates or by the
 * tool boundary: the effective state this module keeps is the *record* of what the user decided, not a capability
 * anybody may exercise. The Android Policy Gateway and the control plane's own guard keep saying what they always said,
 * and this round does not touch them. A policy that has no runtime semantics yet is therefore written down as a record
 * and never announced as an executable permission.
 *
 * **The identity of a device is a credential, never a claim.** A device proves which device it is with its own
 * connection credential — the secret the deployment already holds for that node — and the operator's console token, the
 * viewer's token and a Session token open nothing here. The record may *name* a device; the name is checked against the
 * credential, and a record that names another one is refused.
 *
 * **Every change is authenticated before it is written.** The device signs the whole parsed change — the record and the
 * identity in one — with a key derived from its own credential. The signature is checked and then dropped: it is never
 * written down, never handed back and never distributed. What is written is the change itself, and the ledger that says
 * which change ids were accepted.
 *
 * **The schema is closed.** A record carries exactly the fields the plan names and nothing else: there is no free-form
 * note, and a field that is not part of the schema is a refusal rather than something that is carried along.
 *
 * **The order is causal, never the order of arrival.** A change names the version it was based on and the number it
 * carries inside its own device. Two changes of the same permission object that were made from the same old version are
 * a fork: the hub does not pick one, it marks the object `conflict_pending_user` and keeps the **stricter** of the two
 * as the state that is in force until the user decides. A change that is not acceptable yet because the version it was
 * based on has not been reached is not a refusal: it is `pending_retry`.
 *
 * **A repeat is the same fact.** A change id that was accepted is answered with the very result it got the first time,
 * and a change id that comes back with other content or from another device is a conflict of the record, not an update.
 *
 * **One transaction writes the whole fact.** The change record, the convergence state of its object, the installation
 * cursor of its device and the idempotency ledger are written together, in the control plane's own database — the same
 * file the memory tables live in, so one snapshot of that file takes the permission state and everything it points at
 * together.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Store } from '../app/store.ts'
import { KV } from '../kv.ts'
import type { SessionRecord } from '../shared/protocol.ts'

/** The version of the record schema this control plane speaks. */
export const PERMISSION_SYNC_SCHEMA_VERSION = 1

/** The label the device authentication key is derived under; it keeps the two uses of a credential apart. */
export const PERMISSION_SYNC_KEY_LABEL = 'superagent/permission-sync/v1'

/** The longest id, key or name one record may carry. */
const MAX_ID = 128
/** The longest free identifier one record may carry. */
const MAX_NAME = 256
/** How many resources one grant may name. */
const MAX_RESOURCES = 64
/** How many changes one batch may carry. */
export const MAX_PERMISSION_CHANGES = 256
/** How many applied changes of one object are remembered, so an old base can still be read. */
const MAX_CHAIN = 32
/** How many entries of the log are kept for the distribution to be read from. */
const MAX_LOG = 1000
/** How many confirmed change ids one pull hands out. */
const MAX_CONFIRMED = 500

/** What a change does. */
export type PermissionOperation = 'grant' | 'expand' | 'narrow' | 'revoke' | 'change_scope' | 'change_expiry'

/** The kinds of evidence that a change was made by the user's own hand. */
export type PermissionEvidenceType = 'ui_interaction_session' | 'system_authentication'

/**
 * Where a change stands.
 *
 * The plan names four of these — `applied_local_pending_sync`, `synced`, `conflict_pending_user` and `sync_blocked` —
 * and they are used exactly as they are written there. The hub adds two of its own for the answers the plan asks for
 * but does not name: `pending_retry` is a change that may be sent again once the reason is gone, and `rejected` is a
 * record that is not acceptable and never will be.
 */
export type PermissionSyncStatus =
  | 'synced'
  | 'conflict_pending_user'
  | 'sync_blocked'
  | 'pending_retry'
  | 'rejected'

/**
 * The sync state a device may claim for a change of its own.
 *
 * It is the vocabulary of the plan, and it is what a device says about a change it has not synced yet. The hub's own
 * answer is the authority: the claim is read, checked against the closed list and otherwise left alone.
 */
export type PermissionClaimedStatus =
  | 'applied_local_pending_sync'
  | 'synced'
  | 'conflict_pending_user'
  | 'sync_blocked'

/** The stable code that says what happened to one change. */
export type PermissionOutcomeCode =
  | 'applied'
  | 'change_id_conflict'
  | 'signature_invalid'
  | 'device_identity_mismatch'
  | 'device_not_authenticated'
  | 'schema_incompatible'
  | 'invalid_record'
  | 'invalid_operation'
  | 'target_unknown'
  | 'target_not_owned'
  | 'target_revoked'
  | 'stale_installation_epoch'
  | 'stale_base_after_reconcile'
  | 'device_sequence_regression'
  | 'reconciliation_required'
  | 'causal_dependency_pending'
  | 'conflict_pending_user'
  | 'scope_conflict_open'
  | 'operator_confirmation_required'

/** The kind of permission object a change is about. */
export type PermissionScope =
  | { readonly kind: 'local'; readonly deviceId: string; readonly installationEpoch: string
      readonly localTaskId: string; readonly localSessionId: string }
  | { readonly kind: 'canonical'; readonly controlSessionId: string }
  | { readonly kind: 'global' }
  | { readonly kind: 'device'; readonly deviceId: string }

/** The evidence that the user made the change with their own hand; it is a kind, never a credential. */
export interface PermissionUserActionEvidence {
  readonly type: PermissionEvidenceType
}

/** The resolution of one conflict: it names the conflict and every branch of it. */
export interface PermissionConflictResolution {
  readonly conflictId: string
  readonly branchChangeIds: readonly string[]
}

/**
 * One change of a permission.
 *
 * The fields are the ones the plan names, and there are no others: a record with a field that is not listed here is
 * refused rather than read.
 */
export interface PermissionChangeRecord {
  /** The version of the schema this record is written in. */
  readonly schemaVersion: number
  /** The stable identity of the change; the same change always carries the same one. */
  readonly changeId: string
  /** The device the change was made on. */
  readonly originDeviceId: string
  /** The installation the device was in when the change was made. */
  readonly installationEpoch: string
  /** The number of the change inside its own device; it only moves forward. */
  readonly deviceSeq: number
  /** The converged version the change was made on. */
  readonly baseRevision: number
  /** The previous local change of this same permission, when the base does not yet include it. */
  readonly previousChangeId?: string
  /** What the change does. */
  readonly operation: PermissionOperation
  /** The permission object the change is about. */
  readonly scope: PermissionScope
  /** The capability the change is about. */
  readonly capability: string
  /** The app the capability is about, when it is about one app. */
  readonly app?: string
  /** The app group the capability is about, when it is about one group. */
  readonly appGroup?: string
  /** The resources the capability reaches. */
  readonly resourceScope: readonly string[]
  /** When the capability runs out, when it does. */
  readonly expiry?: string
  /** The evidence that the user made the change. */
  readonly userActionEvidence: PermissionUserActionEvidence
  /** When the change was made; an aid, never a reason to prefer one change over another. */
  readonly createdAt: string
  /** The sync state the device claims for the change; the hub's own answer is the authority. */
  readonly syncStatus?: PermissionClaimedStatus
  /** The conflict this change resolves, when it resolves one. */
  readonly resolves?: PermissionConflictResolution
}

/** One capability that is in force for a permission object. */
export interface PermissionGrant {
  readonly capability: string
  readonly app?: string
  readonly appGroup?: string
  readonly resourceScope: readonly string[]
  readonly expiry?: string
}

/** One applied change of an object, with the state it left behind. */
export interface PermissionChainEntry {
  readonly changeId: string
  readonly deviceId: string
  readonly installationEpoch: string
  readonly deviceSeq: number
  readonly baseRevision: number
  readonly revision: number
  /** The state of the object after this change was applied. */
  readonly effectiveAfter: readonly PermissionGrant[]
}

/** The convergence state of one permission object. */
export interface PermissionScopeState {
  /** The key of the object. */
  readonly scopeKey: string
  readonly scope: PermissionScope
  /** The converged version of the last change that was applied to it; `0` when there was none. */
  readonly revision: number
  /** What is in force for the object. */
  readonly effective: readonly PermissionGrant[]
  /** The applied changes of the object, oldest first. */
  readonly chain: readonly PermissionChainEntry[]
  /** The conflict that is open on the object, when one is. */
  readonly conflictId?: string
}

/** One side of a conflict. */
export interface PermissionConflictBranch {
  readonly changeId: string
  readonly deviceId: string
  readonly installationEpoch: string
  readonly deviceSeq: number
  readonly operation: PermissionOperation
  readonly capability: string
  readonly app?: string
  readonly appGroup?: string
  readonly resourceScope: readonly string[]
  readonly expiry?: string
  readonly createdAt: string
}

/** A fork on one permission object, waiting for the user. */
export interface PermissionConflict {
  readonly conflictId: string
  readonly scopeKey: string
  readonly status: 'conflict_pending_user'
  /** The converged version both sides were made on. */
  readonly baseRevision: number
  /** The converged version the conflict was recorded at. */
  readonly revision: number
  /** The two sides of the fork. */
  readonly branches: readonly PermissionConflictBranch[]
  /** What is in force while the user has not decided: the stricter of the two. */
  readonly effective: readonly PermissionGrant[]
  readonly createdAt: string
}

/** The state of one device in the sync domain: its epoch, its numbering and how far it has seen. */
export interface PermissionDeviceState {
  readonly deviceId: string
  /** The epoch the device is in now. */
  readonly installationEpoch: string
  /** Every epoch the device was ever seen in. */
  readonly epochs: readonly string[]
  /** The highest number the control plane has seen from the device. */
  readonly lastDeviceSeq: number
  /** The converged version the device has been told about. */
  readonly syncedRevision: number
  /** The revision provided by the first full pull of this installation. */
  readonly installationBaseRevision: number
  readonly sequenceRegressed?: true
}

/** The ledger of the accepted changes: what a change id was answered with, and by whom. */
export interface PermissionLedgerEntry {
  readonly changeId: string
  readonly deviceId: string
  readonly scopeKey: string
  readonly revision: number
  readonly outcome: PermissionChangeOutcome
}

/** The converged version of the whole permission domain. */
export interface PermissionConvergenceState {
  readonly revision: number
  /** The highest version the log no longer holds; a device that asks for less than this has a gap. */
  readonly logThrough: number
}

/** One entry of the log the distribution is read from. */
export interface PermissionLogEntry {
  readonly revision: number
  readonly kind: 'change' | 'conflict'
  readonly change?: PermissionChangeRecord
  readonly conflict?: PermissionConflict
}

/** What became of one change. */
export interface PermissionChangeOutcome {
  readonly changeId: string
  readonly status: PermissionSyncStatus
  readonly code: PermissionOutcomeCode
  /** Whether the device may send the very same change again. */
  readonly retryable: boolean
  /** The reason, in the hub's own words; it never repeats what the device sent. */
  readonly reason: string
  /** The converged version the change was applied at. */
  readonly revision?: number
  /** The conflict that is open on the object. */
  readonly conflictId?: string
}

/** The answer to one batch of changes. */
export interface PermissionBatchResult {
  readonly results: readonly PermissionChangeOutcome[]
}

/** One permission object, as a device reads it. */
export interface PermissionScopeView {
  readonly scopeKey: string
  readonly scope: PermissionScope
  readonly revision: number
  readonly effective: readonly PermissionGrant[]
  readonly conflictId?: string
}

/** The answer to a pull: the whole state, the changes since the cursor, and every open conflict. */
export interface PermissionPullResponse {
  /** The installation and last sequence the hub recognized for the authenticated device. */
  readonly installationEpoch: string
  readonly lastDeviceSeq: number
  /** The converged version this answer carries; the device resumes from it. */
  readonly revision: number
  /** The version the device asked after. */
  readonly after: number
  /** Every permission object and what is in force for it. */
  readonly scopes: readonly PermissionScopeView[]
  /** The changes that were accepted after the cursor. */
  readonly changes: readonly { readonly revision: number; readonly change: PermissionChangeRecord }[]
  /** Every open conflict, whatever the cursor is: a conflict is never missed by an old cursor. */
  readonly conflicts: readonly PermissionConflict[]
  /** The change ids the control plane has confirmed. */
  readonly confirmedChangeIds: readonly string[]
  /** Whether the log dropped entries the device has not seen. */
  readonly gap?: boolean
}

/** One change as a device sends it: the record and the signature of it. */
export interface PermissionSubmission {
  /** The record, as it was sent; it is read against the closed schema. */
  readonly record: unknown
  /** The signature of the parsed record. */
  readonly signature: unknown
}

/** One submission after it was read: either a record to apply, or the reason it was refused. */
type DecodedSubmission =
  | { readonly ok: true; readonly record: PermissionChangeRecord; readonly signature: unknown }
  | { readonly ok: false; readonly outcome: PermissionChangeOutcome }

/** The facts the hub reads from the control plane it belongs to. */
export interface PermissionSyncHost {
  /** The clock of the hub's own facts. */
  now(): string
  /** The key a device signs its changes with, when this control plane holds that device. */
  deviceAuthKey(deviceId: string): Buffer | undefined
  /** The Session record of the control plane, when it holds one. */
  session(sessionId: string): SessionRecord | undefined
  /** The node and the backend one Assignment runs on. */
  assignmentTarget(assignmentId: string): { nodeId: string; backendId: string } | undefined
  /** Whether this control plane holds that device at all. */
  nodeExists(nodeId: string): boolean
}

/** The answer of a decoder: the value, or the reason the value was refused. */
export type PermissionDecoded<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: 'invalid_record' | 'schema_incompatible'; readonly error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A bounded text: anything longer, or of another kind, is not a value of this field. */
function boundedText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > limit) return undefined
  return value
}

/** A whole number that is not negative. */
function wholeNumber(value: unknown): number | undefined {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return undefined
  return value as number
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_ID && /^[\w.:@-]+$/.test(value) ? value : undefined
}

function moment(value: unknown): string | undefined {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value)) ? value : undefined
}

/** Whether the object carries exactly these fields and no other. */
function sameFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Object.keys(value)
  if (keys.length !== fields.length) return false
  return fields.every(field => keys.includes(field))
}

const OPERATIONS: readonly PermissionOperation[] =
  ['grant', 'expand', 'narrow', 'revoke', 'change_scope', 'change_expiry']
const EVIDENCES: readonly PermissionEvidenceType[] = ['ui_interaction_session', 'system_authentication']
const SYNC_STATUSES: readonly PermissionClaimedStatus[] =
  ['applied_local_pending_sync', 'synced', 'conflict_pending_user', 'sync_blocked']

/**
 * Read the permission object a change is about.
 *
 * The shape of the object says what the change is about, and each kind carries exactly the names it needs: a local
 * object belongs to one device, one installation, one local task and one local session; a canonical object belongs to one
 * Session of the control plane; a global object belongs to the user as a whole; a device object belongs to one device.
 */
function decodeScope(value: unknown): PermissionDecoded<PermissionScope> {
  if (!isRecord(value)) return { ok: false, code: 'invalid_record', error: 'The scope must be an object' }
  const kind = value.kind
  if (kind === 'local') {
    if (!sameFields(value, ['kind', 'deviceId', 'installationEpoch', 'localTaskId', 'localSessionId'])) {
      return { ok: false, code: 'invalid_record',
        error: 'A local scope carries its device, its epoch, its task and its session, and nothing else' }
    }
    const deviceId = identifier(value.deviceId)
    const installationEpoch = identifier(value.installationEpoch)
    const localTaskId = identifier(value.localTaskId)
    const localSessionId = identifier(value.localSessionId)
    if (deviceId === undefined || installationEpoch === undefined || localTaskId === undefined
      || localSessionId === undefined) {
      return { ok: false, code: 'invalid_record', error: 'A local scope must name its device, its epoch, its task and its session' }
    }
    return { ok: true, value: { kind, deviceId, installationEpoch, localTaskId, localSessionId } }
  }
  if (kind === 'canonical') {
    if (!sameFields(value, ['kind', 'controlSessionId'])) {
      return { ok: false, code: 'invalid_record', error: 'A canonical scope carries its Session and nothing else' }
    }
    const controlSessionId = identifier(value.controlSessionId)
    if (controlSessionId === undefined) {
      return { ok: false, code: 'invalid_record', error: 'A canonical scope must name its Session' }
    }
    return { ok: true, value: { kind, controlSessionId } }
  }
  if (kind === 'global') {
    if (!sameFields(value, ['kind'])) {
      return { ok: false, code: 'invalid_record', error: 'A global scope carries nothing but its kind' }
    }
    return { ok: true, value: { kind } }
  }
  if (kind === 'device') {
    if (!sameFields(value, ['kind', 'deviceId'])) {
      return { ok: false, code: 'invalid_record', error: 'A device scope carries its device and nothing else' }
    }
    const deviceId = identifier(value.deviceId)
    if (deviceId === undefined) {
      return { ok: false, code: 'invalid_record', error: 'A device scope must name its device' }
    }
    return { ok: true, value: { kind, deviceId } }
  }
  return { ok: false, code: 'invalid_record', error: 'The scope names a kind of object this protocol does not know' }
}

/**
 * Read one change of a permission.
 *
 * The schema is closed: a record that carries a field this schema does not name is refused, and so is a record that is
 * missing one it does. Nothing the caller added travels past this function.
 */
export function decodePermissionChange(value: unknown): PermissionDecoded<PermissionChangeRecord> {
  if (!isRecord(value)) return { ok: false, code: 'invalid_record', error: 'A change must be a JSON object' }
  const schemaVersion = wholeNumber(value.schemaVersion)
  if (schemaVersion === undefined) {
    return { ok: false, code: 'invalid_record', error: 'A change must name the version of its schema' }
  }
  if (schemaVersion !== PERMISSION_SYNC_SCHEMA_VERSION) {
    return { ok: false, code: 'schema_incompatible', error: 'The device and control plane must use a compatible schema' }
  }
  const allowed = ['schemaVersion', 'changeId', 'originDeviceId', 'installationEpoch', 'deviceSeq', 'baseRevision',
    'operation', 'scope', 'capability', 'app', 'appGroup', 'resourceScope', 'expiry', 'userActionEvidence', 'createdAt',
    'syncStatus', 'resolves', 'previousChangeId']
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      // The answer says what was expected and never repeats what the caller sent.
      return { ok: false, code: 'invalid_record', error: 'A change carries a field this schema does not know' }
    }
  }
  const changeId = identifier(value.changeId)
  const originDeviceId = identifier(value.originDeviceId)
  const installationEpoch = identifier(value.installationEpoch)
  const capability = boundedText(value.capability, MAX_NAME)
  const createdAt = moment(value.createdAt)
  if (changeId === undefined || originDeviceId === undefined || installationEpoch === undefined
    || capability === undefined || createdAt === undefined) {
    return { ok: false, code: 'invalid_record',
      error: 'A change must name its identity, its device, its epoch, its capability and its moment' }
  }
  const deviceSeq = wholeNumber(value.deviceSeq)
  const baseRevision = wholeNumber(value.baseRevision)
  const previousChangeId = identifier(value.previousChangeId)
  if (value.previousChangeId !== undefined && (previousChangeId === undefined || previousChangeId === changeId)) {
    return { ok: false, code: 'invalid_record', error: 'A previous change must have a distinct, valid id' }
  }
  if (deviceSeq === undefined || deviceSeq < 1) {
    return { ok: false, code: 'invalid_record', error: 'A change must carry a number of its own above zero' }
  }
  if (baseRevision === undefined) {
    return { ok: false, code: 'invalid_record', error: 'A change must name the version it was made on' }
  }
  const operation = value.operation
  if (typeof operation !== 'string' || !OPERATIONS.includes(operation as PermissionOperation)) {
    return { ok: false, code: 'invalid_record', error: 'The operation of a change is one this protocol knows' }
  }
  const scope = decodeScope(value.scope)
  if (!scope.ok) return scope
  const resourceScope = value.resourceScope
  if (!Array.isArray(resourceScope) || resourceScope.length > MAX_RESOURCES) {
    return { ok: false, code: 'invalid_record', error: 'A change must name the resources it reaches' }
  }
  const resources: string[] = []
  for (const entry of resourceScope) {
    const resource = boundedText(entry, MAX_NAME)
    if (resource === undefined) {
      return { ok: false, code: 'invalid_record', error: 'A resource of a change must be a name of its own' }
    }
    resources.push(resource)
  }
  const app = value.app === undefined ? undefined : boundedText(value.app, MAX_NAME)
  if (value.app !== undefined && app === undefined) {
    return { ok: false, code: 'invalid_record', error: 'The app of a change must be a name of its own' }
  }
  const appGroup = value.appGroup === undefined ? undefined : boundedText(value.appGroup, MAX_NAME)
  if (value.appGroup !== undefined && appGroup === undefined) {
    return { ok: false, code: 'invalid_record', error: 'The app group of a change must be a name of its own' }
  }
  const expiry = moment(value.expiry)
  if (value.expiry !== undefined && expiry === undefined) {
    return { ok: false, code: 'invalid_record', error: 'The expiry of a change must be a moment of its own' }
  }
  const evidence = value.userActionEvidence
  if (!isRecord(evidence) || !sameFields(evidence, ['type'])) {
    return { ok: false, code: 'invalid_record', error: 'A change must carry the evidence of the user who made it' }
  }
  if (typeof evidence.type !== 'string' || !EVIDENCES.includes(evidence.type as PermissionEvidenceType)) {
    return { ok: false, code: 'invalid_record', error: 'The evidence of a change is one this protocol knows' }
  }
  let syncStatus: PermissionClaimedStatus | undefined
  if (value.syncStatus !== undefined) {
    if (typeof value.syncStatus !== 'string'
      || !SYNC_STATUSES.includes(value.syncStatus as PermissionClaimedStatus)) {
      return { ok: false, code: 'invalid_record', error: 'The sync state a change claims is one this protocol knows' }
    }
    syncStatus = value.syncStatus as PermissionClaimedStatus
  }
  let resolves: PermissionConflictResolution | undefined
  if (value.resolves !== undefined) {
    const resolution = value.resolves
    if (!isRecord(resolution) || !sameFields(resolution, ['conflictId', 'branchChangeIds'])) {
      return { ok: false, code: 'invalid_record',
        error: 'The resolution of a conflict names the conflict and every branch of it' }
    }
    const conflictId = identifier(resolution.conflictId)
    const branches = resolution.branchChangeIds
    if (conflictId === undefined || !Array.isArray(branches) || branches.length === 0
      || branches.length > MAX_CHAIN + 1) {
      return { ok: false, code: 'invalid_record',
        error: 'The resolution of a conflict names the conflict and every branch of it' }
    }
    const branchChangeIds: string[] = []
    for (const entry of branches) {
      const branch = identifier(entry)
      if (branch === undefined) {
        return { ok: false, code: 'invalid_record', error: 'A branch of a conflict is named by its change' }
      }
      branchChangeIds.push(branch)
    }
    resolves = { conflictId, branchChangeIds }
  }
  return {
    ok: true,
    value: {
      schemaVersion,
      changeId,
      originDeviceId,
      installationEpoch,
      deviceSeq,
      baseRevision,
      ...(previousChangeId === undefined ? {} : { previousChangeId }),
      operation: operation as PermissionOperation,
      scope: scope.value,
      capability,
      ...(app === undefined ? {} : { app }),
      ...(appGroup === undefined ? {} : { appGroup }),
      resourceScope: resources,
      ...(expiry === undefined ? {} : { expiry }),
      userActionEvidence: { type: evidence.type as PermissionEvidenceType },
      createdAt,
      ...(syncStatus === undefined ? {} : { syncStatus }),
      ...(resolves === undefined ? {} : { resolves }),
    },
  }
}

/**
 * The bytes a device signs.
 *
 * The form is fixed: the fields of the record in one order, each of them written as JSON and joined by a newline. The
 * identity of the device is part of it, so a signature of one device may not be carried by another.
 */
export function canonicalPermissionChange(record: PermissionChangeRecord): string {
  const scope = record.scope
  return [
    record.schemaVersion,
    record.changeId,
    record.originDeviceId,
    record.installationEpoch,
    record.deviceSeq,
    record.baseRevision,
    record.previousChangeId ?? null,
    record.operation,
    scope.kind,
    scope.kind === 'local' ? scope.deviceId : scope.kind === 'device' ? scope.deviceId : null,
    scope.kind === 'local' ? scope.installationEpoch : null,
    scope.kind === 'local' ? scope.localTaskId : null,
    scope.kind === 'local' ? scope.localSessionId : null,
    scope.kind === 'canonical' ? scope.controlSessionId : null,
    record.capability,
    record.app ?? null,
    record.appGroup ?? null,
    record.resourceScope,
    record.expiry ?? null,
    record.userActionEvidence.type,
    record.createdAt,
    record.syncStatus ?? null,
    record.resolves?.conflictId ?? null,
    record.resolves?.branchChangeIds ?? null,
  ].map(value => JSON.stringify(value ?? null)).join('\n')
}

/**
 * The key a device signs its changes with.
 *
 * It is derived from the device's own connection credential under a label of its own, so the secret that opens the
 * channel and the key that signs a change are two things and not one. The key never leaves the process and is never
 * written down.
 */
export function deriveDeviceAuthKey(credential: string): Buffer {
  return createHmac('sha256', credential).update(PERMISSION_SYNC_KEY_LABEL).digest()
}

/** The signature of one parsed change, under the key of its device. */
export function signPermissionChange(key: Buffer, record: PermissionChangeRecord): string {
  return createHmac('sha256', key).update(canonicalPermissionChange(record)).digest('base64')
}

/**
 * Whether a signature is the signature of this change under this key.
 *
 * The comparison is constant time whenever the two are of the same length, and a signature of another length is refused
 * without a comparison at all.
 */
export function verifyPermissionChange(key: Buffer, record: PermissionChangeRecord, signature: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) return false
  const expected = Buffer.from(signPermissionChange(key, record), 'base64')
  const given = Buffer.from(signature, 'base64')
  if (expected.length === 0 || expected.length !== given.length) return false
  return timingSafeEqual(expected, given)
}

/** The key of the permission object a change is about. */
export function permissionScopeKey(scope: PermissionScope): string {
  if (scope.kind === 'local') {
    return `local:${[scope.deviceId, scope.installationEpoch, scope.localTaskId, scope.localSessionId].map(encodeURIComponent).join(':')}`
  }
  if (scope.kind === 'canonical') return `canonical:${scope.controlSessionId}`
  if (scope.kind === 'device') return `device:${scope.deviceId}`
  return 'global'
}

/** The key of the capability a grant is about. */
function grantKey(grant: Pick<PermissionGrant, 'capability' | 'app' | 'appGroup'>): string {
  return JSON.stringify([grant.capability, grant.app ?? null, grant.appGroup ?? null])
}

function permissionObjectKey(record: PermissionChangeRecord): string {
  return JSON.stringify([permissionScopeKey(record.scope), grantKey(record)])
}

/** The resources both sides name. */
function intersect(left: readonly string[], right: readonly string[]): string[] {
  const other = new Set(right)
  return left.filter(entry => other.has(entry))
}

/** The resources either side names. */
function union(left: readonly string[], right: readonly string[]): string[] {
  return [...new Set([...left, ...right])]
}

/** The earlier of two moments; a moment that is not there is not the earlier one. */
function earlier(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return Date.parse(left) <= Date.parse(right) ? left : right
}

/** The later of two moments; a moment that is not there is not the later one. */
function later(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined || right === undefined) return undefined
  return Date.parse(left) >= Date.parse(right) ? left : right
}

/** The grant a change describes. */
function grantOf(record: PermissionChangeRecord): PermissionGrant {
  return {
    capability: record.capability,
    ...(record.app === undefined ? {} : { app: record.app }),
    ...(record.appGroup === undefined ? {} : { appGroup: record.appGroup }),
    resourceScope: [...record.resourceScope],
    ...(record.expiry === undefined ? {} : { expiry: record.expiry }),
  }
}

/**
 * Apply one change to a state.
 *
 * The operations mean what the plan says they mean: a grant sets the reach of a capability, an expand widens it, a
 * narrow cuts it down to what both sides name, a revoke takes it away, and the two changes of scope and of expiry set
 * the one thing they are about. Narrowing or retiming a capability that is not there is refused: there is nothing to
 * narrow.
 */
function applyOperation(state: readonly PermissionGrant[], record: PermissionChangeRecord):
{ ok: true; state: PermissionGrant[] } | { ok: false; error: string } {
  const key = grantKey(record)
  const current = state.find(grant => grantKey(grant) === key)
  const rest = state.filter(grant => grantKey(grant) !== key)
  switch (record.operation) {
    case 'grant':
      return { ok: true, state: [...rest, grantOf(record)] }
    case 'expand': {
      const scope = current === undefined ? [...record.resourceScope] : union(current.resourceScope, record.resourceScope)
      const expiry = current === undefined ? record.expiry : later(current.expiry, record.expiry)
      const grant = current ?? grantOf(record)
      return { ok: true, state: [...rest, { capability: grant.capability,
        ...(grant.app === undefined ? {} : { app: grant.app }), ...(grant.appGroup === undefined ? {} : { appGroup: grant.appGroup }),
        resourceScope: scope, ...(expiry === undefined ? {} : { expiry }) }] }
    }
    case 'narrow': {
      if (current === undefined) return { ok: false, error: 'There is no grant of that capability to narrow' }
      const scope = intersect(current.resourceScope, record.resourceScope)
      if (scope.length === 0) return { ok: true, state: rest }
      const expiry = earlier(current.expiry, record.expiry)
      return { ok: true, state: [...rest, { ...current, resourceScope: scope, ...(expiry === undefined ? {} : { expiry }) }] }
    }
    case 'revoke':
      return { ok: true, state: rest }
    case 'change_scope': {
      if (current === undefined) return { ok: false, error: 'There is no grant of that capability to change' }
      return { ok: true, state: [...rest, { ...current, resourceScope: [...record.resourceScope] }] }
    }
    case 'change_expiry': {
      if (current === undefined) return { ok: false, error: 'There is no grant of that capability to change' }
      return { ok: true, state: [...rest, { ...grantOf(record), resourceScope: current.resourceScope }] }
    }
  }
}

/**
 * The state that is in force while a fork waits for the user.
 *
 * It is the **stricter** of the two sides: a capability that only one side holds is not held at all, a reach that only
 * one side names is not named, and the moment that runs out first is the one that counts. A permission nobody can prove
 * is not kept — that is the whole point of the stricter side.
 */
function mergeStates(left: readonly PermissionGrant[], right: readonly PermissionGrant[]): PermissionGrant[] {
  const merged: PermissionGrant[] = []
  const keys = new Set([...left.map(grantKey), ...right.map(grantKey)])
  for (const key of keys) {
    const one = left.find(grant => grantKey(grant) === key)
    const other = right.find(grant => grantKey(grant) === key)
    if (one === undefined || other === undefined) continue
    const scope = intersect(one.resourceScope, other.resourceScope)
    if (scope.length === 0) continue
    const expiry = earlier(one.expiry, other.expiry)
    merged.push({ ...one, resourceScope: scope, ...(expiry === undefined ? {} : { expiry }) })
  }
  return merged
}

/**
 * Apply a change to a state whose base is not known any more.
 *
 * The state the change was made on is gone — too many changes happened since — so the state that is in force now is the
 * only one there is, and the change is applied to it in the stricter direction: a reach that is not held now is not
 * granted, and a reach that is held now is cut down to what both sides name.
 */
function applyWithoutBase(head: readonly PermissionGrant[], record: PermissionChangeRecord): PermissionGrant[] {
  const key = grantKey(record)
  const current = head.find(grant => grantKey(grant) === key)
  const rest = head.filter(grant => grantKey(grant) !== key)
  if (record.operation === 'revoke') return rest
  if (current === undefined) return rest
  if (record.operation === 'change_scope') {
    return [...rest, { ...current, resourceScope: [...record.resourceScope] }]
  }
  if (record.operation === 'change_expiry') {
    return [...rest, { ...current, ...(record.expiry === undefined ? {} : { expiry: record.expiry }) }] }
  const scope = intersect(current.resourceScope, record.resourceScope)
  if (scope.length === 0) return rest
  const expiry = earlier(current.expiry, record.expiry)
  return [...rest, { ...current, resourceScope: scope, ...(expiry === undefined ? {} : { expiry }) }]
}

/**
 * The permission sync hub of one control plane.
 *
 * It owns the convergence state of the permission domain, the ledger of the changes that were accepted and the cursor of
 * every device. It holds no state of its own beyond that: everything it knows is in the control plane's own database,
 * so a restart of the control plane finds the very same convergence state.
 */
export class PermissionSyncHub {
  constructor(private readonly store: Store, private readonly host: PermissionSyncHost) {}

  /** The converged version of the whole permission domain. */
  revision(): number {
    return this.store.get(KV.control.permission.convergence)?.revision ?? 0
  }

  /** The highest version the log no longer holds. */
  private logThrough(): number {
    return this.store.get(KV.control.permission.convergence)?.logThrough ?? 0
  }

  /**
   * Take one batch of changes from one device.
   *
   * The batch is answered item by item: an item that is accepted does not hold the others back, and an item that is
   * refused does not undo what was accepted before it. The items are handled in the order of their own numbers, so the
   * order the device wrote them in never decides anything.
   */
  submit(deviceId: string, submissions: readonly PermissionSubmission[]): PermissionBatchResult {
    const decoded = submissions.map((submission): DecodedSubmission => {
      const record = decodePermissionChange(submission.record)
      if (!record.ok) {
        return { ok: false, outcome: this.failure(submission.record, record.code, record.error) }
      }
      return { ok: true, record: record.value, signature: submission.signature }
    })
    const ordered = decoded
      .map((entry, index) => ({ entry, index }))
      .sort((left, right) => {
        const one = left.entry.ok ? left.entry.record.deviceSeq : 0
        const two = right.entry.ok ? right.entry.record.deviceSeq : 0
        return one === two ? left.index - right.index : one - two
      })
    const results: PermissionChangeOutcome[] = []
    for (const { entry, index } of ordered) {
      results[index] = entry.ok ? this.apply(deviceId, entry.record, entry.signature) : entry.outcome
    }
    return { results }
  }

  /**
   * The state a device pulls.
   *
   * The pull is the reconciliation: it hands out the whole state, the changes since the cursor of the device and every
   * open conflict. A conflict is always in the answer, whatever the cursor is, so an old cursor can never step over one.
   */
  pull(deviceId: string, after: number, epoch: string, known: readonly string[] = []): PermissionPullResponse {
    if (identifier(epoch) === undefined) {
      throw new PermissionSyncError(400, 'invalid_record', 'The request must name a valid installation epoch')
    }
    const device = this.store.get(KV.control.permission.device(deviceId))
    if (device !== undefined && epoch !== device.installationEpoch && device.epochs.includes(epoch)) {
      throw new PermissionSyncError(409, 'stale_installation_epoch',
        'The installation epoch of this device was used before; it must come back with a new one')
    }
    const newInstallation = device?.installationEpoch !== epoch
    if (newInstallation && after !== 0) {
      throw new PermissionSyncError(409, 'reconciliation_required', 'A new installation must start with a full pull')
    }
    if (!newInstallation && device.sequenceRegressed) {
      throw new PermissionSyncError(409, 'device_sequence_regression', 'Use a new installation epoch before reconciling')
    }
    const answer = this.answer(after, known, epoch, newInstallation ? 0 : device.lastDeviceSeq)
    const revision = answer.revision
    if (newInstallation) {
      this.writeDevice({ deviceId, installationEpoch: epoch, epochs: [...(device?.epochs ?? []), epoch],
        lastDeviceSeq: 0, syncedRevision: revision, installationBaseRevision: revision })
    } else {
      this.writeDevice({ ...device, syncedRevision: revision })
    }
    return answer
  }

  /** The answer to a pull, without touching the state of the device that asked. */
  private answer(after: number, known: readonly string[], installationEpoch: string, lastDeviceSeq: number): PermissionPullResponse {
    const revision = this.revision()
    const byScope = new Map<string, PermissionScopeView>()
    for (const key of this.store.keys(KV.control.permission.scope)) {
      const state = this.store.get(key)
      if (state === undefined) continue
      const existing = byScope.get(state.scopeKey)
      const conflictId = state.conflictId ?? existing?.conflictId
      byScope.set(state.scopeKey, { scopeKey: state.scopeKey, scope: state.scope,
        revision: Math.max(existing?.revision ?? 0, state.revision),
        effective: [...(existing?.effective ?? []), ...state.effective],
        ...(conflictId === undefined ? {} : { conflictId }) })
    }
    const scopes = [...byScope.values()].sort((left, right) => left.scopeKey < right.scopeKey ? -1 : left.scopeKey > right.scopeKey ? 1 : 0)
    const changes: { revision: number; change: PermissionChangeRecord }[] = []
    for (const key of this.store.keys(KV.control.permission.log)) {
      const entry = this.store.get(key)
      if (entry === undefined) continue
      if (entry.revision <= after || entry.kind !== 'change' || entry.change === undefined) continue
      changes.push({ revision: entry.revision, change: entry.change })
    }
    changes.sort((left, right) => left.revision - right.revision)
    const conflicts: PermissionConflict[] = []
    for (const key of this.store.keys(KV.control.permission.conflict)) {
      const conflict = this.store.get(key)
      if (conflict !== undefined) conflicts.push(conflict)
    }
    conflicts.sort((left, right) => left.revision - right.revision)
    const confirmed = this.store.keys(KV.control.permission.ledger)
      .map(key => this.store.get(key))
      .filter((entry): entry is PermissionLedgerEntry => entry !== undefined)
      .sort((left, right) => left.revision - right.revision)
      .slice(-MAX_CONFIRMED)
      .map(entry => entry.changeId)
    // A device that asks for a version the log no longer holds is told that there is a gap: the entries it missed are
    // gone, and it has to take the whole state instead of the slice it asked for.
    const gap = after < this.logThrough() || after > revision
    const requested = known.filter(id => identifier(id) !== undefined
      && this.store.get(KV.control.permission.ledger(id)) !== undefined)
    return { installationEpoch, lastDeviceSeq, revision, after, scopes, changes, conflicts,
      confirmedChangeIds: [...new Set([...confirmed, ...requested])],
      ...(gap ? { gap: true } : {}) }
  }

  /**
   * Keep the log bounded.
   *
   * The oldest entries are dropped once the log is full, and the version they reached is written down: a device that
   * asks for less than that is told that it has a gap rather than being handed a slice that silently skips a change.
   */
  private pruneLog(): void {
    const keys = this.store.keys(KV.control.permission.log)
    if (keys.length <= MAX_LOG) return
    const entries = keys
      .map(key => ({ key, revision: this.store.get(key)?.revision ?? 0 }))
      .sort((left, right) => left.revision - right.revision)
    const dropped = entries.slice(0, entries.length - MAX_LOG)
    const through = dropped.at(-1)?.revision ?? 0
    for (const entry of dropped) this.store.delete(entry.key)
    this.store.set(KV.control.permission.convergence, { revision: this.revision(), logThrough: Math.max(this.logThrough(), through) })
  }

  /**
   * Take one change of one device.
   *
   * The order of the checks is the order of the facts: who is talking and whether the record is really that device's
   * come first, then whether the record is authentic, then what was already made of this change id, and only then the
   * state of the device, the object and the causality.
   */
  private apply(deviceId: string, record: PermissionChangeRecord, signature: unknown): PermissionChangeOutcome {
    // The name in the record is checked against the credential, never taken from it.
    if (record.originDeviceId !== deviceId) {
      return blocked(record.changeId, 'device_identity_mismatch',
        'The change names another device than the one that sent it')
    }
    // The signature covers the whole parsed change and the identity of its device.
    const key = this.host.deviceAuthKey(deviceId)
    if (key === undefined) {
      return blocked(record.changeId, 'device_not_authenticated',
        'This control plane holds no credential of that device')
    }
    if (typeof signature !== 'string' || !verifyPermissionChange(key, record, signature)) {
      return blocked(record.changeId, 'signature_invalid',
        'The change is not signed by the device that sent it')
    }
    // A change that was accepted before is the very same fact: it is answered with the result it got then.
    const ledger = this.store.get(KV.control.permission.ledger(record.changeId))
    if (ledger !== undefined) {
      if (ledger.deviceId !== deviceId) {
        return blocked(record.changeId, 'change_id_conflict',
          'That change was made by another device')
      }
      const stored = this.store.get(KV.control.permission.change(record.changeId))
      if (stored === undefined || canonicalPermissionChange(stored) !== canonicalPermissionChange(record)) {
        return blocked(record.changeId, 'change_id_conflict',
          'That change was already made with other content')
      }
      return ledger.outcome
    }
    const waiting = this.store.get(KV.control.permission.pending(record.changeId))
    if (waiting !== undefined && canonicalPermissionChange(waiting) !== canonicalPermissionChange(record)) {
      return blocked(record.changeId, 'change_id_conflict', 'That change is waiting with other content')
    }
    const prepared = this.prepareDevice(deviceId, record, waiting !== undefined)
    if (!prepared.ok) return prepared.outcome
    // The object the change is about: the control plane checks it against its own records.
    const refusal = this.verifyTarget(deviceId, record)
    if (refusal !== undefined) return refusal
    if (record.resolves !== undefined) {
      return rejected(record.changeId, 'operator_confirmation_required',
        'A device signature identifies the device. Conflict resolution requires the operator confirmation flow')
    }
    const objectKey = permissionObjectKey(record)
    const scope = this.store.get(KV.control.permission.scope(objectKey)) ?? emptyScope(record.scope)
    const conflict = this.store.get(KV.control.permission.conflict(objectKey))
    if (conflict !== undefined) {
      this.rememberPending(prepared.device, record)
      return { changeId: record.changeId, status: 'conflict_pending_user', code: 'scope_conflict_open', retryable: false,
        reason: 'The permission object waits for the user to decide a conflict', conflictId: conflict.conflictId }
    }
    // The causality: whether this change may be applied to the object at all.
    const causality = this.causality(scope, record, prepared.device)
    if (causality === 'pending') {
      this.rememberPending(prepared.device, record)
      return pending(record.changeId, 'causal_dependency_pending',
        'The version this change was made on has not been reached yet', true)
    }
    if (causality === 'conflict') {
      return this.commitConflict(record, prepared.device, objectKey, scope)
    }
    return this.commit(record, prepared.device, objectKey, scope)
  }

  /**
   * The state of the device, and the refusal that keeps it from changing anything yet.
   *
   * A device that comes back in an epoch this control plane has never seen — a reinstall, a new phone — must reconcile
   * with the whole state before it may change anything: the plan asks for exactly that, and it is what keeps an old
   * backup from writing over what another device did since. An epoch that was used before and is not the current one is
   * refused outright: that is an old backup, and it may not roll the state back.
   */
  private prepareDevice(deviceId: string, record: PermissionChangeRecord, knownPending: boolean):
  { ok: true; device: PermissionDeviceState } | { ok: false; outcome: PermissionChangeOutcome } {
    const existing = this.store.get(KV.control.permission.device(deviceId))
    if (existing === undefined) {
      return { ok: false, outcome: pending(record.changeId, 'reconciliation_required',
        'The device must reconcile with the whole state of the control plane before it may change a permission', true) }
    }
    if (record.installationEpoch !== existing.installationEpoch) {
      if (existing.epochs.includes(record.installationEpoch)) {
        return { ok: false, outcome: blocked(record.changeId, 'stale_installation_epoch',
          'The installation epoch of that device was used before; it must come back with a new one') }
      }
      return { ok: false, outcome: pending(record.changeId, 'reconciliation_required',
        'The device came back in a new installation; it must reconcile with the whole state before it may change a permission', true) }
    }
    if (record.baseRevision < existing.installationBaseRevision) {
      return { ok: false, outcome: rejected(record.changeId, 'stale_base_after_reconcile',
        'The change predates this installation’s first full reconciliation') }
    }
    // The numbering of the device: it only moves forward. A number that was used for another change is a number that
    // went back, and a device whose numbering went back must come back with a new epoch.
    if (existing.sequenceRegressed || (!knownPending && record.deviceSeq <= existing.lastDeviceSeq)) {
      if (!existing.sequenceRegressed) this.writeDevice({ ...existing, sequenceRegressed: true })
      return { ok: false, outcome: blocked(record.changeId, 'device_sequence_regression',
        'The numbering of that device went back; it must come back with a new installation epoch') }
    }
    return { ok: true, device: existing }
  }

  private rememberPending(device: PermissionDeviceState, record: PermissionChangeRecord): void {
    this.store.atomic(() => {
      this.store.set(KV.control.permission.pending(record.changeId), record)
      this.advanceDevice(device, record)
    })
  }

  private advanceDevice(device: PermissionDeviceState, record: PermissionChangeRecord, revision = device.syncedRevision): void {
    this.writeDevice({ ...device, lastDeviceSeq: Math.max(device.lastDeviceSeq, record.deviceSeq),
      syncedRevision: Math.max(device.syncedRevision, revision) })
  }

  /**
   * The object the change is about, checked against the records of the control plane.
   *
   * A local object belongs to the device that holds it; a canonical object belongs to a Session the control plane knows
   * and that runs on the device that sent the change; a device object belongs to a device this control plane holds. A
   * Session that was revoked has no authority left, so it may not be given more — it may only be given less.
   */
  private verifyTarget(deviceId: string, record: PermissionChangeRecord): PermissionChangeOutcome | undefined {
    const scope = record.scope
    if (scope.kind === 'local') {
      if (scope.deviceId !== deviceId) {
        return rejected(record.changeId, 'target_not_owned', 'A local permission belongs to the device that holds it')
      }
      if (scope.installationEpoch !== record.installationEpoch) {
        return rejected(record.changeId, 'target_not_owned',
          'The local namespace of another installation is not the one of that device')
      }
      return undefined
    }
    if (scope.kind === 'canonical') {
      const session = this.host.session(scope.controlSessionId)
      if (session === undefined) {
        return rejected(record.changeId, 'target_unknown', 'There is no Session of that id')
      }
      if (session.nodeId !== deviceId) {
        return rejected(record.changeId, 'target_not_owned', 'That Session runs on another node')
      }
      if (session.assignmentId !== undefined) {
        const target = this.host.assignmentTarget(session.assignmentId)
        if (target === undefined || target.nodeId !== deviceId) {
          return rejected(record.changeId, 'target_not_owned', 'The Assignment of that Session runs on another node')
        }
      }
      if (session.revokedAt !== undefined && record.operation !== 'revoke' && record.operation !== 'narrow') {
        return rejected(record.changeId, 'target_revoked', 'That Session was revoked')
      }
      return undefined
    }
    if (scope.kind === 'device' && !this.host.nodeExists(scope.deviceId)) {
      return rejected(record.changeId, 'target_unknown', 'There is no device of that id')
    }
    return undefined
  }

  /**
   * Whether a change may be applied to the object, or whether it forks.
   *
   * A change can follow the applied head via a synchronized base or an explicit predecessor in this installation.
   */
  private causality(scope: PermissionScopeState, record: PermissionChangeRecord, device: PermissionDeviceState):
  'apply' | 'conflict' | 'pending' {
    if (record.baseRevision > device.syncedRevision) return 'pending'
    const head = scope.chain.at(-1)
    if (record.previousChangeId === undefined) {
      return head === undefined || record.baseRevision >= head.revision ? 'apply' : 'conflict'
    }
    const previous = this.store.get(KV.control.permission.change(record.previousChangeId))
    const acknowledged = this.store.get(KV.control.permission.ledger(record.previousChangeId))
    if (previous === undefined || acknowledged?.outcome.status !== 'synced'
      || previous.originDeviceId !== record.originDeviceId || previous.installationEpoch !== record.installationEpoch
      || previous.deviceSeq >= record.deviceSeq || permissionObjectKey(previous) !== permissionObjectKey(record)) {
      return 'pending'
    }
    return head === undefined || head.changeId === previous.changeId || record.baseRevision >= head.revision ? 'apply' : 'conflict'
  }

  /**
   * Write one accepted change down.
   *
   * The change record, the convergence state of its object, the cursor of its device and the ledger of the accepted
   * changes are written together: one transaction, so the hub either knows the change or does not know it at all.
   */
  private commit(record: PermissionChangeRecord, device: PermissionDeviceState, objectKey: string,
    scope: PermissionScopeState): PermissionChangeOutcome {
    const applied = applyOperation(scope.effective, record)
    if (!applied.ok) return rejected(record.changeId, 'invalid_operation', applied.error)
    const revision = this.revision() + 1
    const outcome: PermissionChangeOutcome = { changeId: record.changeId, status: 'synced', code: 'applied', retryable: false,
      reason: 'The change was applied at the control plane', revision }
    const chain = [...scope.chain, { changeId: record.changeId, deviceId: device.deviceId, deviceSeq: record.deviceSeq,
      installationEpoch: record.installationEpoch,
      baseRevision: record.baseRevision, revision, effectiveAfter: applied.state }].slice(-MAX_CHAIN)
    this.store.atomic(() => {
      this.store.set(KV.control.permission.change(record.changeId), record)
      this.store.delete(KV.control.permission.pending(record.changeId))
      this.store.set(KV.control.permission.ledger(record.changeId),
        { changeId: record.changeId, deviceId: device.deviceId, scopeKey: scope.scopeKey, revision, outcome })
      this.store.set(KV.control.permission.scope(objectKey), { scopeKey: scope.scopeKey, scope: scope.scope,
        revision, effective: applied.state, chain })
      this.advanceDevice(device, record, revision)
      this.store.set(KV.control.permission.convergence, { revision, logThrough: this.logThrough() })
      this.store.set(KV.control.permission.log(revision), { revision, kind: 'change', change: record })
      this.pruneLog()
    })
    return outcome
  }

  /**
   * Write a fork down.
   *
   * The object keeps the **stricter** of the two sides until the user decides, both sides are written down so that
   * either device may show the fork. The ledger acknowledges receipt of the branch and preserves the original result.
   */
  private commitConflict(record: PermissionChangeRecord, device: PermissionDeviceState, objectKey: string,
    scope: PermissionScopeState): PermissionChangeOutcome {
    const head = scope.chain.at(-1)
    const base = this.stateAt(scope, record.baseRevision)
    let other: PermissionGrant[]
    if (base === undefined) {
      other = applyWithoutBase(scope.effective, record)
    } else {
      const incoming = applyOperation(base, record)
      if (!incoming.ok) return rejected(record.changeId, 'invalid_operation', incoming.error)
      other = incoming.state
    }
    const effective = mergeStates(scope.effective, other)
    const revision = this.revision() + 1
    const branches: PermissionConflictBranch[] = []
    if (head !== undefined) {
      const applied = this.store.get(KV.control.permission.change(head.changeId))
      branches.push({ changeId: head.changeId, deviceId: head.deviceId, installationEpoch: applied?.installationEpoch ?? '',
        deviceSeq: head.deviceSeq, operation: applied?.operation ?? 'grant', capability: applied?.capability ?? '',
        ...(applied?.app === undefined ? {} : { app: applied.app }),
        ...(applied?.appGroup === undefined ? {} : { appGroup: applied.appGroup }),
        resourceScope: [...(applied?.resourceScope ?? [])], ...(applied?.expiry === undefined ? {} : { expiry: applied.expiry }),
        createdAt: applied?.createdAt ?? '' })
    }
    branches.push({ changeId: record.changeId, deviceId: record.originDeviceId, installationEpoch: record.installationEpoch,
      deviceSeq: record.deviceSeq, operation: record.operation, capability: record.capability,
      ...(record.app === undefined ? {} : { app: record.app }),
      ...(record.appGroup === undefined ? {} : { appGroup: record.appGroup }),
      resourceScope: [...record.resourceScope], ...(record.expiry === undefined ? {} : { expiry: record.expiry }),
      createdAt: record.createdAt })
    const conflictId = `permission-conflict-${conflictDigest(objectKey, branches.map(branch => branch.changeId))}`
    const conflict: PermissionConflict = { conflictId, scopeKey: scope.scopeKey, status: 'conflict_pending_user',
      baseRevision: record.baseRevision, revision, branches, effective, createdAt: this.host.now() }
    const outcome: PermissionChangeOutcome = { changeId: record.changeId, status: 'conflict_pending_user',
      code: 'conflict_pending_user', retryable: false, reason: 'The permission object forked; the user has to decide',
      revision, conflictId }
    this.store.atomic(() => {
      this.store.set(KV.control.permission.change(record.changeId), record)
      this.store.delete(KV.control.permission.pending(record.changeId))
      this.store.set(KV.control.permission.ledger(record.changeId),
        { changeId: record.changeId, deviceId: device.deviceId, scopeKey: scope.scopeKey, revision, outcome })
      this.store.set(KV.control.permission.conflict(objectKey), conflict)
      this.store.set(KV.control.permission.scope(objectKey), { ...scope, revision, effective, conflictId })
      this.advanceDevice(device, record, revision)
      this.store.set(KV.control.permission.convergence, { revision, logThrough: this.logThrough() })
      this.store.set(KV.control.permission.log(revision), { revision, kind: 'conflict', conflict })
      this.pruneLog()
    })
    return outcome
  }

  /**
   * The state of an object at a given version.
   *
   * The answer is nothing at all when the version is older than the chain remembers: the state it names is then not
   * known, and the caller has to make do with what is in force now.
   */
  private stateAt(scope: PermissionScopeState, revision: number): PermissionGrant[] | undefined {
    const chain = scope.chain
    if (chain.length === 0) return []
    if (chain.length >= MAX_CHAIN) {
      const oldest = chain[0]!
      if (oldest.revision > revision) return undefined
    }
    let found: PermissionGrant[] | undefined
    for (const entry of chain) {
      if (entry.revision > revision) break
      found = [...entry.effectiveAfter]
    }
    return found ?? []
  }

  /** Write the state of a device down. */
  private writeDevice(device: PermissionDeviceState): void {
    this.store.set(KV.control.permission.device(device.deviceId), device)
  }

  /** The answer to a record that could not even be read. */
  private failure(record: unknown, code: 'invalid_record' | 'schema_incompatible', error: string): PermissionChangeOutcome {
    const changeId = isRecord(record) ? identifier(record.changeId) ?? '' : ''
    if (code === 'schema_incompatible') {
      // The versions do not fit: the change is not applied, and nothing the device holds locally is taken away.
      return { changeId, status: 'sync_blocked', code: 'schema_incompatible', retryable: false,
        reason: `${error}; the permissions this device holds are left as they are` }
    }
    return { changeId, status: 'rejected', code: 'invalid_record', retryable: false, reason: error }
  }
}

/** A refusal the hub raises before it looks at the change itself. */
export class PermissionSyncError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'PermissionSyncError'
  }
}

/** An empty object state. */
function emptyScope(scope: PermissionScope): PermissionScopeState {
  return { scopeKey: permissionScopeKey(scope), scope, revision: 0, effective: [], chain: [] }
}

/** The identity of a conflict: the object and the two changes that forked it. */
function conflictDigest(scopeKey: string, changeIds: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([scopeKey, ...changeIds.slice().sort()])).digest('hex').slice(0, 32)
}

/** A refusal that fails closed. */
function blocked(changeId: string, code: PermissionOutcomeCode, reason: string): PermissionChangeOutcome {
  return { changeId, status: 'sync_blocked', code, retryable: false, reason }
}

/** A refusal of a record that is not acceptable. */
function rejected(changeId: string, code: PermissionOutcomeCode, reason: string): PermissionChangeOutcome {
  return { changeId, status: 'rejected', code, retryable: false, reason }
}

/** A refusal that may be answered later. */
function pending(changeId: string, code: PermissionOutcomeCode, reason: string, retryable: boolean): PermissionChangeOutcome {
  return { changeId, status: 'pending_retry', code, retryable, reason }
}
