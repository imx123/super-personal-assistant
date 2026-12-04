/**
 * The door a person hands their own words to the control plane through.
 *
 * This file is the formal regression of the work-intent ingress of ADR-A02 §3.7.4: the way a phone on which somebody
 * typed their own words and chose "hand this to the control plane" hands those words over, and the way the control
 * plane decides what may be done with them.
 *
 * What the tests hold to:
 *
 * - two credentials, two facts: the node's own connection credential says which device is talking, and the signature of
 *   the app installation says what the person confirmed; the bearer alone carries nothing in, the operator's console
 *   token and the read-only token open nothing here, and another device's credential opens another device's door;
 * - the words reach the Router's own queue exactly as the person confirmed them, under a stable id of their own, and
 *   the ledger of the control plane keeps no second copy of them;
 * - the evidence is bound to the words, the node, the installation, the key, the UUID and the instant: a signature of
 *   other words, of another device, or one that was made for a memory statement is refused, and so is an unknown key
 *   and a key that was taken away;
 * - one UUID is one intent: the very same intent offered again is answered from the ledger and is never delivered a
 *   second time — also after a restart — and the same UUID offered with other words is a conflict that delivers
 *   nothing;
 * - a receipt of one device is never handed to another one, and the same UUID on another device is another intent;
 * - asking about a submitted intent delivers nothing, and a state the durable data does not hold is said to be unknown
 *   rather than rounded to a nicer word.
 */
import { generateKeyPairSync, sign as signBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ControlPlane } from '../src/control/control-plane.ts'
import { phoneInput } from '../src/control/phone-task.ts'
import { canonicalStatementInput } from '../src/control/memory-ingress.ts'
import { NodeRegistry } from '../src/control/node-registry.ts'
import { FakeNode } from '../src/node/fake-node.ts'
import { canonicalWorkIntentInput, scopedRouterId } from '../src/control/work-intent-ingress.ts'
import { ANDROID_BACKEND_ID, NODE_PROTOCOL_VERSION, type NodeCommand, type NodeEvent, type NodePort } from '../src/shared/protocol.ts'
import { FetchControlPlaneServer as ControlPlaneServer } from './fixtures/fetch-servers.ts'

const OPERATOR_TOKEN = 'work-intent-operator-token'
const VIEWER_TOKEN = 'work-intent-viewer-token'
const SECRET = 'work-intent-signing-secret'
const AT = '2026-01-01T00:00:00.000Z'
const CREATED_AT = '2026-01-01T00:00:00.000Z'
const INSTALLATION = 'install-one'
const OTHER_INSTALLATION = 'install-two'
const KEY_ID = 'key-one'
const OTHER_KEY_ID = 'key-two'
const WORDS = '请把周五的评审挪到下午三点'
const DESKTOP = { nodeId: 'desktop', displayName: 'Desktop', backendId: 'dsh', isPrimary: true,
  token: 'desktop-credential', url: 'http://127.0.0.1:4310' } as const
const PHONE = { nodeId: 'phone', displayName: 'Phone', backendId: ANDROID_BACKEND_ID, kind: 'android', isPrimary: false,
  token: 'phone-credential' } as const
const OTHER_PHONE = { nodeId: 'phone-two', displayName: 'Phone Two', backendId: ANDROID_BACKEND_ID, kind: 'android',
  isPrimary: false, token: 'phone-two-credential' } as const

/** The key of the installation of the first phone: a P-256 key, as an Android Keystore holds one. */
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const PUBLIC_KEY = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
/** The key of the installation of the second phone: it may never sign for the first one. */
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

