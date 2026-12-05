/**
 * The permission sync hub of the control plane.
 *
 * This file is the formal regression of the hub that the plan asks for in Phase 5 A: the door every device uses to
 * change a permission, to be told what the other devices changed, and to be told when the user has to decide.
 *
 * What the tests hold to:
 *
 * - the identity of a device is its own credential: the operator's token, the viewer's token and another device's
 *   credential open nothing, and a record that names another device is refused;
 * - a change is authenticated before it is written, and a change that carries a field the closed schema does not know
 *   is refused rather than carried along;
 * - a change id that was accepted is answered with the very result it got then, and the same id with other content or
 *   from another device is a conflict of the record;
 * - two changes of the same permission object that were made from the same old version are a fork: the hub does not
 *   pick one, it keeps the **stricter** of the two and shows both sides;
 * - a batch is confirmed part by part: a refused change does not undo the ones before it, an unrelated change still
 *   goes through, and a later change of the same object waits for the user;
 * - a device that comes back in a new installation reconciles before it may change anything, an epoch that was used
 *   before may not roll the state back, and a numbering that went back is refused;
 * - the change, the convergence state of its object, the cursor of its device and the ledger of the accepted changes
 *   are written together, so a restart of the control plane finds the very same convergence state;
 * - the other devices are told what changed through a pull that carries the whole state, the changes since the cursor
 *   of the device and every open conflict.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ControlPlane } from '../src/control/control-plane.ts'
import { NodeRegistry } from '../src/control/node-registry.ts'
import { deriveDeviceAuthKey, effectiveResourceGrant, permissionScopeKey, signPermissionChange,
  type PermissionChangeRecord, type PermissionScope } from '../src/control/permission-sync.ts'
import { ANDROID_BACKEND_ID, type NodeCommand, type NodeEvent, type NodePort } from '../src/shared/protocol.ts'
import { FetchControlPlaneServer as ControlPlaneServer } from './fixtures/fetch-servers.ts'

const OPERATOR_TOKEN = 'permission-sync-operator-token'
const VIEWER_TOKEN = 'permission-sync-viewer-token'
const SECRET = 'permission-sync-signing-secret'
const AT = '2026-01-01T00:00:00.000Z'
const EPOCH = 'install-one'
const OTHER_EPOCH = 'install-two'
const DESKTOP = { nodeId: 'desktop', displayName: 'Desktop', backendId: 'dsh', isPrimary: true,
  token: 'desktop-credential', url: 'http://127.0.0.1:4310' } as const
const PHONE = { nodeId: 'phone', displayName: 'Phone', backendId: ANDROID_BACKEND_ID, kind: 'android', isPrimary: false,
  token: 'phone-credential' } as const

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

/** Send a batch of changes of one device to the hub. */
function submitAll(deviceId: string, credential: string, values: readonly PermissionChangeRecord[]) {
  return control.submitPermissionChanges(deviceId, values.map(value => signed(credential, value)))
}

/** The scope of one device's own policy: it belongs to the device, its installation, its task and its session. */
function localScope(deviceId: string, epoch = EPOCH): PermissionScope {
  return { kind: 'local', deviceId, installationEpoch: epoch, localTaskId: 'task-1', localSessionId: 'session-1' }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'superagent-permission-sync-'))
  registry = new NodeRegistry({ nodes: [DESKTOP, PHONE], createPort: () => new InProcessPort() })
  control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'),
    workspaceRoot: join(directory, 'workspaces'), nodeId: DESKTOP.nodeId, secret: SECRET,
    node: new InProcessPort(), nodes: registry, memoryMaintenanceEnabled: false })
})

