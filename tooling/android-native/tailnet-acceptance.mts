import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto'
import { appendFileSync, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startControlPlane } from '../../src/control/start.ts'
import { FakeBackendAdapter } from '../../src/node/adapters/fake-backend-adapter.ts'
import { DshNodePort } from '../../src/node/dsh-port.ts'
import { startNodeHttpServer } from '../../src/node/http-server.ts'
import { ANDROID_BACKEND_ID, NODE_CAPABILITY_SESSION_INSPECT, type NodeEvent } from '../../src/shared/protocol.ts'

const bindAddress = process.env.SA_ANDROID_ACCEPTANCE_BIND ?? Object.entries(networkInterfaces()).find(
  ([name, addresses]) => /tailscale/i.test(name) && addresses?.some(item => tailnetIpv4(item.address)),
)?.[1]?.find(item => tailnetIpv4(item.address))?.address
const localFixture = bindAddress === '127.0.0.1' && process.env.SA_ANDROID_ACCEPTANCE_LOCAL_FIXTURE === '1'
assert.ok(bindAddress && (tailnetIpv4(bindAddress) || localFixture),
  'Connect Windows Tailscale first. No local Tailnet IPv4 address is available.')
assert.ok(Object.values(networkInterfaces()).flat().some(item => item?.address === bindAddress),
  'The requested listener address does not belong to this computer.')
const port = Number(process.env.SA_ANDROID_ACCEPTANCE_PORT ?? 8443)
assert.ok(Number.isInteger(port) && port >= (localFixture ? 0 : 1) && port <= 65_535, 'Invalid acceptance port')
const root = resolve(process.argv[2] ?? '.artifacts/android-tailnet-acceptance')
await mkdir(root, { recursive: true })
const runDir = await mkdtemp(join(root, 'run-'))
const keyPath = join(runDir, 'tls.key')
const certPath = join(runDir, 'tls.crt')
const pairingPath = join(runDir, 'pairing.txt')
const evidencePath = join(runDir, 'evidence.jsonl')
const runId = opaque(12)
const nodeId = `android-acceptance-${runId}`
const [nodeToken, controlToken, desktopToken] = [opaque(32), opaque(32), opaque(32)]
const steps: { id: string; state: 'pending' | 'running' | 'passed' | 'failed' | 'manual'; detail?: string }[] = [
  { id: 'register', state: 'pending', detail: '节点注册' },
  { id: 'worker', state: 'pending', detail: '派工和模型回合' },
  { id: 'report', state: 'pending', detail: 'Worker 结果报告' },
  { id: 'interrupt', state: 'pending', detail: '指定回合中断与会话复用' },
  { id: 'reconnect', state: 'pending', detail: '控制面断流与同进程重连' },
  { id: 'receipt', state: 'pending', detail: '停止回执与临时失败重投' },
  { id: 'lock', state: 'manual', detail: '长时锁屏、实际切网及 Doze 需要真机专项验收' },
  { id: 'recovery', state: 'manual', detail: '系统进程回收和前台服务配额需要真机专项验收' },
  { id: 'provider', state: 'manual', detail: '自动流程使用脚本化测试模型；真实模型需另验' },
]
let state: 'waiting' | 'running' | 'passed' | 'failed' = 'waiting'
const events: NodeEvent[] = []
const streams = new Set<ServerResponse>()
const receiptAttempts: { hash: string; status?: number }[] = []
const WORKER_EVIDENCE_TIMEOUT_MS = 150_000
let reportResponseLost = false
let reportConfirmed = false
let sawTailnetConnection = false
let sawTailnetStatus = false
let modelRequestCount = 0
const modelHoldsStarted = new Set<string>()
const markers = { report: opaque(10), interrupt: opaque(10), after: opaque(10) }
let finished = false
let control: Awaited<ReturnType<typeof startControlPlane>> | undefined
let desktop: Awaited<ReturnType<typeof startNodeHttpServer>> | undefined
let server: ReturnType<typeof createServer> | undefined
let expires: ReturnType<typeof setTimeout> | undefined
let endRun: () => void

function opaque(bytes: number): string {
  return randomBytes(bytes).toString('base64url')
}

function tailnetIpv4(value: string): boolean {
  if (!isIPv4(value)) return false
  const [first, second] = value.split('.').map(Number)
  return first === 100 && second! >= 64 && second! < 128
}

