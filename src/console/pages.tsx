/**
 * The console's pages.
 *
 * Every number, name and state on them comes from the control plane's own API: the pages read the facts the kernel
 * derives and show them. A capability the control plane does not have yet is named as such, so the console never fills a
 * gap with an example.
 *
 * The writes here are the operator's own: they go through the control plane's routes, which use the domain's own
 * primitives. The console never acts as a PM — accepting a Worker's result stays the PM's own decision, and the browser
 * has no button for it.
 */
import { Fragment, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import {
  cancelExternalSubscription, createExternalSubscription, emitSyntheticEvent, messageOf, put, read, readAndroidCodePairing,
  readExternalSubscriptions,
  remove, updateExternalSubscription, write, type AuditEntry, type ConsoleProject, type ConsoleTicket,
  type CoordinationDelivery, type DenialAuthorization, type DenialReview, type ExternalDisposition, type ExternalEmitResult,
  type ExternalSubscription, type FastRouteReceipt, type NodeView, type Overview,
  type StreamSubscription,
  type ProjectGateRecord, type ProjectMemoryEntry, type ReconcileFinding, type ReconcileRun, type RouterHandoffRecord,
  type RouterQueueEntry, type RouterState, type ScheduleCounts, type SchedulePlan, type ScheduleRun, type SessionMessage,
  type SessionView, type StopNotice, type StreamStatus,
} from './api.ts'
import { Icon } from './icons.tsx'
import { Markdown } from './markdown.tsx'
import { MemoryKeyForm, type MemoryKeyNode } from './memory-key.tsx'
import { AndroidPairingControl } from './phone-pairing.tsx'
import { AndroidShortCodePanel } from './phone-pairing-code.tsx'
import { modelKey, readPreferences } from './preferences.ts'
// The record row lives with the other primitives; the pages and the panels beside them share it from there.
export { LedgerRow } from './primitives.tsx'
import { LedgerRow, Segmented, Slip, StateMark, TideTimeline, type WorkState } from './primitives.tsx'
import { ROUTER_ATTACHMENT_BYTES, ROUTER_ATTACHMENT_COUNT, type RouterModel,
  type RouterOptions, type RouterTextAttachment } from '../shared/protocol.ts'

/** What a page is told about the console around it. */
export interface PageProps {
  /** Changes whenever the control plane recorded something, so the page reads its facts again. */
  revision: number
  /**
   * Read the page's facts again, now.
   *
   * An action the control plane carried out does not always leave an event behind — a note written to a Project's
   * memory is one — and a page that waits for the next event would show a state that is already out of date. This is
   * the way a page asks for its own facts again after an action it started.
   */
  refresh: () => void
  /**
   * Go to another page.
   *
   * `where` names what the page should show first: the home page sends `failed` to the scheduled tasks, so the cell of
   * failures leads to the tasks that actually failed.
   */
  navigate: (page: string, where?: string) => void
  /**
   * What the page should show first, as the last navigation asked for.
   *
   * It is empty unless a person came from a cell that points at something — the home page's failure cell sends `failed`.
   */
  focus?: string
  /** Forget the control-plane key and go back to the sign-in. */
  signOut: () => void
  /**
   * The control plane's own facts, as the shell already read them.
   *
   * A page that shows what the control plane can see right now reads these instead of asking again: the shell keeps them
   * current, and a second request would only repeat what it already knows.
   */
  overview?: Overview
  /**
   * Whether the event stream is connected right now.
   *
   * A page that shows live facts says so when the stream is not connected, because the numbers it holds are then as old as
   * the last event it received.
   */
  stream?: StreamStatus
}

/**
 * Load one thing, and again whenever the control plane recorded something.
 *
 * `key` names what the load is about: a page that shows one Session's messages reads them again when the person picks
 * another Session, not only when the control plane recorded something.
 */
export function useLoaded<T>(load: () => Promise<T>, revision: number, key?: string): { data: T | undefined; error: string } {
  const [data, setData] = useState<T | undefined>(undefined)
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    load().then(value => {
      if (cancelled) return
      setData(value)
      setError('')
    }).catch((reason: unknown) => {
      if (!cancelled) setError(messageOf(reason))
    })
    return () => { cancelled = true }
  }, [revision, key])
  return { data, error }
}

/** What an operator action leaves behind: whether it is running, and what it said. */
interface ActionState {
  busy: boolean
  message: string
  error: string
}

/**
 * Run one operator action and keep what it left behind.
 *
 * The work is a callback, not a promise: the action is marked busy before the request starts, so a request can never
 * begin before the page knows it is running — and a second click cannot start a second one.
 *
 * A refused action shows the control plane's own reason: the domain's rules are the ones that refuse, and the console
 * does not replace their words with its own. The wording of a success may depend on the answer, because an answer that
 * says "not confirmed" is not a success.
 *
 * `onSuccess` runs after an action that worked, so the page reads its facts again: an action that leaves no event
 * behind would otherwise keep the old facts on screen until something else happened.
 */
export function useAction(onSuccess?: () => void): {
  state: ActionState
  run: (work: () => Promise<unknown>, done?: string | ((result: unknown) => string)) => void
} {
  const [state, setState] = useState<ActionState>({ busy: false, message: '', error: '' })
  const run = (work: () => Promise<unknown>, done: string | ((result: unknown) => string) = '已完成'): void => {
    setState({ busy: true, message: '', error: '' })
    void work().then(
      (result: unknown) => {
        onSuccess?.()
        setState({ busy: false,
          message: typeof done === 'function' ? done(result) : done, error: '' })
      },
      (reason: unknown) => setState({ busy: false, message: '', error: messageOf(reason) }),
    )
  }
  return { state, run }
}

/**
 * The wording of a message that the control plane delivered to a Session, as the answer says it went.
 *
 * The answer waits for the node's own confirmation, so `running` really means the Worker has the message. A message the
 * node refused never comes back as a success: the server answers with an error instead, and the console shows it as one.
 */
export function deliveredWording(result: unknown): string {
  const value = result as { via?: string; delivered?: string }
  if (value.via !== 'ticket') return '消息已发出'
  if (value.delivered === 'running') return '消息已送达 Worker'
  if (value.delivered === 'started') return '消息已排队：Worker 启动后会读到它'
  if (value.delivered === 'failed') return '消息未送达 Worker'
  return '消息已排队：Worker 恢复后会读到它'
}

/**
 * The wording of a pause, which says what the pause did to the Project's Workers.
 *
 * The pause is written either way, so the answer says so; a Worker the node did not confirm as stopped is named, with the
 * reason the control plane has, instead of being counted as stopped.
 */
export function pauseWording(result: unknown): string {
  const value = result as { workers?: { stopped?: string[]; failures?: { ticketId: string; error: string }[] } }
  const workers = value.workers
  const failures = workers?.failures ?? []
  const stopped = workers?.stopped ?? []
  if (failures.length > 0) {
    const details = failures.map(({ ticketId, error }) => `${ticketId}（${error}）`).join('、')
    return `项目已暂停。有 ${failures.length} 个 Worker 未确认停止。${details}`
  }
  if (stopped.length > 0) return `项目已暂停，${stopped.length} 个 Worker 已停止`
  return '项目已暂停'
}

/** The wording of a stop the node may or may not have confirmed. */
function stoppedWording(result: unknown): string {
  const value = result as { cancelled?: boolean; stopped?: boolean; error?: string }
  if (value.cancelled === true || value.stopped === true) return 'Worker 已停止'
  return `Worker 未确认停止${value.error === undefined ? '' : `：${value.error}`}`
}

/**
 * The wording of a cancel of a whole Ticket.
 *
 * The scope is part of the answer: the Ticket is over, and the other Tickets and Workers of the Project are not.
 */
function ticketStoppedWording(result: unknown): string {
  const value = result as { stopped?: boolean; confirmed?: boolean; error?: string }
  if (value.stopped !== true) return `工单未确认结束${value.error === undefined ? '' : `：${value.error}`}`
  return '工单已结束（同一项目的其他工单与 Worker 不受影响）'
}

/**
 * The wording of a stop of a PM or Router Session.
 *
 * The scope is part of the answer: a PM that was stopped is only that PM, and a Router that was stopped is only that
 * Router. The words say so, because the operator has to know that the Project and its Tickets are untouched.
 */
function sessionStoppedWording(result: unknown): string {
  const value = result as { stopped?: boolean; scope?: string; error?: string }
  if (value.stopped !== true) return `会话未确认停止${value.error === undefined ? '' : `：${value.error}`}`
  if (value.scope === 'assignment') return '派工已停止，工单仍然开着'
  return '会话已停止（只停这一个会话）'
}

/**
 * The wording of an interrupt.
 *
 * The node's own answer decides: a turn that was not interrupted says why, and a turn that was names the turn it was.
 */
function interruptedWording(result: unknown): string {
  const value = result as { interrupted?: boolean; turn?: number; error?: string }
  if (value.interrupted !== true) return `未打断当前回合${value.error === undefined ? '' : `：${value.error}`}`
  return value.turn === undefined ? '当前回合已打断' : `第 ${value.turn} 回合已打断`
}

/**
 * The wording of a message a person sent to the Router.
 *
 * A message that waits says so, and a message the node refused says why: the queue shows the same facts, and the line
 * under the composer must not claim more than the control plane knows. An interruption and a message are two facts, and
 * the wording names both. A message the Fast Router claimed never reached the Router at all, and the wording says what
 * became of it instead of claiming a delivery to a model that never read it.
 */
function routerSendWording(result: unknown): string {
  const value = result as { queue?: { state?: string; error?: string }; delivered?: string
    interrupt?: { interrupted?: boolean }; routing?: FastRouteReceipt }
  if (value.routing !== undefined) return routingWording(value.routing)
  const state = value.queue?.state ?? value.delivered
  if (state === 'failed') {
    return `消息发送失败${value.queue?.error === undefined ? '' : `：${value.queue.error}`}`
  }
  if (state === 'unconfirmed') {
    return `节点未确认消息是否送达${value.queue?.error === undefined ? '' : `：${value.queue.error}`}`
  }
  if (state === 'routed') return '消息已由快路由直接处理，没有进入 Router 对话'
  if (value.interrupt?.interrupted === true) {
    return state === 'sent' || state === 'read'
      ? '已打断当前回合，消息已交给下一轮'
      : '已打断当前回合，消息已排队交给下一轮'
  }
  if (state === 'queued' || state === 'sending') return '消息已排队，当前回合结束后自动交给下一轮'
  return '消息已送达 Router'
}

/** What a routing did, as the console's own words. */
const ROUTE_OUTCOME: Record<string, string> = {
  existing_ticket: '续接独立工单',
  existing_project_pm: '交给项目 PM',
  standalone_ticket: '派了独立工单',
  read_only: '按权威记录回答',
  escalate: '规则未动手',
  ordinary_reply: '普通对话',
  refused: '已拒绝（未投递）',
}

/** How far a routing got, as the console's own words. */
const ROUTE_STAGE: Record<string, string> = {
  accepted: '已认领，待处理',
  routing: '正在路由',
  queued: '待送达',
  assigned: '目标已确认接收',
  escalated: '已交给高层 Router',
  model: '由模型处理',
  failed: '失败',
  unconfirmed: '未确认',
}

/** What a decision of the Project Gate became, as the console's own words. */
const GATE_OUTCOME: Record<string, string> = {
  created: '已建项目',
  refused: '未建项目',
  failed: '建项目失败',
  creating: '正在建项目',
}

/**
 * Which kind of handoff it was, as the console's own words.
 *
 * The two are told apart because they mean different things: one is the Router's own decision about work that belonged
 * to a Project, and the other is the brief of a Project the Router just created.
 */
const HANDOFF_OUTCOME: Record<string, string> = {
  handoff: '交给项目 PM',
  brief: '新项目工作说明',
}

/** How far a handoff got, as the console's own words. */
const HANDOFF_STAGE: Record<string, string> = {
  accepted: '已认领，待处理',
  routing: '正在投递',
  queued: '待送达',
  assigned: 'PM 已确认接收',
  refused: '未投递',
  failed: '投递失败',
  unconfirmed: '未确认送达',
}

/** The four conditions of the Project Gate, as the console's own words. */
const GATE_CONDITION: Record<string, string> = {
  multiple_independent_modules: '多个相对独立的模块',
  reasonable_decoupling: '模块之间合理解耦',
  genuine_parallelism: '模块可以真实并行',
  benefit_outweighs_coordination: '并行收益抵消协调成本',
}

/**
 * The wording of a message the Fast Router claimed.
 *
 * The line names the target and how far it got, and it never says that a Worker is running before the node says so: a
 * Worker that was asked to start is "待送达" until the node confirms it. A question the record answered says the answer.
 */
function routingWording(receipt: FastRouteReceipt): string {
  if (receipt.stage === 'failed' || receipt.stage === 'unconfirmed') {
    return `快路由没有投递${receipt.error === undefined ? '' : `：${receipt.error}`}`
  }
  if (receipt.outcome === 'read_only') {
    return receipt.answer ?? '快路由按权威记录回答了这条消息'
  }
  const outcome = ROUTE_OUTCOME[receipt.outcome] ?? receipt.outcome
  const stage = ROUTE_STAGE[receipt.stage] ?? receipt.stage
  const target = receipt.target === undefined ? '' : `（${receipt.target.title || receipt.target.id}）`
  return `快路由：${outcome}${target} · ${stage}`
}

/**
 * The wording of a revocation.
 *
 * The authority is gone either way, but a Session that did not really stop is said so: an HTTP answer of 200 is not a
 * stopped Worker.
 */
function revokedWording(result: unknown): string {
  const value = result as { revoked?: boolean; stopped?: boolean; error?: string }
  if (value.revoked !== true) return '未能撤销会话权限'
  if (value.stopped === false) {
    return `会话权限已撤销，但会话未确认停止${value.error === undefined ? '' : `：${value.error}`}`
  }
  return '会话权限已撤销'
}

/** The wording of a Project action that stops Workers: a partial success says so. */
export function projectWording(what: string, result: unknown): string {
  const value = result as { failures?: string[]; stopped?: string[] }
  const failures = value.failures?.length ?? 0
  const stopped = value.stopped?.length ?? 0
  if (failures > 0) return `${what}，但有 ${failures} 个 Worker 未确认停止`
  if (stopped === 0) return what
  return `${what}，${stopped} 个 Worker 已停止`
}

/** The time of a fact, as a person reads it. */
function timeOf(at: string): string {
  const moment = new Date(at)
  if (Number.isNaN(moment.getTime())) return at
  return moment.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

/** The time of a fact, with its day. */
export function stampOf(at: string): string {
  const moment = new Date(at)
  if (Number.isNaN(moment.getTime())) return at
  return moment.toLocaleString('zh-CN', { hour12: false })
}

/** How an audit entry reads on the home page. */
function activityOf(entry: AuditEntry): { title: string; meta: string; icon: string; tone: string } {
  const detail = entry.detail
  switch (`${entry.kind}.${entry.action}`) {
    case 'project.created': return { title: '创建了项目', meta: detail, icon: 'project', tone: '' }
    case 'project.pm-ready': return { title: '项目 PM 已就绪', meta: detail, icon: 'ok', tone: 'success' }
    case 'project.reported': return { title: 'PM 提交了项目报告', meta: detail, icon: 'chat', tone: '' }
    case 'project.paused': return { title: '暂停了项目', meta: detail, icon: 'clock', tone: '' }
    case 'project.resumed': return { title: '恢复了项目', meta: detail, icon: 'ok', tone: 'success' }
    case 'project.stopped': return { title: '结束了项目', meta: detail, icon: 'fail', tone: 'failure' }
    case 'project.archived': return { title: '归档了项目', meta: detail, icon: 'project', tone: '' }
    case 'project.unarchived': return { title: '取消归档项目', meta: detail, icon: 'project', tone: '' }
    case 'project.remembered': return { title: '记下了项目备忘', meta: detail, icon: 'assign', tone: '' }
    case 'project.gate-created': return { title: '门禁放行后创建了项目', meta: detail, icon: 'project', tone: 'success' }
    case 'project.gate-refused': return { title: '未自动创建项目', meta: detail, icon: 'fail', tone: 'failure' }
    case 'ticket.created': return {
      title: entry.actor === 'router' ? 'Router 分派了独立工单' : 'PM 分派了工单', meta: detail, icon: 'assign', tone: '',
    }
    case 'assignment.started': return { title: 'Worker 开始执行', meta: detail, icon: 'assign', tone: '' }
    case 'review.accepted': return { title: 'PM 验收通过', meta: detail, icon: 'ok', tone: 'success' }
    case 'review.rejected': return { title: 'PM 要求返工', meta: detail, icon: 'fail', tone: 'failure' }
    case 'node.online': return { title: '节点已连接', meta: detail, icon: 'node', tone: 'success' }
    case 'node.offline': return { title: '节点已断开', meta: detail, icon: 'node', tone: 'failure' }
    case 'session.message': return { title: '发送了消息', meta: detail, icon: 'chat', tone: '' }
    case 'session.cancelled': return { title: '停止了会话', meta: detail, icon: 'fail', tone: 'failure' }
    case 'session.stopped': return { title: '停止了会话', meta: detail, icon: 'fail', tone: 'failure' }
    case 'session.archived': return { title: '归档了会话', meta: detail, icon: 'project', tone: '' }
    case 'session.revoked': return { title: '撤回了会话权限', meta: detail, icon: 'fail', tone: 'failure' }
    case 'session.permission': return { title: '修改了会话权限', meta: detail, icon: 'settings', tone: '' }
    case 'session.proposal': return { title: 'Router 提交了转发提议', meta: detail, icon: 'chat', tone: '' }
    case 'session.relayed': return { title: '已把 Router 的提议发给项目 PM', meta: detail, icon: 'ok', tone: 'success' }
    case 'session.routed': return {
      title: entry.outcome === 'failed' ? '快路由没有投递' : entry.outcome === 'skipped' ? '快路由交给了高层 Router' : '快路由已处理一条消息',
      meta: detail, icon: entry.outcome === 'failed' ? 'fail' : 'assign', tone: entry.outcome === 'failed' ? 'failure' : '',
    }
    case 'session.proposal-cancelled': return { title: '取消了 Router 的转发提议', meta: detail, icon: 'fail', tone: '' }
    case 'schedule.created': return { title: '新建了定时任务', meta: detail, icon: 'clock', tone: '' }
    case 'schedule.updated': return { title: '修改了定时任务', meta: detail, icon: 'clock', tone: '' }
    case 'schedule.paused': return { title: '暂停了定时任务', meta: detail, icon: 'clock', tone: '' }
    case 'schedule.resumed': return { title: '恢复了定时任务', meta: detail, icon: 'ok', tone: 'success' }
    case 'schedule.deleted': return { title: '删除了定时任务', meta: detail, icon: 'fail', tone: '' }
    case 'schedule.run.delivered': return { title: '定时任务已送达', meta: detail, icon: 'ok', tone: 'success' }
    case 'schedule.run.failed': return { title: '定时任务没有送达', meta: detail, icon: 'fail', tone: 'failure' }
    case 'schedule.run.interrupted': return { title: '定时任务被中断', meta: detail, icon: 'fail', tone: 'failure' }
    default: break
  }
  if (entry.kind === 'report') {
    return { title: 'Worker 报告', meta: detail, icon: 'chat', tone: entry.action === 'failed' ? 'failure' : '' }
  }
  if (entry.kind === 'denial') {
    return { title: entry.action === 'fused' ? '守卫打断了重复越权的回合' : '守卫拒绝了越权调用',
      meta: detail, icon: 'fail', tone: entry.outcome === 'failed' ? 'failure' : '' }
  }
  if (entry.kind === 'memory') {
    if (entry.action === 'review-started') {
      return { title: '记忆管理员开始审核一条候选', meta: entry.targetId, icon: 'chat', tone: '' }
    }
    if (entry.action === 'reviewed') {
      return { title: '记忆管理员决定了一条候选', meta: entry.targetId, icon: 'ok', tone: 'success' }
    }
    if (entry.action === 'returned') {
      return { title: '一条候选被退回，等待补充上下文', meta: entry.targetId, icon: 'chat', tone: '' }
    }
    if (entry.action === 'maintenance') {
      return { title: entry.outcome === 'failed' ? '每日记忆巡检没有完成' : '每日记忆巡检完成',
        meta: entry.targetId, icon: 'clock', tone: entry.outcome === 'failed' ? 'failure' : 'success' }
    }
  }
  if (entry.kind === 'session' && entry.action.startsWith('reconcile-')) {
    const title = entry.outcome === 'ok' ? '已停止并归档残留会话'
      : entry.outcome === 'failed' ? '会话清理失败' : '会话检查发现异常'
    return { title, meta: entry.targetId, icon: 'node', tone: entry.outcome === 'failed' ? 'failure' : '' }
  }
  return { title: `${entry.kind} · ${entry.action}`, meta: detail, icon: 'chat', tone: '' }
}

/**
 * The recent activity of the home page.
 *
 * The newest facts come first, but the PM's and the Worker's own facts are kept: a scheduled task that fires every few
 * minutes must not push the record of the work itself off the list. When the newest slice holds none of them, the newest
 * one that exists is kept in its place.
 */
function recentActivity(entries: AuditEntry[]): AuditEntry[] {
  const isWork = (entry: AuditEntry): boolean =>
    entry.kind === 'ticket' || entry.kind === 'assignment' || entry.kind === 'report'
    || entry.kind === 'review' || entry.kind === 'session'
  const newest = entries.slice(0, 8)
  if (newest.some(isWork)) return newest
  const kept = entries.find(isWork)
  return kept === undefined ? newest : [...newest.slice(0, 7), kept].sort((a, b) => b.seq - a.seq)
}

/** How a Ticket's status reads on the Projects page. */

/** The status of a Ticket, in the console's own words. */
const TICKET_STATUS: Record<string, string> = {
  open: '待派工',
  running: '执行中',
  waiting: '待 PM 验收',
  blocked: '等待人工',
  failed: '失败',
  completed: '已完成',
  stopped: '已停止',
  archived: '已归档',
}

/** The status of a Session, in the console's own words. */
const SESSION_STATUS: Record<string, string> = {
  starting: '启动中',
  idle: '空闲',
  running: '执行中',
  stopping: '停止中',
  stopped: '已停止',
  archived: '已归档',
  failed: '失败',
}

/** The role of a Session, in the console's own words. */
const SESSION_ROLE: Record<string, string> = {
  router: 'Router',
  pm: 'PM',
  worker: 'Worker',
  scout: '侦察',
}

/**
 * The id one message carries, so a repeated request is the same message.
 *
 * A browser that cannot make a UUID still gets an id; the control plane then names the message itself, and the only
 * thing that is lost is the protection against a repeated request.
 */
function messageId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    // A browser without the UUID API still gets an id; the control plane then names the message itself, and the only
    // thing that is lost is the protection against a repeated request.
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
}

