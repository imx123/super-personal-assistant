import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { startControlPlane, type StartedControlPlane } from '../src/control/start.ts'
import { phoneInput } from '../src/control/phone-task.ts'
import { packagePath } from '../src/infra/paths.ts'
import { FakeBackendAdapter } from '../src/node/adapters/fake-backend-adapter.ts'
import { DshNodePort } from '../src/node/dsh-port.ts'
import { ANDROID_BACKEND_ID } from '../src/shared/protocol.ts'
import { startFetchNodeServer } from './fixtures/fetch-servers.ts'
import { rotateThroughConsole } from './fixtures/phone-pairing-ui.ts'

const operator = 'synthetic-operator-token-0123'
const viewer = 'synthetic-viewer-token-012345'
const windowsNode = 'synthetic-desktop-token-0123'
const oldToken = 'synthetic-original-android-token-012345'
const phone = 'trial-phone'
const origin = 'https://fixture.invalid'
const model = 'https://synthetic.invalid/v1/chat/completions'
const path = '/v1/console/android-pairing'
const phonePath = '/v1/nodes/' + phone
let temp = ''
let live: StartedControlPlane | undefined
let desktop: Awaited<ReturnType<typeof startFetchNodeServer>> | undefined
afterEach(async () => {
  await live?.close()
  await desktop?.close()
  vi.unstubAllEnvs(); vi.unstubAllGlobals()
  if (temp) rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })
})

