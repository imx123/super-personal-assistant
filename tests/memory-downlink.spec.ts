/**
 * The downlink of the reviewed memories.
 *
 * This file is the formal regression of the downlink of ADR-A03: the way a device pulls the memories that were really
 * reviewed, and the way the control plane decides what it may have.
 *
 * What the tests hold to:
 *
 * - two credentials, two doors: the node's own connection credential says which device is talking and it opens this
 *   door, while the operator's console token, the read-only token and another device's credential open nothing here;
 * - the scope is the server's own answer: the person and the machine the device is may be read, a Project is read
 *   while a record of this control plane ties the device to it, and no other Project and no other machine ever is;
 * - the manifest is a page of a version: it is ordered by the memory id, every page is bounded, and the version of the
 *   view is carried from one page to the next;
 * - a view that changed is a conflict: a memory that was deleted, a Project whose authorization was taken away and a
 *   scope that changed are all answered the same way, and the device is told to read the whole manifest again;
 * - a body the device may not read is refused like a body that is not there, and no partial answer is ever handed out;
 * - the queue is not the downlink: a proposal that waits for a person is in neither the manifest nor the bodies;
 * - the fingerprint and the version of the view are facts about the data: they are the same before and after a restart
 *   of the control plane;
 * - a memory the person deleted for good is gone from the next round, and nothing of it is left behind.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ControlPlane } from '../src/control/control-plane.ts'
import { NodeRegistry } from '../src/control/node-registry.ts'
import { ANDROID_BACKEND_ID, NODE_PROTOCOL_VERSION, type NodeCommand, type NodeEvent, type NodePort } from '../src/shared/protocol.ts'
import { FetchControlPlaneServer as ControlPlaneServer } from './fixtures/fetch-servers.ts'

const OPERATOR_TOKEN = 'memory-downlink-operator-token'
const VIEWER_TOKEN = 'memory-downlink-viewer-token'
const SECRET = 'memory-downlink-signing-secret'
const AT = '2026-01-01T00:00:00.000Z'
const DESKTOP = { nodeId: 'desktop', displayName: 'Desktop', backendId: 'dsh', isPrimary: true,
  token: 'desktop-credential', url: 'http://127.0.0.1:4310' } as const
const PHONE = { nodeId: 'phone', displayName: 'Phone', backendId: ANDROID_BACKEND_ID, kind: 'android', isPrimary: false,
  token: 'phone-credential' } as const

/** The node transport of a test: it takes the commands and may report what the node knows about itself. */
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

  /** One fact of the node, as it arrives on the node's own stream. */
  emit(event: NodeEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}

/** The status the phone reports about itself when it comes back. */
function phoneStatus(seq = 1): NodeEvent {
  return {
    protocolVersion: NODE_PROTOCOL_VERSION,
    nodeId: PHONE.nodeId,
    sessionId: '',
    projectId: '',
    role: 'pm',
    seq,
    at: AT,
    type: 'node.status',
    status: {
      nodeId: PHONE.nodeId,
      backend: 'android',
      backendId: ANDROID_BACKEND_ID,
      version: '1',
      online: true,
      at: AT,
      capabilities: [],
      bootId: 'boot-one',
    },
  }
}

/** One entry of the manifest, as the device reads it. */
interface ManifestEntry {
  readonly memoryId: string
  readonly fingerprint: string
  readonly scopeType: string
  readonly scopeId: string
}

/** One page of the manifest, as the device reads it. */
interface ManifestPage {
  readonly snapshot: string
  readonly entries: readonly ManifestEntry[]
  readonly nextAfter?: string
}

let directory = ''
let registry: NodeRegistry
let control: ControlPlane
let server: ControlPlaneServer | undefined
let phonePort: InProcessPort
let url = ''
/** The Project the phone really works for. */
let projectId = ''
/** The Project no record of this control plane ties the phone to. */
let otherProjectId = ''
/** The memories the phone may read. */
let globalId = ''
let phoneEnvId = ''
let projectMemoryId = ''
/** The memories the phone may not read. */
let otherProjectMemoryId = ''
let desktopEnvId = ''

/** One request to the control plane, with the credential of the caller. */
async function call(path: string, body: unknown, token?: string, method = 'POST'): Promise<Response> {
  return fetch(`${url}${path}`, {
    method,
    headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  })
}

/** The manifest one device pulls, with the credential of the caller. */
async function manifestAs(query: string, token: string | undefined): Promise<Response> {
  return call(`/v1/nodes/${PHONE.nodeId}/memory/manifest${query}`, undefined, token, 'GET')
}