/**
 * The stop notices one Session's logical superior reads.
 *
 * The superior of a PM is the Router, the superior of a Worker is the PM of its Project (the Router, for a standalone
 * Ticket), and the Router has no superior above it — so it reads the notices about the work it is above.
 */
function superiorQuery(session: SessionView, superiorId: string): string {
  if (session.role === 'pm') return `superiorKind=pm&superiorId=${encodeURIComponent(session.sessionId)}`
  if (session.role === 'router') return 'superiorKind=router&superiorId=router'
  if (superiorId === '' || superiorId === 'router') return 'superiorKind=router&superiorId=router'
  return `superiorKind=pm&superiorId=${encodeURIComponent(superiorId)}`
}

/** What became of a message a person sent to the Router, in the console's own words. */
const QUEUE_STATE: Record<string, string> = {
  queued: '排队中',
  sending: '正在送出',
  sent: '已送达节点，等待回合读取',
  read: '已被回合读取',
  failed: '发送失败',
  unconfirmed: '节点未确认是否送达',
  routed: '快路由已自行处理',
}

/** What became of the delivery of a report, in the console's own words. */
const COORDINATION_STATUS: Record<string, string> = {
  accepted_pending: '已接受，待发送',
  dispatching: '投递中',
  delivered_inbox: '已送达收件箱',
  consumed_turn: '已被回合读取',
  unconfirmed: '节点未确认是否送达',
  blocked_target_inactive: '目标已停用',
  blocked_node_unavailable: '节点不可用',
  rejected_stale_or_revoked: '权限或代际已失效',
  failed_permanent: '永久失败',
  superseded: '已被更新的报告取代',
  deferred_for_resume: '等待项目恢复',
}

/** How a denial review reads in the console's own words. */
const DENIAL_STATUS: Record<string, string> = {
  pending_manager_online: '等待上级上线',
  dispatching: '正在送达',
  notified: '已通知上级',
  unconfirmed: '节点未确认是否送达',
}

/**
 * How an authorization application reads in the console's own words.
 *
 * The states say what the record is, never what was granted: an acknowledged application was noted by an operator, and
 * nothing was authorized by it.
 */
const APPLICATION_STATUS: Record<string, string> = {
  pending: '等待操作员决定',
  acknowledged: '操作员已知悉（未授予权限）',
  declined: '操作员不授权',
}

/** How the console shows a delivery's state: done, broken, or still on its way. */

/** How the console names the kind of a coordination delivery. */
const COORDINATION_KIND: Record<string, string> = {
  auto_handoff: '自动交接',
  worker_report: 'Worker 报告',
  pm_report: 'PM 报告',
  stream_digest: '信息流摘要',
  denial_review: '拒绝审查',
  external_wakeup: '外部事件唤醒',
}

/** How the console shows a denial review's state. */

/** How the console shows a stream subscription's state. */
const STREAM_STATUS: Record<string, string> = {
  active: '订阅中',
  unsubscribed: '已退订',
  terminal: '已终止',
}

/** How the console shows how a digest ended. */
const STREAM_DIGEST_STATUS: Record<string, string> = {
  dispatching: '发送中',
  delivered_inbox: '已送达',
  unconfirmed: '未确认',
  failed: '未送达',
}

/** What a delivery is about, in one line: the kind, the Ticket, the Assignment and the kind of the report. */
function coordinationSubject(delivery: CoordinationDelivery): string {
  const parts: string[] = [COORDINATION_KIND[delivery.kind] ?? delivery.kind]
  if (delivery.ticketId !== '') parts.push(`工单 ${delivery.ticketId}`)
  if (delivery.assignmentId !== '') parts.push(`执行 ${delivery.assignmentId}`)
  if (delivery.reportKind !== '') parts.push(delivery.reportKind)
  return parts.join(' · ')
}


/**
 * The line form of a routing's stage.
 *
 * Only a target that confirmed reads as live. A message that is still on its way is not confirmed, and one the model
 * handled is a fact that ended there rather than a delivery.
 */
function routeLine(stage: string): { state: WorkState; word: string } {
  const word = ROUTE_STAGE[stage] ?? stage
  if (stage === 'assigned') return { state: 'live', word }
  if (stage === 'failed') return { state: 'flag', word }
  if (stage === 'unconfirmed') return { state: 'unconfirmed', word }
  if (stage === 'model' || stage === 'escalated') return { state: 'stopped', word }
  return { state: 'waiting', word }
}

/** The line form of a handoff's stage: a PM that confirmed reads as live, a refusal or a failure asks for the person. */
function handoffLine(stage: string): { state: WorkState; word: string } {
  const word = HANDOFF_STAGE[stage] ?? stage
  if (stage === 'assigned') return { state: 'live', word }
  if (stage === 'failed' || stage === 'refused') return { state: 'flag', word }
  if (stage === 'unconfirmed') return { state: 'unconfirmed', word }
  return { state: 'waiting', word }
}

/** The line form of a Project Gate decision: a refusal is a decision that ended there, not a failure. */
function gateLine(outcome: string): { state: WorkState; word: string } {
  const word = GATE_OUTCOME[outcome] ?? outcome
  if (outcome === 'created') return { state: 'live', word }
  if (outcome === 'failed') return { state: 'flag', word }
  if (outcome === 'creating') return { state: 'waiting', word }
  return { state: 'stopped', word }
}

/** The line form of a denial review: a superior that was notified reads as live, an unconfirmed one does not. */
function denialLine(status: string): { state: WorkState; word: string } {
  const word = DENIAL_STATUS[status] ?? status
  if (status === 'notified') return { state: 'live', word }
  if (status === 'unconfirmed') return { state: 'unconfirmed', word }
  return { state: 'waiting', word }
}

/** The line form of a stream subscription. */
function streamLine(status: string): { state: WorkState; word: string } {
  const word = STREAM_STATUS[status] ?? status
  return status === 'active' ? { state: 'live', word } : { state: 'stopped', word }
}

/** The line form of an external event subscription. */
function externalLine(status: string): { state: WorkState; word: string } {
  const word = EXTERNAL_STATUS[status] ?? status
  return status === 'active' ? { state: 'live', word } : { state: 'stopped', word }
}

/** The line form of a Project's status: only a Project that is still working reads as live. */
function projectLine(status: string): { state: WorkState; word: string } {
  const word = PROJECT_STATUS[status] ?? status
  if (status === 'active') return { state: 'live', word }
  if (status === 'paused') return { state: 'waiting', word }
  return { state: 'stopped', word }
}

/** The line form of a Ticket's status: a Ticket that waits for a person or failed asks for the person. */
function ticketLine(status: string): { state: WorkState; word: string } {
  const word = TICKET_STATUS[status] ?? status
  if (status === 'running') return { state: 'live', word }
  if (status === 'blocked' || status === 'failed') return { state: 'flag', word }
  if (status === 'open' || status === 'waiting') return { state: 'waiting', word }
  return { state: 'stopped', word }
}

/**
 * The line form of a Session's state, with what the operator's own stop did to it.
 *
 * A stop the node has not confirmed is never shown as a stopped Session: it reads as unconfirmed until the node says so.
 */
function sessionLine(session: SessionView): { state: WorkState; word: string } {
  if (session.revokedAt !== undefined) return { state: 'stopped', word: '权限已撤销' }
  if (session.operatorStop?.state === 'requested') return { state: 'unconfirmed', word: '停止未确认' }
  if (session.operatorStop?.state === 'confirmed') return { state: 'stopped', word: '已停止' }
  const word = SESSION_STATUS[session.status] ?? session.status
  if (session.status === 'running') return { state: 'live', word }
  if (session.status === 'starting' || session.status === 'stopping') return { state: 'waiting', word }
  if (session.status === 'failed') return { state: 'flag', word }
  return { state: 'stopped', word }
}

/** The line form of a scheduled task: a task whose last send failed asks for the person, whatever its switch says. */
function planLine(plan: SchedulePlan): { state: WorkState; word: string } {
  if (plan.lastState === 'failed') return { state: 'flag', word: '上次发送失败' }
  return plan.enabled ? { state: 'live', word: '已启用' } : { state: 'stopped', word: '已暂停' }
}

/** The line form of one run of a scheduled task. */
function runLine(state: string): { state: WorkState; word: string } {
  const word = state === 'delivered' ? '已送达' : state === 'failed' ? '失败' : state === 'interrupted' ? '被中断' : '进行中'
  if (state === 'delivered') return { state: 'live', word }
  if (state === 'failed') return { state: 'flag', word }
  if (state === 'interrupted') return { state: 'stopped', word }
  return { state: 'waiting', word }
}

/** The line form of one finding of a reconciliation run: a finding that was only recorded ended there. */
function findingLine(outcome: string): { state: WorkState; word: string } {
  const word = outcome === 'ok' ? '已归档' : outcome === 'failed' ? '清理失败' : '仅记录'
  if (outcome === 'ok') return { state: 'live', word }
  if (outcome === 'failed') return { state: 'flag', word }
  return { state: 'stopped', word }
}

/** The line form of a node's connection: a node that is not answering asks for the person. */
function nodeLine(online: boolean): { state: WorkState; word: string } {
  return online ? { state: 'live', word: '在线' } : { state: 'flag', word: '离线' }
}

/**
 * The stream subscriptions a superior asked for, as the console shows them.
 *
 * It shows the scope of each subscription — who watches whom, at which rhythm — and the state it reached. Each row
 * opens the very session it is about, so the child of a subscription is one click away instead of a path an operator has
 * to copy. The digest itself is never shown here: it quotes the child's own words, and the console shows the control
 * plane's facts rather than the lower-trust text of a Session.
 */
export function StreamSubscriptions(props: { subscriptions: StreamSubscription[]
  navigate: (page: string, where?: string) => void }): ReactElement {
  return (
    <div className="ledger" aria-label="信息流订阅记录">
      <p className="quiet">上级订阅下级信息流的范围与状态。摘要正文不在这里展示。</p>
      {props.subscriptions.length === 0
        ? <p className="empty">还没有信息流订阅。</p>
        : <ul className="ledger-list">
          {props.subscriptions.map(subscription => (
            <LedgerRow key={subscription.subscriptionId}
              title={`${subscription.subscriberRole} ${subscription.subscriberSessionId} → ${subscription.targetRole} ${subscription.targetSessionId}`}
              line={streamLine(subscription.status)}
              facts={[
                `间隔 ${subscription.intervalSeconds} 秒`,
                subscription.targetTicketId ? `工单 ${subscription.targetTicketId}` : null,
                subscription.targetAssignmentId ? `执行 ${subscription.targetAssignmentId}` : null,
                subscription.digestStatus
                  ? `摘要 ${STREAM_DIGEST_STATUS[subscription.digestStatus] ?? subscription.digestStatus}`
                  : null,
                subscription.reason || null,
              ]}
              actions={<button type="button" className="action"
                onClick={() => props.navigate('sessions', subscription.targetSessionId)}>打开会话详情</button>} />
          ))}
        </ul>}
    </div>
  )
}

/**
 * The observation sources an operator may watch, as the presets the panel offers.
 *
 * The Android source receives only facts signed by a paired phone. The remaining sources are entirely simulated.
 */
interface ExternalSourcePreset {
  /** The source's own id. */
  id: string
  /** The name the console shows. */
  label: string
  /** The one kind of event the source publishes. */
  eventType: string
  /** Whether the payload of that event carries a group id. */
  groupId: boolean
}

const ANDROID_NOTIFICATION = 'android-notification'
const PHONE_CONTENT_MODE_LABELS = {
  metadata: '仅应用包名和通知时间',
  title: '附标题，不含正文',
  full: '附标题和正文',
}
type PhoneContentMode = keyof typeof PHONE_CONTENT_MODE_LABELS

function phoneContentMode(value: unknown): PhoneContentMode {
  return value === 'title' || value === 'full' ? value : 'metadata'
}

function phoneContentField(path: string): boolean {
  return path === 'contentMode' || path === 'payload.contentMode'
}

function subscriptionPhoneContentMode(subscription: ExternalSubscription): PhoneContentMode {
  return phoneContentMode(subscription.fields.find(field => phoneContentField(field.path) && field.op === 'exact')?.value)
}

