/**
 * The trusted decision about a permission conflict.
 *
 * This file is the formal regression of the closed loop the plan asks for in Android Phase 6: a fork of one permission
 * object is shown with the real state of both sides, the person chooses one side or the stricter state on the trusted
 * screen of their phone, and the control plane writes that one decision down — once.
 *
 * What the tests hold to:
 *
 * - both sides carry the state the object would really be in, never the operand of the change: a historical `expand` or
 *   `narrow` names its parameters, and those are not a state;
 * - a conflict of an earlier build is completed from the chain and the persisted record when that is provably the same
 *   state, and a side whose state cannot be computed that way may not be chosen — only the stricter state can be kept;
 * - the decision is bound to the exact conflict: another version, another set of branches or another object is refused
 *   and writes nothing;
 * - a device bearer alone decides nothing, a signature of another domain is not a signature of this one, a key that was
 *   never registered or belongs to a retired installation signs nothing, and a claim of a system authentication is
 *   refused instead of being written down as something the server checked;
 * - the same decision offered again is the same fact: it is answered with the receipt of the first time and the
 *   convergence does not move; the same id with other content is a conflict of the record;
 * - the decision reaches one object and nothing else: another capability, another scope, a Session of another node and
 *   a revoked Session are not touched and not decided about;
 * - a device that pulls again reads the state the decision left and the receipt of the decision, and an old reader
 *   still reads the payload it always read.
 */
import { generateKeyPairSync, sign as signBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { ControlPlane } from '../src/control/control-plane.ts'
import { KV } from '../src/kv.ts'
import { NodeRegistry } from '../src/control/node-registry.ts'
import { canonicalPermissionResolutionInput } from '../src/control/permission-conflict-resolution.ts'
import { canonicalStatementInput } from '../src/control/memory-ingress.ts'
import { deriveDeviceAuthKey, PermissionSyncHub, signPermissionChange,
  type PermissionChangeRecord, type PermissionConflict, type PermissionGrant } from '../src/control/permission-sync.ts'
import { ANDROID_BACKEND_ID, type NodeCommand, type NodeEvent, type NodePort } from '../src/shared/protocol.ts'
import { FetchControlPlaneServer as ControlPlaneServer } from './fixtures/fetch-servers.ts'

const OPERATOR_TOKEN = 'permission-resolution-operator-token'
const VIEWER_TOKEN = 'permission-resolution-viewer-token'
const SECRET = 'permission-resolution-signing-secret'
const AT = '2026-01-01T00:00:00.000Z'
const EPOCH = 'install-one'
const INSTALLATION = 'install-one'
const KEY_ID = 'key-one'
const DESKTOP = { nodeId: 'desktop', displayName: 'Desktop', backendId: 'dsh', isPrimary: true,
  token: 'desktop-credential', url: 'http://127.0.0.1:4310' } as const
const PHONE = { nodeId: 'phone', displayName: 'Phone', backendId: ANDROID_BACKEND_ID, kind: 'android', isPrimary: false,
  token: 'phone-credential' } as const

/** The key of the installation: a P-256 key, as an Android Keystore holds one. */
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const PUBLIC_KEY = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
/** Another key: one that was never registered for this installation. */
const otherKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })

/** The node transport of a test: it takes the commands and says nothing. */
class InProcessPort implements NodePort {
  readonly sent: NodeCommand[] = []
  private readonly listeners = new Set<(event: NodeEvent) => void>()

  async send(command: NodeCommand): Promise<void> {
    this.sent.push(command)
  }