/** The manifest the phone pulls. */
async function manifest(query = ''): Promise<Response> {
  return manifestAs(query, PHONE.token)
}

/** The manifest one device pulls, read as a page. */
async function manifestPage(query = ''): Promise<ManifestPage> {
  const answer = await manifest(query)
  expect(answer.status).toBe(200)
  return await answer.json() as ManifestPage
}

/** The bodies one device asks for. */
async function bodiesAs(snapshot: string, memoryIds: readonly string[], token: string | undefined): Promise<Response> {
  return call(`/v1/nodes/${PHONE.nodeId}/memory/bodies`, { snapshot, memoryIds }, token)
}

/** The bodies the phone asks for. */
async function bodies(snapshot: string, memoryIds: readonly string[]): Promise<Response> {
  return bodiesAs(snapshot, memoryIds, PHONE.token)
}

/**
 * One memory that a person really made: a proposal, and then the decision about it.
 *
 * The way the operator makes a memory is the way the test makes one: the queue and the decision are the same ones
 * every memory of this control plane went through.
 */
function approve(content: string, scopeType: string, scopeId: string): string {
  const submitted = control.submitMemoryCandidate({ content, scopeType, scopeId })
  if (!submitted.ok) throw new Error('the candidate was not written')
  const candidate = submitted.candidate
  if (candidate === undefined) throw new Error('the candidate was not written')
  const decided = control.decideMemoryCandidate({ candidateId: candidate.candidateId, decision: 'approve',
    checksum: candidate.checksum })
  if (!decided.ok) throw new Error('the memory was not written')
  const memory = decided.memory
  if (memory === undefined) throw new Error('the memory was not written')
  return memory.memoryId
}

/**
 * One memory written straight into the table.
 *
 * The rows of a scope that no device may read are written this way: they are facts of the control plane, and a device
 * that may not read them has to be kept out of the downlink all the same.
 */
function insertMemory(memoryId: string, scopeType: string, scopeId: string, content: string, fingerprint: string): void {
  control.store.db.prepare(`
    INSERT INTO long_term_memories
      (memory_id, scope_type, scope_id, content, content_fingerprint, status, source_trust, source_refs,
       valid_from, last_verified_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'active', 'operator_explicit', '[]', ?, ?, ?, ?)
  `).run(memoryId, scopeType, scopeId, content, fingerprint, AT, AT, AT, AT)
}

/** As many memories of the machine as a test needs, all of them in force. */
function insertMemories(count: number, prefix = 'syn'): string[] {
  const ids: string[] = []
  control.store.atomic(() => {
    for (let index = 1; index <= count; index += 1) {
      const memoryId = `mem_${prefix}_${String(index).padStart(4, '0')}`
      insertMemory(memoryId, 'node_env', `node:${PHONE.nodeId}`, `合成的机器事实 ${index}`, `syn-${prefix}-${index}`)
      ids.push(memoryId)
    }
  })
  return ids
}

/** The fingerprint the table holds for one memory. */
function fingerprintOf(memoryId: string): string {
  const row = control.store.db.prepare('SELECT content_fingerprint FROM long_term_memories WHERE memory_id = ?')
    .get(memoryId) as { content_fingerprint: string } | undefined
  expect(row).toBeDefined()
  return row!.content_fingerprint
}

/** The body the table holds for one memory. */
function contentOf(memoryId: string): string {
  const row = control.store.db.prepare('SELECT content FROM long_term_memories WHERE memory_id = ?')
    .get(memoryId) as { content: string } | undefined
  expect(row).toBeDefined()
  return row!.content
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'superagent-memory-downlink-'))
  phonePort = new InProcessPort()
  const desktopPort = new InProcessPort()
  registry = new NodeRegistry({ nodes: [DESKTOP, PHONE],
    createPort: node => node.nodeId === PHONE.nodeId ? phonePort : desktopPort })
  control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'),
    workspaceRoot: join(directory, 'workspaces'), nodeId: DESKTOP.nodeId, secret: SECRET,
    node: desktopPort, nodes: registry, memoryMaintenanceEnabled: false })
  server = new ControlPlaneServer(control, { token: OPERATOR_TOKEN, viewerToken: VIEWER_TOKEN })
  const listening = await server.listen(0)
  url = listening.url
  // The phone comes back and says who it is: that is what makes this control plane know the machine at all.
  phonePort.emit(phoneStatus())

  // The Project the phone really works for, and the one no record ties it to.
  const project = control.createProjectFromOperator('记忆项目', '手机真正在做的项目')
  projectId = project.id
  const other = control.createProjectFromOperator('别的项目', '不属于手机的项目')
  otherProjectId = other.id
  control.sessions.set('worker-phone', { sessionId: 'worker-phone', projectId, role: 'worker',
    nodeId: PHONE.nodeId, workspace: join(directory, 'workspaces'), status: 'idle', toolProfile: 'worker',
    createdAt: AT, updatedAt: AT })

  // The memories the phone may read: the person, its own machine, and the Project it really works for.
  globalId = approve('我早上喝咖啡', 'user_global', 'global')
  phoneEnvId = approve('这台机器用 pnpm', 'node_env', `node:${PHONE.nodeId}`)
  projectMemoryId = approve('这个项目用 vitest', 'project', `project:${projectId}`)
  // The ones it may not: a Project of another work, and another machine.
  otherProjectMemoryId = approve('别的项目的事实', 'project', `project:${otherProjectId}`)
  insertMemory('mem_foreign_machine', 'node_env', `node:${DESKTOP.nodeId}`, '桌面机的秘密', 'syn-foreign-machine')
  desktopEnvId = 'mem_foreign_machine'
})