function PhoneContentModeSelect({ id, value, disabled, onChange }: {
  id: string; value: PhoneContentMode; disabled: boolean; onChange: (value: PhoneContentMode) => void
}): ReactElement {
  return (
    <div className="form-block">
      <label htmlFor={id}>最多共享哪些通知内容</label>
      <select id={id} value={value} disabled={disabled} aria-describedby={`${id}-note`}
        onChange={event => onChange(phoneContentMode(event.target.value))}>
        {Object.entries(PHONE_CONTENT_MODE_LABELS).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
      </select>
      <p id={`${id}-note`} className={value === 'metadata' ? 'quiet' : 'notice warning'}>
        {value === 'metadata'
          ? '默认不共享标题或正文。手机端也必须单独允许这个应用。'
          : '只有手机端也为这个应用允许相应内容，才会共享文字。所选会话及其模型服务商可以看到并可能保留共享文字。'}
      </p>
    </div>
  )
}
const SYNTHETIC_EXTERNAL_SOURCES: ExternalSourcePreset[] = [
  { id: 'synthetic-group-chat', label: '模拟群聊', eventType: 'group.message', groupId: true },
  { id: 'synthetic-sms', label: '模拟短信', eventType: 'sms.received', groupId: false },
]
const EXTERNAL_SOURCES: ExternalSourcePreset[] = [
  ...SYNTHETIC_EXTERNAL_SOURCES,
  { id: ANDROID_NOTIFICATION, label: '配对手机通知', eventType: 'notification.posted', groupId: false },
]

/** The states a subscription reaches. */
const EXTERNAL_STATUS: Record<string, string> = {
  active: '生效中',
  cancelled: '已取消',
  expired_by_scope: '已失效',
}

/** The states one event reaches for one subscription. */
const EXTERNAL_DISPOSITION_STATUS: Record<string, string> = {
  dispatching: '投递中',
  sent: '已送达',
  duplicate: '重复事件',
  unconfirmed: '未确认',
  blocked: '已阻止',
  throttled: '已限流',
  failed: '失败',
  semantic_eval_degraded: '语义评估未完成（未投递）',
}

/** How the event reaches the target it wakes. */
const EXTERNAL_DELIVERY_MODE: Record<string, string> = {
  direct_initiator: '直送创建者会话',
  direct_designated: '直送指定会话',
  dual_layer_router: '两层路由',
}

/**
 * Who made a subscription.
 *
 * A person at the console is the operator; the other three are the Agents of this control plane, and each of them owns
 * what it made. A control plane that does not say who owns a subscription is read as the operator's own.
 */
const EXTERNAL_OWNER_ROLE: Record<string, string> = {
  operator: '操作员',
  pm: 'PM',
  worker: 'Worker',
  router: 'Router',
}

/** The owner of a subscription, in words, with the Session that made it when there is one. */
function externalOwnerWording(subscription: ExternalSubscription): string {
  const role = subscription.ownerRole ?? 'operator'
  const name = EXTERNAL_OWNER_ROLE[role] ?? role
  return subscription.ownerSessionId ? `${name} ${subscription.ownerSessionId}` : name
}

/**
 * Whether a subscription is delivered by the two-layer router.
 *
 * The two-layer mode has no fixed target: the fast route names one per event and the high-level Router is the fallback,
 * so there is no session to show and no target to change.
 */
function isDualLayer(subscription: ExternalSubscription): boolean {
  return subscription.deliveryMode === 'dual_layer_router'
}

/**
 * How often a subscription may really wake, in words.
 *
 * The count alone never says the window: the direct mode allows three in a minute and the two-layer mode one in five
 * minutes, so the window is read from the control plane and shown with the count. A control plane that does not have the
 * window yet is read as one minute, which is the direct mode's own window.
 */
function externalRateWording(subscription: ExternalSubscription): string {
  const seconds = subscription.rateWindowSeconds ?? 60
  const count = subscription.ratePerMinute
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟最多 ${count} 次`
  return `每 ${seconds} 秒最多 ${count} 次`
}

/** How a field of the payload is compared with the value the subscription names. */
const EXTERNAL_FIELD_OP: Record<string, string> = {
  exact: '精确等于',
  prefix: '前缀',
  contains: '包含',
  regex: '正则',
}

/** What one injected event did, in one sentence. */
function externalEmitWording(result: unknown): string {
  const value = result as Partial<ExternalEmitResult>
  const count = (list: string[] | undefined): number => (Array.isArray(list) ? list.length : 0)
  return `事件已注入：匹配 ${value.considered ?? 0} 个订阅，未命中 ${value.quiet ?? 0} 个，`
    + `送达 ${count(value.delivered)} 个，已阻止 ${count(value.blocked)} 个，已限流 ${count(value.throttled)} 个，`
    + `重复 ${count(value.duplicates)} 个，未确认 ${count(value.unconfirmed)} 个，`
    + `降级未投递 ${count(value.degraded)} 个，失败 ${count(value.failed)} 个。`
}

/**
 * The external event subscriptions an operator made, as the console shows them.
 *
 * It shows what each subscription watches — the source, the kinds of event, the rules the payload has to hold and the
 * one Session the event wakes — and the state it reached, with the last disposition of the events it saw. The payload
 * of an event is never shown: the disposition carries the ids and the reason, never the words of the outside world.
 *
 * The panel creates a subscription and injects a synthetic event as well, so the whole flow can be tried on the control
 * plane's own simulated sources. The two-layer delivery is an explicit opt-in: the checkbox says what it turns on, the
 * rate warning says what it costs, and the direct delivery stays what a subscription gets when the box is not ticked.
 */
export function ExternalSubscriptions(props: { subscriptions: ExternalSubscription[]; dispositions: ExternalDisposition[];
  sessions: SessionView[]; refresh: () => void }): ReactElement {
  const rowAction = useAction(props.refresh)
  const [retarget, setRetarget] = useState<Record<string, string>>({})
  const [contentDraft, setContentDraft] = useState<Record<string, PhoneContentMode>>({})
  const busy = rowAction.state.busy

  // The last disposition of each subscription: what the events it saw really did. A control plane that does not have
  // the dispositions yet shows none, and the panel says so rather than inventing one.
  const recent = new Map<string, ExternalDisposition>()
  for (const disposition of props.dispositions) {
    const known = recent.get(disposition.subscriptionId)
    if (!known || disposition.at > known.at) recent.set(disposition.subscriptionId, disposition)
  }

  const cancel = (subscriptionId: string): void => {
    if (rowAction.state.busy) return
    rowAction.run(async () => { await cancelExternalSubscription(subscriptionId) }, '外部事件订阅已取消')
  }

  const changeTarget = (subscriptionId: string): void => {
    const sessionId = retarget[subscriptionId] ?? ''
    if (rowAction.state.busy || sessionId === '') return
    rowAction.run(async () => { await updateExternalSubscription(subscriptionId, { targetSessionId: sessionId }) },
      '目标会话已更新')
  }

  const changePhoneContent = (subscription: ExternalSubscription, mode: PhoneContentMode): void => {
    if (rowAction.state.busy || mode === subscriptionPhoneContentMode(subscription)) return
    rowAction.run(async () => {
      await updateExternalSubscription(subscription.subscriptionId, {
        fields: [
          ...subscription.fields.filter(field => !phoneContentField(field.path)),
          { path: 'contentMode', op: 'exact', value: mode },
        ],
      })
      setContentDraft(current => {
        const next = { ...current }
        delete next[subscription.subscriptionId]
        return next
      })
    }, '通知共享范围已更新')
  }

  return (
    <div className="ledger" aria-label="外部事件订阅记录">
        <p className="quiet">
          外部观察源的事件与它们唤醒的会话：源、事件类型、载荷必须满足的字段条件、目标会话与状态。两层路由没有固定目标，由 Router 分流。事件的载荷不在这里展示，只看最近一次处置的结果。
        </p>
        {props.subscriptions.length === 0
          ? <p className="empty">还没有外部事件订阅。</p>
          : <ul className="ledger-list">
            {props.subscriptions.map(subscription => {
              const disposition = recent.get(subscription.subscriptionId)
              const label = EXTERNAL_SOURCES.find(item => item.id === subscription.sourceId)?.label ?? subscription.sourceId
              const dual = isDualLayer(subscription)
              const isPhone = subscription.sourceId === ANDROID_NOTIFICATION
              const savedPhoneContent = subscriptionPhoneContentMode(subscription)
              const selectedPhoneContent = contentDraft[subscription.subscriptionId] ?? savedPhoneContent
              return (
                <LedgerRow key={subscription.subscriptionId}
                  title={`${label} · ${subscription.eventTypes.join('、')}`}
                  line={externalLine(subscription.status)}
                  facts={[
                    subscription.fields.filter(field => !isPhone || !phoneContentField(field.path)).map(field =>
                      `${field.path} ${EXTERNAL_FIELD_OP[field.op] ?? field.op}「${field.value}」`).join('；') || null,
                    isPhone ? `通知共享上限：${PHONE_CONTENT_MODE_LABELS[savedPhoneContent]}` : null,
                    dual ? '目标：没有固定目标（由 Router 分流）' : `目标：${subscription.targetRole} ${subscription.targetSessionId}`,
                    `投递：${EXTERNAL_DELIVERY_MODE[subscription.deliveryMode] ?? subscription.deliveryMode}`,
                    externalRateWording(subscription),
                    `归属：${externalOwnerWording(subscription)}`,
                    `已限流 ${subscription.throttledCount ?? 0} 次`,
                    `重复 ${subscription.duplicateCount ?? 0} 次`,
                    subscription.routeHint ? `路由提示：${subscription.routeHint}` : null,
                    `最近处置：${disposition
                      ? `${EXTERNAL_DISPOSITION_STATUS[disposition.status] ?? disposition.status}`
                        + `${disposition.reason ? `（${disposition.reason}）` : ''} · ${stampOf(disposition.at)}`
                      : '暂无记录'}${subscription.reason ? ` · ${subscription.reason}` : ''}`,
                  ]}
                  actions={subscription.status === 'active' ? (
                    <>
                      {dual ? null : (
                        <>
                          <select aria-label={`订阅 ${subscription.subscriptionId} 的目标会话`}
                            value={retarget[subscription.subscriptionId] ?? subscription.targetSessionId}
                            disabled={busy}
                            onChange={event => setRetarget(current =>
                              ({ ...current, [subscription.subscriptionId]: event.target.value }))}>
                            {props.sessions.filter(session => !isPhone || session.role !== 'router').map(session => (
                              <option key={session.sessionId} value={session.sessionId} disabled={session.deliverable === false}>
                                {SESSION_ROLE[session.role] ?? session.role} {session.sessionId}
                                {session.deliverable === false ? '（不可投递）' : ''}
                              </option>
                            ))}
                          </select>
                          {isPhone && savedPhoneContent !== 'metadata'
                            && retarget[subscription.subscriptionId]
                            && retarget[subscription.subscriptionId] !== subscription.targetSessionId
                            ? <p className="notice warning wide">更新后，新会话及其模型服务商可以看到并可能保留之后共享的通知文字。</p> : null}
                          <button type="button" className="action" disabled={busy}
                            onClick={() => changeTarget(subscription.subscriptionId)}>更新目标</button>
                        </>
                      )}
                      {isPhone ? (
                        <div className="wide">
                          <PhoneContentModeSelect id={`external-content-${subscription.subscriptionId}`}
                            value={selectedPhoneContent} disabled={busy}
                            onChange={value => setContentDraft(current => ({ ...current, [subscription.subscriptionId]: value }))} />
                          <button type="button" className="action"
                            disabled={busy || selectedPhoneContent === savedPhoneContent}
                            onClick={() => changePhoneContent(subscription, selectedPhoneContent)}>更新通知共享范围</button>
                        </div>
                      ) : null}
                      <button type="button" className="action danger" disabled={busy}
                        onClick={() => cancel(subscription.subscriptionId)}>取消订阅</button>
                    </>
                  ) : null} />
              )
            })}
          </ul>}
        <ActionLine state={rowAction.state} />
      </div>
  )
}

/**
 * The two forms that write to the external event sources: a new subscription and a synthetic event.
 *
 * They live in the settings, beside the other things an operator sets up once, so the home page stays what it is
 * for: what the control plane is doing today.
 */
export function ExternalForms(props: { sessions: SessionView[]; refresh: () => void; revision?: number }): ReactElement {
  const createAction = useAction(props.refresh)
  const injectAction = useAction(props.refresh)
  const [sourceId, setSourceId] = useState('synthetic-group-chat')
  const [groupId, setGroupId] = useState('demo-group-1')
  const [keyword, setKeyword] = useState('示例')
  const [target, setTarget] = useState('')
  const [phoneTarget, setPhoneTarget] = useState('')
  const [phoneDevice, setPhoneDevice] = useState('')
  const [phonePackage, setPhonePackage] = useState('')
  const [phoneContent, setPhoneContent] = useState<PhoneContentMode>('metadata')
  const [dualLayer, setDualLayer] = useState(false)
  const [routeHint, setRouteHint] = useState('')
  const [emitSourceId, setEmitSourceId] = useState('synthetic-group-chat')
  const [emitGroupId, setEmitGroupId] = useState('demo-group-1')
  const [emitText, setEmitText] = useState('示例消息：这是一条模拟事件')
  const [emitEventId, setEmitEventId] = useState('demo-event-1')

  const source = EXTERNAL_SOURCES.find(item => item.id === sourceId) ?? EXTERNAL_SOURCES[0]!
  const emitSource = SYNTHETIC_EXTERNAL_SOURCES.find(item => item.id === emitSourceId) ?? SYNTHETIC_EXTERNAL_SOURCES[0]!
  const isPhone = source.id === ANDROID_NOTIFICATION
  const useDualLayer = dualLayer && !isPhone
  const pairing = useLoaded(async () => isPhone ? (await readAndroidCodePairing()).devices : [],
    props.revision ?? 0, sourceId)
  const phones = pairing.error ? [] : pairing.data ?? []
  const phoneTargets = props.sessions.filter(session => session.deliverable !== false && session.role !== 'router')
  // A Session that cannot be messaged is not a target: the control plane would refuse it, so the console says so
  // instead of offering it.
  const deliverable = props.sessions.filter(session => session.deliverable !== false)

  // The target of a new subscription is the first Session that may still be messaged; the operator may pick another.
  useEffect(() => {
    if (target !== '' || deliverable.length === 0) return
    setTarget(deliverable[0]!.sessionId)
  }, [target, deliverable])

  const create = (): void => {
    if (createAction.state.busy) return
    const text = keyword.trim()
    if (isPhone) {
      const packageName = phonePackage.trim()
      if (!phones.some(phone => phone.nodeId === phoneDevice) || !phoneTargets.some(session => session.sessionId === phoneTarget)
        || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName)) {
        createAction.run(() => Promise.reject(new Error('请选择已配对手机和目标会话，并填入完整应用包名。')))
        return
      }
      createAction.run(async () => {
        await createExternalSubscription({
          sourceId: source.id,
          eventTypes: [source.eventType],
          fields: [
            { path: 'nodeId', op: 'exact', value: phoneDevice },
            { path: 'packageName', op: 'exact', value: packageName },
            { path: 'contentMode', op: 'exact', value: phoneContent },
          ],
          targetSessionId: phoneTarget,
          deliveryMode: 'direct_designated',
        })
        setPhonePackage('')
        setPhoneTarget('')
        setPhoneContent('metadata')
      }, '外部事件订阅已创建')
      return
    }
    if (text === '') {
      createAction.run(() => Promise.reject(new Error('请填写文本关键词：订阅至少要有一个字段条件。')))
      return
    }
    if (!useDualLayer && target === '') {
      createAction.run(() => Promise.reject(new Error('请选择被唤醒的目标会话。')))
      return
    }
    const fields = [
      ...(source.groupId && groupId.trim() !== '' ? [{ path: 'groupId', op: 'exact', value: groupId.trim() }] : []),
      { path: 'text', op: 'contains', value: text },
    ]
    createAction.run(async () => {
      await createExternalSubscription({
        sourceId: source.id,
        eventTypes: [source.eventType],
        fields,
        // The two-layer mode has no fixed target: the fast route names one per event, so no target is sent at all.
        ...(useDualLayer ? {} : { targetSessionId: target }),
        // The direct delivery is what a subscription gets; the two-layer one only when the operator ticked the box.
        deliveryMode: useDualLayer ? 'dual_layer_router' : 'direct_designated',
        ...(useDualLayer && routeHint.trim() !== '' ? { routeHint: routeHint.trim() } : {}),
      })
      setKeyword('')
      setRouteHint('')
    }, '外部事件订阅已创建')
  }

  const inject = (): void => {
    if (injectAction.state.busy) return
    const text = emitText.trim()
    const eventId = emitEventId.trim()
    if (text === '' || eventId === '') {
      injectAction.run(() => Promise.reject(new Error('请填写事件 id 和事件文本。')))
      return
    }
    // The payload carries the fields the source publishes: a group message holds a group and a text, a short message
    // only a text.
    const payload: Record<string, unknown> = emitSource.groupId
      ? { groupId: emitGroupId.trim(), text }
      : { text }
    injectAction.run(async () => emitSyntheticEvent({
      sourceId: emitSource.id, eventId, eventType: emitSource.eventType, payload,
    }), externalEmitWording)
  }

  return (
    <>
      <div className="panel padded">
        <h3>新建外部事件订阅</h3>
        <p className="quiet">
          订阅说清楚哪些外部事件值得注意：源、事件类型、载荷必须满足的字段条件，以及被唤醒的那一个会话；两层路由例外：它没有固定目标，由 Router 分流。
        </p>
        <form className="form-block" onSubmit={event => { event.preventDefault(); create() }}>
          <div className="external-fields">
            <div className="form-block">
              <label htmlFor="external-source">观察源</label>
              <select id="external-source" value={sourceId} disabled={createAction.state.busy}
                onChange={event => setSourceId(event.target.value)}>
                {EXTERNAL_SOURCES.map(item => <option key={item.id} value={item.id}>{item.label}（{item.eventType}）</option>)}
              </select>
            </div>
            {source.groupId ? (
              <div className="form-block">
                <label htmlFor="external-group">群 id（可选，精确匹配）</label>
                <input id="external-group" value={groupId} maxLength={128} disabled={createAction.state.busy}
                  onChange={event => setGroupId(event.target.value)} placeholder="demo-group-1" />
              </div>
            ) : null}
            {isPhone ? (
              <>
                <div className="form-block">
                  <label htmlFor="external-phone">已配对手机</label>
                  <select id="external-phone" value={phoneDevice} required
                    disabled={createAction.state.busy || phones.length === 0}
                    onChange={event => setPhoneDevice(event.target.value)}>
                    <option value="">选择手机</option>
                    {phones.map(phone => <option key={phone.nodeId} value={phone.nodeId}>
                      {phone.label || phone.nodeId}
                    </option>)}
                  </select>
                  {pairing.error ? <p className="notice warning">无法读取已配对手机。请在「节点」检查配对状态。</p> : null}
                  {!pairing.error && pairing.data && phones.length === 0
                    ? <p className="quiet">先在「节点」用六位码配对手机。</p> : null}
                </div>
                <div className="form-block">
                  <label htmlFor="external-phone-package">应用包名（精确匹配）</label>
                  <input id="external-phone-package" value={phonePackage} maxLength={223} required spellCheck={false}
                    autoCapitalize="none" disabled={createAction.state.busy}
                    onChange={event => setPhonePackage(event.target.value)} placeholder="com.example.app" />
                </div>
                <PhoneContentModeSelect id="external-phone-content" value={phoneContent} disabled={createAction.state.busy}
                  onChange={setPhoneContent} />
              </>
            ) : (
              <div className="form-block">
                <label htmlFor="external-keyword">文本关键词（必填，包含匹配）</label>
                <input id="external-keyword" value={keyword} maxLength={256} required disabled={createAction.state.busy}
                  onChange={event => setKeyword(event.target.value)} placeholder="示例" />
              </div>
            )}
            {useDualLayer ? (
              <div className="form-block">
                <span className="quiet">目标会话</span>
                <p className="quiet">
                  两层路由没有固定目标：事件交给 Router 分流，由它为每一条事件挑一个会话，高层 Router 兜底。所以这里不用选会话，控制面也不会收下固定目标。
                </p>
              </div>
            ) : (
              <div className="form-block">
                <label htmlFor="external-target">目标会话（被唤醒的那一个）</label>
                <select id="external-target" value={isPhone ? phoneTarget : target} required
                  disabled={createAction.state.busy || (isPhone ? phoneTargets : deliverable).length === 0}
                  onChange={event => isPhone ? setPhoneTarget(event.target.value) : setTarget(event.target.value)}>
                  {isPhone ? <option value="">{phoneTargets.length === 0 ? '没有可投递的会话' : '选择会话'}</option>
                    : deliverable.length === 0 ? <option value="">没有可投递的会话</option> : null}
                  {(isPhone ? phoneTargets : props.sessions).map(session => (
                    <option key={session.sessionId} value={session.sessionId} disabled={session.deliverable === false}>
                      {SESSION_ROLE[session.role] ?? session.role} {session.sessionId}
                      {session.deliverable === false ? '（不可投递）' : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          {!isPhone ? <label className="external-optin" htmlFor="external-dual-layer">
            <input type="checkbox" id="external-dual-layer" checked={dualLayer} disabled={createAction.state.busy}
              onChange={event => setDualLayer(event.target.checked)} />
            <span>
              <b>我明确启用两层路由（dual_layer_router）</b>
              <span className="quiet">
                默认关闭：不勾选时事件直送上面那个会话，绕过 Router。勾选后事件先交给 Router 分流（每 5 分钟最多唤醒 1 次），没有固定目标，也可以另填一条路由提示。
              </span>
            </span>
          </label> : null}
          {useDualLayer ? (
            <>
              <p className="notice warning" role="status">
                两层路由的限流更严格：控制面每个订阅 5 分钟最多唤醒 1 次（直送是每分钟 3 次），超出的事件只记为「已限流」，不会送达任何会话；而且事件要多走一跳，投递更慢。
              </p>
              <div className="form-block">
                <label htmlFor="external-route-hint">路由提示 routeHint（可选）</label>
                <input id="external-route-hint" value={routeHint} maxLength={256} disabled={createAction.state.busy}
                  onChange={event => setRouteHint(event.target.value)} placeholder="例如：交给处理日报的 PM" />
                <p className="quiet">
                  这是操作员自己写的提示，只在两层路由下有意义；它不会成为指令，也不会改写事件内容。
                </p>
              </div>
            </>
          ) : null}
          <div className="detail-actions">
            <button type="submit" className="action primary"
              disabled={createAction.state.busy || (isPhone && (phones.length === 0 || phoneTargets.length === 0))}>
              创建订阅
            </button>
          </div>
          <ActionLine state={createAction.state} />
        </form>
      </div>

      <div className="panel padded">
        <h3>注入一条模拟事件</h3>
        <p className="quiet">
          这是本构建自带的模拟观察源，不会连接任何外部服务。事件 id 可以改成同一个值再注入一次，用来观察去重与限流；下面的示例值不含任何真实个人信息。
        </p>
        <form className="form-block" onSubmit={event => { event.preventDefault(); inject() }}>
          <div className="external-fields">
            <div className="form-block">
              <label htmlFor="external-emit-source">观察源</label>
              <select id="external-emit-source" value={emitSourceId} disabled={injectAction.state.busy}
                onChange={event => setEmitSourceId(event.target.value)}>
                {SYNTHETIC_EXTERNAL_SOURCES.map(item =>
                  <option key={item.id} value={item.id}>{item.label}（{item.eventType}）</option>)}
              </select>
            </div>
            {emitSource.groupId ? (
              <div className="form-block">
                <label htmlFor="external-emit-group">群 id</label>
                <input id="external-emit-group" value={emitGroupId} maxLength={128} disabled={injectAction.state.busy}
                  onChange={event => setEmitGroupId(event.target.value)} placeholder="demo-group-1" />
              </div>
            ) : null}
            <div className="form-block">
              <label htmlFor="external-emit-text">文本</label>
              <input id="external-emit-text" value={emitText} maxLength={256} required disabled={injectAction.state.busy}
                onChange={event => setEmitText(event.target.value)} />
            </div>
            <div className="form-block">
              <label htmlFor="external-emit-event-id">事件 id（改成同一个值即可重放）</label>
              <input id="external-emit-event-id" value={emitEventId} maxLength={128} required spellCheck={false}
                disabled={injectAction.state.busy}
                onChange={event => setEmitEventId(event.target.value)} />
            </div>
          </div>
          <div className="detail-actions">
            <button type="submit" className="action primary" disabled={injectAction.state.busy}>注入事件</button>
          </div>
          <ActionLine state={injectAction.state} />
        </form>
      </div>
    </>
  )
}


/**
 * The routings the Fast Router made, as the console shows them.
 *
 * The two ways a message travels are shown apart. A message the rules carried out itself never reached the Router's
 * model, and it names the target it found and how far the work really got: the Ticket's own id, the Project's title and
 * the Worker Session's live status. A Worker that was asked to start but is not up yet reads as "待送达" — the console
 * never shows a Worker as running before the node says so. A message the model handles reads as such, with the reason the
 * rules left it alone: a conversation, an ambiguity or a rule that was not sure enough.
 */
export function RouterRoutes(props: { receipts: FastRouteReceipt[]; id: string }): ReactElement {
  const fast = props.receipts.filter(receipt => receipt.path !== 'model')
  const model = props.receipts.filter(receipt => receipt.path === 'model')
  return (
    <>
      {fast.length ? (
        <div className="ledger" id={props.id} aria-label="快路由的处理结果">
          <p className="quiet">快路由直接处理的消息（没有进入 Router 对话）</p>
          <ul className="ledger-list">
            {fast.map(receipt => (
              <LedgerRow key={receipt.requestId} title={receipt.text} line={routeLine(receipt.stage)}
                facts={[
                  ROUTE_OUTCOME[receipt.outcome] ?? receipt.outcome,
                  receipt.target
                    ? `${receipt.target.kind === 'ticket' ? '工单' : '项目'} ${receipt.target.title || receipt.target.id}`
                    : null,
                  receipt.targetNodeId ? `节点 ${receipt.targetNodeName || receipt.targetNodeId}` : null,
                  receipt.ticketId ? `工单 ${receipt.ticketId}` : null,
                  receipt.sessionId
                    ? `会话 ${receipt.sessionId}${receipt.sessionStatus ? `（${SESSION_STATUS[receipt.sessionStatus] ?? receipt.sessionStatus}）` : ''}`
                    : null,
                  receipt.answer || null,
                  receipt.error || null,
                ]} />
            ))}
          </ul>
        </div>
      ) : null}
      {model.length ? (
        <div className="ledger" id={`${props.id}-model`} aria-label="交给高层 Router 的消息">
          <p className="quiet">交给高层 Router 的消息（同一个 router.v1 会话，由模型处理）</p>
          <ul className="ledger-list">
            {model.map(receipt => {
              const line: { state: WorkState; word: string } = {
                state: 'stopped', word: ROUTE_OUTCOME[receipt.outcome] ?? receipt.outcome,
              }
              return <LedgerRow key={receipt.requestId} title={receipt.text} line={line} facts={[receipt.detail]} />
            })}
          </ul>
        </div>
      ) : null}
    </>
  )
}

/**
 * The handoffs the high-level Router made to a Project's PM, as the console shows them.
 *
 * Each line names the request, the Project the work went to and the PM Session that took it, with the words that
 * really travelled beside the reason the Router gave. The stage says how far the delivery got: a PM that confirmed it
 * reads as confirmed, a delivery the node did not acknowledge reads as unconfirmed, and a decision the control plane
 * refused reads as a refusal with the reason — so a person can see that nothing was sent and why.
 */
export function RouterHandoffs(props: { records: RouterHandoffRecord[]; id: string }): ReactElement {
  return (
    <div className="ledger" id={props.id} aria-label="高层 Router 交给项目 PM 的工作">
      <p className="quiet">高层 Router 交给项目 PM 的工作（无需人工确认）</p>
      <ul className="ledger-list">
        {props.records.map(record => (
          <LedgerRow key={record.requestId} title={record.text} line={handoffLine(record.stage)}
            facts={[
              HANDOFF_OUTCOME[record.kind] ?? record.kind,
              record.projectTitle || record.projectId ? `项目 ${record.projectTitle || record.projectId}` : null,
              record.pmSessionId
                ? `PM 会话 ${record.pmSessionId}${record.pmStatus ? `（${SESSION_STATUS[record.pmStatus] ?? record.pmStatus}）` : ''}`
                : null,
              record.instruction ? `${record.stage === 'assigned' ? '送达内容' : '拟交内容'}：${record.instruction}` : null,
              record.rationale ? `依据：${record.rationale}` : null,
              record.stage === 'refused' || record.stage === 'failed' || record.stage === 'unconfirmed' ? record.detail : null,
              record.error || null,
            ]} />
        ))}
      </ul>
    </div>
  )
}

/**
 * The decisions of the Project Gate, as the console shows them.
 *
 * Each line names the four conditions and what was decided about each of them, the reason the gate gave, and — when a
 * Project really was created — the Project and the PM that belong to it. A refusal shows the condition that failed, so a
 * person can see that nothing was created and why.
 */
export function ProjectGates(props: { records: ProjectGateRecord[]; id: string }): ReactElement {
  return (
    <div className="ledger" id={props.id} aria-label="自动建项目的判定">
      <p className="quiet">自动建项目的判定</p>
      <ul className="ledger-list">
        {props.records.map(record => (
          <LedgerRow key={`${record.requestId}-${record.attempt}`} title={record.text} line={gateLine(record.outcome)}
            facts={[
              record.detail,
              record.conditions.length
                ? record.conditions.map(finding =>
                  `${GATE_CONDITION[finding.condition] ?? finding.condition}：${finding.met ? '成立' : '不成立'}`).join('；')
                : null,
              record.modules.length
                ? `模块 ${record.modules.map(module => `${module.name}（本人原话：${module.anchor || '无'}）`).join('；')}`
                : null,
              record.projectId ? `项目 ${record.title || record.projectId}` : null,
              record.pmSessionId
                ? `PM 会话 ${record.pmSessionId}${record.pmStatus ? `（${SESSION_STATUS[record.pmStatus] ?? record.pmStatus}）` : ''}`
                : null,
              record.pmStatus === 'unconfirmed' ? `PM 未确认启动${record.error ? `：${record.error}` : ''}` : null,
              record.existingProject ? `已有项目 ${record.existingProject.title}` : null,
            ]} />
        ))}
      </ul>
    </div>
  )
}

/** The status of a Project, in the console's own words. */
const PROJECT_STATUS: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  ended: '已结束',
  archived: '已归档',
}

/** What a reconciliation finding reads as. */
const FINDING_KIND: Record<string, string> = {
  'orphan-worker': '任务已结束，Worker 会话仍在运行',
  'orphan-pm': '项目已结束，PM 会话仍在运行',
  'missing-worker': '任务仍在进行，节点找不到 Worker',
  'unknown-status': '状态不明的会话',
  'no-pm': '项目没有 PM 会话',
}

const ASSIGNMENT_STATE: Record<string, string> = { pending: '等待启动', running: '执行中', ended: '已结束' }
const REPORT_STATE: Record<string, string> = {
  progress: '进度更新', waiting: '等待回复', ready: '可验收', blocked: '遇到阻碍', failed: '失败', dropped: '已放弃',
}
const REVIEW_STATE: Record<string, string> = {
  pending: '待验收', accepted: '已通过', rejected: '需返工', withdrawn: '已撤回',
}

/**
 * The home page: the Router conversation, the real counts, and the real recent activity.
 *
 * The Router is a real Agent on the node: the console sends a person's message to it and reads the answer back from the
 * node's own message events. It shows what really happened — the person's words, the model's answer, the node's liveness
 * — and never a message of its own making.
 *
 * The conversation is read the way a chat is read: the person's own words sit in a bubble on the right, the Router's
 * answer is laid out as Markdown on the left, and the composer stays where it can be reached. A person reading the
 * history keeps the place they were at: the thread follows the newest answer only while they are at its end.
 *
 * The control plane sends routine work to a Project's PM and the page shows the delivery receipt. Explicit relay
 * proposals wait for the person to confirm or cancel them in the console.
 */
/**
 * One chain of work as the home page reads it: a waybill row, and one curve of the tide timeline.
 *
 * The chain is a record the control plane itself keeps — a delivery, a message waiting for the Router, an authorization
 * application — so its state is the control plane's own word and never a guess. What a report said is not here.
 */
interface Chain {
  key: string
  no: string
  subject: string
  owner: string
  line: { state: WorkState; word: string }
  at: string
  scan: string
  level: number
  terminal: boolean
  fields: { label: string; value: string }[]
  log: { at: string; text: string; tone?: 'current' | 'flag' }[]
}

/** How far a delivery has got, as a level the timeline can draw. */
const DELIVERY_LEVEL: Record<string, number> = {
  accepted_pending: 0.15, deferred_for_resume: 0.1, dispatching: 0.5, delivered_inbox: 0.8, consumed_turn: 1,
  unconfirmed: 0.6, blocked_target_inactive: 0.4, blocked_node_unavailable: 0.4, rejected_stale_or_revoked: 0.4,
  failed_permanent: 0.4, superseded: 0.3,
}

/** How far a message to the Router has got. */
const QUEUE_LEVEL: Record<string, number> = {
  queued: 0.1, sending: 0.4, sent: 0.6, read: 1, routed: 1, failed: 0.4, unconfirmed: 0.6,
}

/** The line form and the word of a delivery's state. The word is the control plane's own; the line only repeats it. */
function deliveryLine(status: string): { state: WorkState; word: string } {
  const word = COORDINATION_STATUS[status] ?? status
  if (status === 'delivered_inbox' || status === 'consumed_turn') return { state: 'live', word }
  if (status === 'accepted_pending' || status === 'deferred_for_resume') return { state: 'waiting', word }
  if (status === 'dispatching' || status === 'unconfirmed') return { state: 'unconfirmed', word }
  if (status === 'failed_permanent' || status === 'blocked_node_unavailable') return { state: 'flag', word }
  return { state: 'stopped', word }
}

function queueLine(state: string): { state: WorkState; word: string } {
  const word = QUEUE_STATE[state] ?? state
  if (state === 'read' || state === 'routed') return { state: 'live', word }
  if (state === 'queued') return { state: 'waiting', word }
  if (state === 'sending' || state === 'sent' || state === 'unconfirmed') return { state: 'unconfirmed', word }
  return { state: 'flag', word }
}

function applicationLine(status: string): { state: WorkState; word: string } {
  const word = APPLICATION_STATUS[status] ?? status
  if (status === 'pending') return { state: 'flag', word }
  if (status === 'acknowledged') return { state: 'live', word }
  return { state: 'stopped', word }
}

/** The chains of work the control plane's own records show, newest first. */
function chainsOf(deliveries: CoordinationDelivery[], queue: RouterQueueEntry[],
  applications: DenialAuthorization[]): Chain[] {
  const chains: Chain[] = []
  for (const delivery of deliveries) {
    const line = deliveryLine(delivery.status)
    chains.push({
      key: `delivery-${delivery.deliveryId}`,
      no: delivery.deliveryId.slice(0, 8),
      subject: coordinationSubject(delivery),
      owner: delivery.targetSessionId === '' ? '—' : `${delivery.targetRole} · ${delivery.targetSessionId}`,
      line,
      at: delivery.at,
      scan: delivery.error !== '' ? delivery.error : delivery.evidence !== '' ? delivery.evidence : line.word,
      level: DELIVERY_LEVEL[delivery.status] ?? 0.3,
      terminal: delivery.status !== 'accepted_pending' && delivery.status !== 'dispatching' && delivery.status !== 'deferred_for_resume',
      fields: [
        { label: '投递', value: delivery.deliveryId },
        { label: '来源会话', value: delivery.sourceSessionId || '—' },
        { label: '目标会话', value: delivery.targetSessionId || '—' },
        { label: '节点', value: `${delivery.nodeId} / ${delivery.backendId}` },
        { label: '工单', value: delivery.ticketId || '—' },
        { label: '尝试次数', value: String(delivery.attemptCount) },
      ],
      log: [
        ...(delivery.dispatchedAt !== '' ? [{ at: timeOf(delivery.dispatchedAt), text: '已发出' }] : []),
        { at: timeOf(delivery.at), text: '控制面已受理', tone: 'current' as const },
      ],
    })
  }
  for (const entry of queue) {
    const line = queueLine(entry.state)
    chains.push({
      key: `queue-${entry.id}`,
      no: (entry.requestId || entry.id).slice(0, 8),
      subject: entry.text.length > 60 ? `${entry.text.slice(0, 60)}…` : entry.text,
      owner: 'Router',
      line,
      at: entry.at,
      scan: entry.error !== undefined && entry.error !== '' ? entry.error : line.word,
      level: QUEUE_LEVEL[entry.state] ?? 0.3,
      terminal: entry.state !== 'queued' && entry.state !== 'sending' && entry.state !== 'sent',
      fields: [
        { label: '消息', value: entry.id },
        { label: 'Router 请求', value: entry.requestId || '—' },
        { label: '附件', value: entry.attachments?.length ? entry.attachments.join('、') : '无' },
      ],
      log: [{ at: timeOf(entry.at), text: '已交给控制面', tone: 'current' as const }],
    })
  }
  for (const application of applications.filter(item => item.status === 'pending')) {
    const line = applicationLine(application.status)
    chains.push({
      key: `application-${application.applicationId}`,
      no: application.applicationId.slice(0, 8),
      subject: `权限授权申请 · ${application.toolName}`,
      owner: `${application.applicantRole} · ${application.applicantSessionId}`,
      line,
      at: application.requestedAt,
      scan: line.word,
      level: 0.3,
      terminal: false,
      fields: [
        { label: '申请', value: application.applicationId },
        { label: '审查', value: application.reviewId },
        { label: '被拒工具', value: application.toolName },
        { label: '原因', value: application.reasonCode },
        { label: '窗口内拒绝次数', value: String(application.denialCount) },
        { label: '工单', value: application.ticketId || '—' },
      ],
      log: [{ at: timeOf(application.requestedAt), text: '上级提出申请，等待你决定', tone: 'flag' as const }],
    })
  }
  return chains.sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
}

/**
 * Today's work: the tide timeline of every chain, and the waybill table under it.
 *
 * A row expands in place into its own waybill. Nothing here is a summary of a report: a chain is a record the control
 * plane keeps, and its state is that record's own word.
 */
export function TodayWork(props: { deliveries: CoordinationDelivery[]; queue: RouterQueueEntry[];
  applications: DenialAuthorization[];
  /** Where the decisions the person owns are made, so a row that waits for one leads straight to them. */
  decideTargetId?: string }): ReactElement {
  const [filter, setFilter] = useState('')
  const [onlyFlag, setOnlyFlag] = useState(false)
  const [open, setOpen] = useState('')
  const chains = chainsOf(props.deliveries, props.queue, props.applications)
  const needle = filter.trim().toLowerCase()
  const shown = chains.filter(chain => (!onlyFlag || chain.line.state === 'flag')
    && (needle === '' || `${chain.no} ${chain.subject} ${chain.owner} ${chain.line.word}`.toLowerCase().includes(needle)))
  const dayStart = new Date()
  dayStart.setHours(0, 0, 0, 0)
  const from = dayStart.getTime()
  const to = from + 24 * 60 * 60 * 1000
  const now = Date.now()
  const flagged = chains.filter(chain => chain.line.state === 'flag').length
  const tide = chains.slice(0, 6).map(chain => {
    const started = Date.parse(chain.at) || from
    const ended = chain.terminal ? started : now
    return {
      name: chain.subject.length > 16 ? `${chain.subject.slice(0, 16)}…` : chain.subject,
      points: [[started, 0.05], [ended, chain.level]] as Array<[number, number]>,
      // Beyond its acceptance nothing about a chain still on its way is confirmed, so the curve is dashed from there.
      unconfirmedFrom: chain.terminal ? undefined : started,
      flagAt: chain.line.state === 'flag' ? started : undefined,
    }
  })
  return (
    <section className="section" aria-label="今天的工作链">
      <div className="section-heading">
        <span className="quiet">{chains.length} 条工作链 · {flagged} 条需要你处理</span>
      </div>
      <TideTimeline from={from} to={to} now={now} nowLabel={`现在 ${timeOf(new Date(now).toISOString())}`}
        ticks={['00:00', '06:00', '12:00', '18:00', '24:00']} chains={tide} />
      <div className="toolbar">
        <input value={filter} onChange={event => setFilter(event.target.value)} aria-label="筛选今天的工作"
          placeholder="按单号、工作或归属筛选" />
        <Segmented label="显示范围" value={onlyFlag ? 'flag' : 'all'} onChange={value => setOnlyFlag(value === 'flag')}
          options={[{ value: 'all', label: '全部' }, { value: 'flag', label: '需要我处理' }]} />
        <span className="quiet">按最近一次扫描排序</span>
      </div>
      {shown.length === 0
        ? <p className="empty">{chains.length === 0
          ? '今天还没有工作链。发给 Router 的消息、Worker 与 PM 的报告、等待你决定的授权申请会出现在这里。'
          : '没有符合筛选条件的工作链。'}</p>
        : <table className="slips">
          <thead>
            <tr><th>单号</th><th>工作</th><th>归属</th><th>最近一次扫描</th><th><span className="sr-only">操作</span></th></tr>
          </thead>
          <tbody>
            {shown.map(chain => (
              <Fragment key={chain.key}>
                <tr>
                  <td data-label="单号" className="slip-no">{chain.no}</td>
                  <td data-label="工作">{chain.subject}</td>
                  <td data-label="归属">{chain.owner}</td>
                  <td data-label="最近一次扫描" className="scan-cell">
                    <StateMark state={chain.line.state} word={chain.line.word} />
                    <span className="scan-line"><span className="scan-time">{timeOf(chain.at)}</span> · {chain.scan}</span>
                  </td>
                  <td className="slips-action">
                    {chain.line.state === 'flag'
                      ? <button type="button" className="action primary" aria-expanded={open === chain.key}
                        onClick={() => {
                          // An authorization application is decided where the decision is recorded, with its own
                          // confirmation; anything else that asks for the person is looked at in place.
                          const decided = chain.key.startsWith('application-') && props.decideTargetId
                            ? document.getElementById(props.decideTargetId) : null
                          if (decided) { decided.scrollIntoView({ block: 'start' }); return }
                          setOpen(open === chain.key ? '' : chain.key)
                        }}>{open === chain.key ? '收起' : '去决定'}</button>
                      : <button type="button" className="action" aria-expanded={open === chain.key}
                        onClick={() => setOpen(open === chain.key ? '' : chain.key)}>{open === chain.key ? '收起' : '展开'}</button>}
                  </td>
                </tr>
                {open === chain.key
                  ? <tr className="slips-detail"><td colSpan={5}>
                    <Slip no={chain.no} title={chain.subject} fields={chain.fields} log={chain.log}
                      note="面单只记录控制面自己的事实；报告正文不在这里展示。" />
                  </td></tr>
                  : null}
              </Fragment>
            ))}
          </tbody>
        </table>}
    </section>
  )
}

export function HomePage(props: PageProps): ReactElement {
  const [preferences] = useState(readPreferences)
  const overview = useLoaded(() => read<Overview>('/v1/overview'), props.revision)
  const activity = useLoaded(() => read<{ entries: AuditEntry[] }>('/v1/audit?limit=24'), props.revision)
  const router = useLoaded(() => read<RouterState>('/v1/console/router'), props.revision)
  const coordination = useLoaded(() => read<{ deliveries: CoordinationDelivery[] }>(
    '/v1/console/coordination/deliveries?limit=24'), props.revision)
  const denials = useLoaded(() => read<{ reviews: DenialReview[]; applications: DenialAuthorization[] }>(
    '/v1/console/denials?limit=24'), props.revision)
  const streams = useLoaded(() => read<{ subscriptions: StreamSubscription[] }>(
    '/v1/console/stream-subscriptions?limit=24'), props.revision)
  // The external event subscriptions and the Sessions they may wake: the targets of a new subscription are picked from
  // the Sessions the control plane still allows a message to reach.
  const externals = useLoaded(() => readExternalSubscriptions(), props.revision)
  const sessionList = useLoaded(() => read<{ sessions: SessionView[] }>('/v1/sessions'), props.revision)
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<(RouterTextAttachment & { bytes: number })[]>([])
  const [attachmentError, setAttachmentError] = useState('')
  const [attaching, setAttaching] = useState(false)
  const [chosen, setChosen] = useState<RouterModel>()
  const action = useAction(props.refresh)
  const data = overview.data
  const entries = recentActivity(activity.data?.entries ?? [])
  const messages = router.data?.messages ?? []
  const session = router.data?.session
  const proposal = router.data?.proposal
  const queue: RouterQueueEntry[] = router.data?.queue ?? []
  const routes: FastRouteReceipt[] = router.data?.routes ?? []
  const gates: ProjectGateRecord[] = router.data?.gates ?? []
  const handoffs: RouterHandoffRecord[] = router.data?.handoffs ?? []
  const deliveries: CoordinationDelivery[] = coordination.data?.deliveries ?? []
  const denialReviews: DenialReview[] = denials.data?.reviews ?? []
  const denialApplications: DenialAuthorization[] = denials.data?.applications ?? []
  const streamSubscriptions: StreamSubscription[] = streams.data?.subscriptions ?? []
  const online = router.data?.nodeOnline !== false
  const thread = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const files = useRef<HTMLInputElement>(null)
  /** Whether the thread still follows the newest answer; a person reading the history turns it off. */
  const followLatest = useRef(true)
  /** Where the thread was left, so a reply that arrives does not move it. */
  const restingAt = useRef(0)
  const latestMessage = messages.at(-1)?.seq
  const options = useLoaded(() => read<RouterOptions>('/v1/console/router/options'), latestMessage ?? 0,
    `${online}:${session?.status ?? ''}`).data
  const models = options?.models ?? []
  const preferred = preferences.routerModel
  const requestedModel = chosen ?? (preferred && (!options || models.some(model => modelKey(model) === modelKey(preferred)))
    ? preferred : undefined)
  const selected = requestedModel ?? options?.selected
  const usage = options?.usage
  const usagePercent = usage?.contextWindow ? 100 * usage.tokens / usage.contextWindow : undefined
  const usageLabel = usagePercent !== undefined && usagePercent > 0 && usagePercent < 1
    ? '<1%' : `${Math.round(usagePercent ?? 0)}%`

  const addFiles = async (picked: File[]): Promise<void> => {
    setAttachmentError('')
    if (picked.length === 0) return
    const bytes = [...attachments, ...picked.map(file => ({ bytes: file.size }))].reduce((sum, file) => sum + file.bytes, 0)
    if (attachments.length + picked.length > ROUTER_ATTACHMENT_COUNT || bytes > ROUTER_ATTACHMENT_BYTES) {
      setAttachmentError('每条消息最多附加 4 个文件，合计不超过 48 KB。')
      return
    }
    setAttaching(true)
    try {
      const added = await Promise.all(picked.map(async file => {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
        if (text.includes('\0')) throw new Error('Expected text')
        return { name: file.name, text, bytes: file.size }
      }))
      setAttachments(current => [...current, ...added])
    } catch {
      setAttachmentError('请使用 UTF-8 文本文件，例如 Markdown、CSV、JSON 或源代码。')
    } finally {
      setAttaching(false)
    }
  }

  // The thread follows the newest answer while the person is at its end, and keeps its place while they are not.
  useEffect(() => {
    const element = thread.current
    if (element === null) return
    element.scrollTop = followLatest.current ? element.scrollHeight : restingAt.current
  }, [latestMessage])

  // The composer grows with what is written in it, up to a height that still leaves the answer visible.
  useEffect(() => {
    const element = input.current
    if (element === null) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 220)}px`
  }, [text])

  const lastDraft = useRef<{ identity: string; id: string } | undefined>(undefined)
  const send = (interrupt: boolean): void => {
    const value = text.trim()
    if (!online || action.state.busy || attaching || (value === '' && attachments.length === 0)) return
    followLatest.current = true
    // The message carries its own id, so a request the browser repeats is the same message and not a second one.
    const identity = JSON.stringify([value,attachments,requestedModel,interrupt,interrupt ? session?.currentTurn : null])
    if (lastDraft.current?.identity !== identity) lastDraft.current = { identity,id:messageId() }
    const id = lastDraft.current.id
    // The turn the operator acted on: it names the round, so a round that started in the meantime is never ended in its
    // place.
    const turn = interrupt ? session?.currentTurn : undefined
    action.run(async () => {
      const result = await write(interrupt ? '/v1/console/sessions/router/interrupt' : '/v1/console/router/message', {
        text: value,
        id,
        ...(turn === undefined ? {} : { turn }),
        ...(attachments.length ? { attachments: attachments.map(({ name, text }) => ({ name, text })) } : {}),
        ...(requestedModel ? { model: requestedModel } : {}),
      })
      if(lastDraft.current?.id===id) lastDraft.current=undefined
      setText(current => current === text ? '' : current)
      setAttachments([])
      setAttachmentError('')
      return result
    }, routerSendWording)
  }

  // The interrupt ends the turn the Router runs now and nothing else: the messages that wait for the next turn stay
  // where they are, and the Router keeps its identity.
  const interrupt = (): void => {
    if (!online || action.state.busy) return
    action.run(() => write('/v1/console/sessions/router/interrupt',
      session?.currentTurn === undefined ? {} : { turn: session.currentTurn }), interruptedWording)
  }
  // The state the Router is in, as the control plane reports it.
  const waiting = queue.filter(entry => entry.state === 'queued' || entry.state === 'sending' || entry.state === 'sent').length
  const state = !online
    ? '节点离线，暂时无法和 Router 对话。'
    : session === undefined
      ? '发送第一条消息时会启动 Router。'
      : session.status === 'running'
        ? waiting > 0
          ? `Router 正在回答……有 ${waiting} 条消息在排队，当前回合结束后自动交给下一轮。`
          : 'Router 正在回答……'
        : waiting > 0
          ? `有 ${waiting} 条消息在排队，等 Router 空闲后送出。`
          : 'Router 已就绪。'

  return (
    <>
      <TodayWork deliveries={deliveries} queue={queue} applications={denialApplications} decideTargetId="decide" />
      <section className="section" id="decide" aria-labelledby="decide-title">
        <div className="section-heading">
          <h2 id="decide-title">需要你决定</h2>
          <span className="quiet">记录一条决定不会授予任何权限</span>
        </div>
        <DenialAuthorizations applications={denialApplications} refresh={props.refresh} />
        <details className="fold">
          <summary>守卫拒绝的调用记录（{denialReviews.length} 条）</summary>
          <DenialReviews reviews={denialReviews} />
        </details>
      </section>

      <section className="router" aria-labelledby="router-title">
        <div className="router-column">
          <div className="router-heading">
            <span className="router-mark"><Icon name="router" /></span>
            <h2 id="router-title">Router</h2>
          </div>
          <div className="router-thread" ref={thread} aria-live="polite"
            onScroll={event => {
              const element = event.currentTarget
              restingAt.current = element.scrollTop
              followLatest.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32
            }}>
            {router.error ? <p className="empty">{router.error}</p> : null}
            {!router.error && messages.length === 0
              ? <div className="router-invite">
                <p className="router-invite-title">今天要做什么？</p>
                <p className="router-invite-text">
                  问项目进度，或请 Router 新建项目、安排任务。
                </p>
              </div>
              : messages.map(message => message.role === 'assistant'
                ? <article className="router-answer" key={message.seq} aria-label="Router 的回答">
                  <Markdown text={message.text} />
                </article>
                : <article className="router-ask" key={message.seq} aria-label="你的消息">
                  {message.attachments?.length ? <ul className="router-files">
                    {message.attachments.map((name, index) => <li key={index}><Icon name="file" /><span>{name}</span></li>)}
                  </ul> : null}
                  {message.text}
                </article>)}
          </div>
          {proposal ? (
            <div className="router-proposal" id="router-proposal" role="group" aria-label="待确认的转发提议">
              <p className="quiet">
                确认后，Router 会把下面这条消息发给 <b>{proposal.projectTitle}</b> 的 PM。
              </p>
              <p className="proposal-text" id="router-proposal-text">{proposal.instruction}</p>
              <div className="detail-actions">
                <button type="button" id="router-proposal-confirm" className="action primary"
                  disabled={action.state.busy}
                  onClick={() => action.run(
                    () => write(`/v1/console/router/proposal/${encodeURIComponent(proposal.id)}/confirm`, {}),
                    '已发给该项目的 PM')}>发给 {proposal.projectTitle}</button>
                <button type="button" id="router-proposal-cancel" className="action" disabled={action.state.busy}
                  onClick={() => action.run(
                    () => write(`/v1/console/router/proposal/${encodeURIComponent(proposal.id)}/cancel`, {}),
                    '已取消转发')}>取消</button>
              </div>
            </div>
          ) : null}
          {routes.length ? <RouterRoutes receipts={routes} id="router-routes" /> : null}
          {handoffs.length ? <RouterHandoffs records={handoffs} id="router-handoffs" /> : null}
          {gates.length ? <ProjectGates records={gates} id="router-gates" /> : null}
          <form className="composer" onSubmit={event => { event.preventDefault(); send(false) }}>
            {attachments.length ? <ul className="router-files">
              {attachments.map((file, index) => <li key={index}><Icon name="file" /><span title={file.name}>{file.name}</span>
                <button type="button" aria-label={`移除 ${file.name}`} disabled={action.state.busy || attaching}
                  onClick={() => { setAttachments(current => current.filter((_, item) => item !== index)); setAttachmentError('') }}>
                  <Icon name="fail" />
                </button>
              </li>)}
            </ul> : null}
            <input ref={files} type="file" hidden multiple aria-label="选择附件"
              accept="text/*,.txt,.md,.json,.csv,.tsv,.yaml,.yml,.log,.js,.ts,.py,.html,.xml,.css"
              onChange={event => {
                void addFiles(Array.from(event.currentTarget.files ?? []))
                event.currentTarget.value = ''
              }} />
            <label htmlFor="router-input" className="sr-only">发给 Router 的消息</label>
            <textarea id="router-input" ref={input} rows={1} maxLength={1500} value={text}
              onChange={event => setText(event.target.value)}
              onKeyDown={event => {
                // An input method that is still composing its own word is not a sentence that is finished.
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key !== 'Enter' || event.shiftKey || !online || !preferences.enterToSend) return
                event.preventDefault()
                send(false)
              }}
              placeholder={online ? '问进度，或告诉 Router 接下来要做什么' : '节点离线，暂时发不出去'} />
            <div className="composer-foot">
              <button type="button" className="composer-attach" aria-label="添加附件" title="添加 UTF-8 文本附件"
                disabled={action.state.busy || attaching || attachments.length >= ROUTER_ATTACHMENT_COUNT}
                onClick={() => files.current?.click()}><Icon name="plus" /></button>
              <div className="composer-options">
                <select aria-label="Router 模型" title="选择下一条消息使用的 Router 模型"
                  disabled={!online || !models.length || action.state.busy || session?.status === 'running'}
                  value={selected ? modelKey(selected) : ''}
                  onChange={event => {
                    const next = models.find(model => modelKey(model) === event.target.value)
                    setChosen(next ? { provider: next.provider, model: next.model } : undefined)
                  }}>
                  {!selected || !models.some(model => modelKey(model) === modelKey(selected))
                    ? <option value={selected ? modelKey(selected) : ''}>{selected?.model ?? '默认模型'}</option> : null}
                  {models.map(model => <option key={modelKey(model)} value={modelKey(model)}>
                    {model.name} ({model.provider})
                  </option>)}
                </select>
                <details className="composer-usage">
                  <summary title="最近一次模型请求的上下文用量">
                    <span className="usage-ring" aria-hidden="true"
                      style={{ '--usage': `${Math.min(100, usagePercent ?? 0)}%` } as React.CSSProperties} />
                    {usagePercent === undefined ? '上下文' : `上下文 ${usageLabel}`}
                  </summary>
                  <div className="usage-popover">
                    <b>最近一次模型请求</b>
                    {usage ? <><p>{usage.model}</p><p>{usage.tokens.toLocaleString()}
                      {usage.contextWindow ? ` / ${usage.contextWindow.toLocaleString()}` : ''} tokens</p>
                    </> : <p>暂无用量，等模型返回第一条回复。</p>}
                  </div>
                </details>
              </div>
              {session?.status === 'running' && session.interruptible === true && session.currentTurn !== undefined ? (
                <div className="composer-turn">
                  <button type="button" id="router-interrupt" className="action" disabled={action.state.busy || !online}
                    title="只打断 Router 当前这一回合：排队的消息不会丢，会话和工单都不变。"
                    onClick={() => interrupt()}>打断当前回合</button>
                  <button type="button" id="router-interrupt-and-send" className="action"
                    disabled={action.state.busy || !online || (text.trim() === '' && attachments.length === 0)}
                    title="先打断 Router 当前这一回合，再把下面写的话交给下一轮。"
                    onClick={() => send(true)}>中断并插话</button>
                </div>
              ) : null}
              <button type="submit" id="router-send" className="send-round" aria-label="发送"
                disabled={action.state.busy || !online || attaching || (text.trim() === '' && attachments.length === 0)}>
                <Icon name="arrowUp" />
              </button>
            </div>
          </form>
          {attachmentError ? <p role="alert" className="notice failure">{attachmentError}</p> : null}
          <ActionLine state={action.state} />
          <p className="status-note">
            {state}
            {session === undefined ? '' : ` 会话 ${session.sessionId} · ${SESSION_STATUS[session.status] ?? session.status}`}
          </p>
        </div>
      </section>

      <section className="section" aria-labelledby="summary-title">
        <div className="section-heading">
          <h2 id="summary-title">运行概览</h2>
          <span className="quiet">来自控制面的实时统计</span>
        </div>
        <p className="overview-line">
          {data
            ? `${data.runningTickets} 条工单进行中 · ${data.runningWorkers} 个 Worker 正在执行 · ${data.pendingReviews} 项等待 PM 验收 · `
              + (data.features?.schedules ? `${data.schedules.failed} 个定时任务上次发送失败` : '定时任务未启用')
            : '正在读取控制面的统计…'}
          {data?.features?.schedules && data.schedules.failed > 0
            ? <button type="button" className="action" onClick={() => props.navigate('schedules', 'failed')}>查看失败的定时任务</button>
            : null}
        </p>
      </section>

      <section className="section" aria-labelledby="activity-title">
        <div className="section-heading">
          <h2 id="activity-title">近期动向</h2>
          <span className="quiet">来自控制面的审计记录</span>
        </div>
        <div className="activity">
          {entries.length === 0
            ? <p className="empty">暂无活动记录。</p>
            : <ol className="activity-list">
              {entries.map(entry => {
                const item = activityOf(entry)
                return (
                  <li key={entry.seq}>
                    <div className="activity-row">
                      <span className={`event-icon ${item.tone}`}><Icon name={item.icon} /></span>
                      <div>
                        <span className="event-title">{item.title}</span>
                        <span className="event-meta">{item.meta || entry.targetId}</span>
                      </div>
                      <time className="event-time" dateTime={entry.at}>{timeOf(entry.at)}</time>
                    </div>
                  </li>
                )
              })}
            </ol>}
        </div>
      </section>



      <section className="section" aria-labelledby="streams-title">
        <div className="section-heading">
          <h2 id="streams-title">信息流订阅</h2>
          <span className="quiet">上级订阅下级周期摘要的范围与状态</span>
        </div>
        <StreamSubscriptions subscriptions={streamSubscriptions} navigate={props.navigate} />
      </section>

      <section className="section" aria-labelledby="external-events-title">
        <div className="section-heading">
          <h2 id="external-events-title">外部事件订阅</h2>
          <span className="quiet">外部观察源的事件与它们唤醒的会话</span>
        </div>
        <ExternalSubscriptions subscriptions={externals.data?.subscriptions ?? []}
          dispositions={externals.data?.dispositions ?? []}
          sessions={sessionList.data?.sessions ?? []}
          refresh={props.refresh} />
      </section>
    </>
  )
}

