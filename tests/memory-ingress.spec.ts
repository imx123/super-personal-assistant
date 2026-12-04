/**
 * The door a device sends its memory candidates through.
 *
 * This file is the formal regression of the ingress of ADR-A03: the way a phone that the person confirmed something on
 * hands that something to the control plane, and the way the control plane decides what may be written with it.
 *
 * What the tests hold to:
 *
 * - two credentials, two facts: the node's own connection credential says which device is talking, and the signature of
 *   the app installation says what the person confirmed; neither opens the door on its own, the operator's console
 *   token and the read-only token open nothing here, and another device's credential opens another device's door;
 * - the evidence is bound to the words: a signature of another text, of another scope or of another device is refused,
 *   and so is a tampered one, an unknown one and a revoked one;
 * - a fact about a machine is a fact about the machine that stated it, and a fact about a Project is a fact about a
 *   Project the control plane's own records tie to that device; everything else is refused, and the refusal says which
 *   boundary it was;
 * - one intent is one fact: the very same intent offered again is answered with the very same receipt — before and
 *   after a restart of the control plane — and the same intent offered with other words is a conflict that writes
 *   nothing;
 * - an installation that is no longer the current one may only fetch the receipt it already received; its old evidence
 *   may not buy a second statement;
 * - a statement about the person waits for a person, an observation from outside stays an observation, and the raw
 *   payload of a third party is never taken for a fact;
 * - the source, the candidate and the receipt are written together: a candidate that could not be written takes its
 *   source and its receipt with it;
 * - a receipt is not a review: the review door answers what was decided about one intent of one device — pending,
 *   approved, rejected or unknown — to that device and that installation alone, and it never says that a candidate
 *   was received;
 * - the permanent deletion of a memory takes the copies of those words with it: no fingerprint of a deleted fact is
 *   left in the file.
 */
import { generateKeyPairSync, sign as signBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ControlPlane } from '../src/control/control-plane.ts'
import { canonicalStatementInput } from '../src/control/memory-ingress.ts'
import { NodeRegistry } from '../src/control/node-registry.ts'
import { ANDROID_BACKEND_ID, NODE_PROTOCOL_VERSION, type NodeCommand, type NodeEvent, type NodePort } from '../src/shared/protocol.ts'
import { FetchControlPlaneServer as ControlPlaneServer } from './fixtures/fetch-servers.ts'

const OPERATOR_TOKEN = 'memory-ingress-operator-token'
const VIEWER_TOKEN = 'memory-ingress-viewer-token'
const SECRET = 'memory-ingress-signing-secret'
const AT = '2026-01-01T00:00:00.000Z'
const INSTALLATION = 'install-one'
const OTHER_INSTALLATION = 'install-two'
const KEY_ID = 'key-one'
const DESKTOP = { nodeId: 'desktop', displayName: 'Desktop', backendId: 'dsh', isPrimary: true,
  token: 'desktop-credential', url: 'http://127.0.0.1:4310' } as const
const PHONE = { nodeId: 'phone', displayName: 'Phone', backendId: ANDROID_BACKEND_ID, kind: 'android', isPrimary: false,
  token: 'phone-credential' } as const

/** The key of the installation: a P-256 key, as an Android Keystore holds one. */
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
/** The public key of that installation, in the form the operator registers it in. */
const PUBLIC_KEY = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
/** Another key: the one of a device that may not sign for this one. */
const otherKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const OTHER_PUBLIC_KEY = otherKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')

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

/** One statement, as the device sends it. */
function statement(overrides: {
  intentId?: string
  installationId?: string
  keyId?: string
  scopeType?: string
  scopeId?: string
  content?: string
  signature?: string
} = {}): Record<string, unknown> {
  const intentId = overrides.intentId ?? 'intent-one'
  const installationId = overrides.installationId ?? INSTALLATION
  const keyId = overrides.keyId ?? KEY_ID
  const scopeType = overrides.scopeType ?? 'node_env'
  const scopeId = overrides.scopeId ?? `node:${PHONE.nodeId}`
  const content = overrides.content ?? '我早上喝咖啡'
  const input = canonicalStatementInput({ nodeId: PHONE.nodeId, installationId, keyId, intentId, scopeType, scopeId,
    content })
  return {
    intentId,
    installationId,
    keyId,
    scope: { type: scopeType, id: scopeId },
    content,
    signature: overrides.signature ?? signBytes('sha256', Buffer.from(input, 'utf8'), keys.privateKey).toString('base64url'),
    source: { kind: 'user_statement' },
  }
}

