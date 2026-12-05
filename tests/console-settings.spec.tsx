// @vitest-environment jsdom
/**
 * The settings page and the phone pairing panels, as the console's own world shows them.
 *
 * Every section of the settings page stays on the desk and every action of it still works, a value that is not in
 * force yet says so in a line and in words, and a pairing is only ever called confirmed when the control plane
 * confirmed it.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AndroidPairingControl } from '../src/console/phone-pairing.tsx'
import { AndroidShortCodePanel } from '../src/console/phone-pairing-code.tsx'
import { ExternalForms, ExternalSubscriptions } from '../src/console/pages.tsx'
import { SettingsPage } from '../src/console/settings.tsx'

interface Call { path: string; method: string; body: unknown }

const OVERVIEW = {
  at: '2026-12-04T08:00:00.000Z',
  runningTickets: 2,
  runningWorkers: 1,
  pendingReviews: 1,
  features: { router: true, schedules: true },
  schedules: { plans: 3, enabled: 2, failed: 0 },
  counts: { projects: 2, tickets: 5, sessions: 3, nodes: 1 },
  nodes: [],
  events: { seq: 128, retained: 500 },
  audit: { entries: 42 },
  retention: { eventDays: 7, eventRows: 1000, auditDays: 30 },
}

const ROUTER_OPTIONS = {
  models: [{ provider: 'minimax', model: 'MiniMax-M4', name: 'MiniMax M4' }],
}

const RUNTIME = {
  values: { schedulerTickMs: 5000, reconcileIntervalMs: 60000, tokenRefreshGraceSeconds: 300,
    memoryMaintenanceEnabled: true, memoryMaintenanceMinuteOfDay: 180 },
  startup: { schedulerTickMs: 5000, reconcileIntervalMs: 60000, tokenRefreshGraceSeconds: 300,
    memoryMaintenanceEnabled: true, memoryMaintenanceMinuteOfDay: 180 },
  schedulerOffsetMinutes: 480,
}

interface Deployment {
  file: string
  revision: string
  values: Record<string, string>
  credentials: Record<string, boolean>
  pending: string[]
  sharedNodeFile: boolean
}

const CONTROL_VIEW: Deployment = {
  file: 'C:/superagent/control.json',
  revision: 'rev-1',
  values: { SUPERAGENT_CONTROL_HOST: '127.0.0.1', SUPERAGENT_CONTROL_PORT: '8787' },
  credentials: { SUPERAGENT_CONTROL_TOKEN: true },
  pending: ['SUPERAGENT_CONTROL_HOST'],
  sharedNodeFile: false,
}

const NODE_VIEW: Deployment = {
  file: 'C:/superagent/node.json',
  revision: 'rev-9',
  values: { SUPERAGENT_NODE_ID: 'trial-win', SUPERAGENT_NODE_PORT: '0' },
  credentials: { SUPERAGENT_NODE_TOKEN: true },
  pending: [],
  sharedNodeFile: true,
}

const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'

let calls: Call[] = []
let control: Deployment = { ...CONTROL_VIEW }
let pairing = {
  enabled: true,
  pending: [{ id: 'req-1', code: '424242', label: '我的手机', expiresAt: Date.now() + 300_000 }],
  devices: [{ nodeId: 'phone-1', label: '我的手机' }],
}
let rotationFails = false
let rotationRefused = false

/** The control plane the console talks to in this file: it answers with the facts a real one would answer with. */
function installFetch(): void {
  const respond = (body: unknown): Response =>
    ({ ok: true, status: 200, text: async () => JSON.stringify(body) }) as Response
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    calls.push({ path, method, body })
    if (path === '/v1/overview') return respond(OVERVIEW)
    if (path === '/v1/console/external-subscriptions' && method === 'POST') {
      return respond({ subscription: { subscriptionId: 'fixture' } })
    }
    if (path === '/v1/console/external-subscriptions/fixture-old' && method === 'PUT') {
      return respond({ subscription: { subscriptionId: 'fixture-old' } })
    }
    if (path === '/v1/console/router/options') return respond(ROUTER_OPTIONS)
    if (path === '/v1/console/settings') {
      if (method === 'PUT') return respond({ ...RUNTIME, values: { ...RUNTIME.values, ...(body as object) } })
      if (method === 'DELETE') return respond(RUNTIME)
      return respond(RUNTIME)
    }
    if (path === '/v1/console/deployment/control' || path === '/v1/console/deployment/node') {
      const view: Deployment = path.endsWith('control') ? control : NODE_VIEW
      if (method === 'PUT') {
        const changes = (body as { changes: Record<string, string> }).changes
        const next: Deployment = { ...view, revision: 'rev-2', values: { ...view.values, ...changes }, pending: [] }
        if (path.endsWith('control')) control = next
        return respond(next)
      }
      return respond(view)
    }
    if (path === '/v1/console/android-pairing') {
      if (method === 'POST') {
        // The answer never arrived: the request itself failed.
        if (rotationFails) throw new TypeError('the connection was lost')
        // The control plane refused the rotation and said why.
        if (rotationRefused) {
          return { ok: false, status: 500, text: async () => JSON.stringify({ error: '轮换没有成功' }) } as Response
        }
        return respond({ nodeId: 'trial-win', revision: 'rev-2', token: TOKEN })
      }
      return respond({ nodeId: 'trial-win', revision: 'rev-1' })
    }
    if (path === '/v1/console/android-code-pairing') {
      if (method === 'POST') return respond({ state: 'ok' })
      return respond(pairing)
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: '没有这个接口' }) } as Response
  }) as typeof fetch
}