/**
 * The explicit human authorization applications the superiors raised, as the console shows them.
 *
 * A superior raised an application about one permission denial review and the operator decides about it here. The
 * decision is a record and nothing else: it grants no capability, widens no Mandate and repeats no refused call, so the
 * panel says so instead of pretending that anything was authorized. Any real change goes through the operator's own
 * path in the console.
 */
export function DenialAuthorizations(props: { applications: DenialAuthorization[]; refresh: () => void }): ReactElement {
  const action = useAction(props.refresh)
  return (
    <div className="ledger" aria-label="人工授权申请单">
      <p className="quiet">
        上级就一次权限拒绝审查发起的人工授权申请。记录一条决定不会授予任何权限，也不会重放被拒的调用；真正的 Mandate 或配置变更仍走操作员自己的路径。
      </p>
      {props.applications.length === 0
        ? <p className="empty">还没有人工授权申请单。</p>
        : <ul className="ledger-list">
          {props.applications.map(application => (
            <LedgerRow key={application.applicationId}
              title={`${application.applicantRole} · ${application.reasonCode} · ${application.toolName}`}
              line={applicationLine(application.status)}
              facts={[
                `审查 ${application.reviewId}`,
                `会话 ${application.controlSessionId}`,
                application.ticketId === '' ? null : `工单 ${application.ticketId}`,
                `窗口内 ${application.denialCount} 次`,
              ]}
              actions={application.status === 'pending' ? (
                <>
                  <button type="button" className="action" disabled={action.state.busy}
                    onClick={() => action.run(async () => {
                      await write('/v1/console/denials/authorizations',
                        { applicationId: application.applicationId, decision: 'acknowledged' })
                      props.refresh()
                    }, '已记录决定：操作员已知悉，未授予任何权限')}>
                    {action.state.busy ? '正在记录…' : '记录：已知悉'}
                  </button>
                  <button type="button" className="action" disabled={action.state.busy}
                    onClick={() => action.run(async () => {
                      await write('/v1/console/denials/authorizations',
                        { applicationId: application.applicationId, decision: 'declined' })
                      props.refresh()
                    }, '已记录决定：不授权')}>
                    {action.state.busy ? '正在记录…' : '记录：不授权'}
                  </button>
                </>
              ) : null} />
          ))}
        </ul>}
      <ActionLine state={action.state} />
    </div>
  )
}

