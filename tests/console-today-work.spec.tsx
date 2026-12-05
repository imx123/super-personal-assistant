// @vitest-environment jsdom
/**
 * Today's work: the waybill table and the tide timeline of the home page.
 *
 * A chain is a record the control plane keeps, so the table shows that record's own state word, the timeline draws the
 * unconfirmed part dashed, and a row expands into a waybill that carries the record's facts and never a report's body.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import type { CoordinationDelivery, DenialAuthorization, RouterQueueEntry } from '../src/console/api.ts'
import { TodayWork } from '../src/console/pages.tsx'

const delivery = (over: Partial<CoordinationDelivery> = {}): CoordinationDelivery => ({
  deliveryId: 'dlv-1234567890', kind: 'worker_report', at: '2026-12-04T06:12:00.000Z', status: 'dispatching',
  reportKind: 'progress', projectId: 'p1', ticketId: 't1', assignmentId: 'a1', reviewId: '', sourceSessionId: 'worker-3',
  targetSessionId: 'pm-p1', targetRole: 'pm', nodeId: 'trial-win', backendId: 'dsh', attemptCount: 1,
  expectedAssignmentEpoch: 1, expectedToolTokenVersion: 1, expectedNodeTrustEpoch: 1, sourceAssignmentEpoch: 1,
  dueAt: '', dispatchedAt: '2026-12-04T06:12:30.000Z', error: '', expiresAt: '', resendCount: 0, evidence: '',
  ...over,
})

const queueEntry: RouterQueueEntry = { id: 'msg-1', at: '2026-12-04T06:20:00.000Z', text: '把今天通知汇总成简报',
  state: 'queued', requestId: 'req-1234567890' }

const application: DenialAuthorization = { applicationId: 'app-1234567890', reviewId: 'rv-1', status: 'pending',
  applicantSessionId: 'pm-p1', applicantRole: 'pm', controlSessionId: 'worker-3', projectId: 'p1', ticketId: 't1',
  assignmentId: 'a1', reasonCode: 'OUT_OF_SCOPE', toolName: 'write_file', denialCount: 3,
  requestedAt: '2026-12-04T06:30:00.000Z', decidedAt: '', decision: '' }

/** The home page's own markup for one set of records, mounted the way the browser mounts it. */
function mount(props: { deliveries: CoordinationDelivery[]; queue: RouterQueueEntry[]; applications: DenialAuthorization[] }): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => { root.render(createElement(TodayWork, props)) })
  return container
}

const sample = { deliveries: [delivery(), delivery({ deliveryId: 'dlv-9999999999', status: 'failed_permanent',
  error: '节点拒绝了这条投递', at: '2026-12-04T06:40:00.000Z' })], queue: [queueEntry], applications: [application] }

it('shows every chain as a waybill row with the control plane own state word', () => {
  const markup = mount(sample).innerHTML
  expect(markup).toContain('4 条工作链 · 2 条需要你处理')
  expect(markup).toContain('dlv-1234')
  expect(markup).toContain('投递中')
  expect(markup).toContain('永久失败')
  expect(markup).toContain('排队中')
  expect(markup).toContain('等待操作员决定')
})

it('draws the timeline with one curve per chain and the unconfirmed part dashed', () => {
  const markup = mount(sample).innerHTML
  expect(markup).toContain('tide-curve is-unconfirmed')
  expect(markup).toContain('tide-now-label')
  expect(markup.match(/class="tide-curve/g)?.length).toBeGreaterThan(4)
})

it('expands a row in place into its waybill, and the waybill carries no report body', () => {
  const container = mount(sample)
  const row = [...container.querySelectorAll('tbody tr')].find(item => item.textContent?.includes('dlv-1234'))!
  const button = row.querySelector('button')!
  expect(button.getAttribute('aria-expanded')).toBe('false')
  act(() => { button.click() })
  expect(container.querySelector('.slip')).not.toBeNull()
  expect(container.textContent).toContain('面单只记录控制面自己的事实；报告正文不在这里展示。')
  expect(container.textContent).toContain('控制面已受理')
})

it('keeps only what needs the person when that filter is on', () => {
  const container = mount(sample)
  const filter = [...container.querySelectorAll<HTMLElement>('.seg button')].find(item => item.textContent === '需要我处理')!
  act(() => { filter.click() })
  expect(container.textContent).toContain('永久失败')
  expect(container.textContent).toContain('等待操作员决定')
  expect(container.textContent).not.toContain('投递中')
})

it('says what will appear when there is no chain yet', () => {
  const container = mount({ deliveries: [], queue: [], applications: [] })
  expect(container.textContent).toContain('今天还没有工作链')
})

// The review harness: the real component's own markup beside the stylesheet, for a screenshot pass.
it('writes the review harness when asked', () => {
  if (process.env.IMPECCABLE_REVIEW !== '1') return
  const css = readFileSync(join(process.cwd(), 'src/console/console.css'), 'utf8')
  const dir = join(process.cwd(), '..', '.impeccable', 'review')
  mkdirSync(dir, { recursive: true })
  const container = mount(sample)
  const row = [...container.querySelectorAll('tbody tr')].find(item => item.textContent?.includes('dlv-1234'))!
  act(() => { row.querySelector('button')!.click() })
  writeFileSync(join(dir, 'home.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>今天的工作</title><style>${css}</style>`
    + `<div class="app"><aside class="side"><div class="side-heading"><div class="brand"><span class="brand-mark">S</span>`
    + `<span class="brand-name">Superagent</span></div></div><nav class="nav"><button aria-current="page"><span class="nav-label">控制面</span></button>`
    + `<button><span class="nav-label">项目</span></button><button><span class="nav-label">PM / Worker 会话</span></button>`
    + `<button><span class="nav-label">定时任务</span></button><button><span class="nav-label">记忆</span></button>`
    + `<button><span class="nav-label">节点部署</span></button><button><span class="nav-label">设置</span></button></nav>`
    + `<div class="side-status"><span class="state-mark"><i class="state-line is-live"></i><span class="state-word">DSH 节点在线</span></span></div></aside>`
    + `<main class="main"><div class="top"><span class="is-demo">实时连接</span></div>`
    + `<h1 class="page-title">今天的工作</h1>${container.innerHTML}</main></div>`)
})
