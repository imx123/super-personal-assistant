import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ControlPlane } from '../src/control/control-plane.ts'
import { AndroidOutboundPort } from '../src/control/android-outbound-port.ts'
import { NodeRegistry, configuredNodes, parseNodeList } from '../src/control/node-registry.ts'
import { validateNodeCommand } from '../src/node/command-validation.ts'
import { ANDROID_BACKEND_ID, NODE_PROTOCOL_VERSION, type NodeCommand, type NodeEvent,
  type NodePort, type NodeStatus, type SessionRecord } from '../src/shared/protocol.ts'
import { issueSessionToken } from '../src/shared/session-token.ts'

const AT = '2026-01-01T00:00:00.000Z'
const DESKTOP = { nodeId: 'desktop', displayName: 'Desktop', backendId: 'dsh', isPrimary: true,
  token: 'desktop-credential', url: 'http://127.0.0.1:4310' } as const
const PHONE = { nodeId: 'phone', displayName: 'Phone', backendId: ANDROID_BACKEND_ID, kind: 'android', isPrimary: false,
  token: 'phone-credential' } as const

class InProcessPort implements NodePort {
  readonly sent: NodeCommand[] = []
  private readonly listeners = new Set<(event: NodeEvent) => void>()

  async send(command: NodeCommand): Promise<void> {
    this.sent.push(validateNodeCommand(command))
  }