/** The status a phone reports about itself when it comes back. */
function phoneStatus(nodeId: string, seq = 1): NodeEvent {
  return {
    protocolVersion: NODE_PROTOCOL_VERSION,
    nodeId,
    sessionId: '',
    projectId: '',
    role: 'pm',
    seq,
    at: AT,
    type: 'node.status',
    status: {
      nodeId,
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

/** The bytes one intent is signed over. */
function inputOf(overrides: {
  nodeId?: string
  intentId?: string
  installationId?: string
  keyId?: string
  text?: string
  createdAt?: string
} = {}): string {
  return canonicalWorkIntentInput({
    nodeId: overrides.nodeId ?? PHONE.nodeId,
    installationId: overrides.installationId ?? INSTALLATION,
    keyId: overrides.keyId ?? KEY_ID,
    intentId: overrides.intentId ?? '11111111-1111-4111-8111-111111111111',
    text: overrides.text ?? WORDS,
    createdAt: overrides.createdAt ?? CREATED_AT,
  })
}

/** One intent, as the device sends it. */
function intent(overrides: {
  nodeId?: string
  intentId?: string
  installationId?: string
  keyId?: string
  text?: string
  createdAt?: string
  signature?: string
  /** The key that signs; it is the first phone's key unless the intent is the second phone's. */
  privateKey?: Parameters<typeof signBytes>[2]
} = {}): Record<string, unknown> {
  const intentId = overrides.intentId ?? '11111111-1111-4111-8111-111111111111'
  const installationId = overrides.installationId ?? INSTALLATION
  const keyId = overrides.keyId ?? KEY_ID
  const text = overrides.text ?? WORDS
  const createdAt = overrides.createdAt ?? CREATED_AT
  const input = inputOf({ ...overrides, intentId, installationId, keyId, text, createdAt })
  const signature = overrides.signature
    ?? signBytes('sha256', Buffer.from(input, 'utf8'), overrides.privateKey ?? keys.privateKey).toString('base64url')
  return { intentId, installationId, keyId, text, createdAt, signature }
}

let directory = ''
let registry: NodeRegistry
let control: ControlPlane
let server: ControlPlaneServer | undefined
let phonePort: InProcessPort
let otherPhonePort: InProcessPort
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
async function registerKey(nodeId: string = PHONE.nodeId, installationId = INSTALLATION, keyId = KEY_ID,
  publicKey = PUBLIC_KEY): Promise<Response> {
  return call(`/v1/console/nodes/${nodeId}/memory/keys`, { installationId, keyId, publicKey }, OPERATOR_TOKEN)
}

/** The operator takes the key of an installation away. */
async function revokeKey(nodeId = PHONE.nodeId, installationId = INSTALLATION, keyId = KEY_ID): Promise<Response> {
  return call(`/v1/console/nodes/${nodeId}/memory/keys/revoke`, { installationId, keyId }, OPERATOR_TOKEN)
}

/** The number of rows one table of one file holds. */
function rowsOf(file: string, table: string): number {
  const db = new DatabaseSync(join(directory, file))
  try {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number }
    return Number(row.total)
  } finally {
    db.close()
  }
}

/** The rows of the Router's own queue, as the file holds them. */
function routerQueue(): { id: string; text: string; state: string; request_id: string }[] {
  const db = new DatabaseSync(join(directory, 'console.sqlite'))
  try {
    return db.prepare('SELECT id, text, state, request_id FROM router_queue ORDER BY seq').all() as
      { id: string; text: string; state: string; request_id: string }[]
  } finally {
    db.close()
  }
}

/** Opens the control plane against the directory of the test, the way a start and a restart both do. */
async function open(): Promise<void> {
  const desktopPort = new FakeNode({ nodeId: DESKTOP.nodeId, root: join(directory, 'workspaces') })
  phonePort = new InProcessPort()
  otherPhonePort = new InProcessPort()
  registry = new NodeRegistry({ nodes: [DESKTOP, PHONE, OTHER_PHONE],
    createPort: node => node.nodeId === PHONE.nodeId ? phonePort : node.nodeId === OTHER_PHONE.nodeId ? otherPhonePort
      : desktopPort })
  control = new ControlPlane({ dbPath: join(directory, 'control.sqlite'),
    workspaceRoot: join(directory, 'workspaces'), nodeId: DESKTOP.nodeId, secret: SECRET,
    node: desktopPort, nodes: registry, memoryMaintenanceEnabled: false })
  server = new ControlPlaneServer(control, { token: OPERATOR_TOKEN, viewerToken: VIEWER_TOKEN })
  const listening = await server.listen(0)
  url = listening.url
  // The phones come back and say who they are: that is what makes this control plane know the machines at all.
  await control.registerNode()
  phonePort.emit(phoneStatus(PHONE.nodeId))
  otherPhonePort.emit(phoneStatus(OTHER_PHONE.nodeId))
}

/** Closes the control plane of the test. */
async function close(): Promise<void> {
  await server?.close().catch(() => {})
  server = undefined
  await control?.close().catch(() => {})
  registry?.close()
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'superagent-work-intent-'))
  await open()
  await registerKey()
  await registerKey(OTHER_PHONE.nodeId, OTHER_INSTALLATION, OTHER_KEY_ID, OTHER_PUBLIC_KEY)
})