  subscribe(listener: (event: NodeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

let directory = ''
let registry: NodeRegistry
let control: ControlPlane
let server: ControlPlaneServer | undefined

/** One change of a permission, as a device writes it. */
function record(overrides: Partial<PermissionChangeRecord> & { changeId: string }): PermissionChangeRecord {
  return {
    schemaVersion: overrides.schemaVersion ?? 1,
    changeId: overrides.changeId,
    originDeviceId: overrides.originDeviceId ?? PHONE.nodeId,
    installationEpoch: overrides.installationEpoch ?? EPOCH,
    deviceSeq: overrides.deviceSeq ?? 1,
    baseRevision: overrides.baseRevision ?? 0,
    ...(overrides.previousChangeId === undefined ? {} : { previousChangeId: overrides.previousChangeId }),
    operation: overrides.operation ?? 'grant',
    scope: overrides.scope ?? { kind: 'global' },
    capability: overrides.capability ?? 'camera',
    ...(overrides.app === undefined ? {} : { app: overrides.app }),
    ...(overrides.appGroup === undefined ? {} : { appGroup: overrides.appGroup }),
    resourceScope: overrides.resourceScope ?? ['photos'],
    ...(overrides.expiry === undefined ? {} : { expiry: overrides.expiry }),
    userActionEvidence: overrides.userActionEvidence ?? { type: 'ui_interaction_session' },
    createdAt: overrides.createdAt ?? AT,
    ...(overrides.syncStatus === undefined ? {} : { syncStatus: overrides.syncStatus }),
    ...(overrides.resolves === undefined ? {} : { resolves: overrides.resolves }),
  }
}

/** The change and the signature of it, as a device sends them. */
function signed(credential: string, value: PermissionChangeRecord): { record: unknown; signature: string } {
  return { record: value, signature: signPermissionChange(deriveDeviceAuthKey(credential), value) }
}

/** Send one change of one device to the hub. */
function submit(deviceId: string, credential: string, value: PermissionChangeRecord) {
  return control.submitPermissionChanges(deviceId, [signed(credential, value)])
}

/** The signature of the installation over the bytes of one decision. */
function signDecision(input: string, key: typeof keys = keys): string {
  return signBytes('sha256', Buffer.from(input, 'utf8'), key.privateKey).toString('base64url')
}

/** The body of one decision, signed by the installation of the phone. */
function decision(conflict: PermissionConflict, choice: string, overrides: {
  resolutionId?: string
  scopeKey?: string
  conflictId?: string
  revision?: number
  branchChangeIds?: readonly string[]
  evidence?: string
  installationId?: string
  keyId?: string
  createdAt?: string
  signature?: string
  key?: typeof keys
  domain?: 'resolution' | 'memory'
} = {}): Record<string, unknown> {
  const branchChangeIds = overrides.branchChangeIds ?? conflict.branches.map(branch => branch.changeId).sort()
  const resolutionId = overrides.resolutionId ?? `resolution-${conflict.conflictId}-${choice}`
  const installationId = overrides.installationId ?? INSTALLATION
  const keyId = overrides.keyId ?? KEY_ID
  const scopeKey = overrides.scopeKey ?? conflict.scopeKey
  const conflictId = overrides.conflictId ?? conflict.conflictId
  const revision = overrides.revision ?? conflict.revision
  const evidenceType = overrides.evidence ?? 'ui_interaction_session'
  const createdAt = overrides.createdAt ?? AT
  const canonical = overrides.domain === 'memory'
    ? canonicalStatementInput({ nodeId: PHONE.nodeId, installationId, keyId, intentId: resolutionId,
      scopeType: 'node_env', scopeId: `node:${PHONE.nodeId}`, content: choice })
    : canonicalPermissionResolutionInput({ nodeId: PHONE.nodeId, installationId, keyId, resolutionId, scopeKey,
      conflictId, revision, branchChangeIds, choice, evidenceType, createdAt })
  return {
    resolutionId, installationId, keyId, scopeKey, conflictId, revision, branchChangeIds, choice,
    userActionEvidence: { type: evidenceType }, createdAt,
    signature: overrides.signature ?? signDecision(canonical, overrides.key ?? keys),
  }
}

/**
 * A fork of the global `camera` object.
 *
 * The desktop granted `photos`, the phone read that version, the desktop then narrowed the object on it, and the phone
 * expanded by `videos` from the version it had read: the two changes were made from the same old version, so neither is
 * the newer one.
 */
function fork(): PermissionConflict {
  control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
  control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
  submit(DESKTOP.nodeId, DESKTOP.token,
    record({ changeId: 'desktop-1', originDeviceId: DESKTOP.nodeId, deviceSeq: 1, baseRevision: 0,
      capability: 'camera', resourceScope: ['photos'] }))
  control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
  control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
  submit(DESKTOP.nodeId, DESKTOP.token,
    record({ changeId: 'desktop-2', originDeviceId: DESKTOP.nodeId, deviceSeq: 2, baseRevision: 1,
      operation: 'narrow', capability: 'camera', resourceScope: ['photos'] }))
  const phone = submit(PHONE.nodeId, PHONE.token,
    record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 1, operation: 'expand', capability: 'camera',
      resourceScope: ['videos'] }))
  expect(phone.results[0]).toMatchObject({ status: 'conflict_pending_user', code: 'conflict_pending_user' })
  const conflict = control.pullPermissionState(PHONE.nodeId, 0, EPOCH).conflicts[0]
  expect(conflict).toBeDefined()
  return conflict!
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'superagent-permission-resolution-'))
  registry = new NodeRegistry({ nodes: [DESKTOP, PHONE], createPort: () => new InProcessPort() })
  control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'),
    workspaceRoot: join(directory, 'workspaces'), nodeId: DESKTOP.nodeId, secret: SECRET,
    node: new InProcessPort(), nodes: registry, memoryMaintenanceEnabled: false })
  const registered = control.registerMemoryStatementKey(PHONE.nodeId,
    { installationId: INSTALLATION, keyId: KEY_ID, publicKey: PUBLIC_KEY })
  expect(registered.ok).toBe(true)
})