/**
 * The permission denials the guards refused, as the console shows them.
 *
 * It shows what each refusal was, which reason code it carried, how many the window held and what became of the review.
 * The message that was sent to a superior is not shown, and neither are the arguments of the refused call: the console
 * shows the facts of a refusal, never what the model said.
 */
export function DenialReviews(props: { reviews: DenialReview[] }): ReactElement {
  return (
    <div className="ledger" aria-label="权限拒绝审查记录">
      <p className="quiet">守卫拒绝的调用、原因码与上级审查结果。被拒调用的参数不出现在这里。</p>
      {props.reviews.length === 0
        ? <p className="empty">还没有权限拒绝记录。</p>
        : <ul className="ledger-list">
          {props.reviews.map(review => (
            <LedgerRow key={review.noticeId} title={`${review.role} · ${review.reasonCode} · ${review.toolName}`}
              line={denialLine(review.status)}
              facts={[
                `会话 ${review.controlSessionId}`,
                review.ticketId === '' ? null : `工单 ${review.ticketId}`,
                review.assignmentId === '' ? null : `执行 ${review.assignmentId}`,
                `窗口内 ${review.denialCount} 次`,
                review.targetSessionId === '' ? '通知操作员' : `目标 ${review.targetSessionId}（${review.targetRole}）`,
                review.reason || null,
                review.taskContext || null,
              ]} />
          ))}
        </ul>}
    </div>
  )
}