/** One observation, as the device names it. */
function observation(intentId: string, dispositionId: string, installationId = INSTALLATION): Record<string, unknown> {
  return {
    intentId,
    installationId,
    scope: { type: 'node_env', id: `node:${PHONE.nodeId}` },
    source: { kind: 'external_event', dispositionId },
  }
}

let directory = ''
let registry: NodeRegistry
let control: ControlPlane
let server: ControlPlaneServer | undefined
let phonePort: InProcessPort
let url = ''

/** One request to the control plane, with the credential of the caller. */
async function call(path: string, body: unknown, token?: string, method = 'POST'): Promise<Response> {
  return fetch(`${url}${path}`, {
    method,
    headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  })
}

/** The operator registers the key of an installation. */
async function registerKey(installationId = INSTALLATION, keyId = KEY_ID, publicKey = PUBLIC_KEY): Promise<Response> {
  return call(`/v1/console/nodes/${PHONE.nodeId}/memory/keys`, { installationId, keyId, publicKey }, OPERATOR_TOKEN)
}

/** The operator takes the key of an installation away. */
async function revokeKey(installationId = INSTALLATION, keyId = KEY_ID): Promise<Response> {
  return call(`/v1/console/nodes/${PHONE.nodeId}/memory/keys/revoke`, { installationId, keyId }, OPERATOR_TOKEN)
}

/** The number of rows one table of the ingress holds. */
function rowsOf(table: string): number {
  const db = new DatabaseSync(join(directory, 'control.sqlite'))
  try {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number }
    return Number(row.total)
  } finally {
    db.close()
  }
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'superagent-memory-ingress-'))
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
  await registerKey()
})