const roots: Root[] = []

function mount(node: ReactElement): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(node) })
  return container
}

/** Let the control plane's answer arrive and the console draw it. */
async function flush(): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

/** The button with exactly this text. */
function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  if (!found) throw new Error(`这个面板里没有「${label}」按钮`)
  return found
}

/** Write into a field the way a person does, so the console notices. */
function fill(field: HTMLInputElement | HTMLSelectElement, value: string): void {
  const prototype = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')!.set!
  setter.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
  field.dispatchEvent(new Event('change', { bubbles: true }))
}

/** Submit a form the way the browser does, without leaving the page. */
function submit(form: HTMLFormElement): void {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}

let signedOut = false

/** A storage the console can keep its own preferences in. */
function memoryStorage(): Storage {
  const entries = new Map<string, string>()
  return {
    get length() { return entries.size },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) },
    removeItem: (key: string) => { entries.delete(key) },
    clear: () => { entries.clear() },
  } as Storage
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  vi.stubGlobal('sessionStorage', memoryStorage())
  calls = []
  signedOut = false
  rotationFails = false
  rotationRefused = false
  control = { ...CONTROL_VIEW }
  pairing = {
    enabled: true,
    pending: [{ id: 'req-1', code: '424242', label: '我的手机', expiresAt: Date.now() + 300_000 }],
    devices: [{ nodeId: 'phone-1', label: '我的手机' }],
  }
  installFetch()
  ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
})

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

it('keeps every section of the settings page on the desk, and every action of it working', async () => {
  const container = mount(createElement(SettingsPage, {
    revision: 0, refresh: () => {}, navigate: () => {}, signOut: () => { signedOut = true },
  }))
  await flush()

  for (const id of ['settings-browser', 'settings-router', 'settings-runtime', 'settings-external', 'settings-storage', 'settings-deployment']) {
    expect(container.querySelector('#' + id), id).not.toBeNull()
  }
  expect(container.querySelectorAll('.settings-index button')).toHaveLength(6)

  // The two forms that write to the external event sources live here, not on the home page.
  const external = container.querySelector('#settings-external')!
  expect(external.textContent).toContain('新建外部事件订阅')
  expect(external.textContent).toContain('注入一条模拟事件')

  // The control plane's own ledger reads as one record, with its numbers on it.
  const storage = container.querySelector('#settings-storage .slip')!
  expect(storage).not.toBeNull()
  expect(storage.textContent).toContain('128')
  expect(storage.textContent).toContain('操作日志条数')
  // The running settings read as one record too, and say what a restore goes back to.
  const runtime = container.querySelector('#settings-runtime .slip')!
  expect(runtime).not.toBeNull()
  expect(runtime.textContent).toContain('5000 毫秒')
  expect(container.querySelector('#settings-runtime')!.textContent).toContain('本次启动时的值')

  // The browser preference is still saved to this browser.
  fill(container.querySelector<HTMLSelectElement>('#settings-start-page')!, 'projects')
  act(() => { button(container, '保存浏览器偏好').click() })
  expect(localStorage.getItem('superagent.console.preferences')).toContain('projects')

  // The runtime settings still reach the control plane.
  fill(container.querySelector<HTMLInputElement>('#settings-schedulerTickMs')!, '7000')
  act(() => { submit(container.querySelector<HTMLFormElement>('#settings-runtime form')!) })
  await flush()
  expect(calls.some(call => call.path === '/v1/console/settings' && call.method === 'PUT')).toBe(true)

  // The deployment configuration still reaches the control plane, and the other side is one click away.
  fill(container.querySelector<HTMLInputElement>('#deployment-SUPERAGENT_CONTROL_HOST')!, '0.0.0.0')
  act(() => { button(container, '保存控制面配置').click() })
  await flush()
  expect(calls.some(call => call.path === '/v1/console/deployment/control' && call.method === 'PUT')).toBe(true)
  act(() => { button(container, '节点').click() })
  expect(container.querySelector('#deployment-SUPERAGENT_NODE_ID')!.closest('[hidden]')).toBeNull()
  expect(container.querySelector('#deployment-SUPERAGENT_CONTROL_HOST')!.closest('[hidden]')).not.toBeNull()

  // The tab can still be disconnected.
  act(() => { button(container, '断开连接').click() })
  expect(signedOut).toBe(true)
})