afterEach(async () => {
  await server?.close().catch(() => {})
  server = undefined
  await control?.close().catch(() => {})
  registry?.close()
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('the downlink of the reviewed memories', () => {
  it('opens its doors with the credential of the device alone', async () => {
    // The operator's console token and the read-only token are not a device credential: one secret that opens two doors
    // is two powers and not one.
    expect((await manifestAs('', OPERATOR_TOKEN)).status).toBe(401)
    expect((await manifestAs('', VIEWER_TOKEN)).status).toBe(401)
    // No credential at all is no credential.
    expect((await manifestAs('', undefined)).status).toBe(401)
    // Another device's credential opens another device's door and not this one.
    expect((await manifestAs('', DESKTOP.token)).status).toBe(403)

    // The device's own credential opens the door.
    expect((await manifest()).status).toBe(200)
    // And the bodies travel through the very same door.
    const page = await manifestPage()
    expect((await bodies(page.snapshot, [globalId])).status).toBe(200)
    expect((await bodiesAs(page.snapshot, [globalId], OPERATOR_TOKEN)).status).toBe(401)
    expect((await bodiesAs(page.snapshot, [globalId], DESKTOP.token)).status).toBe(403)

    // The door belongs to the phones: a desktop node reads the memory of this control plane through its own tools.
    const desktop = await call(`/v1/nodes/${DESKTOP.nodeId}/memory/manifest`, undefined, DESKTOP.token, 'GET')
    expect(desktop.status).toBe(404)
    expect(await desktop.json()).toMatchObject({ code: 'node_not_android' })
  })

  it('hands out the memories the device may read and no other', async () => {
    const page = await manifestPage()
    // The person, the machine the device is, and the Project it really works for.
    expect(page.entries.map(entry => entry.memoryId).sort()).toEqual([globalId, phoneEnvId, projectMemoryId].sort())
    // The Project of another work and the machine of another device are not there.
    expect(page.entries.map(entry => entry.memoryId)).not.toContain(otherProjectMemoryId)
    expect(page.entries.map(entry => entry.memoryId)).not.toContain(desktopEnvId)

    // The entry is the least a device may learn: the id, the fingerprint and the scope of the memory.
    const entry = page.entries.find(candidate => candidate.memoryId === globalId)!
    expect(Object.keys(entry).sort()).toEqual(['fingerprint', 'memoryId', 'scopeId', 'scopeType'])
    expect(entry.scopeType).toBe('user_global')
    expect(entry.scopeId).toBe('global')
    expect(entry.fingerprint).toBe(fingerprintOf(globalId))
    // The body is not in the manifest, and neither is anything about the trust or the sources of the memory.
    const raw = JSON.stringify(page)
    expect(raw).not.toContain('我早上喝咖啡')
    expect(raw).not.toContain('sourceRefs')
    expect(raw).not.toContain('sourceTrust')
    expect(raw).not.toContain('pending_human_confirm')
  })

  it('keeps the candidates out of the downlink', async () => {
    // A proposal that waits for a person is not a memory: it is in no manifest and in no body.
    const submitted = control.submitMemoryCandidate({ content: '还在等待审核的事实', scopeType: 'node_env',
      scopeId: `node:${PHONE.nodeId}` })
    expect(submitted.ok).toBe(true)
    expect(control.memoryCandidatesForOperator({ status: 'queued' }).total).toBe(1)

    const page = await manifestPage()
    expect(page.entries.map(entry => entry.memoryId).sort()).toEqual([globalId, phoneEnvId, projectMemoryId].sort())
    expect(JSON.stringify(page)).not.toContain('还在等待审核的事实')
  })

  it('pages the manifest in the order of the server', async () => {
    insertMemories(300)
    const first = await manifestPage()
    expect(first.entries).toHaveLength(256)
    expect(first.nextAfter).toBe(first.entries[255]!.memoryId)
    // The order is the binary order of the memory ids, and it is the server's own.
    const ids = first.entries.map(entry => entry.memoryId)
    expect(ids).toEqual([...ids].sort())

    const second = await manifestPage(`?snapshot=${encodeURIComponent(first.snapshot)}`
      + `&after=${encodeURIComponent(first.nextAfter!)}`)
    expect(second.snapshot).toBe(first.snapshot)
    expect(second.entries).toHaveLength(47)
    // The last page names no further page.
    expect(second.nextAfter).toBeUndefined()
    // And the two pages together are every memory the device may read, once each and in one order.
    const whole = [...first.entries, ...second.entries].map(entry => entry.memoryId)
    expect(whole).toHaveLength(303)
    expect(whole).toEqual([...whole].sort())
    expect(new Set(whole).size).toBe(303)
    expect(whole).toContain(globalId)
  })

  it('answers a conflict when a memory was deleted between the pages', async () => {
    const page = await manifestPage()
    const last = page.entries[page.entries.length - 1]!.memoryId

    // The person deletes one memory for good.
    const memory = control.memoryRecordForOperator(globalId)!
    const deleted = control.memoryDeleteByOperator({ memoryId: globalId, checksum: memory.checksum, reason: '测试删除' })
    expect(deleted.ok).toBe(true)

    // The page the device was about to ask for is a page of a world that is not there any more.
    const stale = await manifest(`?snapshot=${encodeURIComponent(page.snapshot)}&after=${encodeURIComponent(last)}`)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: 'snapshot_changed' })

    // The next round does not carry it, and nothing of it is left behind.
    const next = await manifestPage()
    expect(next.entries.map(entry => entry.memoryId)).not.toContain(globalId)
    expect(control.store.db.prepare('SELECT * FROM long_term_memories WHERE memory_id = ?').get(globalId)).toBeUndefined()
    expect(control.store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_tombstones'").get()).toBeUndefined()
  })

  it('answers a conflict when the authorization of a scope was taken away', async () => {
    const page = await manifestPage()
    const last = page.entries[page.entries.length - 1]!.memoryId

    // The work of the phone in that Project ends: the record that tied the device to it is gone.
    const session = control.sessions.get('worker-phone')!
    control.sessions.set('worker-phone', { ...session, revokedAt: AT })

    const stale = await manifest(`?snapshot=${encodeURIComponent(page.snapshot)}&after=${encodeURIComponent(last)}`)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: 'snapshot_changed' })

    // And the next round does not carry the memories of that Project any more.
    const next = await manifestPage()
    expect(next.entries.map(entry => entry.memoryId)).not.toContain(projectMemoryId)
    expect(next.entries.map(entry => entry.memoryId)).toContain(globalId)
  })

  it('fences changes to the exact text even when the stored fingerprint is unchanged', async () => {
    const id = approve('Weekly Review', 'user_global', 'global')
    const before = await manifestPage()
    const fingerprint = fingerprintOf(id)
    control.store.db.prepare('UPDATE long_term_memories SET content = ? WHERE memory_id = ?')
      .run('weekly review', id)
    expect(fingerprintOf(id)).toBe(fingerprint)
    const stale = await bodies(before.snapshot, [id])
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: 'snapshot_changed' })
    expect((await manifestPage()).entries).toEqual(before.entries)
  })

  it('refuses a body of another scope and hands out no partial answer', async () => {
    const page = await manifestPage()
    // A memory of another machine, of another Project and one that was never there are the same refusal.
    for (const memoryId of [desktopEnvId, otherProjectMemoryId, 'mem_never_existed']) {
      const refused = await bodies(page.snapshot, [memoryId])
      expect(refused.status).toBe(404)
      const answer = await refused.json() as Record<string, unknown>
      expect(answer).toMatchObject({ code: 'memory_not_found' })
      expect(answer.records).toBeUndefined()
    }
    // A batch that holds one body the device may read and one it may not is not answered at all.
    const mixed = await bodies(page.snapshot, [globalId, desktopEnvId])
    expect(mixed.status).toBe(404)
    expect((await mixed.json() as Record<string, unknown>).records).toBeUndefined()
  })

  it('hands out the bodies the device may read', async () => {
    const page = await manifestPage()
    const asked = await bodies(page.snapshot, [phoneEnvId, globalId])
    expect(asked.status).toBe(200)
    const batch = await asked.json() as { snapshot: string; records: readonly {
      memoryId: string; fingerprint: string; scopeType: string; scopeId: string; content: string }[] }
    expect(batch.snapshot).toBe(page.snapshot)
    // The order is the server's own, not the order the device asked for.
    expect(batch.records.map(record => record.memoryId)).toEqual([globalId, phoneEnvId])
    expect(batch.records[0]).toMatchObject({ fingerprint: fingerprintOf(globalId), scopeType: 'user_global',
      scopeId: 'global', content: '我早上喝咖啡' })
    expect(batch.records[1]!.content).toBe(contentOf(phoneEnvId))
    // The body carries nothing but the body: no trust, no sources and no state of the review.
    expect(Object.keys(batch.records[0]!).sort()).toEqual(['content', 'fingerprint', 'memoryId', 'scopeId', 'scopeType'])

    // The very same id asked for twice is one body.
    const twice = await bodies(page.snapshot, [globalId, globalId])
    expect(twice.status).toBe(200)
    expect((await twice.json() as { records: readonly unknown[] }).records).toHaveLength(1)
  })

  it('refuses a batch that is larger than it may be', async () => {
    insertMemories(65)
    const page = await manifestPage()
    const ids = page.entries.map(entry => entry.memoryId)
    expect(ids).toHaveLength(68)
    // Sixty-five ids are more than one request may carry.
    expect((await bodies(page.snapshot, ids.slice(0, 65))).status).toBe(400)
    // Sixty-four are not.
    const accepted = await bodies(page.snapshot, ids.slice(0, 64))
    expect(accepted.status).toBe(200)
    expect((await accepted.json() as { records: readonly unknown[] }).records).toHaveLength(64)
  })

  it('refuses a request that carries something this protocol does not know', async () => {
    const page = await manifestPage()
    // The query of the manifest is closed: the version of the view and the entry it continues after, and nothing else.
    expect((await manifest('?scopeType=user_global')).status).toBe(400)
    // The version and the cursor travel together.
    expect((await manifest(`?after=${encodeURIComponent(page.entries[0]!.memoryId)}`)).status).toBe(400)
    expect((await manifest(`?snapshot=${encodeURIComponent(page.snapshot)}`)).status).toBe(400)
    // A cursor that names no entry of the view is refused like any other malformed request.
    expect((await manifest(`?snapshot=${encodeURIComponent(page.snapshot)}&after=mem_never_existed`)).status).toBe(400)

    // The body of the request is closed as well: a device may not name a scope of its own making.
    const smuggled = await call(`/v1/nodes/${PHONE.nodeId}/memory/bodies`,
      { snapshot: page.snapshot, memoryIds: [globalId], scopeType: 'user_global' }, PHONE.token)
    expect(smuggled.status).toBe(400)
    // And a request that names no view at all is refused before anything is read.
    const nameless = await call(`/v1/nodes/${PHONE.nodeId}/memory/bodies`, { memoryIds: [globalId] }, PHONE.token)
    expect(nameless.status).toBe(400)
  })

  it('keeps the fingerprint and the version of the view across a restart', async () => {
    const page = await manifestPage()
    const fingerprint = page.entries.find(entry => entry.memoryId === globalId)!.fingerprint

    await control.close()
    await server?.close()

    // The control plane comes back on the same file.
    control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'),
      workspaceRoot: join(directory, 'workspaces'), nodeId: DESKTOP.nodeId, secret: SECRET,
      node: new InProcessPort(), nodes: registry, memoryMaintenanceEnabled: false })
    server = new ControlPlaneServer(control, { token: OPERATOR_TOKEN, viewerToken: VIEWER_TOKEN })
    url = (await server.listen(0)).url
    // The record that ties the phone to the Project is a record of the control plane, so it is written down again.
    control.sessions.set('worker-phone', { sessionId: 'worker-phone', projectId, role: 'worker',
      nodeId: PHONE.nodeId, workspace: join(directory, 'workspaces'), status: 'idle', toolProfile: 'worker',
      createdAt: AT, updatedAt: AT })

    // The version of the view is a fact about the data, so it is the very same one after the restart.
    const again = await manifestPage()
    expect(again.snapshot).toBe(page.snapshot)
    expect(again.entries.find(entry => entry.memoryId === globalId)!.fingerprint).toBe(fingerprint)
    // And the bodies of the view before the restart are still the bodies of that view.
    const asked = await bodies(page.snapshot, [globalId])
    expect(asked.status).toBe(200)
    expect((await asked.json() as { records: readonly { content: string }[] }).records[0]!.content).toBe('我早上喝咖啡')
  })
})