afterEach(async () => {
  await server?.close().catch(() => {})
  server = undefined
  await control?.close().catch(() => {})
  registry?.close()
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('the memory ingress of a device', () => {
  it('opens its doors with the credential of the device alone', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    // The operator's console token and the read-only token are not a device credential: one secret that opens two doors
    // is two powers and not one.
    for (const token of [OPERATOR_TOKEN, VIEWER_TOKEN]) {
      expect((await call(path, statement(), token)).status).toBe(401)
    }
    // No credential at all is no credential.
    expect((await call(path, statement(), undefined)).status).toBe(401)
    // Another device's credential opens another device's door and not this one.
    expect((await call(path, statement(), DESKTOP.token)).status).toBe(403)

    // The device's own credential opens the door, and the answer is the least a device may learn about its candidate.
    const accepted = await call(path, statement(), PHONE.token)
    expect(accepted.status).toBe(201)
    const receipt = await accepted.json() as Record<string, unknown>
    expect(receipt).toEqual({ intentId: 'intent-one', status: 'queued', duplicate: false })
    // The receipt never carries the text of the candidate, its sources or the candidate itself.
    expect(Object.keys(receipt).sort()).toEqual(['duplicate', 'intentId', 'status'])
  })

  it('accepts only the words the person confirmed', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    // A signature of another key is not a signature of this statement.
    const wrong = canonicalStatementInput({ nodeId: PHONE.nodeId, installationId: INSTALLATION, keyId: KEY_ID,
      intentId: 'intent-wrong', scopeType: 'node_env', scopeId: `node:${PHONE.nodeId}`, content: '我早上喝咖啡' })
    const forged = signBytes('sha256', Buffer.from(wrong, 'utf8'), otherKeys.privateKey).toString('base64url')
    expect((await call(path, statement({ intentId: 'intent-wrong', signature: forged }), PHONE.token)).status).toBe(403)

    // The text that was changed after it was signed is not the text that was signed.
    const tampered = statement({ intentId: 'intent-tampered' })
    expect((await call(path, { ...tampered, content: '我早上喝茶' }, PHONE.token)).status).toBe(403)

    // A key that was never registered signs nothing.
    expect((await call(path, statement({ intentId: 'intent-unknown', keyId: 'key-never' }), PHONE.token)).status).toBe(404)

    // A key that was taken away signs nothing any more.
    await revokeKey()
    expect((await call(path, statement({ intentId: 'intent-revoked' }), PHONE.token)).status).toBe(409)

    // None of these wrote anything down.
    expect(rowsOf('memory_ingress_intents')).toBe(0)
    expect(rowsOf('memory_ingress_sources')).toBe(0)
  })

  it('refuses a statement about another machine and about another scope', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    // A fact about a machine is a fact about the machine that stated it.
    expect((await call(path, statement({ intentId: 'intent-other-machine',
      scopeType: 'node_env', scopeId: 'node:desktop' }), PHONE.token)).status).toBe(403)
    // A Ticket is not a scope of its own: a Ticket's detail is not a memory.
    expect((await call(path, statement({ intentId: 'intent-ticket',
      scopeType: 'ticket', scopeId: 'ticket-1' }), PHONE.token)).status).toBe(403)
    // A Project this control plane's records do not tie to that device may not be spoken about.
    expect((await call(path, statement({ intentId: 'intent-other-project',
      scopeType: 'project', scopeId: 'project:nothing' }), PHONE.token)).status).toBe(403)
    // A signature made for another scope is not a signature of this one: the scope is part of what was signed.
    const otherScope = canonicalStatementInput({ nodeId: PHONE.nodeId, installationId: INSTALLATION, keyId: KEY_ID,
      intentId: 'intent-scope', scopeType: 'user_global', scopeId: 'global', content: '我早上喝咖啡' })
    const signature = signBytes('sha256', Buffer.from(otherScope, 'utf8'), keys.privateKey).toString('base64url')
    expect((await call(path, statement({ intentId: 'intent-scope', signature }), PHONE.token)).status).toBe(403)
    expect(rowsOf('memory_ingress_intents')).toBe(0)
  })

  it('answers the very same intent with the very same receipt', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    const first = await call(path, statement(), PHONE.token)
    expect(first.status).toBe(201)
    const receipt = await first.json() as Record<string, unknown>

    // The very same intent again is the very same fact: the answer is the answer of the first time.
    const again = await call(path, statement(), PHONE.token)
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual(receipt)

    // The same intent with other words is a conflict of the record, and it writes nothing.
    const conflict = await call(path, statement({ content: '我晚上喝茶' }), PHONE.token)
    expect(conflict.status).toBe(409)
    expect(rowsOf('memory_ingress_intents')).toBe(1)

    // And the device may ask about its own intent afterwards.
    const asked = await call(`/v1/nodes/${PHONE.nodeId}/memory/candidates/intent-one`, undefined, PHONE.token, 'GET')
    expect(asked.status).toBe(200)
    expect(await asked.json()).toEqual(receipt)
    // An intent that was never given is not there, and the answer does not say more than that.
    const unknown = await call(`/v1/nodes/${PHONE.nodeId}/memory/candidates/intent-never`, undefined, PHONE.token, 'GET')
    expect(unknown.status).toBe(404)
  })

  it('finds the very same receipt after the control plane comes back', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    const first = await call(path, statement(), PHONE.token)
    expect(first.status).toBe(201)
    const receipt = await first.json() as Record<string, unknown>
    await control.close()
    await server?.close()

    // The control plane comes back on the same file and finds the very same receipt: the intent is a fact of the file.
    control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'),
      workspaceRoot: join(directory, 'workspaces'), nodeId: DESKTOP.nodeId, secret: SECRET,
      node: new InProcessPort(), nodes: registry, memoryMaintenanceEnabled: false })
    server = new ControlPlaneServer(control, { token: OPERATOR_TOKEN, viewerToken: VIEWER_TOKEN })
    url = (await server.listen(0)).url
    const again = await call(path, statement(), PHONE.token)
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual(receipt)
    // And the intent was written once, not twice.
    expect(rowsOf('memory_ingress_intents')).toBe(1)
  })

  it('lets an old installation fetch its receipt and nothing else', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    const first = await call(path, statement(), PHONE.token)
    expect(first.status).toBe(201)
    const receipt = await first.json() as Record<string, unknown>

    // The phone is reinstalled: the operator registers the key of the new installation, and the old one is retired.
    const registered = await registerKey(OTHER_INSTALLATION, 'key-two', PUBLIC_KEY)
    expect(registered.status).toBe(200)

    // The old installation may still fetch the receipt it already received: that intent is a fact of this control
    // plane and it is not written again.
    const replay = await call(path, statement(), PHONE.token)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(receipt)
    expect(rowsOf('memory_ingress_intents')).toBe(1)

    // Its old evidence may not buy a second statement: the installation is not the current one any more.
    const stale = await call(path, statement({ intentId: 'intent-of-the-old-one' }), PHONE.token)
    expect(stale.status).toBe(409)
    const resurrected = await registerKey(INSTALLATION, 'another-key-in-the-old-installation', OTHER_PUBLIC_KEY)
    expect(resurrected.status).toBe(409)
    expect(await resurrected.json()).toMatchObject({ code: 'installation_retired' })
    expect(rowsOf('memory_ingress_intents')).toBe(1)
  })

  it('lets a device state a fact about a Project its own records tie it to', async () => {
    const project = control.createProjectFromOperator('记忆项目', '测试用的项目')
    // The phone runs a Worker of that Project: that is the record of this control plane that gives the device the right
    // to speak about it.
    control.sessions.set('worker-phone', { sessionId: 'worker-phone', projectId: project.id, role: 'worker',
      nodeId: PHONE.nodeId, workspace: join(directory, 'workspaces'), status: 'idle', toolProfile: 'worker',
      createdAt: AT, updatedAt: AT })
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    const accepted = await call(path, statement({ intentId: 'intent-project',
      scopeType: 'project', scopeId: `project:${project.id}` }), PHONE.token)
    expect(accepted.status).toBe(201)
    // And a Project that no record of this control plane ties to that device may not be spoken about.
    const other = await call(path, statement({ intentId: 'intent-project-nothing',
      scopeType: 'project', scopeId: 'project:nothing' }), PHONE.token)
    expect(other.status).toBe(403)
    const worker = control.sessions.get('worker-phone')!
    control.sessions.set(worker.sessionId, { ...worker, revokedAt: AT })
    const revoked = await call(path, statement({ intentId: 'intent-project-revoked',
      scopeType: 'project', scopeId: `project:${project.id}` }), PHONE.token)
    expect(revoked.status).toBe(403)
    expect(rowsOf('memory_ingress_intents')).toBe(1)
  })

  it('keeps a statement about the person waiting for a person', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    const accepted = await call(path, statement({ intentId: 'intent-global',
      scopeType: 'user_global', scopeId: 'global' }), PHONE.token)
    expect(accepted.status).toBe(201)
    expect(await accepted.json()).toMatchObject({ status: 'pending_human_confirm' })

    // The candidate waits in the queue of the operator, and it waits for a person: it is not a memory yet.
    const queue = control.memoryCandidatesForOperator()
    expect(queue.total).toBe(1)
    expect(queue.rows[0]).toMatchObject({ status: 'pending_human_confirm', sourceTrust: 'operator_explicit' })
    // And it is not in force: no memory carries it.
    expect(control.memoryRecordsForOperator().total).toBe(0)
  })

  it('refuses the raw payload of a third party and keeps an observation an observation', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    // A device may not hand the text of an observation over: the observation carries no text at all.
    const withText = await call(path, { ...observation('intent-raw', 'disposition-1'), content: '第三方说了一句话' },
      PHONE.token)
    expect(withText.status).toBe(400)

    // A disposition this control plane does not hold proves nothing about this device.
    const unknown = await call(path, observation('intent-unknown-disposition', 'disposition-nope'), PHONE.token)
    expect(unknown.status).toBe(403)
    expect(rowsOf('memory_ingress_intents')).toBe(0)
  })

  it('uses the original destination of a delivered observation and keeps its source tainted', async () => {
    const db = new DatabaseSync(join(directory, 'control.sqlite'))
    try {
      const insert = db.prepare(`
        INSERT INTO external_event_dispositions
          (disposition_id, subscription_id, source_id, event_id, event_type, status, reason, at, attempt,
           delivered_node_id, delivered_project_id)
        VALUES (?, 'retargeted-subscription', 'fixture', ?, 'announcement', 'sent', '', ?, 1, ?, ?)
      `)
      insert.run('disposition-phone', 'event-phone', AT, PHONE.nodeId, '')
      insert.run('disposition-desktop', 'event-desktop', AT, DESKTOP.nodeId, '')
      insert.run('disposition-legacy', 'event-legacy', AT, '', '')
      insert.run('disposition-project', 'event-project', AT, PHONE.nodeId, 'other-project')
    } finally {
      db.close()
    }

    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    for (const id of ['disposition-desktop', 'disposition-legacy', 'disposition-project']) {
      expect((await call(path, observation(`intent-${id}`, id), PHONE.token)).status).toBe(403)
    }
    const accepted = await call(path, observation('intent-real-observation', 'disposition-phone'), PHONE.token)
    expect(accepted.status).toBe(201)
    expect(await accepted.json()).toMatchObject({ status: 'pending_human_confirm' })
    expect(control.memoryCandidatesForOperator().rows).toMatchObject([{
      sourceTrust: 'external_tainted', sourceRefs: [{ kind: 'external_event', id: 'disposition-phone', verified: true }],
    }])
    expect((await registerKey(OTHER_INSTALLATION, 'key-after-reinstall', OTHER_PUBLIC_KEY)).status).toBe(200)
    const stale = await call(path, observation('intent-old-observation', 'disposition-phone'), PHONE.token)
    expect(stale.status).toBe(409)
  })

  it('writes the source, the candidate and the receipt together', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    // A body that carries a path on a machine is refused by the memory service — after the source was registered.
    const refused = await call(path, statement({ intentId: 'intent-refused', content: 'C:\\Users\\Max\\notes.txt' }),
      PHONE.token)
    expect(refused.status).toBe(400)

    // Nothing of it is left behind: no source that vouches for nothing, and no receipt of a candidate that is not there.
    expect(rowsOf('memory_ingress_sources')).toBe(0)
    expect(rowsOf('memory_ingress_intents')).toBe(0)

    // And the intent is free: the same id may be offered again with words the control plane may keep.
    const accepted = await call(path, statement({ intentId: 'intent-refused', content: '我早上喝咖啡' }), PHONE.token)
    expect(accepted.status).toBe(201)
    expect(rowsOf('memory_ingress_sources')).toBe(1)
    expect(rowsOf('memory_ingress_intents')).toBe(1)
  })

  it('takes the copies of a deleted memory with it', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    const original = statement({ intentId: 'intent-to-delete' })
    expect((await call(path, original, PHONE.token)).status).toBe(201)
    expect(rowsOf('memory_ingress_sources')).toBe(1)
    expect(rowsOf('memory_ingress_intents')).toBe(1)

    // A person decides that the fact is one, and then that it is gone.
    const queued = control.memoryCandidatesForOperator().rows[0]!
    const decided = control.decideMemoryCandidate({ candidateId: queued.candidateId, decision: 'approve',
      checksum: queued.checksum })
    expect(decided.ok).toBe(true)
    const memoryId = decided.ok ? decided.memory?.memoryId ?? '' : ''
    expect(memoryId).not.toBe('')
    const memory = control.memoryRecordForOperator(memoryId)!
    const deleted = control.memoryDeleteByOperator({ memoryId, checksum: memory.checksum, reason: '测试删除' })
    expect(deleted.ok).toBe(true)

    expect(rowsOf('memory_ingress_sources')).toBe(0)
    const db = new DatabaseSync(join(directory, 'control.sqlite'))
    try {
      expect(db.prepare('SELECT * FROM memory_ingress_intents').get()).toMatchObject({
        node_id: PHONE.nodeId, intent_id: 'intent-to-delete', installation_id: '', key_id: '', digest: '',
        scope_type: '', scope_id: '', content_fingerprint: '', status: '', duplicate: 0, created_at: '',
      })
    } finally {
      db.close()
    }
    expect((await call(`${path}/intent-to-delete`, undefined, PHONE.token, 'GET')).status).toBe(404)
    const replay = await call(path, original, PHONE.token)
    expect(replay.status).toBe(410)
    expect(await replay.json()).toMatchObject({ code: 'intent_closed' })
    expect(control.memoryCandidatesForOperator().total).toBe(0)
    const statedAgain = await call(path, statement({ intentId: 'intent-freshly-confirmed' }), PHONE.token)
    expect(statedAgain.status).toBe(201)
    expect(control.memoryCandidatesForOperator().total).toBe(1)
  })

  it('registers only the source that the queued candidate actually uses', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    expect((await call(path, statement(), PHONE.token)).status).toBe(201)
    const other = await call(path, statement({ intentId: 'same-statement-new-intent' }), PHONE.token)
    expect(other.status).toBe(201)
    expect(await other.json()).toMatchObject({ duplicate: true })
    expect(rowsOf('memory_ingress_sources')).toBe(1)
    expect(rowsOf('memory_ingress_intents')).toBe(2)
  })

  it('refuses a key that is not a P-256 key of this installation', async () => {
    // The key of another curve is not a key this control plane reads.
    const other = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
    const wrongCurve = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
    expect((await registerKey(INSTALLATION, 'key-wrong-curve', wrongCurve)).status).toBe(400)
    // A text that is not a key at all is not a key either.
    expect((await registerKey(INSTALLATION, 'key-not-a-key', 'not-a-key')).status).toBe(400)
    // The key that is in force is untouched by the refusals.
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    expect((await call(path, statement({ intentId: 'intent-after-refusals' }), PHONE.token)).status).toBe(201)
  })

  it('refuses a request that carries a field this protocol does not know', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    // A device may not name its own role, its own trust or its own session.
    const smuggled = await call(path, { ...statement({ intentId: 'intent-smuggled' }), role: 'operator', trust: 'verified' },
      PHONE.token)
    expect(smuggled.status).toBe(400)
    // And it may not name a source of its own making either.
    const ownSource = await call(path, { ...statement({ intentId: 'intent-own-source' }),
      source: { kind: 'operator_explicit' } }, PHONE.token)
    expect(ownSource.status).toBe(400)
    expect(rowsOf('memory_ingress_intents')).toBe(0)
  })

  it('answers what was decided about an intent, and never that it was received', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    const review = (intentId: string, installationId = INSTALLATION) =>
      `${path}/${intentId}/review?installationId=${encodeURIComponent(installationId)}`
    expect((await call(path, statement(), PHONE.token)).status).toBe(201)

    // A receipt says that the candidate was received. The review says what was decided about it, and while nothing
    // was, it says that it waits — never that it passed.
    const waiting = await call(review('intent-one'), undefined, PHONE.token, 'GET')
    expect(waiting.status).toBe(200)
    expect(await waiting.json()).toEqual({ intentId: 'intent-one', state: 'pending' })

    // A person decides for it, and only then does the device learn that it was approved.
    const queued = control.memoryCandidatesForOperator().rows[0]!
    const decided = control.decideMemoryCandidate({ candidateId: queued.candidateId, decision: 'approve',
      checksum: queued.checksum })
    expect(decided.ok).toBe(true)
    const approved = await call(review('intent-one'), undefined, PHONE.token, 'GET')
    const reviewBody = await approved.json() as Record<string, unknown>
    expect(reviewBody).toEqual({ intentId: 'intent-one', state: 'approved' })

    // The answer is the state and nothing else: no text, no note of the reviewer, no id of a candidate or a memory.
    expect(Object.keys(reviewBody).sort()).toEqual(['intentId', 'state'])
  })

  it('says that a decision against an intent is a rejection', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    expect((await call(path, statement({ intentId: 'intent-refused' }), PHONE.token)).status).toBe(201)
    const queued = control.memoryCandidatesForOperator().rows[0]!
    const decided = control.decideMemoryCandidate({ candidateId: queued.candidateId, decision: 'reject',
      checksum: queued.checksum, note: '这条不对' })
    expect(decided.ok).toBe(true)

    const answer = await call(`${path}/intent-refused/review?installationId=${INSTALLATION}`, undefined, PHONE.token, 'GET')
    expect(answer.status).toBe(200)
    // The note of the reviewer stays with the control plane.
    expect(await answer.json()).toEqual({ intentId: 'intent-refused', state: 'rejected' })
  })

  it('says that the review of a fact that was already in the queue is unknown', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    expect((await call(path, statement(), PHONE.token)).status).toBe(201)
    // The very same words under a new intent: the control plane took the intent, and the fact was already there.
    const again = await call(path, statement({ intentId: 'same-statement-new-intent' }), PHONE.token)
    expect(await again.json()).toMatchObject({ duplicate: true })

    // The candidate that waits is not this device's own, so this door does not tell what became of it.
    const answer = await call(`${path}/same-statement-new-intent/review?installationId=${INSTALLATION}`, undefined,
      PHONE.token, 'GET')
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual({ intentId: 'same-statement-new-intent', state: 'unknown' })
  })

  it('opens the review of an intent to that device, that installation and no one else', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    expect((await call(path, statement(), PHONE.token)).status).toBe(201)
    const review = `${path}/intent-one/review?installationId=${INSTALLATION}`

    // The operator's console token, the read-only token and no credential at all are not a device credential.
    for (const token of [OPERATOR_TOKEN, VIEWER_TOKEN, undefined]) {
      expect((await call(review, undefined, token, 'GET')).status).toBe(401)
    }
    // Another device's credential opens another device's door and not this one.
    expect((await call(review, undefined, DESKTOP.token, 'GET')).status).toBe(403)
    // An intent that was never given, and an intent of another installation of this device, are answered the same way.
    expect((await call(`${path}/intent-never-given/review?installationId=${INSTALLATION}`, undefined, PHONE.token,
      'GET')).status).toBe(404)
    expect((await call(`${path}/intent-one/review?installationId=${OTHER_INSTALLATION}`, undefined, PHONE.token,
      'GET')).status).toBe(404)
    // A name that is not an id at all is not a question about an intent.
    expect((await call(`${path}/intent-one/review`, undefined, PHONE.token, 'GET')).status).toBe(400)
    // And the device's own credential with its own installation does open it.
    expect((await call(review, undefined, PHONE.token, 'GET')).status).toBe(200)
  })

  it('says nothing about the review of an intent whose memory was deleted', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/memory/candidates`
    expect((await call(path, statement({ intentId: 'intent-to-delete' }), PHONE.token)).status).toBe(201)
    const queued = control.memoryCandidatesForOperator().rows[0]!
    const decided = control.decideMemoryCandidate({ candidateId: queued.candidateId, decision: 'approve',
      checksum: queued.checksum })
    const memoryId = decided.ok ? decided.memory?.memoryId ?? '' : ''
    const memory = control.memoryRecordForOperator(memoryId)!
    expect(control.memoryDeleteByOperator({ memoryId, checksum: memory.checksum, reason: '测试删除' }).ok).toBe(true)

    // The intent is closed: the review door answers exactly as the receipt door does.
    const answer = await call(`${path}/intent-to-delete/review?installationId=${INSTALLATION}`, undefined, PHONE.token, 'GET')
    expect(answer.status).toBe(404)
  })
})
