// @vitest-environment jsdom
/**
 * The rest of the home page: every list of records the control plane keeps, as ledger rows.
 *
 * A row shows the record's own state word with a line form that only repeats it, the facts beside it and the actions a
 * person may take on it. Nothing here shows what a report, a digest or a Session said.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type {
  DenialAuthorization, DenialReview, ExternalDisposition, ExternalSubscription, FastRouteReceipt, ProjectGateRecord,
  RouterHandoffRecord, StreamSubscription,
} from '../src/console/api.ts'
import {
  DenialAuthorizations, DenialReviews, ExternalSubscriptions, ProjectGates, RouterHandoffs, RouterRoutes,
  StreamSubscriptions,
} from '../src/console/pages.tsx'

function mount(node: ReactElement): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => { root.render(node) })
  return container
}

const application = (over: Partial<DenialAuthorization> = {}): DenialAuthorization => ({
  applicationId: 'app-1234567890', reviewId: 'rv-1', status: 'pending', applicantSessionId: 'pm-p1', applicantRole: 'pm',
  controlSessionId: 'worker-3', projectId: 'p1', ticketId: 't1', assignmentId: 'a1', reasonCode: 'OUT_OF_SCOPE',
  toolName: 'write_file', denialCount: 3, requestedAt: '2026-12-04T06:30:00.000Z', decidedAt: '', decision: '', ...over,
})

const review = (over: Partial<DenialReview> = {}): DenialReview => ({
  noticeId: 'nt-1', kind: 'system_denial_review', at: '2026-12-04T06:10:00.000Z', status: 'notified',
  controlSessionId: 'worker-3', role: 'worker', projectId: 'p1', ticketId: 't1', assignmentId: 'a1', turnId: 'turn-1',
  toolName: 'write_file', reasonCode: 'OUT_OF_SCOPE', denialCount: 3, targetSessionId: 'pm-p1', targetRole: 'pm',
  nodeId: 'trial-win', backendId: 'dsh', reason: '', taskContext: '工单阶段：执行中', ...over,
})

const receipt = (over: Partial<FastRouteReceipt> = {}): FastRouteReceipt => ({
  requestId: 'req-1234567890', at: '2026-12-04T06:20:00.000Z', text: '把今天通知汇总成简报', path: 'fast',
  outcome: 'standalone_ticket', stage: 'queued', confidence: 0.9, reason: 'rule', detail: '规则直接派了工单', ...over,
})

const handoff = (over: Partial<RouterHandoffRecord> = {}): RouterHandoffRecord => ({
  requestId: 'req-2234567890', kind: 'handoff', at: '2026-12-04T06:25:00.000Z', text: '给官网加一个更新日志页',
  projectId: 'p1', projectTitle: '官网改版', pmSessionId: 'pm-p1', pmStatus: 'idle', instruction: '加一个更新日志页',
  rationale: '属于官网项目', stage: 'assigned', reason: 'ok', detail: '', ...over,
})

const gate = (over: Partial<ProjectGateRecord> = {}): ProjectGateRecord => ({
  requestId: 'req-3234567890', attempt: 1, at: '2026-12-04T06:35:00.000Z', text: '做一套内部工单系统',
  title: '内部工单系统', goal: '让同事能提工单', outcome: 'refused', reason: 'not_parallel', detail: '模块之间耦合太紧',
  conditions: [{ condition: 'multiple_independent_modules', met: true, evidence: '' },
    { condition: 'genuine_parallelism', met: false, evidence: '' }],
  modules: [{ name: '工单', responsibility: '提单', independent: false, evidence: '', anchor: '工单系统' }], ...over,
})

const external = (over: Partial<ExternalSubscription> = {}): ExternalSubscription => ({
  subscriptionId: 'ext-1', sourceId: 'synthetic-group-chat', eventTypes: ['group.message'],
  fields: [{ path: 'groupId', op: 'exact', value: 'demo-group-1' }, { path: 'text', op: 'contains', value: '示例' }],
  targetSessionId: 'pm-p1', targetRole: 'pm', targetProjectId: 'p1', targetTicketId: '', targetAssignmentId: '',
  targetAssignmentEpoch: 1, deliveryMode: 'direct_designated', status: 'active', ratePerMinute: 3, rateWindowSeconds: 60,
  leaseExpiresAt: '2026-12-05T00:00:00.000Z', lastDeliveredAt: '2026-12-04T06:00:00.000Z',
  createdAt: '2026-12-04T05:00:00.000Z', updatedAt: '2026-12-04T05:00:00.000Z', reason: '', contextRef: '/sessions/pm-p1',
  ownerRole: 'operator', throttledCount: 1, duplicateCount: 2, ...over,
})

const disposition = (over: Partial<ExternalDisposition> = {}): ExternalDisposition => ({
  dispositionId: 'dsp-1', subscriptionId: 'ext-1', sourceId: 'synthetic-group-chat', eventId: 'demo-event-1',
  eventType: 'group.message', status: 'sent', reason: '', at: '2026-12-04T06:00:00.000Z', attempt: 1, ...over,
})

const subscription = (over: Partial<StreamSubscription> = {}): StreamSubscription => ({
  subscriptionId: 'sub-1', subscriberSessionId: 'pm-p1', subscriberRole: 'pm', targetSessionId: 'worker-3',
  targetRole: 'worker', targetProjectId: 'p1', targetTicketId: 't1', targetAssignmentId: 'a1', intervalSeconds: 600,
  status: 'active', lastPushedSeq: 12, lastDeliveredAt: '2026-12-04T06:00:00.000Z', nextDueAt: '2026-12-04T06:10:00.000Z',
  createdAt: '2026-12-04T05:00:00.000Z', reason: '', digestStatus: 'delivered_inbox', digestReason: '',
  contextRef: '/sessions/worker-3', ...over,
})

it('shows a pending application with its own state word and the two decisions, and a decided one without them', () => {
  const container = mount(createElement(DenialAuthorizations, {
    applications: [application(), application({ applicationId: 'app-9999999999', status: 'acknowledged',
      decidedAt: '2026-12-04T07:00:00.000Z', decision: 'acknowledged' })],
    refresh: () => {},
  }))
  expect(container.textContent).toContain('等待操作员决定')
  expect(container.textContent).toContain('操作员已知悉（未授予权限）')
  expect([...container.querySelectorAll('button')].map(item => item.textContent)).toEqual(['记录：已知悉', '记录：不授权'])
  expect(container.querySelector('.chip')).toBeNull()
  expect(container.querySelector('.state-line.is-flag')).not.toBeNull()
})

it('reads a routing still on its way as unconfirmed and only a confirmed target as live', () => {
  const container = mount(createElement(RouterRoutes, {
    id: 'router-routes',
    receipts: [receipt(), receipt({ requestId: 'req-2', stage: 'assigned', sessionId: 'worker-3', sessionStatus: 'running' }),
      receipt({ requestId: 'req-3', stage: 'unconfirmed', error: '节点没有确认' }),
      receipt({ requestId: 'req-4', path: 'model', outcome: 'ordinary_reply', stage: 'model', detail: '普通对话' })],
  }))
  expect(container.textContent).toContain('待送达')
  expect(container.textContent).toContain('目标已确认接收')
  expect(container.textContent).toContain('未确认')
  expect(container.textContent).toContain('普通对话')
  expect(container.querySelectorAll('.state-line.is-unconfirmed')).toHaveLength(1)
  expect(container.querySelectorAll('.state-line.is-live')).toHaveLength(1)
  expect(container.querySelectorAll('.state-line.is-waiting')).toHaveLength(1)
})

it('keeps a refused handoff and a refused gate apart: one asks for the person, the other is a decision', () => {
  const handoffs = mount(createElement(RouterHandoffs, {
    id: 'router-handoffs', records: [handoff(), handoff({ requestId: 'req-5', stage: 'refused', detail: 'PM 拒绝接收' })],
  }))
  expect(handoffs.textContent).toContain('PM 已确认接收')
  expect(handoffs.textContent).toContain('未投递')
  expect(handoffs.querySelectorAll('.state-line.is-flag')).toHaveLength(1)

  const gates = mount(createElement(ProjectGates, {
    id: 'router-gates',
    records: [gate(), gate({ requestId: 'req-6', outcome: 'failed', detail: '建项目失败', error: '节点不可用' })],
  }))
  expect(gates.textContent).toContain('未建项目')
  expect(gates.textContent).toContain('建项目失败')
  expect(gates.querySelectorAll('.state-line.is-stopped')).toHaveLength(1)
  expect(gates.querySelectorAll('.state-line.is-flag')).toHaveLength(1)
  expect(gates.textContent).toContain('多个相对独立的模块：成立')
})

it('shows a denial review with the facts of the refusal and never the refused call', () => {
  const container = mount(createElement(DenialReviews, {
    reviews: [review(), review({ noticeId: 'nt-2', status: 'unconfirmed', reason: '节点未确认' })],
  }))
  expect(container.textContent).toContain('已通知上级')
  expect(container.textContent).toContain('节点未确认是否送达')
  expect(container.textContent).toContain('窗口内 3 次')
  expect(container.textContent).toContain('工单阶段：执行中')
  expect(container.querySelectorAll('.state-line.is-unconfirmed')).toHaveLength(1)
})

it('shows a stream subscription scope and opens the child session it is about', () => {
  const navigate = vi.fn()
  const container = mount(createElement(StreamSubscriptions, {
    subscriptions: [subscription(), subscription({ subscriptionId: 'sub-2', status: 'terminal', reason: '子会话已结束' })],
    navigate,
  }))
  expect(container.textContent).toContain('pm pm-p1 → worker worker-3')
  expect(container.textContent).toContain('订阅中')
  expect(container.textContent).toContain('已终止')
  expect(container.textContent).toContain('摘要 已送达')
  act(() => { container.querySelector('button')!.click() })
  expect(navigate).toHaveBeenCalledWith('sessions', 'worker-3')
})

// The review harness: the real components' own markup beside the stylesheet, for a screenshot pass.
it('writes the review harness when asked', () => {
  if (process.env.IMPECCABLE_REVIEW !== '1') return
  const css = readFileSync(join(process.cwd(), 'src/console/console.css'), 'utf8')
  const dir = join(process.cwd(), '..', '.impeccable', 'review')
  mkdirSync(dir, { recursive: true })
  const decisions = mount(createElement(DenialAuthorizations, {
    applications: [application(), application({ applicationId: 'app-9999999999', status: 'acknowledged',
      decidedAt: '2026-12-04T07:00:00.000Z', decision: 'acknowledged' })], refresh: () => {},
  }))
  const reviews = mount(createElement(DenialReviews, { reviews: [review(), review({ noticeId: 'nt-2', status: 'unconfirmed', reason: '节点未确认' })] }))
  const routes = mount(createElement(RouterRoutes, {
    id: 'router-routes',
    receipts: [receipt(), receipt({ requestId: 'req-2', stage: 'assigned', sessionId: 'worker-3', sessionStatus: 'running' }),
      receipt({ requestId: 'req-3', stage: 'unconfirmed', error: '节点没有确认' })],
  }))
  const handoffs = mount(createElement(RouterHandoffs, {
    id: 'router-handoffs', records: [handoff(), handoff({ requestId: 'req-5', stage: 'refused', detail: 'PM 拒绝接收' })],
  }))
  const gates = mount(createElement(ProjectGates, { id: 'router-gates', records: [gate()] }))
  const streams = mount(createElement(StreamSubscriptions, { subscriptions: [subscription()], navigate: () => {} }))
  writeFileSync(join(dir, 'home-rest.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>首页其余区块</title><style>${css}</style>`
    + `<div class="app"><aside class="side"><div class="side-heading"><div class="brand"><span class="brand-mark">S</span>`
    + `<span class="brand-name">Superagent</span></div></div><nav class="nav"><button aria-current="page"><span class="nav-label">控制面</span></button>`
    + `<button><span class="nav-label">项目</span></button><button><span class="nav-label">PM / Worker 会话</span></button>`
    + `<button><span class="nav-label">定时任务</span></button><button><span class="nav-label">记忆</span></button>`
    + `<button><span class="nav-label">节点部署</span></button><button><span class="nav-label">设置</span></button></nav>`
    + `<div class="side-status"><span class="state-mark"><i class="state-line is-live"></i><span class="state-word">DSH 节点在线</span></span></div></aside>`
    + `<main class="main"><div class="top"><span class="is-demo">实时连接</span></div>`
    + `<h1 class="page-title">今天的工作</h1>`
    + `<section class="section" aria-labelledby="decide-title"><div class="section-heading"><h2 id="decide-title">需要你决定</h2>`
    + `<span class="quiet">记录一条决定不会授予任何权限</span></div>${decisions.innerHTML}`
    + `<details class="fold" open><summary>守卫拒绝的调用记录（2 条）</summary>${reviews.innerHTML}</details></section>`
    + `<section class="router" aria-labelledby="router-title"><div class="router-column"><div class="router-heading">`
    + `<span class="router-mark">R</span><h2 id="router-title">Router</h2></div>`
    + `<div class="router-thread"><article class="router-answer"><p>官网改版今天能出第一版，更新日志页还没开始。</p></article>`
    + `<article class="router-ask">把更新日志页也排进去</article></div>`
    + `<div class="router-proposal" role="group" aria-label="待确认的转发提议"><p class="quiet">确认后，Router 会把下面这条消息发给 <b>官网改版</b> 的 PM。</p>`
    + `<p class="proposal-text">把更新日志页排进本周计划</p><div class="detail-actions">`
    + `<button type="button" class="action primary">发给 官网改版</button><button type="button" class="action">取消</button></div></div>`
    + `${routes.innerHTML}${handoffs.innerHTML}${gates.innerHTML}`
    + `<form class="composer"><textarea rows="1" placeholder="问进度，或告诉 Router 接下来要做什么"></textarea>`
    + `<div class="composer-foot"><button type="button" class="composer-attach" aria-label="添加附件">+</button>`
    + `<div class="composer-options"><select aria-label="Router 模型"><option>MiniMax-M4 (minimax)</option></select></div>`
    + `<button type="submit" class="send-round" aria-label="发送">↑</button></div></form>`
    + `<p class="status-note">Router 空闲。</p></div></section>`
    + `<section class="section"><div class="section-heading"><h2>运行概览</h2><span class="quiet">来自控制面的实时统计</span></div>`
    + `<p class="overview-line">2 条工单进行中 · 1 个 Worker 正在执行 · 1 项等待 PM 验收 · 0 个定时任务上次发送失败</p></section>`
    + `<section class="section"><div class="section-heading"><h2>信息流订阅</h2><span class="quiet">上级订阅下级周期摘要的范围与状态</span></div>`
    + `${streams.innerHTML}</section></main></div>`)

  const externals = mount(createElement(ExternalSubscriptions, {
    subscriptions: [external(), external({ subscriptionId: 'ext-2', status: 'cancelled', reason: '操作员取消' })],
    dispositions: [disposition()],
    sessions: [],
    refresh: () => {},
  }))
  writeFileSync(join(dir, 'home-rest-lower.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>首页其余区块（下半）</title><style>${css}</style>`
    + `<div class="app"><aside class="side"><div class="side-heading"><div class="brand"><span class="brand-mark">S</span>`
    + `<span class="brand-name">Superagent</span></div></div><nav class="nav"><button aria-current="page"><span class="nav-label">控制面</span></button>`
    + `<button><span class="nav-label">项目</span></button><button><span class="nav-label">PM / Worker 会话</span></button>`
    + `<button><span class="nav-label">定时任务</span></button><button><span class="nav-label">记忆</span></button>`
    + `<button><span class="nav-label">节点部署</span></button><button><span class="nav-label">设置</span></button></nav></aside>`
    + `<main class="main"><div class="top"><span class="is-demo">实时连接</span></div>`
    + `<h1 class="page-title">今天的工作</h1>`
    + `<section class="router" aria-labelledby="router-title"><div class="router-column"><div class="router-heading">`
    + `<span class="router-mark">R</span><h2 id="router-title">Router</h2></div>`
    + `${routes.innerHTML}${handoffs.innerHTML}${gates.innerHTML}`
    + `<form class="composer"><textarea rows="1" placeholder="问进度，或告诉 Router 接下来要做什么"></textarea>`
    + `<div class="composer-foot"><button type="button" class="composer-attach" aria-label="添加附件">+</button>`
    + `<div class="composer-options"><select aria-label="Router 模型"><option>MiniMax-M4 (minimax)</option></select></div>`
    + `<button type="submit" class="send-round" aria-label="发送">↑</button></div></form>`
    + `<p class="status-note">Router 空闲。会话 router.v1 · 空闲</p></div></section>`
    + `<section class="section"><div class="section-heading"><h2>运行概览</h2><span class="quiet">来自控制面的实时统计</span></div>`
    + `<p class="overview-line">2 条工单进行中 · 1 个 Worker 正在执行 · 1 项等待 PM 验收 · 0 个定时任务上次发送失败</p></section>`
    + `<section class="section"><div class="section-heading"><h2>近期动向</h2><span class="quiet">来自控制面的审计记录</span></div>`
    + `<div class="activity"><ol class="activity-list"><li><div class="activity-row"><span class="event-icon success">✓</span>`
    + `<div><span class="event-title">PM 验收通过</span><span class="event-meta">官网改版 · 工单 t1</span></div>`
    + `<time class="event-time">14:02</time></div></li><li><div class="activity-row"><span class="event-icon failure">!</span>`
    + `<div><span class="event-title">快路由没有投递</span><span class="event-meta">节点未确认</span></div>`
    + `<time class="event-time">13:40</time></div></li></ol></div></section>`
    + `<section class="section"><div class="section-heading"><h2>信息流订阅</h2><span class="quiet">上级订阅下级周期摘要的范围与状态</span></div>`
    + `${streams.innerHTML}</section>`
    + `<section class="section"><div class="section-heading"><h2>外部事件订阅</h2><span class="quiet">外部观察源的事件与它们唤醒的会话</span></div>`
    + `${externals.innerHTML}</section></main></div>`)
  writeFileSync(join(dir, 'home-rest-tail.html'),
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>首页其余区块（尾部）</title><style>${css}</style>`
    + `<div class="app"><aside class="side"><div class="side-heading"><div class="brand"><span class="brand-mark">S</span>`
    + `<span class="brand-name">Superagent</span></div></div><nav class="nav"><button aria-current="page"><span class="nav-label">控制面</span></button>`
    + `<button><span class="nav-label">项目</span></button><button><span class="nav-label">PM / Worker 会话</span></button>`
    + `<button><span class="nav-label">定时任务</span></button><button><span class="nav-label">记忆</span></button>`
    + `<button><span class="nav-label">节点部署</span></button><button><span class="nav-label">设置</span></button></nav></aside>`
    + `<main class="main"><div class="top"><span class="is-demo">实时连接</span></div>`
    + `<h1 class="page-title">今天的工作</h1>`
    + `<section class="section"><div class="section-heading"><h2>运行概览</h2><span class="quiet">来自控制面的实时统计</span></div>`
    + `<p class="overview-line">2 条工单进行中 · 1 个 Worker 正在执行 · 1 项等待 PM 验收 · 0 个定时任务上次发送失败</p></section>`
    + `<section class="section"><div class="section-heading"><h2>近期动向</h2><span class="quiet">来自控制面的审计记录</span></div>`
    + `<div class="activity"><ol class="activity-list"><li><div class="activity-row"><span class="event-icon success">✓</span>`
    + `<div><span class="event-title">PM 验收通过</span><span class="event-meta">官网改版 · 工单 t1</span></div>`
    + `<time class="event-time">14:02</time></div></li><li><div class="activity-row"><span class="event-icon failure">!</span>`
    + `<div><span class="event-title">快路由没有投递</span><span class="event-meta">节点未确认</span></div>`
    + `<time class="event-time">13:40</time></div></li></ol></div></section>`
    + `<section class="section"><div class="section-heading"><h2>信息流订阅</h2><span class="quiet">上级订阅下级周期摘要的范围与状态</span></div>`
    + `${streams.innerHTML}</section>`
    + `<section class="section"><div class="section-heading"><h2>外部事件订阅</h2><span class="quiet">外部观察源的事件与它们唤醒的会话</span></div>`
    + `${externals.innerHTML}</section></main></div>`)
})