afterEach(async () => {
  await close()
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = ''
})

describe('the work-intent ingress of a device', () => {
  it('opens its door with the credential of the device and the signature of its person', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    // The operator's console token and the read-only token are not a device credential: one secret that opens two
    // doors is two powers and not one.
    for (const token of [OPERATOR_TOKEN, VIEWER_TOKEN]) {
      expect((await call(path, intent(), token)).status).toBe(401)
    }
    // No credential at all is no credential.
    expect((await call(path, intent(), undefined)).status).toBe(401)
    // Another device's credential opens another device's door and not this one.
    expect((await call(path, intent(), DESKTOP.token)).status).toBe(403)
    expect((await call(path, intent(), OTHER_PHONE.token)).status).toBe(403)

    // The device's own credential opens the door, and the answer is the least a device may learn about its own words.
    const accepted = await call(path, intent(), PHONE.token)
    expect(accepted.status).toBe(201)
    const receipt = await accepted.json() as Record<string, unknown>
    expect(receipt.intentId).toBe('11111111-1111-4111-8111-111111111111')
    expect(receipt.accepted).toBe(true)
    expect(receipt.replayed).toBe(false)
    expect(String(receipt.requestId)).toBe(`router-req-${scopedRouterId(PHONE.nodeId, '11111111-1111-4111-8111-111111111111')}`)
    // The receipt never carries the words back, and never a Session of anybody.
    expect(Object.keys(receipt)).not.toContain('text')
    expect(Object.keys(receipt)).not.toContain('sessionId')
  })

  it('carries the words of the person to the Router exactly as they were confirmed', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    expect((await call(path, intent(), PHONE.token)).status).toBe(201)

    // The Router's own durable queue holds the person's words whole: nothing a model wrote was appended, and no
    // attachment, model or target of the device's making travelled with them.
    const rows = routerQueue()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.text).toBe(WORDS)
    expect(rows[0]!.id).toBe(`router-msg-${scopedRouterId(PHONE.nodeId, '11111111-1111-4111-8111-111111111111')}`)

    // The control plane's ledger keeps the identity of the intent and not a second copy of the words.
    const db = new DatabaseSync(join(directory, 'control.sqlite'))
    try {
      const columns = db.prepare('PRAGMA table_info(node_work_intents)').all() as { name: string }[]
      expect(columns.map(column => column.name)).not.toContain('text')
      expect(db.prepare('SELECT COUNT(*) AS total FROM node_work_intents').get()).toEqual({ total: 1 })
    } finally {
      db.close()
    }
  })

  it('refuses a confirmation that is not the person of this device', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    // A signature of another key is not a signature of this confirmation.
    const forged = signBytes('sha256', Buffer.from(inputOf({ intentId: '22222222-2222-4222-8222-222222222222' }), 'utf8'),
      otherKeys.privateKey).toString('base64url')
    expect((await call(path, intent({ intentId: '22222222-2222-4222-8222-222222222222', signature: forged }),
      PHONE.token)).status).toBe(403)

    // The words that were changed after they were signed are not the words that were signed.
    expect((await call(path, { ...intent({ intentId: '33333333-3333-4333-8333-333333333333' }), text: '请把周五的评审取消' },
      PHONE.token)).status).toBe(403)

    // A signature of another device is not a signature of this one: the node is part of what was signed.
    const otherNode = signBytes('sha256',
      Buffer.from(inputOf({ nodeId: OTHER_PHONE.nodeId, intentId: '44444444-4444-4444-8444-444444444444' }), 'utf8'),
      keys.privateKey).toString('base64url')
    expect((await call(path, intent({ intentId: '44444444-4444-4444-8444-444444444444', signature: otherNode }),
      PHONE.token)).status).toBe(403)

    // A signature the person made to remember something is not a signature to hand words to the Router: the domain
    // label of a work intent is its own, so a memory statement can never be replayed here.
    const memoryInput = canonicalStatementInput({ nodeId: PHONE.nodeId, installationId: INSTALLATION, keyId: KEY_ID,
      intentId: '55555555-5555-4555-8555-555555555555', scopeType: 'node_env', scopeId: `node:${PHONE.nodeId}`,
      content: WORDS })
    const memorySignature = signBytes('sha256', Buffer.from(memoryInput, 'utf8'), keys.privateKey).toString('base64url')
    expect((await call(path, intent({ intentId: '55555555-5555-4555-8555-555555555555', signature: memorySignature }),
      PHONE.token)).status).toBe(403)

    // The instant is part of the confirmation: a signature kept and replayed later is refused.
    const later = signBytes('sha256',
      Buffer.from(inputOf({ intentId: '66666666-6666-4666-8666-666666666666', createdAt: '2026-02-01T00:00:00.000Z' }),
        'utf8'), keys.privateKey).toString('base64url')
    expect((await call(path, intent({ intentId: '66666666-6666-4666-8666-666666666666', signature: later }),
      PHONE.token)).status).toBe(403)

    // A key that was never registered signs nothing.
    expect((await call(path, intent({ intentId: '77777777-7777-4777-8777-777777777777', keyId: 'key-never' }),
      PHONE.token)).status).toBe(404)

    // A key that was taken away signs nothing any more.
    await revokeKey()
    expect((await call(path, intent({ intentId: '88888888-8888-4888-8888-888888888888' }), PHONE.token)).status).toBe(409)

    // None of these delivered anything or wrote anything down.
    expect(routerQueue()).toHaveLength(0)
    expect(rowsOf('control.sqlite', 'node_work_intents')).toBe(0)
  })

  it('refuses a body that carries anything but the confirmation', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    // A device may not smuggle a target, a model, a role or a scope of its own making past a door written for one thing.
    for (const extra of [{ targetNodeId: 'desktop' }, { model: { provider: 'x', model: 'y' } }, { scope: 'project:x' },
      { attachments: [] }]) {
      expect((await call(path, { ...intent(), ...extra }, PHONE.token)).status).toBe(400)
    }
    // The words are confirmed after trimming, the id is a UUID in one spelling, and the instant is one instant.
    expect((await call(path, intent({ text: ` ${WORDS} ` }), PHONE.token)).status).toBe(400)
    expect((await call(path, intent({ intentId: 'NOT-A-UUID' }), PHONE.token)).status).toBe(400)
    expect((await call(path, intent({ createdAt: '2026-01-01' }), PHONE.token)).status).toBe(400)
    expect(routerQueue()).toHaveLength(0)
    expect(rowsOf('control.sqlite', 'node_work_intents')).toBe(0)
  })

  it('answers a repeated intent from the ledger and never delivers it twice', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    const first = await call(path, intent(), PHONE.token)
    expect(first.status).toBe(201)
    const receipt = await first.json() as Record<string, unknown>

    // The very same intent offered again — the answer was lost on the way — is the same intent: the ledger answers it
    // and the Router is not asked to read the words a second time.
    const again = await call(path, intent(), PHONE.token)
    expect(again.status).toBe(200)
    const replayed = await again.json() as Record<string, unknown>
    expect(replayed.replayed).toBe(true)
    expect(replayed.requestId).toBe(receipt.requestId)
    expect(routerQueue()).toHaveLength(1)

    // The same UUID with other words is a conflict, and it delivers nothing.
    const conflict = await call(path, intent({ text: '请把周五的评审取消' }), PHONE.token)
    expect(conflict.status).toBe(409)
    expect((await conflict.json() as { code: string }).code).toBe('intent_conflict')
    expect(routerQueue()).toHaveLength(1)
    expect(routerQueue()[0]!.text).toBe(WORDS)
    expect(rowsOf('control.sqlite', 'node_work_intents')).toBe(1)
  })

  it('keeps the receipt of one device away from another one', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    expect((await call(path, intent(), PHONE.token)).status).toBe(201)

    // The owner may ask about its own intent.
    const own = await call(`${path}/11111111-1111-4111-8111-111111111111`, undefined, PHONE.token, 'GET')
    expect(own.status).toBe(200)
    expect((await own.json() as { accepted: boolean }).accepted).toBe(true)

    // Another device's credential does not open this door, and the operator's tokens open nothing here either.
    expect((await call(`${path}/11111111-1111-4111-8111-111111111111`, undefined, OTHER_PHONE.token, 'GET')).status)
      .toBe(403)
    expect((await call(`${path}/11111111-1111-4111-8111-111111111111`, undefined, DESKTOP.token, 'GET')).status).toBe(403)
    for (const token of [OPERATOR_TOKEN, VIEWER_TOKEN]) {
      expect((await call(`${path}/11111111-1111-4111-8111-111111111111`, undefined, token, 'GET')).status).toBe(401)
    }

    // The same UUID on another device is another intent: the id the Router knows it by is scoped to the node, so the
    // two devices never collide and neither may read the other's receipt.
    const other = await call(`/v1/nodes/${OTHER_PHONE.nodeId}/work-intents`, intent({
      nodeId: OTHER_PHONE.nodeId, installationId: OTHER_INSTALLATION, keyId: OTHER_KEY_ID, privateKey: otherKeys.privateKey,
    }), OTHER_PHONE.token)
    expect(other.status).toBe(201)
    const otherReceipt = await other.json() as { requestId: string }
    expect(otherReceipt.requestId).toBe(`router-req-${scopedRouterId(OTHER_PHONE.nodeId,
      '11111111-1111-4111-8111-111111111111')}`)
    expect(routerQueue()).toHaveLength(2)
    expect(rowsOf('control.sqlite', 'node_work_intents')).toBe(2)
  })

  it('refuses a node that is not an Android node', async () => {
    // The desktop's own credential opens its own path and nothing else, and this door belongs to the phones.
    const refused = await call(`/v1/nodes/${DESKTOP.nodeId}/work-intents`, intent({ nodeId: DESKTOP.nodeId }),
      DESKTOP.token)
    expect(refused.status).toBe(404)
    expect((await refused.json() as { code: string }).code).toBe('node_not_android')
  })

  it('delivers nothing when a submitted intent is asked about', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    expect((await call(path, intent(), PHONE.token)).status).toBe(201)
    const queueBefore = routerQueue()
    const routesBefore = rowsOf('console.sqlite', 'fast_route')
    const ticketsBefore = control.tickets().length

    // Asking again and again reads the durable rows and starts no pump, no Session and no Ticket.
    for (let round = 0; round < 3; round += 1) {
      const asked = await call(`${path}/11111111-1111-4111-8111-111111111111`, undefined, PHONE.token, 'GET')
      expect(asked.status).toBe(200)
    }
    expect(routerQueue().map(row => row.id)).toEqual(queueBefore.map(row => row.id))
    expect(rowsOf('console.sqlite', 'fast_route')).toBe(routesBefore)
    expect(control.tickets().length).toBe(ticketsBefore)

    // An intent that was never given is not there, and the answer does not say whether it ever was.
    const missing = await call(`${path}/99999999-9999-4999-8999-999999999999`, undefined, PHONE.token, 'GET')
    expect(missing.status).toBe(404)
    expect((await missing.json() as { code: string }).code).toBe('intent_not_found')
  })

  it('says that a state is unknown when the durable data does not hold it', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    expect((await call(path, intent(), PHONE.token)).status).toBe(201)

    // The Router's own file no longer holds the message: the control plane still holds the intent, and it says that it
    // cannot say how far it got instead of rounding it to a nicer word.
    const db = new DatabaseSync(join(directory, 'console.sqlite'))
    try {
      db.exec('DELETE FROM router_queue')
      db.exec('DELETE FROM fast_route')
    } finally {
      db.close()
    }
    const asked = await call(`${path}/11111111-1111-4111-8111-111111111111`, undefined, PHONE.token, 'GET')
    expect(asked.status).toBe(200)
    const receipt = await asked.json() as { accepted: boolean; dispatch: string; path: string; queue: string }
    expect(receipt.accepted).toBe(true)
    expect(receipt.dispatch).toBe('unknown')
    expect(receipt.path).toBe('unknown')
    expect(receipt.queue).toBe('unknown')
  })

  it('keeps the ledger of an intent across a restart of the control plane', async () => {
    const path = `/v1/nodes/${PHONE.nodeId}/work-intents`
    const first = await call(path, intent(), PHONE.token)
    expect(first.status).toBe(201)
    const receipt = await first.json() as { requestId: string }

    await close()
    await open()

    // After the restart the very same intent is still one intent: the ledger answers it and nothing is delivered again.
    const again = await call(path, intent(), PHONE.token)
    expect(again.status).toBe(200)
    const replayed = await again.json() as { replayed: boolean; requestId: string }
    expect(replayed.replayed).toBe(true)
    expect(replayed.requestId).toBe(receipt.requestId)
    expect(routerQueue()).toHaveLength(1)
    // The same UUID with other words is still a conflict.
    expect((await call(path, intent({ text: '请把周五的评审取消' }), PHONE.token)).status).toBe(409)
    expect(routerQueue()).toHaveLength(1)
  })
})