/**
 * The Projects page: the real Projects, the operations an operator may perform on them, and their own memory.
 *
 * Creating a Project goes through the domain's own path, and starting the PM goes through the node's own ensure: the
 * console never creates a Worker by hand, because a Worker exists because an Assignment does.
 */
export function ProjectsPage(props: PageProps): ReactElement {
  const projects = useLoaded(() => read<{ projects: ConsoleProject[]; workspaceRoot: string }>('/v1/console/projects'), props.revision)
  const [selected, setSelected] = useState('')
  const [showDetail, setShowDetail] = useState(false)
  const [creating, setCreating] = useState(false)
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [workspace, setWorkspace] = useState('')
  const action = useAction(props.refresh)
  const list = projects.data?.projects ?? []
  const current = list.find(project => project.id === selected) ?? list[0]

  // A page that names a Project leads to that Project: the memory page points at the notes of one.
  useEffect(() => {
    if (!props.focus) return
    setSelected(props.focus)
    setShowDetail(true)
  }, [props.focus])

  const create = (): void => {
    if (action.state.busy) return
    if (title.trim() === '' || goal.trim() === '') {
      action.run(() => Promise.reject(new Error('请填写项目名称和目标。')))
      return
    }
    action.run(async () => {
      const { project } = await write<{ project: { id: string } }>('/v1/console/projects',
        { title: title.trim(), goal: goal.trim(), ...(workspace.trim() ? { workspace: workspace.trim() } : {}) })
      setSelected(project.id)
      setTitle('')
      setGoal('')
      setWorkspace('')
      setCreating(false)
    }, '项目已创建')
  }

  return (
    <div className="workspace-split" data-detail={showDetail}>
      <section className="workspace-index panel" aria-label="项目列表">
        <div className="workspace-toolbar">
          <button type="button" className="action workspace-new" disabled={action.state.busy}
            onClick={() => { setCreating(true); setShowDetail(true) }}>
            <Icon name="plus" />新建项目
          </button>
        </div>
        {list.length === 0
          ? <p className="empty">还没有项目。</p>
          : list.map(project => (
            <button key={project.id} className="item" aria-pressed={!creating && current?.id === project.id}
              disabled={action.state.busy}
              onClick={() => { setSelected(project.id); setCreating(false); setShowDetail(true) }}>
              <span className="workspace-item-name">
                <b>{project.title}</b>
                <span className="quiet">{project.tickets.length} 个工单</span>
              </span>
              <StateMark state={projectLine(project.status).state} word={projectLine(project.status).word} />
            </button>
          ))}
      </section>
      <section className="workspace-detail panel padded" aria-label="项目详情">
        <button type="button" className="workspace-back action" onClick={() => setShowDetail(false)}>返回项目列表</button>
        {projects.error ? <p className="empty">{projects.error}</p> : null}
        {creating ? (
          <div className="workspace-create">
            <h2>新建项目</h2>
            <form className="form-block" onSubmit={event => { event.preventDefault(); create() }}>
              <label htmlFor="project-title">项目名称</label>
              <input id="project-title" autoFocus value={title} maxLength={200} disabled={action.state.busy}
                onChange={event => setTitle(event.target.value)} placeholder="要做什么" />
              <label htmlFor="project-goal">项目目标</label>
              <textarea id="project-goal" rows={4} maxLength={4000} value={goal} disabled={action.state.busy}
                onChange={event => setGoal(event.target.value)} placeholder="这个项目要达成什么" />
              <label htmlFor="project-workspace">工作区路径（可选）</label>
              <input id="project-workspace" value={workspace} maxLength={4096} disabled={action.state.busy}
                aria-describedby="project-workspace-help" autoComplete="off" spellCheck={false}
                onChange={event => setWorkspace(event.target.value)} placeholder="输入执行节点上的绝对路径" />
              <p className="quiet" id="project-workspace-help">
                PM 和 Worker 会在这个目录工作。留空会为项目分配新目录。
                {projects.data?.workspaceRoot ? <>工作区根目录为 <code>{projects.data.workspaceRoot}</code>，请选择其下的目录。</> : null}
              </p>
              <div className="detail-actions">
                <button type="submit" className="action primary" disabled={action.state.busy}>创建</button>
                <button type="button" className="action" disabled={action.state.busy}
                  onClick={() => { setCreating(false); if (!current) setShowDetail(false) }}>取消</button>
              </div>
              <ActionLine state={action.state} />
            </form>
          </div>
        ) : current ? <ProjectDetail key={current.id} project={current} revision={props.revision} refresh={props.refresh} />
          : !projects.error ? <p className="workspace-empty">新建项目，或从列表选择要查看的项目。</p> : null}
      </section>
    </div>
  )
}

/** One Project: its facts, its lifecycle actions, its memory and the conversation with its PM. */
export function ProjectDetail(props: { project: ConsoleProject; revision: number; refresh: () => void }): ReactElement {
  const project = props.project
  const sessions = useLoaded(() => read<{ sessions: SessionView[] }>('/v1/sessions'), props.revision)
  const pm = sessions.data?.sessions.find(session => session.sessionId === project.pmSessionId)
  const canMessagePm = pm !== undefined && !pm.revokedAt && (pm.status === 'idle' || pm.status === 'running')
  const memory = useLoaded(() => read<{ entries: ProjectMemoryEntry[] }>(
    `/v1/console/projects/${encodeURIComponent(project.id)}/memory`), props.revision, project.id)
  const messages = useLoaded(() => pm
    ? read<{ messages: SessionMessage[] }>(`/v1/console/sessions/${encodeURIComponent(pm.sessionId)}/messages`)
    : Promise.resolve({ messages: [] }), props.revision, pm?.sessionId)
  const [note, setNote] = useState('')
  const [text, setText] = useState('')
  const action = useAction(props.refresh)
  const path = `/v1/console/projects/${encodeURIComponent(project.id)}`

  const remember = (): void => {
    if (note.trim() === '') return
    action.run(() => write(`${path}/memory`, { text: note.trim() }), '已记下')
    setNote('')
  }
  const send = (): void => {
    if (!canMessagePm || action.state.busy || text.trim() === '') return
    action.run(() => write(`/v1/console/sessions/${encodeURIComponent(project.pmSessionId)}/message`,
      { text: text.trim() }), deliveredWording)
    setText('')
  }

  return (
    <>
      <Slip no={project.id.slice(0, 8)} title={project.title}
        fields={[
          { label: '目标', value: project.goal },
          { label: '状态', value: `${PROJECT_STATUS[project.status] ?? project.status}${project.pauseMode
            ? `（${project.pauseMode === 'hard' ? '已请求停止 Worker' : '现有 Worker 可继续'}）` : ''}` },
          { label: 'PM 会话', value: `${project.pmSessionId}${pm ? ` · ${SESSION_STATUS[pm.status] ?? pm.status}` : ' · 尚未启动'}` },
          { label: '工作区', value: project.workspace },
          { label: '创建时间', value: stampOf(project.createdAt) },
          { label: '最近报告', value: project.latestReport
            ? `${project.latestReport.summary}（${stampOf(project.latestReport.at)}）` : '—' },
        ]}
        log={[]}
        note="项目 Worker 共用此工作区。并行修改同一文件可能覆盖彼此的改动。" />

      <div className="detail-actions">
        {(pm === undefined || pm.status === 'failed') && project.status !== 'ended' && project.status !== 'archived'
          ? <button type="button" className="action primary" disabled={action.state.busy}
            onClick={() => action.run(() => write(`${path}/pm`, {}), 'PM 已启动')}>启动 PM</button>
          : null}
        {project.status === 'active'
          ? <button type="button" className="action" disabled={action.state.busy}
            onClick={() => action.run(() => write(`${path}/pause`, { paused: true, mode: 'hard' }), pauseWording)}>暂停</button>
          : null}
        {project.status === 'paused'
          ? <button type="button" className="action" disabled={action.state.busy}
            onClick={() => action.run(() => write(`${path}/pause`, { paused: false }), '项目已恢复')}>恢复</button>
          : null}
        {project.status === 'active' || project.status === 'paused'
          ? <button type="button" className="action" disabled={action.state.busy}
            onClick={() => action.run(() => write(`${path}/stop`, { reason: '操作员在控制台结束了这个项目' }),
              result => projectWording('项目已结束', result))}>结束项目</button>
          : null}
        {project.status !== 'archived' && project.status !== 'ended'
          ? <button type="button" className="action" disabled={action.state.busy}
            onClick={() => action.run(() => write(`${path}/archive`, {}),
              result => projectWording('项目已归档', result))}>归档</button>
          : null}
        {project.status === 'archived'
          ? <button type="button" className="action" disabled={action.state.busy}
            onClick={() => action.run(() => write(`${path}/unarchive`, {}), '项目已取消归档')}>取消归档</button>
          : null}
      </div>
      <ActionLine state={action.state} />
      <h3>工单</h3>
      {project.tickets.length === 0
        ? <p className="empty">暂无工单。可请项目 PM 安排工作。</p>
        : <ul className="ledger-list">{project.tickets.map(ticket => <TicketRow key={ticket.id} ticket={ticket} />)}</ul>}

      <h3>项目备忘</h3>
      <div className="form-block">
        <label htmlFor="project-note" className="sr-only">记一笔</label>
        <textarea id="project-note" rows={2} maxLength={500} value={note}
          onChange={event => setNote(event.target.value)} placeholder="给这个项目记一笔" />
        <button type="button" className="action" disabled={action.state.busy || note.trim() === ''}
          onClick={remember}>记一笔</button>
      </div>
      {memory.error ? <p className="empty">{memory.error}</p> : null}
      {(memory.data?.entries.length ?? 0) === 0
        ? <p className="empty">还没有备忘。</p>
        : (memory.data?.entries ?? []).map(entry => (
          <p key={entry.id} className="session-msg">
            <b>{entry.actor === 'operator' ? '操作员' : entry.actor}</b> {entry.text}
            <span className="quiet"> · {stampOf(entry.at)}</span>
          </p>
        ))}

      <h3>与 PM 的对话</h3>
      {messages.error ? <p className="empty">{messages.error}</p> : null}
      {(messages.data?.messages.length ?? 0) === 0
        ? <p className="empty">{pm ? '还没有对话。' : '启动 PM 后可以开始对话。'}</p>
        : (messages.data?.messages ?? []).map(message => (
          <p key={message.seq} className="session-msg">
            <b>{message.role === 'assistant' ? 'PM' : message.role === 'user' ? '人' : '消息'}</b> {message.text}
          </p>
        ))}
      <div className="form-block">
        <label htmlFor="pm-message" className="sr-only">发给 PM 的消息</label>
        <textarea id="pm-message" rows={2} maxLength={4000} value={text} disabled={!canMessagePm}
          onChange={event => setText(event.target.value)} placeholder="给 PM 发一条消息" />
        <button type="button" className="action" disabled={action.state.busy || !canMessagePm || text.trim() === ''}
          onClick={send}>发送</button>
      </div>
    </>
  )
}

/** One Ticket of a Project: its state, its Assignment and its review. */
export function TicketRow(props: { ticket: ConsoleTicket }): ReactElement {
  const ticket = props.ticket
  const artifacts = ticket.assignment?.report?.artifacts ?? []
  return (
    <LedgerRow title={ticket.title} line={ticketLine(ticket.status)}
      facts={[
        ticket.assignment ? `执行状态 ${ASSIGNMENT_STATE[ticket.assignment.state] ?? ticket.assignment.state}` : '尚未派工',
        ticket.assignment?.nodeId
          ? `节点 ${ticket.assignment.nodeId}${ticket.assignment.backendId ? ` / ${ticket.assignment.backendId}` : ''}`
          : null,
        ticket.assignment?.report ? `报告 ${REPORT_STATE[ticket.assignment.report.state] ?? ticket.assignment.report.state}` : null,
        ticket.review ? REVIEW_STATE[ticket.review.state] ?? ticket.review.state : null,
        ticket.stopPending
          ? `停止待节点确认${ticket.stopPending.nodeId
            ? `（节点 ${ticket.stopPending.nodeId}${ticket.stopPending.backendId ? ` / ${ticket.stopPending.backendId}` : ''}）` : ''}`
          : null,
        ...artifacts.map(artifact =>
          `${artifact.relativePath} · ${artifact.sizeBytes} 字节 · sha256 ${artifact.sha256.slice(0, 16)}… · 节点 ${artifact.nodeId}`),
      ]} />
  )
}

/** What an operator action left behind: its own words, or the control plane's refusal. */
export function ActionLine(props: { state: ActionState }): ReactElement | null {
  if (props.state.error) return <p className="notice failure">{props.state.error}</p>
  if (props.state.message) return <p className="notice success">{props.state.message}</p>
  return null
}

/**
 * The Sessions page: the PM and Worker Sessions, and the actions each role really allows.
 *
 * The actions are the role's own: a message reaches a PM directly and a Worker through its Ticket, a stop ends the Worker's
 * Assignment in the domain, and a revocation takes the Session's authority away for good. The console never accepts a
 * Worker's result on the PM's behalf.
 */