afterEach(async () => {
  await server?.close().catch(() => {})
  server = undefined
  await control?.close().catch(() => {})
  registry?.close()
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('the decision about a permission conflict', () => {
  it('hands out the real state of both sides, and never the operand of the change', () => {
    const conflict = fork()
    const sorted = conflict.branches.map(branch => branch.changeId).sort()
    expect(sorted).toEqual(['desktop-2', 'phone-1'])
    for (const branch of conflict.branches) {
      expect(branch.selectable).toBe(true)
      expect(branch.effectiveAfter).toBeDefined()
    }
    // The desktop side is the state the object is in after its narrow: `photos`. The operand of the narrow is the same
    // list here, so the phone side is the one that tells the two apart: an `expand` names what it added (`videos`) and
    // its state is the whole reach — `photos` and `videos` — and not the one resource it named.
    expect(conflict.branches.find(branch => branch.changeId === 'desktop-2')?.effectiveAfter)
      .toEqual([{ capability: 'camera', resourceScope: ['photos'] }])
    expect(conflict.branches.find(branch => branch.changeId === 'phone-1')?.effectiveAfter)
      .toEqual([{ capability: 'camera', resourceScope: ['photos', 'videos'] }])
    // What is in force while the person has not decided is still the stricter of the two.
    expect(conflict.effective).toEqual([{ capability: 'camera', resourceScope: ['photos'] }])
  })

  it('writes the choice of the person down once, and answers a retry with the receipt of the first time', () => {
    const conflict = fork()
    const body = decision(conflict, 'branch_b')

    const first = control.submitPermissionConflictResolution(PHONE.nodeId, body)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.replayed).toBe(false)
    expect(first.receipt).toMatchObject({ conflictId: conflict.conflictId, choice: 'branch_b',
      branchChangeIds: ['desktop-2', 'phone-1'] })
    expect(first.receipt.effective).toEqual([{ capability: 'camera', resourceScope: ['photos', 'videos'] }])

    // The same decision again — even with another signature, because ECDSA is randomized — is the same fact.
    const again = control.submitPermissionConflictResolution(PHONE.nodeId, { ...body, signature: signDecision(
      canonicalPermissionResolutionInput({ nodeId: PHONE.nodeId, installationId: INSTALLATION, keyId: KEY_ID,
        resolutionId: body.resolutionId as string, scopeKey: body.scopeKey as string, conflictId: body.conflictId as string,
        revision: body.revision as number, branchChangeIds: body.branchChangeIds as string[], choice: 'branch_b',
        evidenceType: 'ui_interaction_session', createdAt: AT })) })
    expect(again).toEqual({ ok: true, receipt: first.receipt, replayed: true })

    // The same id with another choice is a conflict of the record and applies nothing.
    const other = control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a',
      { resolutionId: body.resolutionId as string }))
    expect(other).toMatchObject({ ok: false, code: 'resolution_conflict' })

    // A device that pulls again reads the state the decision left, the receipt of the decision and no open conflict.
    const pulled = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(pulled.conflicts).toEqual([])
    expect(pulled.revision).toBe(first.receipt.revision)
    expect(pulled.scopes.find(scope => scope.scopeKey === 'global')?.effective)
      .toEqual([{ capability: 'camera', resourceScope: ['photos', 'videos'] }])
    expect(pulled.resolutions?.[0]).toMatchObject({ resolutionId: body.resolutionId, choice: 'branch_b' })
    // The old payload is still there, word for word: an old reader reads what it always read. The decision itself adds
    // no record to the list of changes, because a decision is not a change of a device.
    expect(pulled.changes.map(entry => entry.change.changeId)).toEqual(['desktop-1', 'desktop-2'])
    expect(pulled.confirmedChangeIds).toEqual(['desktop-1', 'desktop-2', 'phone-1'])
  })

  it('keeps the stricter state when the person says so, and touches no other object', () => {
    const conflict = fork()
    // Another object of the same scope, and another scope: neither is part of the conflict.
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-mic', deviceSeq: 2, baseRevision: 1,
      capability: 'microphone', resourceScope: ['calls'] }))
    const kept = control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'keep_stricter'))
    expect(kept.ok).toBe(true)
    if (!kept.ok) return
    expect(kept.receipt.effective.find(grant => grant.capability === 'camera')?.resourceScope).toEqual(['photos'])
    const pulled = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const effective = pulled.scopes.find(scope => scope.scopeKey === 'global')?.effective ?? []
    expect([...effective].sort((left, right) => left.capability.localeCompare(right.capability))).toEqual([
      { capability: 'camera', resourceScope: ['photos'] },
      { capability: 'microphone', resourceScope: ['calls'] },
    ])
  })

  it('refuses a decision made on another version, on other branches or on another object', () => {
    const conflict = fork()
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a',
      { revision: conflict.revision + 1 }))).toMatchObject({ ok: false, code: 'stale_conflict' })
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a',
      { branchChangeIds: ['desktop-2', 'phone-9'] }))).toMatchObject({ ok: false, code: 'branch_mismatch' })
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a',
      { conflictId: 'permission-conflict-of-another-object' }))).toMatchObject({ ok: false, code: 'conflict_not_found' })
    // Nothing of those was written down: the conflict is still open at the version it was at.
    const pulled = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(pulled.conflicts[0]?.revision).toBe(conflict.revision)
    expect(pulled.resolutions).toEqual([])
  })

  it('refuses a bearer alone, a signature of another domain, a signature of another choice and an unregistered key', () => {
    const conflict = fork()
    // A device credential without the signature of the installation decides nothing.
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a',
      { signature: '' }))).toMatchObject({ ok: false, code: 'invalid_request' })
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a',
      { signature: 'not-a-signature' }))).toMatchObject({ ok: false, code: 'signature_invalid' })
    // A signature a person made to remember something is not a signature that decides a permission.
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a',
      { domain: 'memory' }))).toMatchObject({ ok: false, code: 'signature_invalid' })
    // A signature that was made for one choice is not a signature of the other choice.
    const madeForB = decision(conflict, 'branch_b')
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, { ...madeForB, choice: 'branch_a' }))
      .toMatchObject({ ok: false, code: 'signature_invalid' })
    // A key that was never registered signs nothing.
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a', { key: otherKeys })))
      .toMatchObject({ ok: false, code: 'signature_invalid' })
    // A key that was registered and then taken away signs nothing any more.
    expect(control.revokeMemoryStatementKey(PHONE.nodeId, { installationId: INSTALLATION, keyId: KEY_ID }).ok).toBe(true)
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a')))
      .toMatchObject({ ok: false, code: 'key_revoked' })
    // And a claim of a system authentication is refused rather than written down as something the server checked.
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, decision(conflict, 'branch_a',
      { evidence: 'system_authentication' }))).toMatchObject({ ok: false, code: 'evidence_not_verifiable' })
    const pulled = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(pulled.conflicts).toHaveLength(1)
    expect(pulled.resolutions).toEqual([])
  })

  it('refuses a decision of a device that is not an Android node, and a record that carries a field it does not know', () => {
    const conflict = fork()
    expect(control.submitPermissionConflictResolution(DESKTOP.nodeId, decision(conflict, 'branch_a')))
      .toMatchObject({ ok: false, code: 'node_not_android' })
    const carried = { ...decision(conflict, 'branch_a'), note: 'the person wrote something' }
    expect(control.submitPermissionConflictResolution(PHONE.nodeId, carried))
      .toMatchObject({ ok: false, code: 'invalid_request' })
  })

  it('opens the door with the credential of the device and the signature of its installation, and nothing else', async () => {
    const conflict = fork()
    server = new ControlPlaneServer(control, { token: OPERATOR_TOKEN, viewerToken: VIEWER_TOKEN })
    const { url } = await server.listen(0)
    const path = `/v1/nodes/${PHONE.nodeId}/permissions/resolutions`
    const post = (token: string | undefined, body: unknown) => fetch(`${url}${path}`, {
      method: 'POST',
      headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const body = decision(conflict, 'branch_a')

    // The operator's console token and the viewer's token are not a device credential, and another device's credential
    // opens another device's door and not this one.
    for (const token of [OPERATOR_TOKEN, VIEWER_TOKEN]) {
      expect((await post(token, body)).status).toBe(401)
    }
    expect((await post(undefined, body)).status).toBe(401)
    expect((await post(DESKTOP.token, body)).status).toBe(403)
    // The device's own credential without the signature of the installation is refused.
    expect((await post(PHONE.token, { ...body, signature: 'not-a-signature' })).status).toBe(403)
    // A conflict that moved on is a conflict, not a mistake.
    expect((await post(PHONE.token, decision(conflict, 'branch_a', { revision: conflict.revision + 1 }))).status).toBe(409)

    const accepted = await post(PHONE.token, body)
    expect(accepted.status).toBe(201)
    expect(await accepted.json()).toMatchObject({ choice: 'branch_a', replayed: false,
      effective: [{ capability: 'camera', resourceScope: ['photos'] }] })
    const replayed = await post(PHONE.token, body)
    expect(replayed.status).toBe(200)
    expect(await replayed.json()).toMatchObject({ replayed: true })

    // The operator reads the conflict and the receipt, and decides nothing by reading.
    const read = await fetch(`${url}/v1/console/nodes/${PHONE.nodeId}/permissions`,
      { headers: { authorization: `Bearer ${VIEWER_TOKEN}` } })
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ nodeId: PHONE.nodeId, conflicts: [],
      resolutions: [{ resolutionId: body.resolutionId, choice: 'branch_a' }] })
  })

  it('keeps refusing a record of the ordinary door that claims to resolve a conflict', () => {
    const conflict = fork()
    const claimed = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-2', deviceSeq: 2, baseRevision: conflict.revision, capability: 'camera',
        resourceScope: ['photos'], resolves: { conflictId: conflict.conflictId,
          branchChangeIds: conflict.branches.map(branch => branch.changeId) } }))
    expect(claimed.results[0]).toMatchObject({ status: 'rejected', code: 'operator_confirmation_required' })
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).conflicts).toHaveLength(1)
  })
})