it('says a deployment value that is not in force yet is waiting for a restart, in a line and in words', async () => {
  const container = mount(createElement(SettingsPage, {
    revision: 0, refresh: () => {}, navigate: () => {}, signOut: () => {},
  }))
  await flush()
  const row = container.querySelector('#deployment-SUPERAGENT_CONTROL_HOST')!.closest('.settings-row')!
  expect(row.querySelector('.state-line.is-waiting')).not.toBeNull()
  expect(row.textContent).toContain('待重启')
  // And the side of the configuration says how many values are waiting.
  const words = [...container.querySelectorAll('#settings-deployment .state-word')].map(item => item.textContent)
  expect(words.some(word => word?.includes('项待重启'))).toBe(true)
})

it('tells a pairing request that waits for the person from one that is already paired, by line and by word', async () => {
  const container = mount(createElement(AndroidShortCodePanel))
  await flush()
  // The request asks for the person: a flag line, and the word beside it.
  expect(container.querySelector('.state-line.is-flag')).not.toBeNull()
  expect(container.textContent).toContain('等待你确认')
  // The six digits are on the row, so they can be compared with the phone.
  expect(container.textContent).toContain('配对码 424242')
  // The paired phone is the one thing that reads as confirmed.
  act(() => { button(container, '已配对 1').click() })
  expect(container.querySelector('.state-line.is-live')).not.toBeNull()
  expect([...container.querySelectorAll('.state-word')].map(item => item.textContent)).toContain('已配对')
})

it('does not call an agreed pairing confirmed before the phone has collected it', async () => {
  pairing = { enabled: true, pending: pairing.pending, devices: [] }
  const container = mount(createElement(AndroidShortCodePanel))
  await flush()
  act(() => { button(container, '号码一致，同意').click() })
  await flush()
  expect(container.textContent).toContain('已同意，等待手机领取配对结果。')
  expect(container.querySelector('.state-line.is-unconfirmed')).not.toBeNull()
  expect(container.querySelector('.state-line.is-live')).toBeNull()
  expect([...container.querySelectorAll('.state-word')].map(item => item.textContent)).not.toContain('已配对')
})

it('shows the legacy Android credential as a slip, and never as a rotation that did not come back', async () => {
  const container = mount(createElement(AndroidPairingControl))
  await flush()
  expect(container.querySelector('.slip')).not.toBeNull()
  expect(container.textContent).toContain('当前密钥在用')
  expect(container.querySelector('.state-line.is-live')).not.toBeNull()

  act(() => { button(container, '轮换 Android 配对密钥').click() })
  expect(container.textContent).toContain('等待你确认轮换')
  expect(container.querySelector('.state-line.is-waiting')).not.toBeNull()

  act(() => { button(container, '确认轮换').click() })
  await flush()
  expect(container.querySelector('code')?.textContent).toBe(TOKEN)
  expect(container.textContent).toContain('轮换已生效')
  expect([localStorage, sessionStorage].some(store => JSON.stringify(store).includes(TOKEN))).toBe(false)
})

it('says a rotation whose answer never arrived did not take effect, instead of assuming the old key still works', async () => {
  rotationFails = true
  const container = mount(createElement(AndroidPairingControl))
  await flush()
  act(() => { button(container, '轮换 Android 配对密钥').click() })
  act(() => { button(container, '确认轮换').click() })
  await flush()
  expect(container.querySelector('.state-line.is-flag')).not.toBeNull()
  expect(container.textContent).toContain('没有收到轮换结果')
  expect(container.textContent).toContain('不要假定旧密钥仍有效')
  expect(container.textContent).not.toContain('轮换已生效')
})