export function SessionsPage(props: PageProps): ReactElement {
  const sessions = useLoaded(() => read<{ sessions: SessionView[] }>('/v1/sessions'), props.revision)
  const projects = useLoaded(
    () => read<{ projects: ConsoleProject[]; standaloneTickets?: ConsoleTicket[] }>('/v1/console/projects'), props.revision)
  const [selected, setSelected] = useState('')
  const [role, setRole] = useState('all')
  const [showDetail, setShowDetail] = useState(false)
  const [creating, setCreating] = useState(false)
  const [projectId, setProjectId] = useState('')
  const action = useAction(props.refresh)
  // The Router is a Session of its own, and it is listed here beside the PM and the Worker Sessions: an operator has to
  // be able to stop it, resume it and interrupt its turn from the same place.
  const list = (sessions.data?.sessions ?? []).filter(session => role === 'all' || session.role === role)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  const current = list.find(session => session.sessionId === selected) ?? list[0]
  useEffect(() => {
    if (current && !selected) setSelected(current.sessionId)
  }, [current, selected])
  // A cell of another page points at one Session: the console opens that Session and shows its detail. The filter is
  // widened, because a filter that hides the Session the operator was sent to would show them another one.
  useEffect(() => {
    if (!props.focus) return
    setRole('all')
    setSelected(props.focus)
    setCreating(false)
    setShowDetail(true)
  }, [props.focus])
  const standaloneTicket = (id: string): ConsoleTicket | undefined =>
    projects.data?.standaloneTickets?.find(ticket => ticket.id === id)
  const projectTitle = (id: string): string =>
    projects.data?.projects.find(project => project.id === id)?.title
      ?? standaloneTicket(id)?.title
      ?? id
  const projectStatus = (id: string): string =>
    projects.data?.projects.find(project => project.id === id)?.status ?? ''
  const sessionTitle = (session: SessionView): string => {
    if (session.role === 'router') return 'Router'
    const project = projects.data?.projects.find(item => item.id === session.projectId)
    const ticket = project?.tickets.find(item => item.assignment?.id === session.assignmentId)
    return ticket?.title ?? projectTitle(session.projectId)
  }
  /** The Ticket a Worker Session runs, when it has one: the worker's own actions go through it. */
  const ticketOf = (session: SessionView): ConsoleTicket | undefined => {
    if (session.role !== 'worker') return undefined
    const project = projects.data?.projects.find(item => item.id === session.projectId)
    const ticket = project?.tickets.find(item => item.assignment?.id === session.assignmentId)
    return ticket ?? standaloneTicket(session.projectId)
  }
  /** The Session that is the logical superior of this one: the PM of its Project, or the Router. */
  const superiorOf = (session: SessionView): string => {
    if (session.role === 'pm') return session.sessionId
    if (session.role === 'router') return 'router'
    const project = projects.data?.projects.find(item => item.id === session.projectId)
    // A Worker of a standalone Ticket is below the Router, not below a Project's PM.
    return project?.pmSessionId ?? 'router'
  }
  const startable = (projects.data?.projects ?? []).filter(project => project.status === 'active' || project.status === 'paused')
  const target = startable.find(project => project.id === projectId) ?? startable[0]
  const startPm = (): void => {
    if (!target || action.state.busy) return
    action.run(async () => {
      const { session } = await write<{ session: SessionView }>(
        `/v1/console/projects/${encodeURIComponent(target.id)}/pm`)
      setRole('all')
      setSelected(session.sessionId)
      setCreating(false)
    }, '')
  }

  return (
    <div className="workspace-split" data-detail={showDetail}>
      <section className="workspace-index panel" aria-label="会话列表">
        <div className="workspace-toolbar">
          <button type="button" className="action workspace-new" disabled={action.state.busy}
            onClick={() => { setCreating(true); setShowDetail(true) }}>
            <Icon name="plus" />新建会话
          </button>
            <select aria-label="会话类型" title="筛选会话类型" value={role}
              onChange={event => { setRole(event.target.value); setSelected('') }}>
              <option value="all">全部</option>
              <option value="router">Router</option>
              <option value="pm">PM</option>
              <option value="worker">Worker</option>
            </select>
        </div>
        {list.length === 0
          ? <p className="empty">还没有会话。</p>
          : list.map(session => (
            <button key={session.sessionId} className="item" title={session.sessionId}
              aria-pressed={!creating && current?.sessionId === session.sessionId} disabled={action.state.busy}
              onClick={() => { setSelected(session.sessionId); setCreating(false); setShowDetail(true) }}>
              <span className="workspace-item-name">
                <b>{sessionTitle(session)}</b>
                <span className="quiet">{SESSION_ROLE[session.role] ?? session.role} · {timeOf(session.updatedAt)}</span>
              </span>
              <StateMark state={sessionLine(session).state} word={sessionLine(session).word} />
            </button>
          ))}
      </section>
      <section className="workspace-detail session-pane panel" aria-label="会话详情">
        <button type="button" className="workspace-back action" onClick={() => setShowDetail(false)}>返回会话列表</button>
        {sessions.error ? <p className="empty">{sessions.error}</p> : null}
        {creating ? (
          <div className="workspace-create padded">
            <h2>新建会话</h2>
            <form className="form-block" onSubmit={event => { event.preventDefault(); startPm() }}>
              <label htmlFor="session-project">项目</label>
              <select id="session-project" value={target?.id ?? ''} disabled={!target || action.state.busy}
                onChange={event => setProjectId(event.target.value)}>
                {!target ? <option value="">请先创建一个项目</option> : null}
                {startable.map(project => <option key={project.id} value={project.id}>{project.title}</option>)}
              </select>
              <div className="detail-actions">
                <button type="submit" className="action primary" disabled={!target || action.state.busy}>打开 PM 会话</button>
                <button type="button" className="action" onClick={() => props.navigate('home')}>去 Router 安排任务</button>
                <button type="button" className="action" disabled={action.state.busy}
                  onClick={() => { setCreating(false); if (!current) setShowDetail(false) }}>取消</button>
              </div>
              <ActionLine state={action.state} />
            </form>
          </div>
        ) : current ? <SessionDetail key={current.sessionId} session={current}
          title={sessionTitle(current)} projectTitle={projectTitle(current.projectId)}
          standalone={standaloneTicket(current.projectId)}
          ticket={ticketOf(current)}
          superiorId={superiorOf(current)}
          projectStatus={projectStatus(current.projectId)} revision={props.revision} refresh={props.refresh} />
          : !sessions.error ? <p className="workspace-empty">从列表选择一个会话，或打开项目的 PM 会话。</p> : null}
      </section>
    </div>
  )
}

/** One Session: its facts, the actions its role allows, and the messages it really exchanged. */
export function SessionDetail(props: { session: SessionView; title: string; projectTitle: string; projectStatus: string; revision: number
  refresh: () => void; standalone?: ConsoleTicket | undefined; ticket?: ConsoleTicket | undefined
  superiorId?: string }): ReactElement {
  const [preferences] = useState(readPreferences)
  const messages = useLoaded(
    () => read<{ messages: SessionMessage[] }>(`/v1/console/sessions/${encodeURIComponent(props.session.sessionId)}/messages`),
    props.revision, props.session.sessionId)
  // The notices the logical superior of this Session reads. A stop of this work leaves one behind, so an operator sees
  // what the PM or the Router was told about it.
  const notices = useLoaded(
    () => read<{ stops: StopNotice[] }>(`/v1/console/stops?${superiorQuery(props.session, props.superiorId ?? '')}`),
    props.revision, props.session.sessionId)
  // The Router's queue, read from the Router's own state: the session page and the home page show the same queue, so
  // what one page shows the other shows too. Another Session has no queue, and nothing is read for it.
  const router = useLoaded(
    () => props.session.role === 'router'
      ? read<RouterState>('/v1/console/router')
      : Promise.resolve({ nodeOnline: false, messages: [] } as RouterState),
    props.revision, props.session.role === 'router' ? props.session.sessionId : '')
  const session = props.session
  const [text, setText] = useState('')
  const [permission, setPermission] = useState('read-only')
  const [confirming, setConfirming] = useState(false)
  const [confirmingTicket, setConfirmingTicket] = useState(false)
  const action = useAction(props.refresh)
  const thread = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const history = messages.data?.messages ?? []
  const latest = history.at(-1)?.seq
  const path = `/v1/console/sessions/${encodeURIComponent(session.sessionId)}`
  const revoked = session.revokedAt !== undefined
  // A Session that cannot receive a message any more is not offered one: a Worker a newer Assignment replaced would pass
  // the message to the Worker that took its place, and the server refuses it. The server's own check is the rule; this
  // only keeps the console from asking for a refusal it already knows about.
  const deliverable = session.deliverable !== false
  // The operator's own stop of this Session: a stopped PM or Router is resumed by hand and never by a message.
  const stopped = session.operatorStop
  const unavailable = revoked ? '会话权限已撤销'
    : !deliverable && stopped === undefined ? '这个会话无法接收指令' : ''
  const pmActive = session.role === 'pm' && props.projectStatus === 'active'
  const name = SESSION_ROLE[session.role] ?? session.role
  const pending = messages.data === undefined && !messages.error
  // A turn can only be interrupted while the node reports one, and only on a node that offers the interrupt at all.
  const interruptible = session.interruptible === true && session.currentTurn !== undefined
  const ticket = props.ticket
  const assignmentId = session.assignmentId
  // The stop the node has not confirmed yet: the Worker may still be running, so nothing may start over it and the
  // resume is not offered before the machine says that it stopped.
  const stopPending = ticket?.stopPending
  // The Router's queue, on the Router's own page only: another Session has no queue of its own.
  const queue = session.role === 'router' ? (router.data?.queue ?? []) : []

  useEffect(() => {
    const element = thread.current
    if (element && followLatest.current) element.scrollTop = element.scrollHeight
  }, [latest])

  const send = (): void => {
    if (action.state.busy || !deliverable || text.trim() === '') return
    followLatest.current = true
    action.run(async () => {
      const result = await write(`${path}/message`, { text: text.trim() })
      setText(current => current === text ? '' : current)
      return result
    }, session.role === 'pm' ? '' : deliveredWording)
  }

  // The interrupt ends the turn that runs now and nothing else: the Session keeps its identity, its Assignment and its
  // Ticket, and the messages that wait for the next turn stay where they are.
  const interrupt = (withMessage: boolean): void => {
    if (action.state.busy || !interruptible) return
    if (withMessage && text.trim() === '') return
    followLatest.current = true
    // The turn the operator acted on is named, so a turn that started in the meantime is never ended in its place.
    const turn = session.currentTurn
    action.run(async () => {
      const result = await write(`${path}/interrupt`, {
        ...(withMessage ? { text: text.trim() } : {}),
        ...(turn === undefined ? {} : { turn }),
      })
      if (withMessage) setText(current => current === text ? '' : current)
      return result
    }, withMessage ? '' : interruptedWording)
  }

  return (
    <div className="session-view">
      <header className="session-header">
        <div className="session-heading">
          <h2>{props.title}</h2>
          <p>{name}{session.model ? ` · ${session.model}` : ''}</p>
        </div>
        <StateMark state={sessionLine(session).state} word={sessionLine(session).word} />
      </header>
      {unavailable !== '' ? <p className="notice failure">{unavailable}</p> : null}
      {stopPending ? (
        <p className="notice">
          停止待节点确认：派工 {stopPending.assignmentId} 已经结束，但节点还没有确认 Worker 会话真的停了。
          {stopPending.nodeId ? ` 确认在节点 ${stopPending.nodeId}${stopPending.backendId ? ` / ${stopPending.backendId}` : ''} 上等待。` : ''}
          在确认之前不能恢复，也不能重新派工。
        </p>
      ) : null}
      {stopped !== undefined ? (
        <p className="notice">
          操作员于 {stampOf(stopped.at)} 请求停止会话。
          {stopped.state === 'confirmed' ? '节点已确认停止。' : '节点尚未确认停止。'}
          {stopped.error ? ` ${stopped.error}` : ''}
        </p>
      ) : null}
      <details className="session-info">
        <summary>会话信息与管理</summary>
        <div className="session-info-body">
          <Slip no={session.sessionId} title={`${name} 会话`}
            fields={[
              ...(props.standalone
                ? [{ label: '独立工单', value: props.standalone.title }]
                : [{ label: '项目', value: props.projectTitle }]),
              ...(props.standalone?.assignment?.report
                ? [{ label: '最新回报', value: props.standalone.assignment.report.summary }] : []),
              ...(session.assignmentId ? [{ label: '执行记录 ID', value: session.assignmentId }] : []),
              { label: '工作区', value: session.workspace },
              { label: 'DSH 会话 ID', value: session.backendSessionId ?? '—' },
              { label: '会话令牌版本', value: String(session.tokenVersion ?? 0) },
              { label: '最后更新', value: stampOf(session.updatedAt) },
              ...(revoked
                ? [{ label: '权限撤销时间', value: `${stampOf(session.revokedAt!)}${session.revokedReason ? ` · ${session.revokedReason}` : ''}` }]
                : []),
            ]}
            log={[]} />

          <div className="detail-actions">
            {session.role === 'worker'
              ? <>
                <button type="button" className="action" disabled={action.state.busy || revoked || assignmentId === undefined}
                  title="只结束这一次派工：工单仍然开着，同一项目的其他 Worker 继续运行。"
                  onClick={() => action.run(() => write(`/v1/console/assignments/${encodeURIComponent(assignmentId!)}/stop`,
                    { reason: '操作员在控制台停止了这个 Worker 的派工' }), stoppedWording)}>停止这次派工</button>
                {ticket ? <>
                  <button type="button" className="action" disabled={action.state.busy || revoked || confirmingTicket}
                    title="结束整个工单：同一项目的其他工单与 Worker 不受影响。"
                    onClick={() => setConfirmingTicket(true)}>取消工单</button>
                  <button type="button" className="action" disabled={action.state.busy || revoked || stopPending !== undefined}
                    title={stopPending !== undefined
                      ? '节点还没有确认那次停止：那个 Worker 可能还在跑，恢复之前必须先让它确认。'
                      : '清除工单上人工停止的标记，让 PM 可以申请新的派工；不会自己启动任何 Worker。'}
                    onClick={() => action.run(() => write(`/v1/console/tickets/${encodeURIComponent(ticket.id)}/resume`,
                      { reason: '操作员在控制台允许了这个 Worker 恢复' }), '工单已允许恢复')}>允许恢复</button>
                </> : null}
              </> : <>
                <button type="button" className="action" disabled={action.state.busy || revoked || stopped?.state === 'confirmed'}
                  title={session.role === 'pm'
                    ? '只停止这个 PM 会话：项目、工单、派工和其他 Worker 一律不动，需要人工恢复。'
                    : '只停止这个 Router 会话：已有工单和 PM 授权一律不动，需要人工恢复。'}
                  onClick={() => action.run(() => write(`${path}/cancel`, { reason: '操作员在控制台停止了这个会话' }),
                    sessionStoppedWording)}>{stopped?.state === 'requested' ? '重试停止会话' : '停止会话'}</button>
                {stopped?.state === 'confirmed' ? <button type="button" className="action" disabled={action.state.busy || revoked}
                  title="只有操作员能恢复这个会话；恢复后旧令牌一律失效。"
                  onClick={() => action.run(() => write(`${path}/resume`, { reason: '操作员在控制台恢复了这个会话' }),
                    '会话已恢复')}>恢复会话</button> : null}
              </>}
            {session.role !== 'worker' && !pmActive
              ? <button type="button" className="action" disabled={action.state.busy || revoked}
                onClick={() => action.run(() => write(`${path}/archive`, {}), '会话已归档')}>归档</button>
              : null}
            {interruptible ? <>
              <button type="button" id="session-interrupt" className="action" disabled={action.state.busy}
                title="只打断当前这一回合：会话、派工和工单都不变，排队的消息也不会被丢掉。"
                onClick={() => interrupt(false)}>打断当前回合</button>
              <button type="button" id="session-interrupt-and-send" className="action"
                disabled={action.state.busy || text.trim() === ''}
                title="先打断当前这一回合，再把下面写的话交给下一轮。"
                onClick={() => interrupt(true)}>中断并插话</button>
            </> : null}
            <label className="quiet">
              权限{' '}
              <select value={permission} onChange={event => setPermission(event.target.value)}>
                <option value="read-only">read-only</option>
                <option value="workspace-write">workspace-write</option>
                <option value="danger-full-access">danger-full-access</option>
              </select>
            </label>
            <button type="button" className="action" disabled={action.state.busy || revoked}
              onClick={() => action.run(() => put(`${path}/permission`, { permission }), '权限已修改')}>应用权限</button>
            {confirming
              ? <>
                <button type="button" id="session-revoke-confirm" className="action danger" disabled={action.state.busy}
                  onClick={() => {
                    setConfirming(false)
                    action.run(() => write(`${path}/revoke`, { reason: '操作员在控制台撤回了这个会话的权限' }),
                      revokedWording)
                  }}>确认撤销权限</button>
                <button type="button" className="action" disabled={action.state.busy}
                  onClick={() => setConfirming(false)}>取消</button>
              </>
              : <button type="button" id="session-revoke" className="action danger" disabled={action.state.busy || revoked}
                onClick={() => setConfirming(true)}>撤销权限</button>}
          </div>
          {confirmingTicket && ticket ? (
            <div className="notice failure">
              <p>取消会结束工单「{ticket.title}」和它当前的派工。其他工单继续运行。</p>
              <button type="button" className="action danger" disabled={action.state.busy || revoked}
                onClick={() => {
                  setConfirmingTicket(false)
                  action.run(() => write(`/v1/console/tickets/${encodeURIComponent(ticket.id)}/cancel`,
                    { reason: '操作员在控制台取消了这个工单' }), ticketStoppedWording)
                }}>确认取消工单</button>
              <button type="button" className="action" onClick={() => setConfirmingTicket(false)}>返回</button>
            </div>
          ) : null}
          {confirming ? (
            <p className="notice failure">
              撤销后，此会话将永久失去工具权限。系统也会尝试停止会话。
            </p>
          ) : null}
        </div>
      </details>
      {notices.data?.stops?.length ? (
        <details className="session-info" open>
          <summary>上级收到的停止通知</summary>
          <div className="session-info-body">
            <ul className="notice-list">
              {notices.data.stops.map(notice => (
                <li key={notice.id}>
                  <b>{notice.target.kind} {notice.target.id}</b> · {notice.scope} ·
                  {' '}{notice.state === 'confirmed' ? '节点已确认' : '节点未确认'}
                  {notice.affected.length ? ` · 影响 ${notice.affected.join('、')}` : ''}
                  {notice.unaffected.length ? ` · 未受影响 ${notice.unaffected.join('、')}` : ''}
                  {notice.error ? ` · ${notice.error}` : ''}
                  <span className="quiet"> · {stampOf(notice.at)}</span>
                </li>
              ))}
            </ul>
          </div>
        </details>
      ) : null}
      <div className="session-thread" ref={thread} role="log" aria-label="对话"
        onScroll={event => {
          const element = event.currentTarget
          followLatest.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32
        }}>
        <div className="session-transcript">
          {messages.error ? <p className="empty">{messages.error}</p> : null}
          {pending ? <p className="empty">正在读取会话…</p> : null}
          {!pending && !messages.error && history.length === 0 ? <p className="empty">还没有对话。</p> : null}
          {history.map(message => message.role === 'assistant' ? (
            <article className="session-answer" aria-label={`${name} 的回复`} key={message.seq}>
              <div className="session-message-meta"><b>{name}</b><time dateTime={message.at}>{timeOf(message.at)}</time></div>
              <Markdown text={message.text} />
            </article>
          ) : (
            <article key={message.seq} className={message.role === 'user' ? 'router-ask' : 'session-event'}
              aria-label={message.role === 'user' ? '你的消息' : '会话消息'}>
              {message.text}
            </article>
          ))}
        </div>
      </div>
      <div className="session-bottom">
        <form className="composer session-composer" onSubmit={event => { event.preventDefault(); send() }}>
          <label htmlFor="session-message" className="sr-only">发给这个会话的消息</label>
          <textarea id="session-message" rows={2} maxLength={4000} value={text} disabled={!deliverable}
            onChange={event => setText(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || !preferences.enterToSend
                || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              event.preventDefault()
              send()
            }}
            placeholder={unavailable === '' ? `给 ${name} 发消息` : unavailable} />
          <button type="submit" className="send-round" aria-label="发送"
            disabled={action.state.busy || !deliverable || text.trim() === ''}><Icon name="arrowUp" /></button>
        </form>
        <ActionLine state={action.state} />
      </div>
    </div>
  )
}

/**
 * The browser's own timezone, as a person reads it.
 *
 * The plan's own time base is a fixed offset (UTC by default) and is shown beside it; the browser's zone is only ever the
 * place the page happens to be read in, so it is labelled as such.
 */
function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '未知时区'
  } catch {
    return '未知时区'
  }
}