afterEach(async () => {
  await server?.close().catch(() => {})
  server = undefined
  await control?.close().catch(() => {})
  registry?.close()
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('the permission sync hub', () => {
  it('asks a device that comes back to reconcile before it may change anything, and applies what it sends then', () => {
    // The phone has never been here: it reconciles with the whole state first, exactly as the plan asks.
    const first = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'change-1' }))
    expect(first.results[0]).toMatchObject({ status: 'pending_retry', code: 'reconciliation_required', retryable: true })
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).revision).toBe(0)

    const reconciled = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(reconciled.revision).toBe(0)
    expect(reconciled.scopes).toEqual([])

    const applied = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'change-1' }))
    expect(applied.results[0]).toMatchObject({ status: 'synced', code: 'applied', revision: 1, retryable: false })

    // The whole state is there, and the change is in force for the object it was about.
    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.revision).toBe(1)
    expect(state.scopes).toEqual([{ scopeKey: 'global', scope: { kind: 'global' }, revision: 1,
      effective: [{ capability: 'camera', resourceScope: ['photos'] }] }])
    expect(state.confirmedChangeIds).toEqual(['change-1'])
  })

  it('answers a repeated change with the very result it got before, and keeps the convergence where it was', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const change = record({ changeId: 'change-1' })
    const first = submit(PHONE.nodeId, PHONE.token, change)
    expect(first.results[0]).toMatchObject({ status: 'synced', code: 'applied', revision: 1 })

    // The very same change again is the very same fact: the answer is the answer of the first time, word for word.
    const again = submit(PHONE.nodeId, PHONE.token, change)
    expect(again.results[0]).toEqual(first.results[0])

    // The convergence did not move, and the change was applied once.
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).revision).toBe(1)
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).changes).toHaveLength(1)
  })

  it('refuses the same change id with other content, and the same change id from another device', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'change-1' }))

    // The same id with other content is a conflict of the record, not an update of it.
    const other = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'change-1', capability: 'microphone' }))
    expect(other.results[0]).toMatchObject({ status: 'sync_blocked', code: 'change_id_conflict', retryable: false })

    // And the same id from another device is a conflict as well: one change belongs to the device that made it.
    const foreign = submit(DESKTOP.nodeId, DESKTOP.token,
      record({ changeId: 'change-1', originDeviceId: DESKTOP.nodeId, deviceSeq: 2 }))
    expect(foreign.results[0]).toMatchObject({ status: 'sync_blocked', code: 'change_id_conflict', retryable: false })

    // The state of the object is the one the first change made, and nothing else was applied.
    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.revision).toBe(1)
    expect(state.scopes[0]?.effective).toEqual([{ capability: 'camera', resourceScope: ['photos'] }])
  })

  it('does not let a change that is not signed by its own device through', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    // The signature of another device is not the signature of this one.
    const forged = control.submitPermissionChanges(PHONE.nodeId,
      [signed(DESKTOP.token, record({ changeId: 'change-1' }))])
    expect(forged.results[0]).toMatchObject({ status: 'sync_blocked', code: 'signature_invalid', retryable: false })

    // A change that names another device is refused as well, whatever its signature says.
    const named = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-2', originDeviceId: DESKTOP.nodeId }))
    expect(named.results[0]).toMatchObject({ status: 'sync_blocked', code: 'device_identity_mismatch', retryable: false })

    // Nothing was written down.
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).revision).toBe(0)
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).confirmedChangeIds).toEqual([])
  })

  it('refuses a record that carries a field the closed schema does not know', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const carried = { ...record({ changeId: 'change-1' }), note: 'the user wrote something' }
    const refused = control.submitPermissionChanges(PHONE.nodeId, [signed(PHONE.token, carried)])
    expect(refused.results[0]).toMatchObject({ status: 'rejected', code: 'invalid_record', retryable: false })
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).revision).toBe(0)
  })

  it('keeps a change of a schema it does not speak blocked, and takes nothing away from the device', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const future = record({ changeId: 'change-1', schemaVersion: 2 })
    const refused = control.submitPermissionChanges(PHONE.nodeId, [signed(PHONE.token, future)])
    expect(refused.results[0]).toMatchObject({ status: 'sync_blocked', code: 'schema_incompatible', retryable: false })
    // The device keeps what it holds: the hub never takes a local permission away.
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).revision).toBe(0)
  })

  it('does not let two changes of the same object overwrite one another, and keeps the stricter of the two', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)

    // The desktop grants the camera for photos, and the phone grants it for videos. Both were made on the same old
    // version, so neither of them is the newer one: the hub does not pick.
    const desktop = submit(DESKTOP.nodeId, DESKTOP.token,
      record({ changeId: 'desktop-1', originDeviceId: DESKTOP.nodeId, deviceSeq: 1, baseRevision: 0,
        capability: 'camera', resourceScope: ['photos'] }))
    expect(desktop.results[0]).toMatchObject({ status: 'synced', code: 'applied' })

    const phone = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0, capability: 'camera', resourceScope: ['videos'] }))
    expect(phone.results[0]).toMatchObject({ status: 'conflict_pending_user', code: 'conflict_pending_user',
      retryable: false })

    // Both sides are in the answer, and the state that is in force is the stricter one: the reach nobody agreed on is
    // not granted at all.
    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.conflicts).toHaveLength(1)
    expect(state.conflicts[0]?.branches.map(branch => branch.changeId).slice().sort())
      .toEqual(['desktop-1', 'phone-1'])
    expect(state.scopes[0]?.effective).toEqual([])
    expect(state.scopes[0]?.conflictId).toBe(state.conflicts[0]?.conflictId)
    expect(submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0, capability: 'camera', resourceScope: ['videos'] })))
      .toEqual(phone)
    expect(submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0, capability: 'camera', resourceScope: ['photos'] }))
      .results[0]?.code).toBe('change_id_conflict')

    // A change of that object waits for the user: it may not step over the fork.
    const later = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-2', deviceSeq: 2, baseRevision: 1, capability: 'camera', resourceScope: ['photos'] }))
    expect(later.results[0]).toMatchObject({ status: 'conflict_pending_user', code: 'scope_conflict_open',
      retryable: false })
  })

  it('takes a permission away when one side revokes it, even while the fork waits for the user', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    submit(DESKTOP.nodeId, DESKTOP.token,
      record({ changeId: 'desktop-1', originDeviceId: DESKTOP.nodeId, deviceSeq: 1, baseRevision: 0,
        capability: 'camera', resourceScope: ['photos', 'videos'] }))
    const phone = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0, operation: 'revoke', capability: 'camera',
        resourceScope: [] }))
    expect(phone.results[0]).toMatchObject({ status: 'conflict_pending_user' })

    // The revoke wins while the user has not decided: a permission nobody can prove is not kept.
    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.scopes[0]?.effective).toEqual([])
  })

  it('confirms a batch part by part: an unrelated change still goes through and a fork does not undo it', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    submit(DESKTOP.nodeId, DESKTOP.token,
      record({ changeId: 'desktop-1', originDeviceId: DESKTOP.nodeId, deviceSeq: 1, baseRevision: 0,
        capability: 'camera', resourceScope: ['photos'] }))

    const batch = submitAll(PHONE.nodeId, PHONE.token, [
      record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0, capability: 'camera', resourceScope: ['videos'] }),
      record({ changeId: 'phone-2', deviceSeq: 2, baseRevision: 0,
        capability: 'notification', resourceScope: ['alerts'] }),
      record({ changeId: 'phone-3', deviceSeq: 3, baseRevision: 1, capability: 'camera', resourceScope: ['photos'] }),
    ])
    expect(batch.results.map(result => result.code)).toEqual(['conflict_pending_user', 'applied', 'scope_conflict_open'])

    // The change of another object went through, and the object that forked was left alone.
    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.scopes.map(scope => scope.scopeKey)).toEqual(['global'])
    expect(state.scopes[0]?.effective)
      .toEqual([{ capability: 'notification', resourceScope: ['alerts'] }])
    expect(state.conflicts).toHaveLength(1)
  })

  it('keeps a fork open when a node claims an operator resolution', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    submit(DESKTOP.nodeId, DESKTOP.token,
      record({ changeId: 'desktop-1', originDeviceId: DESKTOP.nodeId, deviceSeq: 1, baseRevision: 0,
        capability: 'camera', resourceScope: ['photos'] }))
    const forked = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0, capability: 'camera', resourceScope: ['videos'] }))
    const conflictId = forked.results[0]?.conflictId
    expect(conflictId).toBeDefined()
    const conflict = control.pullPermissionState(PHONE.nodeId, 0, EPOCH).conflicts[0]!

    const resolution = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-3', deviceSeq: 2, baseRevision: conflict.revision, capability: 'camera',
        resourceScope: ['photos'], resolves: { conflictId: conflict.conflictId,
          branchChangeIds: conflict.branches.map(branch => branch.changeId) } }))
    expect(resolution.results[0]).toMatchObject({ status: 'rejected', code: 'operator_confirmation_required' })

    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.conflicts).toEqual([conflict])
    expect(state.scopes[0]?.effective).toEqual([])

    const other = control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    expect(other.changes.map(entry => entry.change.changeId)).toEqual(['desktop-1'])
  })

  it('retries a paused change and its dependent at their original sequence after independent progress', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    const waitsForPull = record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 2 })
    const dependent = record({ changeId: 'phone-2', deviceSeq: 2, previousChangeId: 'phone-1',
      operation: 'expand', resourceScope: ['videos'] })
    const independent = record({ changeId: 'phone-3', deviceSeq: 3, capability: 'notification' })
    expect(submitAll(PHONE.nodeId, PHONE.token, [dependent, independent, waitsForPull]).results.map(result => result.code))
      .toEqual(['causal_dependency_pending', 'applied', 'causal_dependency_pending'])

    submit(DESKTOP.nodeId, DESKTOP.token, record({ changeId: 'desktop-1', originDeviceId: DESKTOP.nodeId,
      capability: 'microphone' }))
    control.pullPermissionState(PHONE.nodeId, 1, EPOCH)
    expect(submitAll(PHONE.nodeId, PHONE.token, [waitsForPull, dependent]).results.map(result => result.code))
      .toEqual(['applied', 'applied'])
    expect(control.pullPermissionState(PHONE.nodeId, 2, EPOCH).scopes[0]?.effective)
      .toContainEqual({ capability: 'camera', resourceScope: ['photos', 'videos'] })
  })

  it('refuses a change that names an object of another device, and a Session that was revoked', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    // A local object belongs to the device that holds it.
    const foreign = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-1', scope: localScope(DESKTOP.nodeId) }))
    expect(foreign.results[0]).toMatchObject({ status: 'rejected', code: 'target_not_owned' })

    // A canonical object belongs to a Session of the control plane, and the control plane checks it against its own
    // records: the Session runs on the desktop, so the phone may not change it.
    control.sessions.set('worker-1', { sessionId: 'worker-1', projectId: 'project-1', role: 'worker',
      nodeId: DESKTOP.nodeId, workspace: join(directory, 'workspaces'), status: 'idle', toolProfile: 'worker',
      createdAt: AT, updatedAt: AT })
    const canonical = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-2', scope: { kind: 'canonical', controlSessionId: 'worker-1' } }))
    expect(canonical.results[0]).toMatchObject({ status: 'rejected', code: 'target_not_owned' })

    // A Session that does not exist is not an object either.
    const unknown = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-3', scope: { kind: 'canonical', controlSessionId: 'no-such-session' } }))
    expect(unknown.results[0]).toMatchObject({ status: 'rejected', code: 'target_unknown' })

    // A Session that was revoked has no authority left: it may not be given more.
    control.sessions.set('worker-2', { sessionId: 'worker-2', projectId: 'project-1', role: 'worker',
      nodeId: PHONE.nodeId, workspace: join(directory, 'workspaces'), status: 'idle', toolProfile: 'worker',
      createdAt: AT, updatedAt: AT, revokedAt: AT })
    const revoked = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-4', scope: { kind: 'canonical', controlSessionId: 'worker-2' } }))
    expect(revoked.results[0]).toMatchObject({ status: 'rejected', code: 'target_revoked' })

    // The Session of the phone itself is its own: the change is applied.
    control.sessions.set('worker-3', { sessionId: 'worker-3', projectId: 'project-1', role: 'worker',
      nodeId: PHONE.nodeId, workspace: join(directory, 'workspaces'), status: 'idle', toolProfile: 'worker',
      createdAt: AT, updatedAt: AT })
    const own = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-5', scope: { kind: 'canonical', controlSessionId: 'worker-3' } }))
    expect(own.results[0]).toMatchObject({ status: 'synced', code: 'applied' })
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).scopes.map(scope => scope.scopeKey))
      .toContain('canonical:worker-3')
  })

  it('asks a device that comes back in a new installation to reconcile, and refuses an epoch that was used before', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'change-1' }))

    // The phone was reinstalled: it comes back with a new epoch and has to reconcile before it may change anything.
    const reinstalled = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-2', installationEpoch: OTHER_EPOCH, deviceSeq: 1, baseRevision: 1 }))
    expect(reinstalled.results[0]).toMatchObject({ status: 'pending_retry', code: 'reconciliation_required' })
    expect(() => control.pullPermissionState(PHONE.nodeId, 1, OTHER_EPOCH)).toThrow(/full pull/)

    // The reconciliation is the pull, and after it the phone may change what it holds.
    control.pullPermissionState(PHONE.nodeId, 0, OTHER_EPOCH)
    const restored = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'restored-change', installationEpoch: OTHER_EPOCH, deviceSeq: 1, baseRevision: 0 }))
    expect(restored.results[0]?.code).toBe('stale_base_after_reconcile')
    const afterPull = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-2', installationEpoch: OTHER_EPOCH, deviceSeq: 1, baseRevision: 1 }))
    expect(afterPull.results[0]).toMatchObject({ status: 'synced', code: 'applied' })

    // The old epoch may not come back: an old backup does not roll the state back.
    const old = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-3', installationEpoch: EPOCH, deviceSeq: 2, baseRevision: 2 }))
    expect(old.results[0]).toMatchObject({ status: 'sync_blocked', code: 'stale_installation_epoch', retryable: false })

    // And the old epoch may not pull the state either.
    expect(() => control.pullPermissionState(PHONE.nodeId, 0, EPOCH)).toThrow(/used before/)
  })

  it('refuses a numbering that went back, and does not let that check stop a repeated change', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const change = record({ changeId: 'change-1', deviceSeq: 5 })
    const first = submit(PHONE.nodeId, PHONE.token, change)
    expect(first.results[0]).toMatchObject({ status: 'synced', code: 'applied' })

    // The very same change again is answered with the result it got before, even though its number is not the newest.
    const again = submit(PHONE.nodeId, PHONE.token, change)
    expect(again.results[0]).toEqual(first.results[0])

    // Another change with the same number is a number that was used for something else.
    const reused = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-2', deviceSeq: 5, baseRevision: 1 }))
    expect(reused.results[0]).toMatchObject({ status: 'sync_blocked', code: 'device_sequence_regression' })

    // And a number below the newest one is a numbering that went back.
    const back = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-3', deviceSeq: 3, baseRevision: 1 }))
    expect(back.results[0]).toMatchObject({ status: 'sync_blocked', code: 'device_sequence_regression' })
    expect(() => control.pullPermissionState(PHONE.nodeId, 0, EPOCH)).toThrow(/new installation epoch/)
  })

  it('keeps the change, the state of its object, the cursor of its device and the ledger in one place', async () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const applied = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'change-1' }))
    expect(applied.results[0]).toMatchObject({ status: 'synced', code: 'applied', revision: 1 })
    await control.close()

    // The control plane comes back on the same file and finds the very same convergence state.
    const reopened = new ControlPlane({ dbPath: join(directory, 'control.sqlite'),
      workspaceRoot: join(directory, 'workspaces'), nodeId: DESKTOP.nodeId, secret: SECRET,
      node: new InProcessPort(), nodes: registry, memoryMaintenanceEnabled: false })
    try {
      const state = reopened.pullPermissionState(PHONE.nodeId, 0, EPOCH)
      expect(state.revision).toBe(1)
      expect(state.scopes).toEqual([{ scopeKey: 'global', scope: { kind: 'global' }, revision: 1,
        effective: [{ capability: 'camera', resourceScope: ['photos'] }] }])
      expect(state.confirmedChangeIds).toEqual(['change-1'])

      // And the change that was accepted is still the same fact: it is answered with the result it got then.
      const again = reopened.submitPermissionChanges(PHONE.nodeId, [signed(PHONE.token, record({ changeId: 'change-1' }))])
      expect(again.results[0]).toEqual(applied.results[0])
    } finally {
      await reopened.close()
    }
  })

  it('tells the other devices what changed through the pull, and never lets an old cursor step over a conflict', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0 }))

    // The desktop pulls what the phone did.
    const pulled = control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    expect(pulled.changes.map(entry => entry.change.changeId)).toEqual(['phone-1'])
    expect(pulled.revision).toBe(1)

    // A device that pulls again with the cursor it has is told about nothing that is older.
    const resumed = control.pullPermissionState(DESKTOP.nodeId, pulled.revision, EPOCH)
    expect(resumed.changes).toEqual([])

    // The desktop now changes the same object on the version it has, and the phone changes it from that version too.
    const desktop = submit(DESKTOP.nodeId, DESKTOP.token,
      record({ changeId: 'desktop-1', originDeviceId: DESKTOP.nodeId, deviceSeq: 1, baseRevision: 1,
        capability: 'camera', resourceScope: ['photos'] }))
    expect(desktop.results[0]).toMatchObject({ status: 'synced', code: 'applied' })
    submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'phone-2', deviceSeq: 2, baseRevision: 1, capability: 'camera', resourceScope: ['videos'] }))

    // A fork is in the answer whatever the cursor is: an old cursor may never step over one.
    const withConflict = control.pullPermissionState(DESKTOP.nodeId, pulled.revision, EPOCH)
    expect(withConflict.conflicts).toHaveLength(1)
    expect(withConflict.conflicts[0]?.branches.map(branch => branch.changeId).slice().sort())
      .toEqual(['desktop-1', 'phone-2'])
    expect(withConflict.scopes.find(scope => scope.scopeKey === 'global')?.effective).toEqual([])
  })

  it('opens its doors with the credential of the device alone', async () => {
    server = new ControlPlaneServer(control, { token: OPERATOR_TOKEN, viewerToken: VIEWER_TOKEN })
    const { url } = await server.listen(0)
    const pull = `/v1/nodes/${PHONE.nodeId}/permissions?after=0&epoch=${EPOCH}`
    const changes = `/v1/nodes/${PHONE.nodeId}/permissions/changes`

    const post = (token: string | undefined, body: unknown, path = changes) => fetch(`${url}${path}`, {
      method: 'POST',
      headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

    // The operator's console token and the viewer's token are not a device credential.
    for (const token of [OPERATOR_TOKEN, VIEWER_TOKEN]) {
      expect((await post(token, { changes: [] })).status).toBe(401)
      expect((await fetch(`${url}${pull}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401)
    }
    // No credential at all is no credential.
    expect((await post(undefined, { changes: [] })).status).toBe(401)
    // Another device's credential opens another device's door and not this one.
    expect((await post(DESKTOP.token, { changes: [] })).status).toBe(403)

    // The device's own credential opens both doors.
    expect((await post(PHONE.token, { changes: [] })).status).toBe(200)
    const pulled = await fetch(`${url}${pull}`, { headers: { authorization: `Bearer ${PHONE.token}` } })
    expect(pulled.status).toBe(200)
    const state = await pulled.json() as { revision: number; scopes: unknown[] }
    expect(state.revision).toBe(0)

    const phone = await post(PHONE.token, { changes: [signed(PHONE.token, record({ changeId: 'phone-1' }))] })
    expect(await phone.json()).toMatchObject({ results: [{ status: 'synced', changeId: 'phone-1' }] })
    const desktop = await fetch(`${url}/v1/nodes/${DESKTOP.nodeId}/permissions?after=0&epoch=${EPOCH}&changeId=phone-1`,
      { headers: { authorization: `Bearer ${DESKTOP.token}` } })
    expect(await desktop.json()).toMatchObject({ revision: 1, confirmedChangeIds: ['phone-1'] })

    const edited = await post(DESKTOP.token, { changes: [signed(DESKTOP.token, record({ changeId: 'desktop-1',
      originDeviceId: DESKTOP.nodeId, baseRevision: 1, operation: 'expand', resourceScope: ['videos'] }))] },
    `/v1/nodes/${DESKTOP.nodeId}/permissions/changes`)
    expect(await edited.json()).toMatchObject({ results: [{ status: 'synced', changeId: 'desktop-1' }] })
    const resumed = await fetch(`${url}/v1/nodes/${PHONE.nodeId}/permissions?after=1&epoch=${EPOCH}`,
      { headers: { authorization: `Bearer ${PHONE.token}` } })
    expect(await resumed.json()).toMatchObject({ revision: 2, lastDeviceSeq: 1,
      scopes: [{ effective: [{ capability: 'camera', resourceScope: ['photos', 'videos'] }] }],
      changes: [{ change: { changeId: 'desktop-1' } }] })
  })

  it('refuses a bad message over HTTP and says why, without writing anything down', async () => {
    server = new ControlPlaneServer(control, { token: OPERATOR_TOKEN })
    const { url } = await server.listen(0)
    const changes = `/v1/nodes/${PHONE.nodeId}/permissions/changes`
    const post = (body: unknown) => fetch(`${url}${changes}`, { method: 'POST',
      headers: { authorization: `Bearer ${PHONE.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body) })

    // The device reconciles first.
    await fetch(`${url}/v1/nodes/${PHONE.nodeId}/permissions?after=0&epoch=${EPOCH}`,
      { headers: { authorization: `Bearer ${PHONE.token}` } })

    // A change that is not signed by the device is refused, and it is refused as one that fails closed.
    const unsigned = await post({ changes: [{ record: record({ changeId: 'change-1' }), signature: 'not-a-signature' }] })
    expect(unsigned.status).toBe(200)
    const unsignedBody = await unsigned.json() as { results: { status: string; code: string }[] }
    expect(unsignedBody.results[0]).toMatchObject({ status: 'sync_blocked', code: 'signature_invalid' })

    // A record with a field the schema does not know is refused as well.
    const carried = await post({ changes: [{ record: { ...record({ changeId: 'change-2' }), note: 'free text' },
      signature: 'not-a-signature' }] })
    const carriedBody = await carried.json() as { results: { status: string; code: string }[] }
    expect(carriedBody.results[0]).toMatchObject({ status: 'rejected', code: 'invalid_record' })

    // A body that is not a list of changes is a bad request.
    expect((await post({ changes: 'not a list' })).status).toBe(400)

    // Nothing was written down.
    const pulled = await fetch(`${url}/v1/nodes/${PHONE.nodeId}/permissions?after=0&epoch=${EPOCH}`,
      { headers: { authorization: `Bearer ${PHONE.token}` } })
    const state = await pulled.json() as { revision: number }
    expect(state.revision).toBe(0)
  })

  it('keeps the local object of a device apart from the object of another device', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const applied = submit(PHONE.nodeId, PHONE.token,
      record({ changeId: 'change-1', scope: localScope(PHONE.nodeId) }))
    expect(applied.results[0]).toMatchObject({ status: 'synced', code: 'applied' })
    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.scopes.map(scope => scope.scopeKey))
      .toEqual([permissionScopeKey(localScope(PHONE.nodeId))])
    expect(state.scopes[0]?.scopeKey).toBe(`local:${PHONE.nodeId}:${EPOCH}:task-1:session-1`)
  })
})