/** The openssl that signs the certificate of one run: the override, then PATH, then the Git for Windows copy. */
function opensslCommand(): string {
  const override = process.env.SA_ANDROID_ACCEPTANCE_OPENSSL
  if (override) return override
  if (spawnSync('openssl', ['version'], { stdio: 'ignore', windowsHide: true }).error === undefined) return 'openssl'
  const bundled = process.env.ProgramFiles === undefined ? undefined : join(process.env.ProgramFiles, 'Git', 'mingw64', 'bin', 'openssl.exe')
  if (bundled !== undefined && existsSync(bundled)) return bundled
  throw new Error('openssl was not found. Install it or set SA_ANDROID_ACCEPTANCE_OPENSSL to its path.')
}

function authorized(req: IncomingMessage, token: string): boolean {
  const actual = Buffer.from(req.headers.authorization ?? '')
  const expected = Buffer.from(`Bearer ${token}`)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function note(event: string, detail: Record<string, unknown> = {}): void {
  const row = JSON.stringify({ at: new Date().toISOString(), runId, event, ...detail })
  appendFileSync(evidencePath, row + '\n', { encoding: 'utf8', mode: 0o600 })
  console.log(row)
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store',
  })
  res.end(body)
}

async function readBody(req: IncomingMessage, cap: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    length += bytes.length
    if (length > cap) throw new Error('Request body limit')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(new URL(path, control!.address.url), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status !== 200) {
    note('operator_http_refused', { status: response.status, action: path.split('/').at(-1) })
  }
  assert.equal(response.status, 200)
  return await response.json() as T
}

async function until<T>(get: () => T | undefined, timeout = 25_000): Promise<T> {
  const deadline = Date.now() + timeout
  while (!finished && Date.now() < deadline) {
    const result = get()
    if (result !== undefined && result !== false) return result
    await delay(100)
  }
  throw new Error('Evidence deadline')
}

async function phase(id: string, work: () => Promise<void>): Promise<void> {
  const step = steps.find(item => item.id === id)!
  step.state = 'running'
  try {
    await work()
    step.state = 'passed'
    note('step_passed', { id })
  } catch {
    step.state = 'failed'
    step.detail += '，未收到所需证据'
    note('step_failed', { id })
    throw new Error(id)
  }
}