  subscribe(listener: (event: NodeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  status(status: NodeStatus, seq: number): void {
    this.emit({ protocolVersion: NODE_PROTOCOL_VERSION, type: 'node.status', nodeId: status.nodeId,
      status, seq, at: AT, sessionId: '', projectId: '', role: 'pm' })
  }

  emit(event: NodeEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}

describe('Android node identity', () => {
  it('keeps the legacy desktop config shapes, including the missing DSH backend id', () => {
    const { backendId: _legacyDefault, ...desktop } = DESKTOP
    expect(parseNodeList(JSON.stringify([desktop]))).toEqual([DESKTOP])
    expect(configuredNodes({ SUPERAGENT_NODE_ID: DESKTOP.nodeId, SUPERAGENT_NODE_URL: DESKTOP.url,
      SUPERAGENT_NODE_TOKEN: DESKTOP.token })).toEqual({ legacy: true,
      nodes: [{ ...DESKTOP, displayName: DESKTOP.nodeId }] })
    const claude = { ...DESKTOP, nodeId: 'other-desktop', backendId: 'claude', isPrimary: false }
    expect(parseNodeList(JSON.stringify([DESKTOP, claude, PHONE]))).toEqual([DESKTOP, claude, PHONE])
  })

  it('requires explicit Android identity on the secondary and exclusive credentials', () => {
    const { kind: _requiredKind, ...withoutKind } = PHONE
    const { backendId: _requiredId, ...withoutId } = PHONE
    for (const invalid of [withoutKind, withoutId, { ...PHONE, isPrimary: true },
      { ...PHONE, backendId: 'dsh' }, { ...PHONE, url: DESKTOP.url }]) {
      expect(() => parseNodeList(JSON.stringify([DESKTOP, invalid]))).toThrow()
    }
    const secondPhone = { ...PHONE, nodeId: 'other-phone' }
    expect(() => parseNodeList(JSON.stringify([DESKTOP, PHONE, secondPhone]))).toThrow(/must not be shared/)
    expect(() => new NodeRegistry({ nodes: [DESKTOP, { ...PHONE, token: DESKTOP.token }] })).toThrow(/must not be shared/)
    // The Android node needs no transport of its own: the registry builds the outbound one, because the phone dials in.
    // The desktop keeps the transport it always had, and it is reached and not dialled.
    const registry = new NodeRegistry({ nodes: [DESKTOP, PHONE] })
    try {
      expect(registry.androidPort(PHONE.nodeId)).toBeInstanceOf(AndroidOutboundPort)
      expect(registry.androidPort(DESKTOP.nodeId)).toBeUndefined()
    } finally {
      registry.close()
    }
    expect(parseNodeList(JSON.stringify([DESKTOP, PHONE, { ...secondPhone, token: 'other-phone-credential' }]))).toHaveLength(3)
  })

  it('registers Android by kind and requires the phone to prove its exact identity before becoming online', async () => {
    const desktopPort = new InProcessPort()
    const phonePort = new InProcessPort()
    const disconnected = vi.fn()
    const registry = new NodeRegistry({ nodes: [DESKTOP, PHONE], onDisconnect: disconnected,
      createPort: node => node.nodeId === PHONE.nodeId ? phonePort : desktopPort })
    const listener = vi.fn()
    registry.subscribe(listener)
    try {
      expect(registry.snapshots().find(item => item.nodeId === PHONE.nodeId)?.backends[0]).toMatchObject({
        backendId: ANDROID_BACKEND_ID, kind: 'android', available: false })
      expect(await registry.register(PHONE.nodeId)).toEqual({ ok: true })
      expect(phonePort.sent[0]).toMatchObject({ type: 'node.register', registration: { backend: 'android' } })
      const rejected = await registry.register(PHONE.nodeId, { protocolVersion: NODE_PROTOCOL_VERSION,
        nodeId: PHONE.nodeId, backend: 'dsh', version: '1' })
      expect(rejected.ok).toBe(false)
      expect(phonePort.sent).toHaveLength(1)

      const phoneStatus = { nodeId: PHONE.nodeId, backend: 'android', version: '1', online: true, at: AT } as const
      const sessionEvent: NodeEvent = { protocolVersion: NODE_PROTOCOL_VERSION, nodeId: PHONE.nodeId,
        type: 'session.status', status: 'idle', seq: 2, at: AT, sessionId: 'phone-session', projectId: 'project', role: 'pm' }
      phonePort.emit(sessionEvent)
      phonePort.status({ ...phoneStatus, bootId: 'first-boot' }, 9)
      phonePort.status({ ...phoneStatus, backendId: ANDROID_BACKEND_ID }, 9)
      expect(registry.isOnline(PHONE.nodeId)).toBe(false)
      expect(registry.cursorOf(PHONE.nodeId)).toEqual({ bootId: '', lastSeq: 0 })
      expect(listener).not.toHaveBeenCalled()

      phonePort.status({ ...phoneStatus, backendId: ANDROID_BACKEND_ID, bootId: 'first-boot' }, 1)
      expect(registry.isOnline(PHONE.nodeId)).toBe(true)
      expect(registry.cursorOf(PHONE.nodeId)).toEqual({ bootId: 'first-boot', lastSeq: 1 })
      expect(listener).toHaveBeenCalledTimes(1)
      phonePort.emit(sessionEvent)
      expect(listener).toHaveBeenCalledTimes(2)
      phonePort.status({ ...phoneStatus, backend: 'dsh', backendId: ANDROID_BACKEND_ID, bootId: 'forged' }, 2)
      expect(registry.isOnline(PHONE.nodeId)).toBe(false)
      expect(registry.cursorOf(PHONE.nodeId)).toEqual({ bootId: 'first-boot', lastSeq: 2 })
      expect(disconnected).toHaveBeenCalledWith(PHONE.nodeId)
      phonePort.emit({ ...sessionEvent, seq: 3 })
      expect(listener).toHaveBeenCalledTimes(2)
      phonePort.status({ ...phoneStatus, backendId: ANDROID_BACKEND_ID, bootId: 'first-boot' }, 1)
      expect(registry.isOnline(PHONE.nodeId)).toBe(false)

      desktopPort.status({ ...phoneStatus, nodeId: DESKTOP.nodeId, backend: 'dsh' }, 1)
      expect(registry.isOnline(DESKTOP.nodeId)).toBe(true)
      expect(listener).toHaveBeenCalledTimes(3)
    } finally {
      registry.close()
    }
  })

  it('issues Android claims for its own sessions and refuses an unbound Android worker before token rotation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'superagent-android-identity-'))
    const secret = 'local-test-signing-secret'
    const desktopPort = new InProcessPort()
    const registry = new NodeRegistry({ nodes: [DESKTOP, PHONE],
      createPort: node => node.nodeId === DESKTOP.nodeId ? desktopPort : new InProcessPort() })
    let control: ControlPlane | undefined
    try {
      control = new ControlPlane({ dbPath: join(root, 'control.sqlite'), workspaceRoot: root, nodeId: DESKTOP.nodeId,
        secret, node: desktopPort, nodes: registry, memoryMaintenanceEnabled: false })
      const session: SessionRecord = { sessionId: 'phone-session', projectId: 'local-test-project', role: 'pm',
        nodeId: PHONE.nodeId, workspace: root, status: 'idle', toolProfile: 'pm', createdAt: AT, updatedAt: AT }
      control.sessions.set(session.sessionId, session)
      const token = control.refreshToolToken(session.sessionId)
      const claims = control.verifyToolToken(token)
      expect(claims).toMatchObject({ backend: 'android', nodeId: PHONE.nodeId, tv: 1 })
      const desktopClaims = issueSessionToken({ sid: session.sessionId, pid: session.projectId, role: session.role,
        backend: 'dsh', nodeId: PHONE.nodeId, tv: claims.tv }, secret, 60)
      expect(() => control!.verifyToolToken(desktopClaims)).toThrow(/names another backend/)

      const worker: SessionRecord = { ...session, sessionId: 'unbound-worker', role: 'worker',
        assignmentId: 'unbound-assignment', tokenVersion: 4 }
      control.sessions.set(worker.sessionId, worker)
      expect(() => control!.refreshToolToken(worker.sessionId)).toThrow(/configured Android backend identity/)
      expect(worker.tokenVersion).toBe(4)
    } finally {
      await control?.close()
      registry.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