/** A fixed offset, as `UTC+08:00`. */
function offsetLabel(minutes: number): string {
  if (minutes === 0) return 'UTC'
  const sign = minutes > 0 ? '+' : '-'
  const absolute = Math.abs(minutes)
  return `UTC${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`
}

/** A moment read in the plan's own time base, as `MM-DD HH:MM`. */
function atOffset(at: string, offsetMinutes: number): string {
  const moment = new Date(at)
  if (Number.isNaN(moment.getTime())) return at
  const shifted = new Date(moment.getTime() + offsetMinutes * 60_000)
  const day = `${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`
  return `${day} ${String(shifted.getUTCHours()).padStart(2, '0')}:${String(shifted.getUTCMinutes()).padStart(2, '0')}`
}

function scheduleRuleLabel(plan: SchedulePlan): string {
  const interval = /^every:(\d+)([mhd])$/.exec(plan.rule)
  if (interval) {
    const units: Record<string, string> = { m: '分钟', h: '小时', d: '天' }
    return `每隔 ${interval[1]} ${units[interval[2]!]}`
  }
  if (plan.rule.startsWith('daily:')) return `每天 ${plan.rule.slice('daily:'.length)}`
  const weekly = /^weekly:([1-7,]+)@(\d{2}:\d{2})$/.exec(plan.rule)
  if (!weekly) return plan.ruleText
  const weekdays = '一二三四五六日'
  const days = weekly[1]!.split(',').map(day => `周${weekdays[Number(day) - 1]}`).join('、')
  return `每${days} ${weekly[2]}`
}

function ScheduleRuleHelp(props: { id: string }): ReactElement {
  return <p className="quiet" id={props.id}>
    <code>every:30m</code> 每 30 分钟，<code>daily:09:00</code> 每天 9 点，
    <code>weekly:1,3@18:00</code> 每周一和周三 18 点。星期一到星期日用 1 到 7 表示。
  </p>
}

/** How a run ended, in the console's own words. */
const RUN_STATE: Record<string, string> = {
  pending: '待开始',
  running: '投递中',
  delivered: '已送达',
  failed: '失败',
  interrupted: '被中断',
}

/**
 * The Schedules page: the plans the control plane's scheduler really holds.
 *
 * A plan is a clock and a sentence. When it comes due, the scheduler hands one message to the PM the Project already has,
 * and nothing else happens: no Ticket, no Worker, no command, no shell. The page therefore shows the rule, the next moment
 * it comes due, and what every run of it did — including the runs that failed, with the reason the control plane gave.
 *
 * The time base is fixed and shown: the plans run on UTC unless the deployment configured another fixed offset, and the
 * browser's own timezone is labelled as the place the page is read in, never as the clock the plan uses.
 */
export function SchedulesPage(props: PageProps): ReactElement {
  const schedules = useLoaded(() => read<{ plans: SchedulePlan[]; overview: ScheduleCounts;
    timeZoneOffsetMinutes: number }>('/v1/console/schedules'), props.revision)
  const projects = useLoaded(() => read<{ projects: ConsoleProject[] }>('/v1/console/projects'), props.revision)
  const [creating, setCreating] = useState(false)
  const [projectId, setProjectId] = useState('')
  const [name, setName] = useState('')
  const [rule, setRule] = useState('daily:09:00')
  const [message, setMessage] = useState('')
  const [selected, setSelected] = useState('')
  const [editing, setEditing] = useState('')
  const [editName, setEditName] = useState('')
  const [editRule, setEditRule] = useState('')
  const [editMessage, setEditMessage] = useState('')
  const [confirming, setConfirming] = useState('')
  const action = useAction(props.refresh)

  const offset = schedules.data?.timeZoneOffsetMinutes ?? 0
  const all = schedules.data?.plans ?? []
  const projectList = projects.data?.projects ?? []
  // The home page's failure cell leads here: the plans whose last run failed come first, and the first of them is opened.
  const failed = all.filter(plan => plan.lastState === 'failed')
  const shown = props.focus === 'failed' && failed.length > 0 ? failed : all
  const current = shown.find(plan => plan.id === selected) ?? shown[0]
  const runs = useLoaded(() => read<{ runs: ScheduleRun[] }>(
    current === undefined ? '/v1/console/schedules/none/runs'
      : `/v1/console/schedules/${encodeURIComponent(current.id)}/runs`), props.revision, current?.id ?? '')

  const create = (): void => {
    if (projectId.trim() === '' || name.trim() === '' || message.trim() === '') {
      action.run(() => Promise.reject(new Error('请选择项目，并填写任务名称和消息内容。')))
      return
    }
    action.run(() => write('/v1/console/schedules', { projectId: projectId.trim(), name: name.trim(),
      rule: rule.trim(), message: message.trim() }), '定时任务已创建')
    setName('')
    setMessage('')
    setCreating(false)
  }

  const save = (plan: SchedulePlan): void => {
    action.run(() => put(`/v1/console/schedules/${encodeURIComponent(plan.id)}`,
      { name: editName.trim(), rule: editRule.trim(), message: editMessage.trim() }), '定时任务已修改')
    setEditing('')
  }

  const startEdit = (plan: SchedulePlan): void => {
    setEditing(plan.id)
    setEditName(plan.name)
    setEditRule(plan.rule)
    setEditMessage(plan.message)
  }

  return (
    <div className="split">
      <section className="panel" aria-label="定时任务列表">
        <div className="padded">
          <button type="button" id="schedule-create-toggle" className="action primary"
            onClick={() => setCreating(value => !value)}>{creating ? '收起' : '新建定时任务'}</button>
          {creating ? (
            <div className="form-block">
              <label htmlFor="schedule-project">项目</label>
              <select id="schedule-project" value={projectId} onChange={event => setProjectId(event.target.value)}>
                <option value="">选一个项目</option>
                {projectList.map(project => <option key={project.id} value={project.id}>{project.title}</option>)}
              </select>
              <label htmlFor="schedule-name">名称</label>
              <input id="schedule-name" value={name} maxLength={120}
                onChange={event => setName(event.target.value)} placeholder="这个任务叫什么" />
              <label htmlFor="schedule-rule">运行时间</label>
              <input id="schedule-rule" value={rule} maxLength={120} aria-describedby="schedule-rule-help"
                onChange={event => setRule(event.target.value)} placeholder="daily:09:00" />
              <ScheduleRuleHelp id="schedule-rule-help" />
              <label htmlFor="schedule-message">发给 PM 的消息</label>
              <textarea id="schedule-message" rows={3} maxLength={2000} value={message}
                onChange={event => setMessage(event.target.value)} placeholder="填写到时发给项目 PM 的消息" />
              <button type="button" id="schedule-create" className="action primary" disabled={action.state.busy}
                onClick={create}>创建</button>
            </div>
          ) : null}
        </div>
        {schedules.error ? <p className="empty">{schedules.error}</p> : null}
        {!schedules.error && all.length === 0
          ? <p className="empty">暂无定时任务。创建后，系统会按设定时间给项目 PM 发消息。</p>
          : null}
        {props.focus === 'failed' && failed.length > 0 ? (
          <p className="notice failure">{failed.length} 个定时任务上次发送失败。
            <button type="button" id="schedule-show-all" className="action" onClick={() => props.navigate('schedules')}>
              显示全部</button>
          </p>
        ) : null}
        {shown.map(plan => (
          <button key={plan.id} className="item" aria-pressed={current?.id === plan.id}
            onClick={() => setSelected(plan.id)}>
            <span className="workspace-item-name">
              <b>{plan.name}</b>
              <span className="quiet">{plan.projectTitle} · {scheduleRuleLabel(plan)}</span>
            </span>
            <StateMark state={planLine(plan).state} word={planLine(plan).word} />
          </button>
        ))}
      </section>

      <section className="panel padded" aria-label="定时任务详情">
        {current === undefined ? <p className="empty">还没有定时任务。</p> : (
          <ScheduleDetail plan={current} offset={offset} runs={runs.data?.runs ?? []} error={runs.error}
            editing={editing === current.id} name={editName} rule={editRule} message={editMessage}
            onEdit={() => startEdit(current)} onCancelEdit={() => setEditing('')}
            onSave={() => save(current)} onName={setEditName} onRule={setEditRule} onMessage={setEditMessage}
            confirming={confirming === current.id} onAskDelete={() => setConfirming(current.id)}
            onCancelDelete={() => setConfirming('')}
            action={action} />
        )}
        <ActionLine state={action.state} />
      </section>
    </div>
  )
}

/** One plan: its facts, its actions and the history of its runs. */
export function ScheduleDetail(props: {
  plan: SchedulePlan
  offset: number
  runs: ScheduleRun[]
  error: string
  editing: boolean
  name: string
  rule: string
  message: string
  onEdit: () => void
  onCancelEdit: () => void
  onSave: () => void
  onName: (value: string) => void
  onRule: (value: string) => void
  onMessage: (value: string) => void
  confirming: boolean
  onAskDelete: () => void
  onCancelDelete: () => void
  action: { state: ActionState; run: (work: () => Promise<unknown>, done?: string | ((result: unknown) => string)) => void }
}): ReactElement {
  const plan = props.plan
  const path = `/v1/console/schedules/${encodeURIComponent(plan.id)}`
  return (
    <>
      <Slip no={plan.id.slice(0, 8)} title={plan.name}
        fields={[
          { label: '项目', value: `${plan.projectTitle}（${PROJECT_STATUS[plan.projectStatus] ?? plan.projectStatus}）` },
          { label: '运行时间', value: `${scheduleRuleLabel(plan)} · ${plan.rule}` },
          { label: '任务时区', value: `${offsetLabel(props.offset)}（固定偏移，不随夏令时变化）` },
          { label: '浏览器时区', value: `${browserTimeZone()}（用于显示本地时间）` },
          { label: '下次运行', value: `${stampOf(plan.nextAt)} · 任务时区 ${atOffset(plan.nextAt, props.offset)}` },
          { label: '状态', value: plan.enabled ? '已启用' : '已暂停' },
          ...(plan.lastAt
            ? [{ label: '上次运行', value: `${stampOf(plan.lastAt)} · ${RUN_STATE[plan.lastState ?? ''] ?? plan.lastState}` }]
            : []),
          ...(plan.lastError ? [{ label: '失败原因', value: plan.lastError }] : []),
          { label: '发给 PM 的消息', value: plan.message },
        ]}
        log={[]} />

      {props.editing ? (
        <div className="form-block">
          <label htmlFor="schedule-edit-name">名称</label>
          <input id="schedule-edit-name" value={props.name} maxLength={120}
            onChange={event => props.onName(event.target.value)} />
          <label htmlFor="schedule-edit-rule">运行时间</label>
          <input id="schedule-edit-rule" value={props.rule} maxLength={120} aria-describedby="schedule-edit-rule-help"
            onChange={event => props.onRule(event.target.value)} />
          <ScheduleRuleHelp id="schedule-edit-rule-help" />
          <label htmlFor="schedule-edit-message">发给 PM 的消息</label>
          <textarea id="schedule-edit-message" rows={3} maxLength={2000} value={props.message}
            onChange={event => props.onMessage(event.target.value)} />
          <button type="button" id="schedule-edit-save" className="action primary" disabled={props.action.state.busy}
            onClick={props.onSave}>保存</button>
          <button type="button" id="schedule-edit-cancel" className="action" disabled={props.action.state.busy}
            onClick={props.onCancelEdit}>取消</button>
        </div>
      ) : null}

      <div className="detail-actions">
        <button type="button" id="schedule-edit" className="action" disabled={props.action.state.busy || props.editing}
          onClick={props.onEdit}>编辑</button>
        {plan.enabled
          ? <button type="button" id="schedule-pause" className="action" disabled={props.action.state.busy}
            onClick={() => props.action.run(() => write(`${path}/pause`, {}), '定时任务已暂停')}>暂停</button>
          : <button type="button" id="schedule-resume" className="action" disabled={props.action.state.busy}
            onClick={() => props.action.run(() => write(`${path}/resume`, {}), '定时任务已恢复')}>恢复</button>}
        <button type="button" id="schedule-run" className="action primary" disabled={props.action.state.busy}
          onClick={() => props.action.run(() => write(`${path}/run`, {}), '消息已发给项目 PM')}>立即运行</button>
        {props.confirming
          ? <>
            <button type="button" id="schedule-delete-confirm" className="action danger" disabled={props.action.state.busy}
              onClick={() => {
                props.onCancelDelete()
                props.action.run(() => remove(`${path}`), '定时任务已删除')
              }}>确认删除</button>
            <button type="button" id="schedule-delete-cancel" className="action" disabled={props.action.state.busy}
              onClick={props.onCancelDelete}>取消</button>
          </>
          : <button type="button" id="schedule-delete" className="action danger" disabled={props.action.state.busy}
            onClick={props.onAskDelete}>删除</button>}
      </div>
      {props.confirming ? (
        <p className="notice failure">
          删除后，系统会保留运行记录和已发送的消息。
        </p>
      ) : null}
      <p className="status-note">
        到了设定时间，系统会把消息发给已启动的项目 PM，供它参考。后续是否派工由 PM 决定。
      </p>

      <h3>运行历史</h3>
      {props.error ? <p className="empty">{props.error}</p> : null}
      {!props.error && props.runs.length === 0
        ? <p className="empty">这个任务还没有运行过。</p>
        : <ul className="ledger-list">
          {props.runs.map(run => (
            <LedgerRow key={run.runId} title={`${run.reason === 'manual' ? '手动运行' : '按计划运行'} · ${RUN_STATE[run.state] ?? run.state}`}
              line={runLine(run.state)}
              facts={[
                stampOf(run.finishedAt ?? run.plannedAt),
                run.acknowledged ? '节点已确认' : '未确认',
                run.skipped > 0 ? `跳过 ${run.skipped} 次` : null,
                run.error || null,
              ]} />
          ))}
        </ul>}
    </>
  )
}

/**
 * The Nodes page: the node the control plane really talks to, and the reconciliation of the Sessions it holds.
 *
 * The console can request reconciliation immediately. A deployment may also enable periodic reconciliation.
 */
export function NodesPage(props: PageProps): ReactElement {
  const overview = useLoaded(() => read<Overview>('/v1/overview'), props.revision)
  const run = useLoaded(() => read<{ run: ReconcileRun | null }>('/v1/console/reconcile/latest'), props.revision)
  const action = useAction(props.refresh)
  const nodes = overview.data?.nodes ?? []
  const last = run.data?.run ?? null
  // The node whose Android confirmation key is being registered: empty while no form is open.
  const [keyNodeId, setKeyNodeId] = useState('')
  const legacyAndroid = (node: NodeView) => node.backend === 'android' && !/^phone-[\da-f-]{36}$/.test(node.nodeId)
  const keyNodes: MemoryKeyNode[] = nodes.filter(legacyAndroid).map(node => ({
    value: node.nodeId,
    label: node.backend === '' ? node.nodeId : `${node.nodeId}（${node.backend}）`,
  }))

  return (
    <section className="panel padded">
      <h2>执行节点</h2>
      {overview.error ? <p className="empty">{overview.error}</p> : null}
      {!overview.error && nodes.length === 0 ? <p className="empty">暂无节点记录。</p> : null}
      {nodes.map(node => <NodeCard key={node.nodeId} node={node}
        {...(legacyAndroid(node) ? { onRegisterKey: () => setKeyNodeId(node.nodeId) } : {})} />)}

      <AndroidShortCodePanel />
      <AndroidPairingControl />
      {keyNodeId === ''
        ? null
        : <div className="memory-block">
          <div className="memory-block-head">
            <h3>登记 Android 安装确认公钥</h3>
            <span className="memory-tag">操作员的动作</span>
          </div>
          <p className="quiet">
            手机上的确认要由设备自己的私钥签名，控制面得先认得这把公钥。手机复制一段公开 JSON，
            操作员在这里登记它，或者把已经登记的那一把撤销掉。
          </p>
          <MemoryKeyForm key={keyNodeId} nodes={keyNodes} defaultNodeId={keyNodeId}
            onClose={() => setKeyNodeId('')} />
        </div>}

      <h3>清理残留会话</h3>
      <p className="quiet">
        检查这个控制面创建的会话。任务或项目已经结束，且节点确认对应的 Worker 或 PM 会话仍在运行时，系统会停止并归档该会话。
        节点找不到会话、会话还在启动或状态不明时，只记录结果。
      </p>
      <div className="detail-actions">
        <button type="button" className="action primary" disabled={action.state.busy}
          onClick={() => action.run(async () => {
            const { result } = await write<{ result: ReconcileRun }>('/v1/console/reconcile/run', {})
            if (result.nodeOnline) return
            props.refresh()
            throw new Error('节点离线，未进行检查')
          }, '检查已完成')}>
          {action.state.busy ? '正在检查…' : '检查并清理'}
        </button>
      </div>
      <ActionLine state={action.state} />
      {run.error ? <p className="notice failure">{run.error}</p> : null}
      {last === null
        ? (run.data ? <p className="empty">暂无检查记录。</p> : null)
        : <>
          <Slip no={stampOf(last.at)} title="上次检查"
            fields={[
              { label: '检查结果', value: last.nodeOnline ? '已完成' : '节点离线，未进行检查' },
              { label: '已检查会话', value: String(last.checked) },
              { label: '发现残留会话', value: String(last.counts.orphans) },
              { label: '已停止并归档', value: String(last.counts.cleaned) },
              { label: '清理失败', value: String(last.counts.failed) },
              { label: '仅记录异常', value: String(last.counts.reported) },
            ]}
            log={[]} />
          {last.nodeOnline && last.findings.length === 0 ? <p className="empty">未发现需要处理的会话。</p> : null}
          <ul className="ledger-list">{last.findings.map(finding => <FindingRow key={finding.id} finding={finding} />)}</ul>
        </>}
    </section>
  )
}

/** One finding of a reconciliation run. */
export function FindingRow(props: { finding: ReconcileFinding }): ReactElement {
  const finding = props.finding
  const reason = finding.outcome === 'failed' || finding.kind === 'unknown-status' ? finding.reason : undefined
  return (
    <LedgerRow title={FINDING_KIND[finding.kind] ?? finding.kind} line={findingLine(finding.outcome)}
      facts={[finding.sessionId, reason ?? null]} />
  )
}

/** One node and its real state. */
export function NodeCard(props: { node: NodeView; onRegisterKey?: () => void }): ReactElement {
  const node = props.node
  return (
    <div className="ledger">
      <ul className="ledger-list">
        <LedgerRow title={node.nodeId} line={nodeLine(node.online)}
          facts={[
            `后端 ${node.backend}`,
            `版本 ${node.version}`,
            `最后心跳 ${stampOf(node.at)}`,
            `能力 ${node.capabilities?.length ? node.capabilities.join('、') : '—'}`,
          ]}
          actions={props.onRegisterKey === undefined ? null : (
            <details className="fold">
              <summary>高级：旧版 Android 节点</summary>
              <button type="button" className="action" onClick={props.onRegisterKey}
                aria-label={`登记 ${node.nodeId} 的 Android 安装确认公钥`}>登记 Android 公钥</button>
            </details>
          )} />
      </ul>
    </div>
  )
}