function answerModel(req: IncomingMessage, res: ServerResponse, input: unknown): void {
  const body = input as { messages?: { role?: string; content?: unknown; tool_call_id?: string;
    tool_calls?: { function?: { name?: string } }[] }[];
    tools?: { function?: { name?: string } }[]; model?: string; stream?: boolean }
  if (!Array.isArray(body.messages) || body.messages.length > 160 || body.stream === true) {
    json(res, 400, { error: 'Invalid fixture request' })
    return
  }
  const lastUserIndex = body.messages.findLastIndex(item => item.role === 'user')
  const latestUser = body.messages[lastUserIndex]
  const message = JSON.stringify(latestUser?.content ?? '')
  if (message.includes(markers.interrupt)) {
    modelHoldsStarted.add(markers.interrupt)
    const timer = setTimeout(() => json(res, 503, { error: 'Fixture hold expired' }), 24_000)
    res.once('close', () => clearTimeout(timer))
    return
  }
  const toolName = body.tools?.map(tool => tool.function?.name).find(name => name?.endsWith('control_report'))
  const priorCalls = body.messages.slice(lastUserIndex + 1).flatMap(item => item.tool_calls ?? [])
    .map(call => call.function?.name)
  const reportRequested = message.includes(markers.report) && !priorCalls.some(name => name?.endsWith('control_report'))
  const discover = reportRequested && toolName === undefined && !priorCalls.includes('read_file')
  const finishName = body.tools?.map(tool => tool.function?.name).find(name => name === 'finish') ?? 'finish'
  const callName = discover ? 'read_file' : reportRequested ? toolName ?? 'mcp__worker__control_report' : finishName
  const args = discover ? { path: '/mcp/tools/mcp__worker__control_report/schema.json' }
    : reportRequested ? { state: 'progress', summary: `Android acceptance ${runId}` }
    : { response: 'Android acceptance fixture finished' }
  json(res, 200, {
    id: `chatcmpl-${opaque(8)}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000),
    model: typeof body.model === 'string' ? body.model : 'fixture',
    choices: [{
      index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: '',
        tool_calls: [{ id: `call_${opaque(9)}`, type: 'function',
          function: { name: callName, arguments: JSON.stringify(args) } }] },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Disallow absolute request targets and keep the upstream on its fixed loopback origin.
  const path = req.url
  if (path === undefined || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    res.writeHead(400).end()
    return
  }
  if (req.method === 'GET' && path === '/acceptance/v1/status') {
    if (!authorized(req, nodeToken) || req.headers['x-superagent-acceptance-run'] !== runId) {
      res.writeHead(401).end()
      return
    }
    const peer = req.socket.remoteAddress
    if (!sawTailnetStatus && peer && peer !== bindAddress && tailnetIpv4(peer)) {
      sawTailnetStatus = true
      note('tailnet_status_authenticated')
    }
    json(res, 200, { runId, state, steps })
    return
  }
  const fixture = req.method === 'POST' && path === '/acceptance/v1/model/v1/chat/completions'
  if (fixture) {
    const attempt = ++modelRequestCount
    if (attempt <= 12) {
      note('fixture_model_request', { attempt })
      res.once('finish', () => note('fixture_model_response', { attempt, status: res.statusCode }))
    }
    if (!authorized(req, nodeToken)) { res.writeHead(401).end(); return }
    answerModel(req, res, JSON.parse((await readBody(req, 256 * 1024)).toString('utf8')))
    return
  }
  const nodePath = `/v1/nodes/${nodeId}`
  const stream = req.method === 'GET' && (path === `${nodePath}/commands` || path.startsWith(`${nodePath}/commands?`))
  const observations = req.method === 'POST' && path === `${nodePath}/observations`
  const receipt = req.method === 'POST' && path === '/v1/nodes/receipts'
  const exchange = req.method === 'POST' && ['/v1/nodes/token/exchange', '/v1/nodes/reports/confirm'].includes(path)
  const tool = req.method === 'POST' && ['/v1/tools/worker/report', '/v1/tools/token/refresh'].includes(path)
  if (!(stream || observations || receipt || exchange || tool)) { res.writeHead(404).end(); return }
  if (!tool && !authorized(req, nodeToken)) { res.writeHead(401).end(); return }
  const body = req.method === 'POST' ? await readBody(req, 256 * 1024) : undefined
  const attempt = receipt && body ? { hash: createHash('sha256').update(body).digest('hex'), status: 0 } : undefined
  if (attempt) {
    receiptAttempts.push(attempt)
    if (receiptAttempts.length === 1) {
      attempt.status = 503
      res.writeHead(503).end()
      return
    }
  }
  const headers = { ...req.headers, host: new URL(control!.address.url).host }
  const upstream = request(new URL(path, control!.address.url), { method: req.method, headers }, answer => {
    if (attempt) attempt.status = answer.statusCode ?? 502
    if (path === '/v1/tools/worker/report' && answer.statusCode === 200 && !reportResponseLost) {
      reportResponseLost = true
      answer.resume()
      res.writeHead(503).end()
      return
    }
    if (path === '/v1/nodes/reports/confirm' && answer.statusCode === 200) {
      let response = ''
      answer.on('data', chunk => { if (response.length < 1_024) response += String(chunk) })
      answer.on('end', () => { if (response.includes('"accepted":true')) reportConfirmed = true })
    }
    res.writeHead(answer.statusCode ?? 502, answer.headers)
    res.flushHeaders()
    if (stream && answer.statusCode === 200) streams.add(res)
    res.once('close', () => { streams.delete(res); answer.destroy() })
    answer.pipe(res)
  })
  res.once('close', () => upstream.destroy())
  upstream.once('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
  upstream.end(body)
}

const serverLifetime = new Promise<void>(resolveRun => {
  endRun = resolveRun
  expires = setTimeout(resolveRun, localFixture ? 240_000 : 45 * 60_000)
  process.once('SIGINT', resolveRun)
  process.once('SIGTERM', resolveRun)
})
try {
  const desktopRoot = join(runDir, 'desktop')
  await mkdir(desktopRoot)
  const adapter = new FakeBackendAdapter({
    nodeId: 'desktop', backendId: 'dsh', kind: 'dsh', backendSessionId: 'acceptance-router',
    capabilities: { turnInterrupt: true, twoStageReceipt: true, sessionResume: true, gitReviewDiff: true },
  })
  desktop = await startNodeHttpServer({
    node: new DshNodePort({ nodeId: 'desktop', root: desktopRoot, adapter }),
    token: desktopToken, host: '127.0.0.1',
  })
  control = await startControlPlane({ heartbeatMs: 0, env: {
    SUPERAGENT_CONTROL_TOKEN: controlToken,
    SUPERAGENT_CONTROL_DB: join(runDir, 'control.sqlite'),
    SUPERAGENT_CONSOLE_DB: join(runDir, 'console.sqlite'),
    SUPERAGENT_NODE_ROOT: join(runDir, 'control-root'),
    SUPERAGENT_WORKSPACE_ROOT: join(desktopRoot, 'workspaces'),
    SUPERAGENT_CONTROL_HOST: '127.0.0.1', SUPERAGENT_CONTROL_PORT: '0',
    SUPERAGENT_NODES: JSON.stringify([
      { nodeId: 'desktop', url: desktop.url, token: desktopToken, backendId: 'dsh', isPrimary: true },
      { nodeId, backendId: ANDROID_BACKEND_ID, kind: 'android', token: nodeToken, isPrimary: false },
    ]),
  } })
  control.control.subscribe(event => {
    if (event.nodeId !== nodeId) return
    events.push(event)
    if (events.length > 512) events.shift()
  })
  const openssl = opensslCommand()
  const opensslConfig = process.env.SA_ANDROID_ACCEPTANCE_OPENSSL_CONF
    ?? (process.env.ProgramFiles !== undefined && existsSync(join(process.env.ProgramFiles, 'Git', 'mingw64', 'etc', 'ssl', 'openssl.cnf'))
      ? join(process.env.ProgramFiles, 'Git', 'mingw64', 'etc', 'ssl', 'openssl.cnf')
      : undefined)
  try {
    execFileSync(openssl, [
      'req', ...(opensslConfig === undefined ? [] : ['-config', opensslConfig]), '-x509', '-newkey', 'rsa:2048',
      '-noenc', '-days', '1', '-subj', '/CN=superagent-android-acceptance',
      '-addext', `subjectAltName=IP:${bindAddress}`, '-addext', 'extendedKeyUsage=serverAuth',
      '-keyout', keyPath, '-out', certPath,
    ], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', windowsHide: true })
  } catch (error) {
    const stderr = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr.trim() : ''
    const reason = stderr === '' ? '' : ` ${stderr}`
    throw new Error(`openssl (${openssl}) could not create the certificate of this run.${reason}`, { cause: error })
  }
  const cert = await readFile(certPath)
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase()
  server = createServer({ key: await readFile(keyPath), cert, minVersion: 'TLSv1.2' }, (req, res) => {
    void handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end() })
  })
  server.maxConnections = 64
  const listener = server
  listener.on('connection', socket => {
    const peer = socket.remoteAddress
    if (!sawTailnetConnection && peer && peer !== bindAddress && tailnetIpv4(peer)) {
      sawTailnetConnection = true
      note('tailnet_tcp_connected')
    }
  })
  await new Promise<void>((resolveListen, reject) => listener.once('error', reject).listen(port, bindAddress, resolveListen))
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  await writeFile(pairingPath, Buffer.from(JSON.stringify({
    v: 1, endpoint: `https://${bindAddress}:${address.port}`, nodeId, credential: nodeToken, fingerprint, runId, fixtureModel: true,
  })).toString('base64url'), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  note('ready', { scope: localFixture ? 'loopback-fixture' : 'tailnet', pairingFile: pairingPath })

  const play = async (): Promise<void> => {
    try {
      const first = await until(() => {
        const node = control!.control.state().nodes[nodeId]
        return node?.online && node.bootId ? node : undefined
      }, 40 * 60_000)
      state = 'running'
      await phase('register', async () => {
        assert.equal(first.backendId, ANDROID_BACKEND_ID)
        assert.ok(first.capabilities?.includes(NODE_CAPABILITY_SESSION_INSPECT))
      })
      let sessionId = ''
      let assignmentId = ''
      let ticketId = ''
      await phase('worker', async () => {
        await until(() => control!.control.state().nodes.desktop?.online || undefined)
        const routed = await api<{ routing?: { ticketId?: string } }>('/v1/console/router/message',
          { text: `创建一个独立工单 @node:${nodeId} 写入验收测试结果` })
        ticketId = routed.routing?.ticketId ?? ''
        assert.ok(ticketId)
        const view = await api<{ standaloneTickets?: { id: string; assignment?: { id: string; nodeId: string } }[] }>('/v1/console/projects')
        const assignment = view.standaloneTickets?.find(ticket => ticket.id === ticketId)?.assignment
        assert.equal(assignment?.nodeId, nodeId)
        assignmentId = assignment!.id
        sessionId = `worker-${assignmentId}`
        note('worker_assignment_routed')
        await until(() => control!.control.session(sessionId)?.status === 'idle' || undefined, WORKER_EVIDENCE_TIMEOUT_MS)
        note('worker_session_idle')
        await api(`/v1/console/sessions/${sessionId}/message`, { assignmentId, text: 'Complete the first acceptance turn.' })
        note('worker_first_message_submitted')
        await waitTurn(sessionId, 1, 'completed', WORKER_EVIDENCE_TIMEOUT_MS)
      })
      await phase('report', async () => {
        await api(`/v1/console/sessions/${sessionId}/message`, { assignmentId, text: `Report acceptance progress ${markers.report}` })
        await until(() => control!.control.store.tickets.get(ticketId)?.assignments.at(-1)?.report?.summary ===
          `Android acceptance ${runId}` || undefined, WORKER_EVIDENCE_TIMEOUT_MS)
        await until(() => reportResponseLost && reportConfirmed || undefined, WORKER_EVIDENCE_TIMEOUT_MS)
        await waitTurn(sessionId, 2, 'completed', WORKER_EVIDENCE_TIMEOUT_MS)
      })
      await phase('interrupt', async () => {
        const path = `/v1/console/sessions/${sessionId}`
        await api(`${path}/message`, { assignmentId, text: `Hold the test model ${markers.interrupt}` })
        await until(() => modelHoldsStarted.has(markers.interrupt) || undefined)
        await until(() => events.some(event => event.type === 'session.event' && event.sessionId === sessionId &&
          event.kind === 'turn-start' && (event.data as { turn?: number } | undefined)?.turn === 3) || undefined)
        const result = await api<{ confirmed: boolean; turn: number; refusal?: string }>(`${path}/interrupt`, { turn: 3 })
        note('worker_interrupt_reply', { confirmed: result.confirmed, turn: result.turn, refusal: result.refusal })
        assert.equal(result.confirmed, true)
        assert.equal(result.turn, 3)
        await waitTurn(sessionId, 3, 'interrupted')
        await api(`${path}/message`, { assignmentId, text: `Complete another turn ${markers.after}` })
        await waitTurn(sessionId, 4, 'completed')
      })
      await phase('reconnect', async () => {
        const before = events.filter(event => event.type === 'node.status' && event.status.online).length
        assert.ok(streams.size)
        for (const stream of streams) stream.destroy()
        await until(() => {
          const online = events.filter(event => event.type === 'node.status' && event.status.online)
          return online.length > before && online.at(-1)?.status.bootId === first.bootId || undefined
        })
        const inspection = await control!.control.androidPort(nodeId)!.inspect(sessionId)
        assert.equal(inspection.found, true)
      })
      await phase('receipt', async () => {
        const result = await api<{ confirmed: boolean }>(`/v1/console/assignments/${assignmentId}/stop`,
          { reason: 'Tailnet acceptance finished' })
        assert.equal(result.confirmed, true)
        const accepted = await until(() => receiptAttempts.find(attempt => attempt.status === 200))
        assert.equal(receiptAttempts[0]?.status, 503)
        assert.equal(receiptAttempts[0]?.hash, accepted.hash)
      })
      state = 'passed'
      note('automatic_steps_passed')
    } catch {
      if (finished) return
      state = 'failed'
      note('automatic_steps_failed', { step: steps.find(step => step.state === 'failed')?.id ?? 'register' })
    } finally {
      if (!finished && (state === 'passed' || state === 'failed')) {
        if (expires !== undefined) clearTimeout(expires)
        expires = setTimeout(endRun, localFixture ? 2_000 : 5 * 60_000)
      }
    }
  }
  async function waitTurn(sessionId: string, turn: number, status: string, timeout?: number): Promise<void> {
    const event = await until(() => events.find(event => {
      if (event.type !== 'session.event' || event.kind !== 'turn-end' || event.sessionId !== sessionId) return false
      const data = event.data as { turn?: number; status?: string } | undefined
      return data?.turn === turn
    }), timeout)
    const actual = event.type === 'session.event' ? (event.data as { status?: string } | undefined)?.status : undefined
    note('worker_turn_ended', { turn, status: actual })
    assert.equal(actual, status)
  }
  void play()
  await serverLifetime
} finally {
  finished = true
  if (expires !== undefined) clearTimeout(expires)
  if (server) {
    const listener = server
    await new Promise<void>(resolveClose => { listener.close(() => resolveClose()); listener.closeAllConnections() })
  }
  await control?.close().catch(() => {})
  await desktop?.close().catch(() => {})
  await Promise.all([pairingPath, certPath, keyPath].map(path => unlink(path).catch(() => {})))
}