it('says a rotation the control plane refused did not take effect either', async () => {
  rotationRefused = true
  const container = mount(createElement(AndroidPairingControl))
  await flush()
  act(() => { button(container, '轮换 Android 配对密钥').click() })
  act(() => { button(container, '确认轮换').click() })
  await flush()
  expect(container.querySelector('.state-line.is-flag')).not.toBeNull()
  expect(container.textContent).toContain('轮换没有成功')
  expect(container.textContent).not.toContain('轮换已生效')
})

// The review harness: the real components' own markup beside the stylesheet, for a screenshot pass.
it('writes the review harness when asked', async () => {
  if (process.env.IMPECCABLE_REVIEW !== '1') return
  const css = readFileSync(join(process.cwd(), 'src/console/console.css'), 'utf8')
  const dir = join(process.cwd(), '..', '.impeccable', 'review')
  mkdirSync(dir, { recursive: true })
  const settings = mount(createElement(SettingsPage, {
    revision: 0, refresh: () => {}, navigate: () => {}, signOut: () => {},
  }))
  await flush()
  const shortCode = mount(createElement(AndroidShortCodePanel))
  await flush()
  const legacy = mount(createElement(AndroidPairingControl))
  await flush()
  writeFileSync(join(dir, 'settings.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>设置与手机配对</title><style>${css}</style>`
    + `<div class="app"><aside class="side"><div class="side-heading"><div class="brand"><span class="brand-mark">S</span>`
    + `<span class="brand-name">Superagent</span></div></div><nav class="nav"><button aria-current="page"><span class="nav-label">控制面</span></button>`
    + `<button><span class="nav-label">项目</span></button><button><span class="nav-label">PM / Worker 会话</span></button>`
    + `<button><span class="nav-label">定时任务</span></button><button><span class="nav-label">记忆</span></button>`
    + `<button><span class="nav-label">节点部署</span></button><button><span class="nav-label">设置</span></button></nav>`
    + `<div class="side-status"><span class="state-mark"><i class="state-line is-live"></i><span class="state-word">DSH 节点在线</span></span></div></aside>`
    + `<main class="main"><div class="top"><span class="is-demo">实时连接</span></div>`
    + `<h1 class="page-title">设置</h1>${settings.innerHTML}`
    + `<section class="panel padded"><h2>手机配对</h2>${shortCode.innerHTML}${legacy.innerHTML}</section>`
    + `</main></div>`)
})

it('offers paired-phone notifications only as a subscription, with explicit phone, app and target', async () => {
  const fields = { projectId: 'p1', nodeId: 'desktop', workspace: '', status: 'running', toolProfile: '',
    createdAt: '', updatedAt: '' }
  const container = mount(createElement(ExternalForms, {
    refresh: () => {}, sessions: [
      { ...fields, sessionId: 'router', role: 'router' },
      { ...fields, sessionId: 'fixture-worker', role: 'worker' },
      { ...fields, sessionId: 'unavailable-worker', role: 'worker', deliverable: false },
    ],
  }))
  expect(calls.some(call => call.path === '/v1/console/android-code-pairing')).toBe(false)
  const source = container.querySelector<HTMLSelectElement>('#external-source')!
  const emitter = container.querySelector<HTMLSelectElement>('#external-emit-source')!
  expect([...source.options].map(option => option.value)).toContain('android-notification')
  expect([...emitter.options].map(option => option.value)).not.toContain('android-notification')

  act(() => { fill(source, 'android-notification') })
  await flush()
  expect(calls.some(call => call.path === '/v1/console/android-code-pairing')).toBe(true)
  expect(container.querySelector('#external-keyword')).toBeNull()
  expect(container.querySelector('#external-dual-layer')).toBeNull()
  expect(container.querySelector('#external-route-hint')).toBeNull()
  expect(container.textContent).not.toContain('424242')
  expect(container.textContent).toContain('默认不共享标题或正文')
  const content = container.querySelector<HTMLSelectElement>('#external-phone-content')!
  expect(content.value).toBe('metadata')
  expect([...content.options].map(option => option.value)).toEqual(['metadata', 'title', 'full'])
  const phone = container.querySelector<HTMLSelectElement>('#external-phone')!
  const target = container.querySelector<HTMLSelectElement>('#external-target')!
  const pkg = container.querySelector<HTMLInputElement>('#external-phone-package')!
  expect([...target.options].map(option => option.value)).toEqual(['', 'fixture-worker'])
  expect(phone.value).toBe('')
  expect(target.value).toBe('')
  const form = source.closest('form')!
  act(() => { submit(form) })
  await flush()
  expect(calls.some(call => call.path === '/v1/console/external-subscriptions')).toBe(false)

  act(() => { fill(phone, 'phone-1'); fill(target, 'fixture-worker'); fill(pkg, 'com.example.fixture') })
  act(() => { submit(form) })
  await flush()
  expect(calls.find(call => call.path === '/v1/console/external-subscriptions')).toEqual({
    path: '/v1/console/external-subscriptions', method: 'POST', body: {
      sourceId: 'android-notification', eventTypes: ['notification.posted'], targetSessionId: 'fixture-worker',
      deliveryMode: 'direct_designated',
      fields: [{ path: 'nodeId', op: 'exact', value: 'phone-1' },
        { path: 'packageName', op: 'exact', value: 'com.example.fixture' },
        { path: 'contentMode', op: 'exact', value: 'metadata' }],
    },
  })
})

it('requires an explicit choice before sharing text and warns about both the phone and model provider', async () => {
  const container = mount(createElement(ExternalForms, {
    refresh: () => {}, sessions: [{ projectId: 'p1', nodeId: 'desktop', workspace: '', status: 'running',
      toolProfile: '', createdAt: '', updatedAt: '', sessionId: 'fixture-worker', role: 'worker' }],
  }))
  const source = container.querySelector<HTMLSelectElement>('#external-source')!
  act(() => { fill(source, 'android-notification') })
  await flush()
  const content = container.querySelector<HTMLSelectElement>('#external-phone-content')!
  act(() => { fill(content, 'full') })
  expect(calls.filter(call => call.path === '/v1/console/external-subscriptions')).toEqual([])
  expect(container.textContent).toContain('只有手机端也为这个应用允许相应内容')
  expect(container.textContent).toContain('模型服务商可以看到并可能保留')
  act(() => {
    fill(container.querySelector<HTMLSelectElement>('#external-phone')!, 'phone-1')
    fill(container.querySelector<HTMLInputElement>('#external-phone-package')!, 'com.example.fixture')
    fill(container.querySelector<HTMLSelectElement>('#external-target')!, 'fixture-worker')
  })
  act(() => { submit(source.closest('form')!) })
  await flush()
  expect(calls.find(call => call.path === '/v1/console/external-subscriptions')?.body)
    .toMatchObject({ fields: expect.arrayContaining([{ path: 'contentMode', op: 'exact', value: 'full' }]) })
  expect(content.value).toBe('metadata')
})

it('renders existing subscriptions as metadata-only and edits their sharing scope explicitly', async () => {
  const scopedFields = [{ path: 'nodeId', op: 'exact', value: 'phone-1' },
    { path: 'packageName', op: 'exact', value: 'com.example.fixture' }]
  const container = mount(createElement(ExternalSubscriptions, {
    refresh: () => {}, sessions: [], dispositions: [],
    subscriptions: [{
      sourceId: 'android-notification', subscriptionId: 'fixture-old', eventTypes: ['notification.posted'],
      fields: scopedFields, targetSessionId: 'fixture-worker', targetRole: 'worker', deliveryMode: 'direct_designated',
      status: 'active', targetProjectId: '', targetTicketId: '', targetAssignmentId: '', targetAssignmentEpoch: 0,
      ratePerMinute: 3, leaseExpiresAt: '', lastDeliveredAt: '', createdAt: '', updatedAt: '', reason: '', contextRef: '',
    }],
  }))
  const content = container.querySelector<HTMLSelectElement>('#external-content-fixture-old')!
  expect(content.value).toBe('metadata')
  expect(container.textContent).toContain('通知共享上限：仅应用包名和通知时间')
  const save = button(container, '更新通知共享范围')
  expect(save.disabled).toBe(true)
  act(() => { fill(content, 'title') })
  expect(save.disabled).toBe(false)
  expect(calls.some(call => call.method === 'PUT')).toBe(false)
  act(() => { save.click() })
  await flush()
  expect(calls.find(call => call.method === 'PUT')).toEqual({
    method: 'PUT', path: '/v1/console/external-subscriptions/fixture-old',
    body: { fields: [...scopedFields, { path: 'contentMode', op: 'exact', value: 'title' }] },
  })
})