it.skipIf(process.platform !== 'win32')('rotates the present Android bearer and its existing DPAPI/installation store without restarting the server', async () => {
  temp = mkdtempSync(join(tmpdir(), 'sa-pairing-在线-'))
  const file = join(temp, 'android-pairing.dpapi')
  const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Fixed test script, synthetic credentials sent via stdin; same helper the bootstrap script uses.
  const fixture = join(temp, 'seed.ps1')
  writeFileSync(fixture, [
    '$ErrorActionPreference="Stop"', '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false,$true)',
    '$v=[Console]::In.ReadToEnd() | ConvertFrom-Json', '. $v.helper',
    'if($v.write){Write-PhonePairing $v.file $v.origin $v.node $v.token;exit}',
    '[Console]::Out.Write((Read-PhonePairing $v.file $v.origin $v.node))',
  ].join('\n'))
  function bootstrap(write: boolean): string {
    return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-File', fixture], {
      input: JSON.stringify({ helper: packagePath('examples', 'PhoneTrialPairing.ps1'), file, origin, node: phone, token: oldToken, write }),
      encoding: 'utf8', windowsHide: true,
    })
  }
  bootstrap(true)
  const initialSealed = readFileSync(file)
  vi.stubEnv('SUPERAGENT_PHONE_TRIAL','1'); vi.stubEnv('SUPERAGENT_PHONE_ORIGIN',origin)
  vi.stubEnv('SUPERAGENT_PHONE_M4_URL',model); vi.stubEnv('SUPERAGENT_PHONE_M4_KEY','synthetic-fixture')
  vi.stubEnv('SUPERAGENT_PHONE_DSH_PROVIDER','synthetic')
  let modelCalls = 0
  const nativeFetch = globalThis.fetch
  vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== model) return nativeFetch(input, init)
    modelCalls++
    return Promise.resolve(new Response(JSON.stringify({ model: 'MiniMax-M4', choices: [
      { finish_reason: 'stop', message: { content: 'There is one synthetic event.' } },
    ] })))
  }) as typeof fetch)
  const adapter = new FakeBackendAdapter({ nodeId: 'desktop', backendId: 'dsh', kind: 'dsh', backendSessionId: 'test-router',
    capabilities: { turnInterrupt: true, twoStageReceipt: true, sessionResume: true, gitReviewDiff: true } })
  desktop = await startFetchNodeServer({ node: new DshNodePort({ nodeId: 'desktop', root: join(temp,'desktop'), adapter }),
    token: windowsNode, host: '127.0.0.1' })
  function start(token: string) {
    return startControlPlane({ env: {
      SUPERAGENT_CONTROL_TOKEN: operator, SUPERAGENT_CONTROL_VIEWER_TOKEN: viewer,
      SUPERAGENT_CONTROL_DB: join(temp,'control.sqlite'), SUPERAGENT_CONSOLE_DB: join(temp,'console.sqlite'),
      SUPERAGENT_WORKSPACE_ROOT: join(temp,'workspaces'), SUPERAGENT_NODE_ROOT: temp,
      SUPERAGENT_CONTROL_PORT: '0', SUPERAGENT_SCHEDULER_TICK_MS: '0',
      SUPERAGENT_PHONE_TRIAL: '1', SUPERAGENT_TRIAL_LIVE_PHONE_PAIRING: '1', SUPERAGENT_PHONE_ORIGIN: origin,
      SUPERAGENT_NODES: JSON.stringify([
        { nodeId: 'desktop', url: desktop!.url, token: windowsNode, backendId: 'dsh', isPrimary: true },
        { nodeId: phone, backendId: ANDROID_BACKEND_ID, kind: 'android', token, isPrimary: false },
      ]),
    }, heartbeatMs: 0 })
  }
  live = await start(bootstrap(false))
  const sameInstance = live
  const address = () => live!.address.url
  const call = (where: string, token?: string, options: RequestInit = {}) => fetch(address() + where, {
    ...options, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...options.headers },
  })
  const post = (where: string, token: string, body: object, headers: Record<string,string> = {}) => call(where, token, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers },
  })
  const localHeaders = () => ({ Origin: address(), 'Sec-Fetch-Site': 'same-origin', 'x-superagent-console': 'android-pairing' })
  const capabilities = await call(path, operator)
  const { revision } = await capabilities.json()
  expect(capabilities.status).toBe(200)
  expect((await call(path, viewer)).status).toBe(403)
  expect((await post(path, viewer, { revision }, localHeaders())).status).toBe(403)
  expect((await post(path, oldToken, { revision }, localHeaders())).status).toBe(401)
  expect((await post(path, operator, { revision }, { ...localHeaders(), Origin: 'https://foreign.invalid' })).status).toBe(403)
  expect((await post(path, operator, { revision }, { ...localHeaders(), 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
  expect((await post(path, operator, { revision })).status).toBe(403)
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const installation = 'installation-already-registered', key = 'key-existing'
  expect((await post('/v1/console/nodes/' + phone + '/memory/keys', operator, { installationId: installation, keyId: key,
    publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') })).status).toBe(200)
  const { target } = await (await call(phonePath+'/phone-tasks/policy', oldToken)).json()
  const id='00000000-0000-4000-8000-000000000011', at=Date.now()
  const signed = (action: string, data: object) => {
    const payload=JSON.stringify({target,...data})
    return { installation, key, id, action, at, payload,
      signature:sign('sha256',Buffer.from(phoneInput(phone,installation,key,id,action,at,payload)),keys.privateKey).toString('base64url') }
  }
  const submit = signed('submit', { question:'Count', until:at+120_000, facts:{
    from:at-30_000,to:at+30_000,zone:'UTC',apps:[],calendar:3,notices:[],
    events:[[at,at+1000,'Synthetic',false]],truncatedN:false,truncatedC:false,
  } })
  expect((await post(phonePath+'/phone-tasks/request',oldToken,submit)).status).toBe(200)
  await vi.waitFor(async () => {
    expect(await (await post(phonePath+'/phone-tasks/request',oldToken,signed('read',{}))).json()).toMatchObject({ id, phase:'ready' })
  })
  // A durable write must be possible before an online change: damage only this synthetic DPAPI blob.
  writeFileSync(file, initialSealed.subarray(0,20))
  expect((await post(path,operator,{ revision },localHeaders())).status).toBe(503)
  expect((await call(phonePath+'/phone-tasks/policy',oldToken)).status).toBe(200)
  expect(await (await call(path,operator)).json()).toMatchObject({ revision })
  writeFileSync(file, initialSealed)

  const lease = await call(phonePath+'/commands',oldToken)
  expect(lease.status).toBe(200)
  const reader=lease.body!.getReader(); await reader.read()
  const slow = httpRequest(address()+phonePath+'/phone-tasks/request', { method:'POST',headers:{
    Authorization:'Bearer '+oldToken,'Content-Type':'application/json',
  } })
  const slowStatus = new Promise<number>((resolve,reject) => {
    slow.once('response',response=>{ response.resume(); resolve(response.statusCode!) }); slow.once('error',reject)
  })
  void slowStatus.catch(() => {}) // also observed below; a failed browser check must not leak an unhandled rejection
  slow.write('{')
  let replacement: string
  if (process.env.SUPERAGENT_E2E_EDGE) {
    replacement = await rotateThroughConsole(process.env.SUPERAGENT_E2E_EDGE, join(temp,'edge-profile'), address(), operator, viewer)
  } else {
    const rotated = await post(path,operator,{ revision },localHeaders())
    expect(rotated.status).toBe(200)
    expect(rotated.headers.get('cache-control')).toBe('no-store')
    replacement = (await rotated.json()).token
  }
  slow.end('}')
  expect(await slowStatus).toBe(401)
  await vi.waitFor(async () => { expect((await reader.read()).done).toBe(true) })
  expect(sameInstance).toBe(live)
  expect((await call('/health')).status).toBe(200)
  expect((await post(path,operator,{ revision },localHeaders())).status).toBe(409)
  expect(await (await call(path,operator)).text()).not.toContain(replacement)
  const audit = await (await call('/v1/audit',operator)).text()
  expect(audit).not.toContain(replacement)
  expect(audit).toContain('android-bearer-rotated')
  expect(readFileSync(file).includes(replacement)).toBe(false)
  expect(bootstrap(false)).toBe(replacement)
  expect((await call(phonePath+'/commands',oldToken)).status).toBe(401)
  const renewed = await call(phonePath+'/commands',replacement)
  expect(renewed.status).toBe(200)
  expect(renewed.headers.get('x-superagent-connection-id')).not.toBe(lease.headers.get('x-superagent-connection-id'))
  await renewed.body!.cancel()
  expect((await post(phonePath+'/phone-tasks/request',oldToken,signed('read',{}))).status).toBe(401)
  expect(await (await post(phonePath+'/phone-tasks/request',replacement,signed('read',{}))).json()).toMatchObject({ id, phase:'ready' })
  expect(modelCalls).toBe(1)
  await live.close()
  live = await start(bootstrap(false))
  expect((await call(phonePath+'/phone-tasks/policy',oldToken)).status).toBe(401)
  expect(await (await post(phonePath+'/phone-tasks/request',replacement,signed('read',{}))).json()).toMatchObject({ id, phase:'ready' })
  expect((await post(phonePath+'/phone-tasks/request',replacement,submit)).status).toBe(200)
  expect(modelCalls).toBe(1)
}, 60_000)
