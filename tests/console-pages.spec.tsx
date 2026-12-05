// @vitest-environment jsdom
/**
 * The other pages of the console: Projects, Sessions, Schedules and Nodes.
 *
 * Every state on them is the record's own word with a line form that only repeats it, every record's facts are one paper
 * slip, and every list of records is a list of rows. A stop the node has not confirmed never reads as a stopped Session.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type {
  ConsoleProject, ConsoleTicket, NodeView, ReconcileFinding, SchedulePlan, ScheduleRun, SessionView,
} from '../src/console/api.ts'

vi.mock('../src/console/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/console/api.ts')>()
  return {
    ...actual,
    read: (async (path: string) => {
      if (path === '/v1/sessions') return { sessions: [] }
      if (path.endsWith('/memory')) return { entries: [] }
      if (path.endsWith('/messages')) return { messages: [] }
      if (path.startsWith('/v1/console/stops')) return { stops: [] }
      if (path === '/v1/console/router') return { nodeOnline: true, messages: [], queue: [] }
      throw new Error(`unexpected read: ${path}`)
    }) as unknown as typeof actual.read,
    write: (async () => ({})) as unknown as typeof actual.write,
  }
})

const { FindingRow, NodeCard, ProjectDetail, ScheduleDetail, SessionDetail, TicketRow } = await import('../src/console/pages.tsx')

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

async function mount(node: ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(node) })
  await act(async () => { await Promise.resolve() })
  return container
}

const session = (over: Partial<SessionView> = {}): SessionView => ({
  sessionId: 'worker-3', role: 'worker', projectId: 'p1', assignmentId: 'a1', status: 'running', nodeId: 'trial-win',
  workspace: 'E:\\work\\site', toolProfile: 'worker', createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-04T06:00:00.000Z', tokenVersion: 2, ...over,
})

const ticket = (over: Partial<ConsoleTicket> = {}): ConsoleTicket => ({
  id: 't1', title: '加一个更新日志页', status: 'running',
  assignment: {
    id: 'a1', state: 'running', nodeId: 'trial-win', backendId: 'dsh',
    report: {
      state: 'ready', summary: '页面已写完', at: '2026-12-04T06:00:00.000Z',
      artifacts: [{ nodeId: 'trial-win', relativePath: 'CHANGELOG.md', sizeBytes: 2048, sha256: 'a'.repeat(64), updatedAt: '2026-12-04T06:00:00.000Z' }],
    },
  },
  ...over,
})

const project = (over: Partial<ConsoleProject> = {}): ConsoleProject => ({
  id: 'p1-1234567890', title: '官网改版', goal: '把官网换成新设计', workspace: 'E:\\work\\site', status: 'active',
  pmSessionId: 'pm-p1', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-04T06:00:00.000Z',
  latestReport: { summary: '第一版已上线', at: '2026-12-04T05:00:00.000Z' }, tickets: [ticket()], ...over,
})

const plan = (over: Partial<SchedulePlan> = {}): SchedulePlan => ({
  id: 'sch-1234567890', projectId: 'p1', projectTitle: '官网改版', projectStatus: 'active', name: '每天早上汇总进度',
  rule: 'daily:09:00', ruleText: '每天 09:00', message: '把昨天进度汇总成一段话', enabled: true,
  nextAt: '2026-12-05T01:00:00.000Z', lastAt: '2026-12-04T01:00:00.000Z', lastState: 'delivered',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-04T01:00:00.000Z', ...over,
})

const run = (over: Partial<ScheduleRun> = {}): ScheduleRun => ({
  runId: 'run-1', planId: 'sch-1234567890', projectId: 'p1', name: '每天早上汇总进度', rule: 'daily:09:00',
  reason: 'scheduled', plannedAt: '2026-12-04T01:00:00.000Z', finishedAt: '2026-12-04T01:00:20.000Z',
  state: 'delivered', acknowledged: true, skipped: 0, ...over,
})

const node = (over: Partial<NodeView> = {}): NodeView => ({
  nodeId: 'trial-win', backend: 'dsh', version: '0.2.2', online: true, at: '2026-12-04T06:00:00.000Z',
  capabilities: ['sessions', 'interrupt'], ...over,
})

const finding = (over: Partial<ReconcileFinding> = {}): ReconcileFinding => ({
  id: 'f1', kind: 'orphan-worker', sessionId: 'worker-3', projectId: 'p1', action: 'stop', outcome: 'ok', ...over,
})

const noop = (): void => {}
const action = { state: { busy: false, error: '', message: '' }, run: noop }

it('reads a Ticket that waits for a person as a flag and a running one as live, and lists what the report named', async () => {
  const container = await mount(createElement('ul', { className: 'ledger-list' },
    createElement(TicketRow, { ticket: ticket() }),
    createElement(TicketRow, { ticket: ticket({ id: 't2', title: '补一段文案', status: 'blocked', assignment: undefined }) })))
  expect(container.textContent).toContain('执行中')
  expect(container.textContent).toContain('等待人工')
  expect(container.querySelectorAll('.state-line.is-live')).toHaveLength(1)
  expect(container.querySelectorAll('.state-line.is-flag')).toHaveLength(1)
  expect(container.textContent).toContain('CHANGELOG.md · 2048 字节')
  expect(container.querySelector('.chip')).toBeNull()
})

it('reads a node that is not answering as a flag, and still offers the old Android key registration', async () => {
  const online = await mount(createElement(NodeCard, { node: node() }))
  expect(online.textContent).toContain('在线')
  expect(online.querySelector('.state-line.is-live')).not.toBeNull()
  const offline = await mount(createElement(NodeCard, { node: node({ online: false }), onRegisterKey: noop }))
  expect(offline.textContent).toContain('离线')
  expect(offline.querySelector('.state-line.is-flag')).not.toBeNull()
  expect(offline.querySelector('button')?.getAttribute('aria-label')).toBe('登记 trial-win 的 Android 安装确认公钥')
})

it('keeps a finding that was only recorded apart from one that failed', async () => {
  const container = await mount(createElement('ul', { className: 'ledger-list' },
    createElement(FindingRow, { finding: finding() }),
    createElement(FindingRow, { finding: finding({ id: 'f2', outcome: 'failed', reason: '节点拒绝' }) }),
    createElement(FindingRow, { finding: finding({ id: 'f3', outcome: 'reported', kind: 'unknown-status', reason: '状态不明' }) })))
  expect(container.textContent).toContain('已归档')
  expect(container.textContent).toContain('清理失败')
  expect(container.textContent).toContain('仅记录')
  expect(container.querySelectorAll('.state-line.is-flag')).toHaveLength(1)
  expect(container.querySelectorAll('.state-line.is-stopped')).toHaveLength(1)
})

it('shows a plan as one paper slip and its runs as rows, and a failed send as a flag', async () => {
  const container = await mount(createElement(ScheduleDetail, {
    plan: plan({ lastState: 'failed', lastError: '节点没有确认' }), offset: 480,
    runs: [run(), run({ runId: 'run-2', state: 'failed', acknowledged: false, error: 'PM 未启动' })],
    error: '', editing: false, name: '', rule: '', message: '', onEdit: noop, onCancelEdit: noop, onSave: noop,
    onName: noop, onRule: noop, onMessage: noop, confirming: false, onAskDelete: noop, onCancelDelete: noop, action,
  }))
  expect(container.querySelector('.slip')).not.toBeNull()
  expect(container.textContent).toContain('每天 09:00 · daily:09:00')
  expect(container.textContent).toContain('节点没有确认')
  expect(container.textContent).toContain('已送达')
  expect(container.textContent).toContain('失败')
  expect(container.querySelectorAll('.state-line.is-flag')).toHaveLength(1)
  expect(container.querySelector('#schedule-pause')).not.toBeNull()
  expect(container.querySelector('#schedule-run')).not.toBeNull()
})

it('shows a Project as one paper slip with its Tickets as rows and its lifecycle actions', async () => {
  const container = await mount(createElement(ProjectDetail, { project: project(), revision: 1, refresh: noop }))
  expect(container.querySelector('.slip')).not.toBeNull()
  expect(container.textContent).toContain('把官网换成新设计')
  expect(container.textContent).toContain('进行中')
  expect(container.textContent).toContain('pm-p1 · 尚未启动')
  expect(container.querySelectorAll('.ledger-row')).toHaveLength(1)
  expect([...container.querySelectorAll('.detail-actions button')].map(item => item.textContent))
    .toEqual(['启动 PM', '暂停', '结束项目', '归档'])
})

it('never reads a Session whose stop the node has not confirmed as stopped', async () => {
  const running = await mount(createElement(SessionDetail, {
    session: session(), title: '加一个更新日志页', projectTitle: '官网改版', projectStatus: 'active',
    revision: 1, refresh: noop, ticket: ticket(), superiorId: 'pm-p1',
  }))
  expect(running.querySelector('.session-header .state-line.is-live')).not.toBeNull()
  expect(running.textContent).toContain('执行中')
  expect(running.querySelector('.slip')).not.toBeNull()
  expect(running.textContent).toContain('会话令牌版本')

  const unconfirmed = await mount(createElement(SessionDetail, {
    session: session({ operatorStop: { state: 'requested', at: '2026-12-04T06:30:00.000Z', by: 'operator' } }),
    title: '加一个更新日志页', projectTitle: '官网改版', projectStatus: 'active',
    revision: 1, refresh: noop, ticket: ticket(), superiorId: 'pm-p1',
  }))
  expect(unconfirmed.textContent).toContain('停止未确认')
  expect(unconfirmed.querySelector('.session-header .state-line.is-unconfirmed')).not.toBeNull()
})

// The review harness: the real components' own markup beside the stylesheet, for a screenshot pass.
it('writes the review harness when asked', async () => {
  if (process.env.IMPECCABLE_REVIEW !== '1') return
  const css = readFileSync(join(process.cwd(), 'src/console/console.css'), 'utf8')
  const dir = join(process.cwd(), '..', '.impeccable', 'review')
  mkdirSync(dir, { recursive: true })
  const detail = await mount(createElement(ProjectDetail, { project: project(), revision: 1, refresh: noop }))
  const schedule = await mount(createElement(ScheduleDetail, {
    plan: plan({ lastState: 'failed', lastError: '节点没有确认' }), offset: 480,
    runs: [run(), run({ runId: 'run-2', state: 'failed', acknowledged: false, error: 'PM 未启动' })],
    error: '', editing: false, name: '', rule: '', message: '', onEdit: noop, onCancelEdit: noop, onSave: noop,
    onName: noop, onRule: noop, onMessage: noop, confirming: false, onAskDelete: noop, onCancelDelete: noop, action,
  }))
  const nodes = await mount(createElement('div', null,
    createElement(NodeCard, { node: node() }),
    createElement(NodeCard, { node: node({ nodeId: 'phone-1', backend: 'android', online: false, version: '0.1.0', capabilities: [] }) })))
  const findings = await mount(createElement('ul', { className: 'ledger-list' },
    createElement(FindingRow, { finding: finding() }),
    createElement(FindingRow, { finding: finding({ id: 'f2', outcome: 'failed', reason: '节点拒绝' }) })))
  const sessionView = await mount(createElement(SessionDetail, {
    session: session(), title: '加一个更新日志页', projectTitle: '官网改版', projectStatus: 'active',
    revision: 1, refresh: noop, ticket: ticket(), superiorId: 'pm-p1',
  }))
  const shell = (crumb: string, current: string, body: string): string =>
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${crumb}</title><style>${css}</style>`
    + `<div class="app"><aside class="side"><div class="side-heading"><div class="brand"><span class="brand-mark">S</span>`
    + `<span class="brand-name">Superagent</span></div></div><nav class="nav">`
    + ['控制面', '项目', 'PM / Worker 会话', '定时任务', '记忆', '节点部署', '设置']
      .map(label => `<button${label === current ? ' aria-current="page"' : ''}><span class="nav-label">${label}</span></button>`).join('')
    + `</nav></aside><main class="main"><div class="top"><span class="is-demo">实时连接</span></div>`
    + `${body}</main></div>`
  writeFileSync(join(dir, 'pages.html'), shell('项目', '项目',
    `<h1 class="page-title">官网改版</h1><div class="workspace-detail panel padded">${detail.innerHTML}</div>`))
  writeFileSync(join(dir, 'pages-lower.html'), shell('定时任务', '定时任务',
    `<h1 class="page-title">每天早上汇总进度</h1><div class="panel padded">${schedule.innerHTML}</div>`
    + `<h1 class="page-title" style="margin-top:34px">节点部署</h1><div class="panel padded"><h2>执行节点</h2>${nodes.innerHTML}`
    + `<h3>清理残留会话</h3><ul class="ledger-list">${findings.innerHTML}</ul></div>`))
  writeFileSync(join(dir, 'sessions.html'), shell('PM / Worker 会话', 'PM / Worker 会话',
    `<h1 class="page-title">加一个更新日志页</h1><div class="workspace-detail session-pane panel">${sessionView.innerHTML}</div>`))
})