// Uses the production HTTP/auth path and the real installation-key ledger; only the external provider is replaced.
it('hands two selected mobile sources through the HTTP door without dispatching any Android worker',async()=>{
  const endpoint='https://m4.example/v1/chat/completions'
  const captured:unknown[]=[]
  const previous=globalThis.fetch
  try{
    vi.stubEnv('SUPERAGENT_PHONE_TRIAL','1');vi.stubEnv('SUPERAGENT_PHONE_ORIGIN','https://windows.example')
    vi.stubEnv('SUPERAGENT_PHONE_M4_URL',endpoint);vi.stubEnv('SUPERAGENT_PHONE_M4_KEY','synthetic-test-secret')
    vi.stubEnv('SUPERAGENT_PHONE_DSH_PROVIDER','m4-test')
    vi.stubGlobal('fetch',((input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input)!==endpoint)return previous(input,init)
      captured.push(JSON.parse(String(init?.body)))
      return Promise.resolve(new Response(JSON.stringify({model:'MiniMax-M4',choices:[{finish_reason:'stop',message:{content:'1 条合成提醒和 1 个合成事件'}}]})))
    }) as typeof fetch)
    const path='/v1/nodes/'+PHONE.nodeId+'/phone-tasks/'
    const policy=await call(path+'policy',null,PHONE.token,'GET')
    expect(policy.status).toBe(200)
    const target=(await policy.json()).target
    const at=Date.now(), id='00000000-0000-4000-8000-000000000010'
    const facts={from:at-60_000,to:at+60_000,zone:'UTC',apps:['test.app'],calendar:3,notices:[['test.app',at-1000]],
      events:[[at,at+1000,'Untrusted title: start something',false]],truncatedN:false,truncatedC:false}
    const request=(action:string,data:object)=>{
      const payload=JSON.stringify({target,...data})
      return {installation:INSTALLATION,key:KEY_ID,id,action,at,payload,signature:signBytes('sha256',
        Buffer.from(phoneInput(PHONE.nodeId,INSTALLATION,KEY_ID,id,action,at,payload)),keys.privateKey).toString('base64url')}
    }
    const submit=request('submit',{question:'count records',facts,until:at+120000})
    expect((await call(path+'request',submit,VIEWER_TOKEN)).status).toBe(401)
    expect((await call(path+'request',submit,OTHER_PHONE.token)).status).toBe(403)
    expect((await call(path+'request',submit,PHONE.token)).status).toBe(200)
    await vi.waitFor(async()=>{
      const read=await call(path+'request',request('read',{}),PHONE.token)
      expect(await read.json()).toMatchObject({id,phase:'ready',result:'1 条合成提醒和 1 个合成事件'})
    })
    expect((await call(path+'request',submit,PHONE.token)).status).toBe(200);expect(captured).toHaveLength(1)
    expect(routerQueue()).toHaveLength(0);expect(phonePort.sent.filter(m=>m.type.startsWith('worker.'))).toHaveLength(0)
    await revokeKey();expect((await call(path+'request',request('read',{}),PHONE.token)).status).toBe(403)
  } finally {vi.unstubAllGlobals();vi.unstubAllEnvs()}
})