/**
 * The restrict-only revoke of one exact resource.
 *
 * What the tests hold to:
 *
 * - the operation subtracts the one resource the user named from the grant that is there, and changes nothing else —
 *   not another resource, not another capability, not another session, not the expiry;
 * - it is idempotent: a grant that is not there, or a resource that is not in the reach of the grant that is there,
 *   leaves the state exactly as it was and still counts as an applied change;
 * - a base that is older than the head is not a fork for it: the head keeps every other resource, including the ones
 *   that were added after that base, and nothing of the old base is brought back;
 * - the record may not carry anything but the one resource: no second resource, no expiry, no conflict resolution and
 *   no global scope;
 * - a device that did not opt in is never handed a record of this operation, and still gets the old operations, the
 *   whole state, the cursor and the confirmations.
 */
describe('the revoke of one exact resource', () => {
  const phoneScope = () => localScope(PHONE.nodeId)

  it('subtracts the one resource that was named and leaves everything else alone', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    const expiry = '2027-01-01T00:00:00.000Z'

    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0,
      scope: phoneScope(), capability: 'camera', resourceScope: ['photos', 'videos'], expiry }))
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-2', deviceSeq: 2, baseRevision: 1,
      scope: phoneScope(), capability: 'microphone', resourceScope: ['voice'] }))
    // The object of another device is another object: a subtraction here never reaches it.
    submit(DESKTOP.nodeId, DESKTOP.token, record({ changeId: 'desktop-1', originDeviceId: DESKTOP.nodeId,
      deviceSeq: 1, baseRevision: 0, scope: localScope(DESKTOP.nodeId), capability: 'camera',
      resourceScope: ['photos'] }))

    const taken = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-3', deviceSeq: 3, baseRevision: 2,
      scope: phoneScope(), operation: 'revoke_resource', capability: 'camera', resourceScope: ['photos'] }))
    expect(taken.results[0]).toMatchObject({ status: 'synced', code: 'applied', retryable: false })

    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const phone = state.scopes.find(scope => scope.scopeKey === permissionScopeKey(phoneScope()))!
    expect(phone.effective).toHaveLength(2)
    // The other resource of the same grant is kept, and so is the expiry the user never touched.
    expect(phone.effective).toContainEqual({ capability: 'camera', resourceScope: ['videos'], expiry })
    expect(phone.effective).toContainEqual({ capability: 'microphone', resourceScope: ['voice'] })
    expect(state.scopes.find(scope => scope.scopeKey === permissionScopeKey(localScope(DESKTOP.nodeId)))?.effective)
      .toEqual([{ capability: 'camera', resourceScope: ['photos'] }])
  })

  it('keeps the resources that were added after the base it was made on, and never brings the old base back', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0,
      scope: phoneScope(), capability: 'camera', resourceScope: ['photos', 'videos'] }))
    // A newer change of the same object adds a resource: the head is now ahead of the base of the subtraction.
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-2', deviceSeq: 2, baseRevision: 1,
      scope: phoneScope(), operation: 'expand', capability: 'camera', resourceScope: ['notes'] }))

    const taken = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-3', deviceSeq: 3, baseRevision: 1,
      scope: phoneScope(), operation: 'revoke_resource', capability: 'camera', resourceScope: ['photos'] }))
    expect(taken.results[0]).toMatchObject({ status: 'synced', code: 'applied' })

    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.scopes.find(scope => scope.scopeKey === permissionScopeKey(phoneScope()))?.effective)
      .toEqual([{ capability: 'camera', resourceScope: ['videos', 'notes'] }])
    expect(state.conflicts).toEqual([])

    // The operations of the old protocol keep the meaning they always had: the same stale base is still a fork.
    const stale = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-4', deviceSeq: 4, baseRevision: 1,
      scope: phoneScope(), operation: 'narrow', capability: 'camera', resourceScope: ['videos'] }))
    expect(stale.results[0]).toMatchObject({ status: 'conflict_pending_user' })
  })

  it('waits for a named predecessor before subtracting from the current grant', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0,
      scope: phoneScope(), capability: 'camera', resourceScope: ['photos'] }))

    const removal = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-3', deviceSeq: 3, baseRevision: 1,
      previousChangeId: 'phone-2', scope: phoneScope(), operation: 'revoke_resource', capability: 'camera',
      resourceScope: ['photos'] }))
    expect(removal.results[0]).toMatchObject({ status: 'pending_retry', code: 'causal_dependency_pending' })
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).scopes[0]?.effective)
      .toEqual([{ capability: 'camera', resourceScope: ['photos'] }])
  })

  it('is idempotent when the resource or the grant is not there, and answers a repeat with the first result', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0,
      scope: phoneScope(), capability: 'camera', resourceScope: ['photos'] }))

    // A resource that is not in the reach of the grant that is there.
    const absent = record({ changeId: 'phone-2', deviceSeq: 2, baseRevision: 1, scope: phoneScope(),
      operation: 'revoke_resource', capability: 'camera', resourceScope: ['videos'] })
    const first = submit(PHONE.nodeId, PHONE.token, absent)
    expect(first.results[0]).toMatchObject({ status: 'synced', code: 'applied' })
    // A grant that is not there at all.
    const missing = submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-3', deviceSeq: 3, baseRevision: 2,
      scope: phoneScope(), operation: 'revoke_resource', capability: 'microphone', resourceScope: ['voice'] }))
    expect(missing.results[0]).toMatchObject({ status: 'synced', code: 'applied' })

    const state = control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    expect(state.scopes.find(scope => scope.scopeKey === permissionScopeKey(phoneScope()))?.effective)
      .toEqual([{ capability: 'camera', resourceScope: ['photos'] }])

    // The very same change again is the very same fact, whatever its number is now.
    expect(submit(PHONE.nodeId, PHONE.token, absent).results[0]).toEqual(first.results[0])
  })

  it('refuses a record that carries anything but the one resource', () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    const refused = [
      record({ changeId: 'phone-1', scope: phoneScope(), operation: 'revoke_resource', capability: 'camera',
        resourceScope: ['photos', 'videos'] }),
      record({ changeId: 'phone-2', scope: phoneScope(), operation: 'revoke_resource', capability: 'camera',
        resourceScope: ['photos'], expiry: '2027-01-01T00:00:00.000Z' }),
      record({ changeId: 'phone-3', scope: phoneScope(), operation: 'revoke_resource', capability: 'camera',
        resourceScope: ['photos'], resolves: { conflictId: 'permission-conflict-1', branchChangeIds: ['phone-1'] } }),
      record({ changeId: 'phone-4', scope: { kind: 'global' }, operation: 'revoke_resource', capability: 'camera',
        resourceScope: ['photos'] }),
    ]
    for (const value of refused) {
      expect(submit(PHONE.nodeId, PHONE.token, value).results[0])
        .toMatchObject({ status: 'rejected', code: 'invalid_record', retryable: false })
    }
    // Nothing was written down.
    expect(control.pullPermissionState(PHONE.nodeId, 0, EPOCH).revision).toBe(0)
  })

  it('applies the deadline at equality even without a new grant revision; parsing errors never extend a deadline', () => {
    const boundary='2027-01-01T00:00:00.000Z'
    const grant={capability:'tool',resourceScope:['file-a','file-b'],resourceExpiries:{'file-a':boundary}}
    expect(effectiveResourceGrant(grant,'2026-12-31T23:59:59.999Z',true).resourceScope).toEqual(['file-a','file-b'])
    expect(effectiveResourceGrant(grant,boundary,true).resourceScope).toEqual(['file-b'])
    expect(effectiveResourceGrant(grant,boundary,false).expiry).toEqual(boundary)
    expect(effectiveResourceGrant({...grant,resourceExpiries:{'file-a':'invalid'}},boundary,true).resourceScope).toEqual(['file-b'])
  })

  it('expires exactly one existing resource at the real tool ingress, preserves siblings and supports older readers', () => {
    control.pullPermissionState(PHONE.nodeId,0,EPOCH)
    const sessionId='worker-exp'
    control.sessions.set(sessionId,{sessionId,projectId:'project-1',role:'worker',nodeId:PHONE.nodeId,
      workspace:join(directory,'workspaces'),status:'idle',toolProfile:'worker.v1',createdAt:AT,updatedAt:AT})
    const scope: PermissionScope = {kind:'canonical',controlSessionId:sessionId}
    const a='mcp__worker__control_report', b='orchestrator_handback'
    expect(submit(PHONE.nodeId,PHONE.token,record({changeId:'eg',scope,capability:'tool',resourceScope:[a,b]})).results[0]?.code).toBe('applied')
    const retime=record({changeId:'ed',baseRevision:1,deviceSeq:2,scope,capability:'tool',operation:'change_resource_expiry',
      resourceScope:[a],expiry:'2000-01-01T00:00:00.000Z'})
    expect(submit(PHONE.nodeId,PHONE.token,retime).results[0]?.code).toBe('applied')
    const view=control.pullPermissionState(PHONE.nodeId,0,EPOCH,[],true,true)
    expect(view.scopes[0]?.effective[0]).toMatchObject({resourceScope:[b],resourceExpiries:{[a]:retime.expiry}})
    expect(() => control.requireTool(sessionId,'control_report','worker')).toThrow(/deadline/)
    expect(control.pullPermissionState(PHONE.nodeId,0,EPOCH).changes.map(v=>v.change.operation)).not.toContain('change_resource_expiry')
    expect(submit(PHONE.nodeId,PHONE.token,record({...retime,changeId:'bad',deviceSeq:3,baseRevision:2,resourceScope:['other']})).results[0]?.code).toBe('invalid_operation')
    expect(submit(PHONE.nodeId,PHONE.token,record({...retime,changeId:'ec',deviceSeq:4,baseRevision:2,expiry:undefined})).results[0]?.code).toBe('applied')
    expect(() => control.requireTool(sessionId,'control_report','worker')).not.toThrow()
  })

  it('hands the increments of the operation only to a device that asked for them', async () => {
    control.pullPermissionState(PHONE.nodeId, 0, EPOCH)
    control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-1', deviceSeq: 1, baseRevision: 0,
      scope: phoneScope(), capability: 'camera', resourceScope: ['photos', 'videos'] }))
    submit(PHONE.nodeId, PHONE.token, record({ changeId: 'phone-2', deviceSeq: 2, baseRevision: 1,
      scope: phoneScope(), operation: 'revoke_resource', capability: 'camera', resourceScope: ['photos'] }))

    // A device of an earlier build is never handed a record it cannot parse; it still gets the whole state, the cursor
    // and the confirmations.
    const old = control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH)
    expect(old.changes.map(entry => entry.change.changeId)).toEqual(['phone-1'])
    expect(old.revision).toBe(2)
    expect(old.confirmedChangeIds).toEqual(['phone-1', 'phone-2'])
    expect(old.scopes.find(scope => scope.scopeKey === permissionScopeKey(phoneScope()))?.effective)
      .toEqual([{ capability: 'camera', resourceScope: ['videos'] }])

    const opted = control.pullPermissionState(DESKTOP.nodeId, 0, EPOCH, [], true)
    expect(opted.changes.map(entry => entry.change.changeId)).toEqual(['phone-1', 'phone-2'])
    expect(opted.changes[1]?.change.operation).toBe('revoke_resource')

    // The same over the door of the node: the query is the opt-in, and the answer always declares the capability.
    server = new ControlPlaneServer(control, { token: OPERATOR_TOKEN })
    const { url } = await server.listen(0)
    const pull = (query: string) => fetch(`${url}/v1/nodes/${DESKTOP.nodeId}/permissions?after=0&epoch=${EPOCH}${query}`,
      { headers: { authorization: `Bearer ${DESKTOP.token}` } })
    const plain = await (await pull('')).json() as { exactResourceRevoke: boolean; revision: number; changes: unknown[] }
    expect(plain.exactResourceRevoke).toBe(true)
    expect(plain.revision).toBe(2)
    expect(plain.changes).toHaveLength(1)
    const asked = await (await pull('&exactResourceRevoke=1')).json() as { changes: unknown[] }
    expect(asked.changes).toHaveLength(2)
  })
})