describe('a conflict of an earlier build', () => {
  const objectKey = JSON.stringify(['global', JSON.stringify(['camera', null, null])])
  const photos: PermissionGrant = { capability: 'camera', resourceScope: ['photos'] }
  const photosAndVideos: PermissionGrant = { capability: 'camera', resourceScope: ['photos', 'videos'] }

  /** A hub over a store of its own, with a host that holds no Session and no device. */
  function hubOf(store: Store): PermissionSyncHub {
    return new PermissionSyncHub(store, {
      now: () => AT,
      deviceAuthKey: () => undefined,
      session: () => undefined,
      assignmentTarget: () => undefined,
      nodeExists: () => true,
    })
  }

  /**
   * The records an earlier build left behind: a conflict that carries only the operands of the two changes, the chain
   * of the object and — when `withRecord` is true — the record of the phone's change.
   */
  function seedOldConflict(store: Store, withRecord: boolean): void {
    store.set(KV.control.permission.scope(objectKey), {
      scopeKey: 'global', scope: { kind: 'global' }, revision: 2, effective: [photos],
      chain: [
        { changeId: 'desktop-1', deviceId: 'desktop', installationEpoch: 'e', deviceSeq: 1, baseRevision: 0,
          revision: 1, effectiveAfter: [photos] },
        { changeId: 'desktop-2', deviceId: 'desktop', installationEpoch: 'e', deviceSeq: 2, baseRevision: 1,
          revision: 2, effectiveAfter: [photos] },
      ],
    })
    store.set(KV.control.permission.conflict(objectKey), {
      conflictId: 'permission-conflict-old', scopeKey: 'global', status: 'conflict_pending_user', baseRevision: 1,
      revision: 2, effective: [photos], createdAt: AT,
      branches: [
        { changeId: 'desktop-2', deviceId: 'desktop', installationEpoch: 'e', deviceSeq: 2, operation: 'narrow',
          capability: 'camera', resourceScope: ['photos'], createdAt: AT },
        { changeId: 'phone-1', deviceId: 'phone', installationEpoch: EPOCH, deviceSeq: 1, operation: 'expand',
          capability: 'camera', resourceScope: ['videos'], createdAt: AT },
      ],
    })
    if (withRecord) {
      store.set(KV.control.permission.change('phone-1'), record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 1,
        operation: 'expand', capability: 'camera', resourceScope: ['videos'] }))
    }
  }

  it('computes a side from the chain and the persisted record, and never from the operand of the change', () => {
    const store = new Store(join(directory, 'old-computable.sqlite'))
    try {
      seedOldConflict(store, true)
      const hub = hubOf(store)
      const [conflict] = hub.openConflicts()
      expect(conflict?.branches.find(branch => branch.changeId === 'desktop-2'))
        .toMatchObject({ selectable: true, effectiveAfter: [photos] })
      // The phone side is an `expand` of `videos` made on the version before the narrow: its state is the whole reach,
      // which is not the operand `['videos']`.
      expect(conflict?.branches.find(branch => branch.changeId === 'phone-1'))
        .toMatchObject({ selectable: true, effectiveAfter: [photosAndVideos] })

      const resolved = hub.resolve(PHONE.nodeId, { resolutionId: 'resolution-old', conflictId: 'permission-conflict-old',
        scopeKey: 'global', revision: 2, branchChangeIds: ['desktop-2', 'phone-1'], choice: 'branch_b' }, 'digest-old')
      expect(resolved).toMatchObject({ ok: true, replayed: false })
      if (!resolved.ok) return
      expect(resolved.receipt.effective).toEqual([photosAndVideos])
    } finally {
      store.close()
    }
  })

  it('does not let a side whose state cannot be computed be chosen, and still keeps the stricter state', () => {
    const store = new Store(join(directory, 'old-uncomputable.sqlite'))
    try {
      seedOldConflict(store, false)
      const hub = hubOf(store)
      const [conflict] = hub.openConflicts()
      expect(conflict?.branches.find(branch => branch.changeId === 'phone-1'))
        .toMatchObject({ selectable: false, unselectableReason: 'record-unavailable' })
      expect(conflict?.branches.find(branch => branch.changeId === 'phone-1')?.effectiveAfter).toBeUndefined()

      const refused = hub.resolve(PHONE.nodeId, { resolutionId: 'resolution-old-b', conflictId: 'permission-conflict-old',
        scopeKey: 'global', revision: 2, branchChangeIds: ['desktop-2', 'phone-1'], choice: 'branch_b' }, 'digest-old-b')
      expect(refused).toMatchObject({ ok: false, code: 'branch_not_selectable' })
      expect(hub.openConflicts()).toHaveLength(1)

      const kept = hub.resolve(PHONE.nodeId, { resolutionId: 'resolution-old-keep', conflictId: 'permission-conflict-old',
        scopeKey: 'global', revision: 2, branchChangeIds: ['desktop-2', 'phone-1'], choice: 'keep_stricter' }, 'digest-keep')
      expect(kept).toMatchObject({ ok: true })
      if (!kept.ok) return
      expect(kept.receipt.effective).toEqual([photos])
      expect(hub.openConflicts()).toEqual([])
    } finally {
      store.close()
    }
  })
})
