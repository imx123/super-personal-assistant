/**
 * The console's memory page: what the control plane can see now, and what it cannot.
 *
 * The page has three sibling domains — the live state, the event history and the long-term memory — and it names each of
 * them as it really is. The header says when the facts were read and whether the event stream is still carrying what
 * follows. The live state is a snapshot the control plane read at a known moment, and the node states in it are the
 * control plane's own words: a machine it has never heard of is unknown, not offline. The event history is what the
 * control plane's own files hold today: the Projects and Tickets of the business store, the durable event history of key
 * facts filed by Ticket and Project, and the console's own short-lived log, which is named as short-lived and never as a
 * history that can be read back in full. The long-term memory is the control plane's own queue of proposals and the
 * memories a decision made of them.
 *
 * The live state and the event history are read-only. The long-term memory is where a person may act: a proposal may be
 * offered, and a proposal may be approved or sent back. Neither writes a memory directly — a memory is written when a
 * decision about a candidate says so, and the panel names that order instead of hiding it.
 *
 * Nothing here fills a gap with an example: a number the control plane did not report is not shown at all, and a read
 * that has not answered yet is shown as waiting rather than as empty.
 *
 * Every record here is a waybill. The row says what the record is, the state word and the line beside it say what state
 * it is in, and the paper slip under the row holds the fields it was created with and the scans it has had since. A
 * state is never told by colour alone: the line form only repeats the word, so a reader who cannot tell the lines apart
 * still reads the word. The flag red is the only colour that appears, and it appears on the one state that asks the
 * person for something.
 */
import { Fragment, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { decideMemoryCandidate, deleteMemory, disputeMemory, editMemory, messageOf, pinMemory, read, readEventHistory,
  readLiveState, readLongTermMemories, readMemoryCandidates, readMemoryMaintenance, readMemoryReviews, runMemoryMaintenance,
  searchMemories, submitMemoryCandidate,
  type ConsoleProject, type ConsoleTicket, type EventHistoryCoverage, type EventHistoryEntry, type LiveStateList,
  type LiveStateNode, type LiveStateSnapshot, type MemoryCandidateView, type MemoryMaintenanceRunView,
  type MemoryRecordView, type MemoryReviewRunView, type MemorySearchHitView, type MemorySearchPage, type Overview,
  type StreamStatus } from './api.ts'
import { MemoryKeyForm, type MemoryKeyNode } from './memory-key.tsx'
import { Segmented, Slip, StateMark, type WorkState } from './primitives.tsx'
import { LedgerRow, stampOf, useAction, useLoaded, type PageProps } from './pages.tsx'

/** How many of the newest console events the history panel shows. */
const EVENT_TAIL = 12

/** One row of the console's own event log, as the page reads it. */
interface ConsoleEventLine {
  seq: number
  at: string
  type: string
  kind?: string
  sessionId: string
  nodeId: string
  projectId?: string
}

/** What the control plane's event log answers: the rows after a sequence, and whether a hole is in front of them. */
interface ConsoleEventPage {
  events: ConsoleEventLine[]
  gap?: boolean
}

/**
 * What the history panel knows about a list it asked for.
 *
 * `pending` is a read that has not answered yet, `unavailable` is a read that could not even be started, `error` is a
 * read that failed and `ready` is an answer. An answer with no rows is `ready` and empty: the panel never shows a list that
 * has not arrived as an empty list.
 */
type ListState = 'pending' | 'unavailable' | 'error' | 'ready'

/** One list of the history, with what the read about it came back with. */
interface ListFacts<T> {
  /** What the read did. */
  state: ListState
  /** The rows it answered with, when it answered. */
  rows?: T[]
  /** Why the read failed, when it failed. */
  error?: string
}

/** What the durable history's own read knows: it waits, it answers, or it failed. */
type DurableState = 'pending' | 'error' | 'ready'

/** The three domains of the memory system, in the order a person reads them. */
const DOMAINS = [
  { key: 'live', label: '实时状态' },
  { key: 'history', label: '事件历史' },
  { key: 'longterm', label: '长期记忆' },
] as const

type DomainKey = (typeof DOMAINS)[number]['key']

/**
 * A state as the ledger shows it: the line form, and the word that says it.
 *
 * The line never carries the state alone, and it never carries more than the word: it says what the record is now, not
 * what it did once.
 *
 * - `live` — a solid line: it is running now, or it is in force and the control plane confirmed it.
 * - `unconfirmed` — a dashed line: the console cannot confirm it.
 * - `waiting` — a half line: it waits for something or for someone else.
 * - `stopped` — a struck line: it ended, and only the record of it is left.
 * - `flag` — the flag red: it asks the person for something.
 */
interface Line {
  state: WorkState
  word: string
}

/** How the console's own event kinds read. */
const EVENT_KIND: Record<string, string> = {
  message: '会话消息',
  'turn-start': '回合开始',
  'turn-end': '回合结束',
  error: '错误',
  usage: '用量',
  'guard.denial': '权限拒绝',
}

/** How the durable event history's kinds read. */
const HISTORY_KIND: Record<string, string> = {
  trigger: '触发',
  dispatch: '派工',
  handoff: '交接',
  report: '报告',
  review: '评审',
  manual_stop: '人工停止',
  denial: '权限拒绝',
  schedule: '定时计划',
  error: '失败',
}

/** How a Project's status reads. */
const PROJECT_STATUS: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  ended: '已结束',
  archived: '已归档',
}

/** How a Project's status reads in the live state. */
const PROJECT_LIVE_STATUS: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  ended: '已结束',
  archived: '已归档',
}

/** How a Ticket's status reads in the live state. */
const TICKET_LIVE_STATUS: Record<string, string> = {
  open: '待开始',
  running: '进行中',
  waiting: '等待审阅',
  blocked: '已阻塞',
  failed: '失败',
  completed: '已完成',
  stopped: '已停止',
  archived: '已归档',
}

/** How a Session's role reads in the console. */
const SESSION_LIVE_ROLE: Record<string, string> = {
  router: 'Router',
  pm: 'PM',
  worker: 'Worker',
  scout: 'Scout',
  manager: '记忆管理员',
}

/**
 * How a Session's own status reads — the console's own table, the one the Sessions page uses.
 *
 * A Session of the live state carries the same status a Session of the Sessions page carries, so both pages say the same
 * word for the same state.
 */
const SESSION_STATUS: Record<string, string> = {
  starting: '启动中',
  idle: '空闲',
  running: '执行中',
  stopping: '停止中',
  stopped: '已停止',
  archived: '已归档',
  failed: '失败',
}

/** The time of a fact, as a person reads it on a slip. */
function timeOf(at: string): string {
  const moment = new Date(at)
  if (Number.isNaN(moment.getTime())) return at
  return moment.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * The line form of the event stream.
 *
 * A stream that is reconnecting may already have missed something, and a stream whose state the console does not know is
 * not a stream it can vouch for: both read as unconfirmed, never as connected.
 */
function streamLine(stream: StreamStatus | undefined): Line {
  if (stream === 'connected') return { state: 'live', word: '事件流已连接' }
  if (stream === 'reconnecting') return { state: 'unconfirmed', word: '事件流重连中，数字可能不是最新' }
  return { state: 'unconfirmed', word: '事件流状态未知' }
}

/**
 * The line form of a node's connection.
 *
 * A node that is not answering asks for the person, and a node nobody ever heard of is unknown — the console does not
 * know it is offline, so it does not say so.
 */
function nodeLine(connection: LiveStateNode['connection']): Line {
  if (connection === 'online') return { state: 'live', word: '在线' }
  if (connection === 'offline') return { state: 'flag', word: '离线' }
  return { state: 'unconfirmed', word: '状态未知' }
}

/** The line form of a backend's availability: an unknown backend is never reported as available. */
function backendLine(availability: LiveStateNode['backends'][number]['availability']): Line {
  if (availability === 'available') return { state: 'live', word: '可用' }
  if (availability === 'unavailable') return { state: 'stopped', word: '不可用' }
  return { state: 'unconfirmed', word: '未知' }
}

/**
 * The line form of a Project: a Project that runs is live, a paused one waits, an ended one only keeps its record.
 */
function projectLine(status: string): Line {
  const word = PROJECT_STATUS[status] ?? status
  if (status === 'active') return { state: 'live', word }
  if (status === 'paused') return { state: 'waiting', word }
  if (status === 'ended' || status === 'archived') return { state: 'stopped', word }
  return { state: 'unconfirmed', word }
}

/**
 * The line form of a Ticket.
 *
 * A blocked or failed Ticket cannot go on by itself, so it asks for the person; a Ticket that waits for a PM waits; and
 * a Ticket the console has no word for is unconfirmed rather than guessed at.
 */
function ticketLine(status: string, stopped?: boolean): Line {
  if (stopped === true) return { state: 'stopped', word: '已人工停止' }
  const word = TICKET_LIVE_STATUS[status] ?? status
  if (status === 'running') return { state: 'live', word }
  if (status === 'blocked' || status === 'failed') return { state: 'flag', word }
  if (status === 'open' || status === 'waiting') return { state: 'waiting', word }
  if (status === 'completed' || status === 'stopped' || status === 'archived') return { state: 'stopped', word }
  return { state: 'unconfirmed', word }
}

/**
 * The line form of a Session.
 *
 * A Session that runs is live, one that is starting, stopping or idle waits, one that failed asks for the person, and one
 * the console has no word for is unconfirmed.
 */
function sessionLine(status: string, stopped?: boolean): Line {
  if (stopped === true) return { state: 'stopped', word: '已人工停止' }
  const word = SESSION_STATUS[status] ?? status
  if (status === 'running') return { state: 'live', word }
  if (status === 'starting' || status === 'stopping' || status === 'idle') return { state: 'waiting', word }
  if (status === 'failed') return { state: 'flag', word }
  if (status === 'stopped' || status === 'archived') return { state: 'stopped', word }
  return { state: 'unconfirmed', word }
}

/** The line form of a scheduled plan: an enabled plan is in force, a paused one only keeps its record. */
function scheduleLine(enabled: boolean): Line {
  return enabled ? { state: 'live', word: '已启用' } : { state: 'stopped', word: '已暂停' }
}

/**
 * The line form of one fact of the durable event history.
 *
 * A filed fact is confirmed and kept, so it reads as archived. The kinds that record a refusal, a stop or a failure ask
 * for the person.
 */
function historyLine(kind: string): Line {
  if (kind === 'error') return { state: 'flag', word: '失败' }
  if (kind === 'manual_stop') return { state: 'flag', word: '人工停止' }
  if (kind === 'denial') return { state: 'flag', word: '权限拒绝' }
  return { state: 'live', word: '已归档' }
}

/**
 * The line form of one row of the console's own log.
 *
 * A log row is a record that was written and will be trimmed: it is not running, and it is not in force either. An error
 * and a refusal ask for the person.
 */
function logLine(kind: string | undefined): Line {
  if (kind === 'error') return { state: 'flag', word: '失败' }
  if (kind === 'guard.denial') return { state: 'flag', word: '权限拒绝' }
  return { state: 'stopped', word: '已记录' }
}

/**
 * The line form of a candidate of the queue.
 *
 * A candidate that waits for a decision waits, one that is being reviewed now is live, and one that waits for a person —
 * or that is held because two facts conflict — asks for the person.
 */
function candidateLine(status: string): Line {
  const word = candidateStatusWording(status)
  if (status === 'reviewing' || status === 'active') return { state: 'live', word }
  if (status === 'pending_human_confirm' || status === 'conflict_pending') return { state: 'flag', word }
  if (status === 'queued' || status === 'expired_candidate' || status === 'needs_reverify') return { state: 'waiting', word }
  if (status === 'duplicate' || status === 'superseded' || status === 'rejected') return { state: 'stopped', word }
  return { state: 'unconfirmed', word }
}

/**
 * The line form of a memory of the library.
 *
 * A memory that is in force is live, a version a newer one replaced only keeps its history, one that waits for a
 * verification waits, and a memory held because two facts conflict asks for the person.
 */
function memoryLine(status: string): Line {
  const word = memoryStatusWording(status)
  if (status === 'active') return { state: 'live', word }
  if (status === 'conflict_pending') return { state: 'flag', word }
  if (status === 'needs_reverify') return { state: 'waiting', word }
  if (status === 'superseded') return { state: 'stopped', word }
  return { state: 'unconfirmed', word }
}

/**
 * The line form of one review of the memory manager.
 *
 * A job that was prepared but never went out waits, one that is being reviewed now is live, one that is done only keeps
 * its record, one that failed asks for the person, and one that was interrupted cannot be confirmed at all.
 */
function reviewLine(state: string): Line {
  const word = reviewStateWording(state)
  if (state === 'dispatched') return { state: 'live', word }
  if (state === 'prepared') return { state: 'waiting', word }
  if (state === 'completed') return { state: 'stopped', word }
  if (state === 'failed') return { state: 'flag', word }
  return { state: 'unconfirmed', word }
}

/**
 * The line form of one run of the daily inspection.
 *
 * A run that did not happen says so, and a run whose result nobody knows is unconfirmed — it is never worded as a
 * success.
 */
function maintenanceLine(state: string): Line {
  const word = maintenanceStateWording(state)
  if (state === 'succeeded') return { state: 'live', word }
  if (state === 'failed') return { state: 'flag', word }
  if (state === 'attempted' || state === 'interrupted') return { state: 'unconfirmed', word }
  return { state: 'stopped', word }
}

/**
 * The line form of one hit of the memory search.
 *
 * A hit of the running library is live. A memory that came from outside is not confirmed by the console, a memory that
 * waits for a fresh verification waits, and one that is held by an unresolved conflict asks for the person.
 */
function hitLine(hit: MemorySearchHitView): Line {
  if (hit.tainted) return { state: 'unconfirmed', word: '未证实（外部来源）' }
  if (hit.conflictWarning) return { state: 'flag', word: '存在未决冲突' }
  if (hit.staleWarning) return { state: 'waiting', word: '待核验时效' }
  return { state: 'live', word: '生效中' }
}

/** Whether the event stream that carries the control plane's new facts is connected right now. */
function streamWording(stream: StreamStatus | undefined): string {
  if (stream === 'connected') return '事件流已连接'
  if (stream === 'reconnecting') return '事件流重连中，数字可能不是最新'
  return '事件流状态未知'
}

/** How the console's own event log says how much of it is left. */
function retentionText(retention: Overview['retention'], retained: number): string {
  const age = retention.eventDays > 0 ? ` / ` + retention.eventDays + ` 天` : '（不限天数）'
  return `控制台日志最多保留 ` + retention.eventRows + ` 行` + age + `，控制面现在保留 ` + retained + ` 行。`
}

/** How the console's own audit trail says how long it keeps. */
function auditText(retention: Overview['retention'] | undefined): string {
  if (retention === undefined) return '操作审计（控制面首页的「近期动向」）的保留规则未知。'
  const keep = retention.auditDays > 0 ? `保留 ` + retention.auditDays + ` 天` : '永久保留，不按天数裁剪'
  return `操作审计（控制面首页的「近期动向」）` + keep + `。`
}

/**
 * The page's header: when the facts were read, and whether the stream is still carrying what follows.
 *
 * The status may shrink and wrap on a narrow screen; the refresh action never does, so the button keeps its words on one
 * line instead of breaking into two.
 */
export function MemoryHead(props: {
  overview?: Overview
  stream?: StreamStatus
  refresh: () => void
}): ReactElement {
  const at = props.overview === undefined ? '—' : stampOf(props.overview.at)
  const line = streamLine(props.stream)
  return (
    <div className="memory-head">
      <span className="quiet memory-status">{`读取时间 ` + at + ` · `}
        <StateMark state={line.state} word={line.word} />
      </span>
      <button type="button" className="action" onClick={props.refresh}>刷新</button>
    </div>
  )
}

/**
 * The memory page.
 *
 * The live state is read by the live domain itself, when a person opens it; the two lists the history domain shows are
 * read by that domain, too, when a person opens it. Nothing is read twice and nothing is read before it is needed.
 */
export function MemoryPage(props: PageProps): ReactElement {
  const [domain, setDomain] = useState<DomainKey>('live')
  return (
    <div className="memory-page">
      <MemoryHead overview={props.overview} stream={props.stream} refresh={props.refresh} />
      <div className="toolbar">
        <Segmented label="记忆的三个域" value={domain}
          options={DOMAINS.map(item => ({ value: item.key, label: item.label }))}
          onChange={next => setDomain(next as DomainKey)} />
      </div>
      {domain === 'live'
        ? <LiveStateLoader revision={props.revision} stream={props.stream} navigate={props.navigate} />
        : domain === 'history'
          ? <HistoryLoader revision={props.revision} overview={props.overview}
            onOpenProject={(id) => props.navigate('projects', id)} />
          : <LongTermMemoryPanel revision={props.revision} refresh={props.refresh} overview={props.overview}
            onOpenProjects={() => props.navigate('projects')} />}
    </div>
  )
}

/**
 * The live state's own read.
 *
 * It starts when a person opens the live state and is read again whenever the control plane recorded something or the
 * person asked for a refresh. The read is the control plane's own: it returns a snapshot with the moment it was taken,
 * and it writes nothing.
 */
function LiveStateLoader(props: {
  revision: number
  stream?: StreamStatus
  navigate: (page: string, where?: string) => void
}): ReactElement {
  const live = useLoaded(() => readLiveState(), props.revision)
  return <LiveStatePanel snapshot={live.data} error={live.error} stream={props.stream} navigate={props.navigate} />
}

/**
 * The live state: the control plane's own snapshot, read at a known moment.
 *
 * A node that never registered is not an offline node: the panel says the state is unknown rather than showing a red line
 * for a machine it has never heard of. A read that failed never leaves an old value looking live: the failure is said
 * out loud, and whatever is on the screen below it is marked as the last read rather than as now.
 */
export function LiveStatePanel(props: {
  /** The snapshot, when a read answered. */
  snapshot?: LiveStateSnapshot
  /** Why the read failed, when it failed. */
  error?: string
  /** Whether the event stream is still carrying what follows. */
  stream?: StreamStatus
  navigate: (page: string, where?: string) => void
}): ReactElement {
  const snapshot = props.snapshot
  const failed = props.error !== undefined && props.error !== ''
  return (
    <section id="memory-domain-live" className="memory-domain" aria-labelledby="memory-live-heading">
      <h2 id="memory-live-heading">实时状态</h2>
      <p className="quiet">
        实时状态是此刻的控制面快照，不是记录。它不写入任何长期存储，也不触发模型。
      </p>
      {failed
        ? <p className="notice warning">
          {`读取实时状态失败：` + props.error + `。下面的数据是上一次读到的，不是现在的状态；用上方的「刷新」重试。`}
        </p>
        : null}
      {!failed && props.stream === 'reconnecting'
        ? <p className="notice warning">事件流未连接，下面的数据可能不是最新的。</p>
        : null}
      {snapshot === undefined
        ? failed
          ? <p className="empty">还没有读到过实时状态。</p>
          : <p className="empty">正在读取实时状态……</p>
        : <>
          <dl className="detail-list">
            <div><dt>取样时间</dt><dd>{stampOf(snapshot.at)}</dd></div>
            <div><dt>读取范围</dt><dd>{snapshot.audience === 'operator' ? '控制台可见的全部' : snapshot.audience}</dd></div>
          </dl>

          <h3>执行节点</h3>
          {snapshot.nodes.rows.length === 0
            ? <p className="empty">控制面还没有登记任何节点，节点状态未知。</p>
            : <div className="ledger" aria-label="执行节点">
              <ul className="ledger-list">
                {snapshot.nodes.rows.map(node => (
                  <Fragment key={node.nodeId}>
                    <LedgerRow
                      title={node.displayName === undefined ? node.nodeId : node.displayName + ' · ' + node.nodeId}
                      line={nodeLine(node.connection)}
                      facts={[
                        node.backends.length === 0
                          ? '后端 —'
                          : '后端 ' + node.backends.map(backend =>
                            backend.backendId + '（' + availabilityWording(backend.availability) + '）').join('、'),
                        node.lastSeenAt === undefined ? '最后心跳 —' : '最后心跳 ' + stampOf(node.lastSeenAt),
                        node.isPrimary ? '主节点' : null,
                      ]} />
                    <LedgerSlip slip={
                      <Slip no={node.nodeId} title={node.displayName === undefined ? '节点 ' + node.nodeId : node.displayName}
                        fields={[
                          { label: '节点 ID', value: node.nodeId },
                          { label: '连接状态', value: connectionWording(node.connection) },
                          { label: '后端', value: node.backends.length === 0
                            ? '—'
                            : node.backends.map(backend =>
                              backend.backendId + '（' + availabilityWording(backend.availability) + '）').join('、') },
                          { label: '最后心跳', value: node.lastSeenAt === undefined ? '—' : stampOf(node.lastSeenAt) },
                          { label: '主节点', value: node.isPrimary ? '是' : '否' },
                        ]}
                        log={node.lastSeenAt === undefined ? [] : [{ at: timeOf(node.lastSeenAt), text: '最后一次心跳' }]}
                        note="节点的能力由节点自己上报；控制面只按它报上来的读。" />
                    } />
                  </Fragment>
                ))}
              </ul>
            </div>}

          <h3>正在发生的事</h3>
          <dl className="detail-list">
            <div><dt>项目</dt><dd>{snapshot.projects.total}</dd></div>
            <div><dt>工单</dt><dd>{snapshot.tickets.total}</dd></div>
            <div><dt>派工</dt><dd>{snapshot.assignments.total}</dd></div>
            <div><dt>会话</dt><dd>{snapshot.sessions.total}</dd></div>
            <div><dt>定时计划</dt><dd>{snapshot.schedules.total}</dd></div>
          </dl>

          <h3>项目</h3>
          <LiveList
            list={snapshot.projects}
            empty="没有项目。"
            title={project => project.title}
            line={project => projectLine(project.status)}
            facts={project => [
              project.projectId,
              project.pmSessionId === '' ? null : 'PM 会话 ' + project.pmSessionId,
              '更新于 ' + stampOf(project.updatedAt),
            ]}
            link={project => ({ label: '打开', onClick: () => props.navigate('projects', project.projectId) })}
            slip={project => (
              <Slip no={project.projectId} title={project.title}
                fields={[
                  { label: '项目 ID', value: project.projectId },
                  { label: '状态', value: PROJECT_LIVE_STATUS[project.status] ?? project.status },
                  { label: 'PM 会话', value: project.pmSessionId === '' ? '尚未启动' : project.pmSessionId },
                  { label: '更新时间', value: stampOf(project.updatedAt) },
                ]}
                log={[{ at: timeOf(project.updatedAt), text: '项目最后一次更新' }]}
                note="实时状态是此刻的快照，不是记录：这张面单随时会变。" />
            )} />

          <h3>工单</h3>
          <LiveList
            list={snapshot.tickets}
            empty="没有工单。"
            title={ticket => ticket.title}
            line={ticket => ticketLine(ticket.status, ticket.stopped)}
            facts={ticket => [
              ticket.ticketId,
              ticket.projectId === undefined ? null : '项目 ' + ticket.projectId,
              ticket.assignmentId === undefined ? null : '执行 ' + ticket.assignmentId,
            ]}
            link={ticket => {
              const projectId = ticket.projectId
              if (projectId === undefined) return undefined
              return { label: '打开', onClick: () => props.navigate('projects', projectId) }
            }}
            slip={ticket => (
              <Slip no={ticket.ticketId} title={ticket.title}
                fields={[
                  { label: '工单 ID', value: ticket.ticketId },
                  { label: '状态', value: TICKET_LIVE_STATUS[ticket.status] ?? ticket.status },
                  { label: '项目', value: ticket.projectId ?? '—' },
                  { label: '执行', value: ticket.assignmentId ?? '—' },
                  { label: '更新时间', value: stampOf(ticket.updatedAt) },
                ]}
                log={[{ at: timeOf(ticket.updatedAt), text: '工单最后一次更新' }]}
                note="实时状态是此刻的快照，不是记录：这张面单随时会变。" />
            )} />

          <h3>会话</h3>
          <LiveList
            list={snapshot.sessions}
            empty="没有会话。"
            title={session => (SESSION_LIVE_ROLE[session.role] ?? session.role) + ' ' + session.sessionId}
            line={session => sessionLine(session.status, session.stopped)}
            facts={session => [
              session.projectId === '' ? null : '项目 ' + session.projectId,
              session.ticketId === undefined ? null : '工单 ' + session.ticketId,
              session.nodeId === '' ? null : '节点 ' + session.nodeId,
              '更新于 ' + stampOf(session.updatedAt),
            ]}
            link={session => ({ label: '打开', onClick: () => props.navigate('sessions', session.sessionId) })}
            slip={session => (
              <Slip no={session.sessionId} title={(SESSION_LIVE_ROLE[session.role] ?? session.role) + ' ' + session.sessionId}
                fields={[
                  { label: '会话 ID', value: session.sessionId },
                  { label: '角色', value: SESSION_LIVE_ROLE[session.role] ?? session.role },
                  { label: '状态', value: SESSION_STATUS[session.status] ?? session.status },
                  { label: '节点', value: session.nodeId },
                  { label: '更新时间', value: stampOf(session.updatedAt) },
                ]}
                log={[{ at: timeOf(session.updatedAt), text: '会话最后一次更新' }]}
                note="实时状态是此刻的快照，不是记录：这张面单随时会变。" />
            )} />

          <h3>定时计划</h3>
          <LiveList
            list={snapshot.schedules}
            empty="没有定时计划。"
            title={plan => plan.name}
            line={plan => scheduleLine(plan.enabled)}
            facts={plan => [
              plan.rule,
              '下次 ' + stampOf(plan.nextAt),
              plan.lastState === undefined ? null : '上次 ' + plan.lastState,
            ]}
            slip={plan => (
              <Slip no={plan.planId} title={plan.name}
                fields={[
                  { label: '计划 ID', value: plan.planId },
                  { label: '规则', value: plan.rule },
                  { label: '状态', value: plan.enabled ? '已启用' : '已暂停' },
                  { label: '下次', value: stampOf(plan.nextAt) },
                ]}
                log={[{ at: timeOf(plan.nextAt), text: '下一次发送' }]}
                note="实时状态是此刻的快照，不是记录：这张面单随时会变。" />
            )} />

          <div className="detail-actions">
            <button type="button" className="action" onClick={() => props.navigate('projects')}>去项目</button>
            <button type="button" className="action" onClick={() => props.navigate('sessions')}>去 PM / Worker 会话</button>
            <button type="button" className="action" onClick={() => props.navigate('nodes')}>去节点部署</button>
          </div>
        </>}
    </section>
  )
}

/** How a node's connection reads in the console. */
function connectionWording(connection: LiveStateNode['connection']): string {
  if (connection === 'online') return '在线'
  if (connection === 'offline') return '离线'
  return '状态未知'
}

/** How a backend's availability reads in the console. */
function availabilityWording(availability: LiveStateNode['backends'][number]['availability']): string {
  if (availability === 'available') return '可用'
  if (availability === 'unavailable') return '不可用'
  return '未知'
}

/**
 * The paper slip of one record, under its own row.
 *
 * The slip is the record itself: the fields it was created with, and the scans it has had since. It stays closed until a
 * person asks for it, so a list of records stays a list.
 */
function LedgerSlip(props: { slip: ReactNode; label?: string }): ReactElement {
  return (
    <li className="ledger-slip">
      <details className="fold">
        <summary>{props.label ?? '展开面单'}</summary>
        {props.slip}
      </details>
    </li>
  )
}

/**
 * One bounded list of the live state.
 *
 * A list that was cut says so: the panel never lets a reader believe it saw every row when the control plane held more.
 * A row that leads somewhere carries the way there, so the list is a way into the work and not only a picture of it.
 */
function LiveList<T>(props: {
  list: LiveStateList<T>
  empty: string
  /** What the record is, as the row's title. */
  title: (row: T) => string
  /** The state of the record, as the line and the word beside it. */
  line: (row: T) => Line
  /** The facts beside it. */
  facts: (row: T) => readonly (string | null | undefined)[]
  /** The way into the row, when the row leads somewhere. */
  link?: (row: T) => { label: string; onClick: () => void } | undefined
  /** The paper slip of the row, when the record has one of its own. */
  slip?: (row: T) => ReactNode
}): ReactElement {
  if (props.list.rows.length === 0) return <p className="empty">{props.empty}</p>
  return (
    <>
      <div className="ledger">
        <ul className="ledger-list">
          {props.list.rows.map((row, index) => {
            const link = props.link?.(row)
            return (
              <Fragment key={index}>
                <LedgerRow title={props.title(row)} line={props.line(row)} facts={props.facts(row)}
                  actions={link === undefined ? undefined : (
                    <button type="button" className="action" onClick={link.onClick}>{link.label}</button>
                  )} />
                {props.slip === undefined ? null : <LedgerSlip slip={props.slip(row)} />}
              </Fragment>
            )
          })}
        </ul>
      </div>
      {props.list.omitted > 0
        ? <p className="quiet">{`另有 ` + props.list.omitted + ` 条没有显示（共 ` + props.list.total + ` 条）。`}</p>
        : null}
    </>
  )
}

/**
 * The history's own reads.
 *
 * They start when a person opens the history, not when the page opens: every domain reads on its own, when a person opens
 * it. The window asked for is the tail of the control plane's own log, and the control plane says whether there is a hole in
 * front of the rows it answered with.
 */
function HistoryLoader(props: {
  revision: number
  overview?: Overview
  onOpenProject: (projectId: string) => void
}): ReactElement {
  const seq = props.overview?.events.seq
  // The window is the tail of the log: the rows after the sequence just before the newest ones the control plane holds.
  const after = seq === undefined ? undefined : Math.max(0, seq - EVENT_TAIL)
  const projects = useLoaded(
    () => read<{ projects: ConsoleProject[]; standaloneTickets?: ConsoleTicket[] }>('/v1/console/projects'), props.revision)
  // Without the control plane's own sequence there is no window to ask for, and a read that has not answered is not an
  // empty log: the panel says so instead of showing a quiet page.
  const events = useLoaded<ConsoleEventPage>(
    () => (after === undefined
      ? Promise.resolve({ events: [] })
      : read<ConsoleEventPage>(`/v1/events?after=` + after)),
    props.revision, String(after))
  const projectFacts: ListFacts<ConsoleProject> = projects.error !== ''
    ? { state: 'error', error: projects.error }
    : projects.data === undefined
      ? { state: 'pending' }
      : { state: 'ready', rows: projects.data.projects }
  const eventFacts: ListFacts<ConsoleEventLine> = events.error !== ''
    ? { state: 'error', error: events.error }
    : after === undefined
      ? { state: 'unavailable' }
      : events.data === undefined
        ? { state: 'pending' }
        : { state: 'ready', rows: events.data.events }
  return (
    <EventHistoryPanel
      projects={projectFacts}
      events={eventFacts}
      gap={events.data?.gap === true}
      retained={props.overview?.events.retained ?? 0}
      retention={props.overview?.retention}
      onOpenProject={props.onOpenProject}
      durable={<PersistentHistoryPanel projects={projects.data?.projects ?? []}
        standaloneTickets={projects.data?.standaloneTickets ?? []} revision={props.revision} />} />
  )
}

/**
 * The event history: the records the control plane really keeps, and the ones it does not.
 *
 * The Projects and the Tickets are the business store's own rows and survive a restart. The durable event history is the
 * control plane's own index of key facts, filed by Ticket, Project, Session and Assignment; it is handed in as its own
 * element, because it reads by its exact keys and its own loader owns that read. The console's event log is bounded by its
 * own retention rule, so the page says how much of it is left and does not present it as a history that can be read back in
 * full. How many rows are gone is not counted here: only the control plane knows whether there is a hole in front of the
 * rows it answered with.
 */
export function EventHistoryPanel(props: {
  /** The Projects of the business store, with what the read about them came back with. */
  projects: ListFacts<ConsoleProject>
  /** The newest rows of the console's own log, with what the read about them came back with. */
  events: ListFacts<ConsoleEventLine>
  /** Whether the control plane said there is a hole in front of the rows it answered with. */
  gap: boolean
  /** How many rows the control plane's log holds right now. */
  retained: number
  /** The retention rule the control plane reports. */
  retention?: Overview['retention']
  onOpenProject: (projectId: string) => void
  /** The durable event history, read by its own loader and shown here. */
  durable: ReactElement
}): ReactElement {
  const projects = props.projects.rows ?? []
  const rows = (props.events.rows ?? []).slice(-EVENT_TAIL)
  const retention = props.retention
  return (
    <section id="memory-domain-history" className="memory-domain" aria-labelledby="memory-history-heading">
      <h2 id="memory-history-heading">事件历史</h2>
      <p className="quiet">
        这一页有三块记录：业务库里的项目与工单当前状态，按工单与项目归档的持久事件历史，和控制台自己的短期日志。
      </p>

      <div className="memory-block">
        <div className="memory-block-head">
          <h3>项目档案与工单</h3>
          <span className="memory-tag">当前状态</span>
        </div>
        <p className="quiet">
          项目目标、工作区、PM 会话、工单与验收记录保存在控制面的业务库里，随控制面重启保留。
          这里显示的是它们现在的状态——这就是项目档案本身，不是记忆。
        </p>
        {props.projects.state === 'error'
          ? <p className="empty">{props.projects.error}</p>
          : props.projects.state === 'pending'
            ? <p className="empty">正在读取项目……</p>
            : projects.length === 0
              ? <p className="empty">还没有项目。</p>
              : <ul className="ledger-list">
                {projects.map(project => (
                  <Fragment key={project.id}>
                    <LedgerRow title={project.title} line={projectLine(project.status)}
                      facts={[
                        project.tickets.length + ' 个工单',
                        '更新于 ' + stampOf(project.updatedAt),
                        project.pmSessionId === '' ? null : 'PM 会话 ' + project.pmSessionId,
                      ]}
                      actions={
                        <button type="button" className="action" onClick={() => props.onOpenProject(project.id)}>打开</button>
                      } />
                    <LedgerSlip slip={
                      <Slip no={project.id} title={project.title}
                        fields={[
                          { label: '项目 ID', value: project.id },
                          { label: '状态', value: PROJECT_STATUS[project.status] ?? project.status },
                          { label: '工单', value: project.tickets.length + ' 个' },
                          { label: 'PM 会话', value: project.pmSessionId === '' ? '尚未启动' : project.pmSessionId },
                          { label: '更新时间', value: stampOf(project.updatedAt) },
                        ]}
                        log={[{ at: timeOf(project.updatedAt), text: '项目档案最后一次更新' }]}
                        note="项目档案本身不是记忆：它记录的是项目现在是什么样，不是控制面学到的事实。" />
                    } />
                  </Fragment>
                ))}
              </ul>}
      </div>

      <div className="memory-block">
        <div className="memory-block-head">
          <h3>持久事件历史</h3>
          <span className="memory-tag">不按天数裁剪</span>
        </div>
        <p className="quiet">
          这是控制面自己的库里按工单、项目、会话与派工归档的关键事实：触发、派工、交接、报告状态、评审、人工停止、
          权限拒绝、定时计划与失败。每条只有一句已脱敏的摘要和它的出处——报告原文、差异、提示词与路径都不在这里。
        </p>
        {props.durable}
      </div>

      <div className="memory-block is-log">
        <div className="memory-block-head">
          <h3>控制台短期日志</h3>
          <span className="memory-tag">会被裁剪</span>
        </div>
        <p className="quiet">
          这是控制台自己的短期日志，不是持久历史。
          {retention === undefined ? '保留规则未知。' : retentionText(retention, props.retained)}
        </p>
        {props.gap
          ? <p className="notice warning">这段之前的事件已被裁剪，无法补读。</p>
          : null}
        {props.events.state === 'error'
          ? <p className="empty">{props.events.error}</p>
          : props.events.state === 'pending'
            ? <p className="empty">正在读取事件日志……</p>
            : props.events.state === 'unavailable'
              ? <p className="empty">还没有读到控制面的事件序号，暂时读不到这段日志。</p>
              : rows.length === 0
                ? <p className="empty">控制台事件日志暂时没有可读的记录。</p>
                : <ul className="ledger-list">
                  {rows.map(event => (
                    <Fragment key={event.seq}>
                      <LedgerRow
                        title={(EVENT_KIND[event.kind ?? ''] ?? event.kind ?? event.type) + ' · ' + (event.sessionId || '控制面')}
                        line={logLine(event.kind)}
                        facts={[
                          '序号 ' + event.seq,
                          event.nodeId,
                          stampOf(event.at),
                        ]} />
                      <LedgerSlip slip={
                        <Slip no={'序号 ' + event.seq} title={EVENT_KIND[event.kind ?? ''] ?? event.kind ?? event.type}
                          fields={[
                            { label: '序号', value: String(event.seq) },
                            { label: '会话', value: event.sessionId || '控制面' },
                            { label: '节点', value: event.nodeId },
                            { label: '时间', value: stampOf(event.at) },
                          ]}
                          log={[{ at: timeOf(event.at), text: '控制台写下这一行' }]}
                          note="短期日志只按它自己的保留规则留着：它不是持久历史，读不到的那一段补不回来。" />
                      } />
                    </Fragment>
                  ))}
                </ul>}
        <p className="quiet">
          {auditText(retention)}它记录的是操作事实，不是完整历史。
        </p>
      </div>
    </section>
  )
}

/**
 * The durable event history: the key facts of what this control plane did, read by their exact keys.
 *
 * The loader reads; the view beside it shows. The loader holds the rows, the cursor and the flags of the read, and the
 * view turns them into the panel a person reads: the filters are the control plane's own facts — the Projects it holds
 * and the Tickets under them — a key that names nothing reads nothing, and the panel says that this range holds no record
 * instead of showing an empty list as if it were the answer. The pages are cut by a keyset, so "load more" continues where
 * the last page ended and never shows a row twice.
 *
 * A page belongs to the range it was asked for. A change of the filter or of the control plane's own facts opens a new
 * generation, and an aborted read opens one as well: a page that answers late is dropped instead of landing in another
 * range's rows, and it may not touch the cursor, the error or the busy flag either.
 */
export function PersistentHistoryPanel(props: {
  /** The Projects the person may pick from. */
  projects: ConsoleProject[]
  /** The Tickets that belong to no Project. */
  standaloneTickets: ConsoleTicket[]
  /** The revision of the control plane's own facts: a new fact is read again. */
  revision: number
}): ReactElement {
  const [projectId, setProjectId] = useState('')
  const [ticketId, setTicketId] = useState('')
  const [rows, setRows] = useState<EventHistoryEntry[]>([])
  const [cursor, setCursor] = useState<string | undefined>(undefined)
  const [total, setTotal] = useState(0)
  const [coverage, setCoverage] = useState<EventHistoryCoverage | undefined>(undefined)
  const [state, setState] = useState<DurableState>('pending')
  const [error, setError] = useState('')
  const [moreError, setMoreError] = useState('')
  const [busy, setBusy] = useState(false)
  /**
   * The generation of the range on the screen.
   *
   * A range is the filter and the revision of the control plane's own facts. Every read carries the generation it was
   * asked for, and a page that answers for a generation that is no longer the current one belongs to a range the person
   * has already left: it is dropped, and it changes neither the rows, nor the cursor, nor the total, nor the error, nor the
   * busy flag.
   */
  const generation = useRef(0)
  /**
   * The generation whose next page is on its way.
   *
   * It is a fact of the read, not of the render: two clicks that arrive before the panel redraws would otherwise ask for
   * the same page twice and show its rows twice.
   */
  const loading = useRef<number | undefined>(undefined)
  const filter = { ...(projectId === '' ? {} : { projectId }), ...(ticketId === '' ? {} : { ticketId }) }

  /**
   * Leave the range that is on the screen.
   *
   * The generation ends at once, so a page that is still on its way belongs to a range that is gone and is dropped before
   * it can answer. The rows of the range that is left go with it: they are not the rows of the range that is chosen now,
   * and the panel waits for the new range instead of showing the old one under the new filter.
   */
  const leave = (): void => {
    generation.current += 1
    loading.current = undefined
    setState('pending')
    setRows([])
    setCursor(undefined)
    setTotal(0)
    setCoverage(undefined)
    setError('')
    setMoreError('')
    setBusy(true)
  }

  // The first page is read when the panel is opened, when the control plane recorded something, and when the filter
  // changed. A read that has not answered is waiting, not empty.
  useEffect(() => {
    let cancelled = false
    // The read claims a generation of its own, so the page it asks for belongs to the range on the screen.
    const mine = ++generation.current
    loading.current = undefined
    setState('pending')
    setBusy(true)
    setMoreError('')
    readEventHistory(filter).then(answer => {
      if (cancelled || generation.current !== mine) return
      setRows(answer.rows)
      setCursor(answer.nextCursor)
      setTotal(answer.total)
      setCoverage(answer.coverage)
      setState('ready')
      setError('')
    }).catch((reason: unknown) => {
      if (cancelled || generation.current !== mine) return
      setRows([])
      setCursor(undefined)
      setState('error')
      setError(messageOf(reason))
    }).finally(() => { if (!cancelled && generation.current === mine) setBusy(false) })
    // The read is over, one way or another: whatever it was reading belongs to a range that may be gone.
    return () => { cancelled = true; generation.current += 1 }
  }, [projectId, ticketId, props.revision])

  /** Read the page after the one on the screen. */
  const loadMore = (): void => {
    if (cursor === undefined || busy || loading.current !== undefined) return
    const mine = generation.current
    loading.current = mine
    setBusy(true)
    setMoreError('')
    readEventHistory({ ...filter, cursor }).then(answer => {
      if (generation.current !== mine) return
      setRows(current => [...current, ...answer.rows])
      setCursor(answer.nextCursor)
      setTotal(answer.total)
      setCoverage(answer.coverage)
    }).catch((reason: unknown) => {
      // The page that failed is the one the person asked for: the rows on the screen stay, and the failure is said out
      // loud so the person may ask for it again.
      if (generation.current !== mine) return
      setMoreError(messageOf(reason))
    }).finally(() => {
      // The marker is ours only while it still names our generation: a newer page owns it now.
      if (loading.current === mine) loading.current = undefined
      if (generation.current !== mine) return
      setBusy(false)
    })
  }

  return (
    <PersistentHistoryView
      projects={props.projects}
      standaloneTickets={props.standaloneTickets}
      projectId={projectId}
      ticketId={ticketId}
      state={state}
      rows={rows}
      total={total}
      coverage={coverage}
      error={error}
      moreError={moreError}
      busy={busy}
      hasMore={cursor !== undefined}
      onProjectChange={value => {
        if (value === projectId) return
        leave()
        setProjectId(value)
        setTicketId('')
      }}
      onTicketChange={value => {
        if (value === ticketId) return
        leave()
        setTicketId(value)
      }}
      onClear={() => {
        if (projectId === '' && ticketId === '') return
        leave()
        setProjectId('')
        setTicketId('')
      }}
      onLoadMore={loadMore} />
  )
}

/**
 * The durable event history's own view: the rows it holds and the filters that choose them.
 *
 * It reads nothing and starts nothing: the rows, the counts, the filters and the flags are given to it. A range that has
 * not answered yet is shown as waiting, a failed read as the failure it was, and the rows that are on the screen are never
 * taken away by a page that failed to arrive.
 */
export function PersistentHistoryView(props: {
  /** The Projects the person may pick from. */
  projects: ConsoleProject[]
  /** The Tickets that belong to no Project. */
  standaloneTickets: ConsoleTicket[]
  /** The Project the person chose. */
  projectId: string
  /** The Ticket the person chose. */
  ticketId: string
  /** What the read about the rows came back with. */
  state: DurableState
  /** The rows on the screen. */
  rows: EventHistoryEntry[]
  /** How many rows are in scope, in all. */
  total: number
  /** How far back the history reaches. */
  coverage?: EventHistoryCoverage
  /** Why the read failed, when it failed; empty when it did not. */
  error: string
  /** Why the next page failed, when it failed; empty when it did not, and the rows on the screen stay. */
  moreError: string
  /** Whether a read is running. */
  busy: boolean
  /** Whether a page follows the one on the screen. */
  hasMore: boolean
  /** The person chose another Project. */
  onProjectChange: (projectId: string) => void
  /** The person chose another Ticket. */
  onTicketChange: (ticketId: string) => void
  /** The person cleared the filters. */
  onClear: () => void
  /** The person asked for the page after the one on the screen. */
  onLoadMore: () => void
}): ReactElement {
  // The Tickets the person may pick are the ones the control plane really holds: the Tickets of the Project it chose, or
  // the Tickets that belong to no Project when it chose none.
  const tickets = props.projectId === ''
    ? props.standaloneTickets
    : (props.projects.find(project => project.id === props.projectId)?.tickets ?? [])
  return (
    <div className="memory-history">
      <div className="memory-filters">
        <label>
          <span>项目</span>
          <select value={props.projectId} onChange={change => props.onProjectChange(change.target.value)}>
            <option value="">全部项目</option>
            {props.projects.map(project => <option key={project.id} value={project.id}>{project.title}</option>)}
          </select>
        </label>
        <label>
          <span>工单</span>
          <select value={props.ticketId} onChange={change => props.onTicketChange(change.target.value)}>
            <option value="">全部工单</option>
            {tickets.map(ticket => <option key={ticket.id} value={ticket.id}>{ticket.title}</option>)}
          </select>
        </label>
        <button type="button" className="action" onClick={props.onClear}
          disabled={props.projectId === '' && props.ticketId === ''}>清除筛选</button>
      </div>
      {props.state === 'error'
        ? <p className="empty">{`读取持久事件历史失败：` + props.error}</p>
        : props.state === 'pending'
          ? <p className="empty">正在读取持久事件历史……</p>
          : props.rows.length === 0
            ? <p className="empty">这个范围里还没有记录到事实。</p>
            : <ul className="ledger-list">
              {props.rows.map(row => (
                <Fragment key={row.eventId}>
                  <LedgerRow title={(HISTORY_KIND[row.kind] ?? row.kind) + ' · ' + historyScope(row)}
                    line={historyLine(row.kind)}
                    facts={[
                      row.summary,
                      stampOf(row.at),
                      '来源 ' + row.sourceTable,
                    ]} />
                  <LedgerSlip slip={
                    <Slip no={row.eventId} title={HISTORY_KIND[row.kind] ?? row.kind}
                      fields={[
                        { label: '事实 ID', value: row.eventId },
                        { label: '种类', value: HISTORY_KIND[row.kind] ?? row.kind },
                        { label: '范围', value: historyScope(row) },
                        { label: '摘要', value: row.summary },
                        { label: '出处', value: '来源 ' + row.sourceTable },
                        { label: '时间', value: stampOf(row.at) },
                      ]}
                      log={[{ at: timeOf(row.at), text: row.summary }]}
                      note="这条事实只有一句脱敏的摘要和它的出处：报告原文、差异、提示词与路径都不在这张面单上。" />
                  } />
                </Fragment>
              ))}
            </ul>}
      {props.state === 'ready' && props.rows.length > 0
        ? <p className="quiet">{`这个范围里共 ` + props.total + ` 条事实，显示了 ` + props.rows.length + ` 条。`}</p>
        : null}
      {props.moreError === ''
        ? null
        : <p className="notice warning">{`加载更多失败：` + props.moreError + `。上面的记录仍在，可以再试一次。`}</p>}
      {props.hasMore
        ? <div className="detail-actions">
          <button type="button" className="action" onClick={props.onLoadMore} disabled={props.busy}>
            {props.busy ? '正在读取……' : '加载更多'}
          </button>
        </div>
        : null}
      {props.coverage === undefined ? null : <p className="quiet">{historyCoverageText(props.coverage)}</p>}
    </div>
  )
}

/** The scope of one row of the durable history, as the console names it. */
function historyScope(row: EventHistoryEntry): string {
  if (row.ticketId !== '') return '工单 ' + row.ticketId
  if (row.assignmentId !== '') return '派工 ' + row.assignmentId
  if (row.projectId !== '') return '项目 ' + row.projectId
  if (row.controlSessionId !== '') return '会话 ' + row.controlSessionId
  return row.scopeKey
}

/** How much of the durable history the control plane holds, in the console's own words. */
function historyCoverageText(coverage: EventHistoryCoverage): string {
  const since = coverage.since === undefined ? '索引里还没有事实。' : '最早一条是 ' + stampOf(coverage.since) + '。'
  return since + coverage.retention + '索引开始之前的事实没有记录，也补不回来。'
}

/**
 * The long-term memory: the queue of proposals, the memories that are in force, and the decision a person takes.
 *
 * The service exists now (`P5-3`), so the panel says what it really is: a proposal enters the queue and waits, and it
 * becomes a memory only when a decision says so. There is no action here that writes a memory directly. The dangerous one
 * is a permanent deletion, and it asks twice: the button opens the confirmation, and the confirmation is what deletes.
 *
 * The loader reads; the view beside it shows. The loader holds the rows, the flags of the read and the words of the
 * form; the view turns them into the panel a person reads. That is what lets the panel be rendered on its own, without
 * a React instance of its own, and it is why every state here is a prop rather than something the view looks up.
 */
export function LongTermMemoryPanel(props: {
  /** The revision of the control plane's own facts: a new fact is read again. */
  revision: number
  /** Read the page's facts again, after an action that left no event behind. */
  refresh: () => void
  /** The control plane's own facts, as the shell already read them. */
  overview?: Overview
  onOpenProjects: () => void
}): ReactElement {
  const queue = useLoaded(() => readMemoryCandidates(), props.revision)
  // **The list of the memories.** It holds the ones that are in force, and — when the person asks for it — the rows that
  // are not: the history versions and the memories that wait for a review are still in the running library, and a person
  // has to be able to see them to govern them. The key says which of the two the list is, so the list is read again when
  // the person changes it.
  const [includeInactive, setIncludeInactive] = useState(false)
  const saved = useLoaded(() => readLongTermMemories(includeInactive ? { includeInactive: true } : {}), props.revision,
    includeInactive ? 'all' : 'active')
  const reviews = useLoaded(() => readMemoryReviews(), props.revision)
  const maintenance = useLoaded(() => readMemoryMaintenance(), props.revision)
  const projects = useLoaded(() => read<{ projects: ConsoleProject[] }>('/v1/console/projects'), props.revision)
  // The machines of this control plane: the scope filter offers the devices it really holds, beside the projects.
  const live = useLoaded(() => readLiveState(), props.revision)
  const [content, setContent] = useState('')
  const [scope, setScope] = useState('user_global|global')
  const action = useAction(() => props.refresh())
  // The search of the memory: the words the person typed, the answer the control plane gave and the generation that
  // answer belongs to. A search that is answered after another one was started is dropped when it arrives.
  const [searchQuery, setSearchQuery] = useState('')
  const [search, setSearch] = useState<MemorySearchPage | undefined>(undefined)
  const [searchError, setSearchError] = useState('')
  const [searching, setSearching] = useState(false)
  // The scope the search was asked in: the empty string is the whole control plane, and anything else names one owner.
  const [searchScope, setSearchScope] = useState('')
  const searchGeneration = useRef(0)
  // The governance of one memory: which row is being edited, and which one waits for its second confirmation.
  const [editing, setEditing] = useState('')
  const [editText, setEditText] = useState('')
  const [deleting, setDeleting] = useState('')
  // The form for the key an Android installation signs its confirmations with: it is closed until a person opens it.
  const [keyFormOpen, setKeyFormOpen] = useState(false)

  /** One decision about one proposal, and the words that say what it did. */
  const decide = (candidate: MemoryCandidateView, decision: 'approve' | 'reject'): void => {
    action.run(
      () => decideMemoryCandidate({ candidateId: candidate.candidateId, decision, checksum: candidate.checksum }),
      result => decisionWording((result as { code?: string }).code ?? ''))
  }

  /** One proposal, offered by the person who is looking at the page. */
  const propose = (): void => {
    if (content.trim() === '') return
    const [scopeType = '', scopeId = ''] = scope.split('|')
    action.run(
      () => submitMemoryCandidate({ content: content.trim(), scopeType, scopeId }),
      // The words are cleared only once the control plane has taken them: a refused proposal keeps what was written.
      () => { setContent(''); return '候选已进入队列，等待一次决定。' })
  }

  /** One inspection, now, by the person who is looking at the page. */
  const inspect = (): void => {
    action.run(
      () => runMemoryMaintenance(),
      result => maintenanceWording((result as { run?: MemoryMaintenanceRunView }).run))
  }

  /**
   * One search, and the answer of that search alone.
   *
   * Every search carries a generation of its own. A person who asks a second question before the first answer arrives
   * gets the newer answer only: the older one is dropped when it comes back, so a slow answer never overwrites a
   * newer one and a result of one question never stands under another.
   *
   * The scope is part of the generation: an answer to a search of one scope never lands under another scope, and the
   * results on the screen always belong to the scope the filter names.
   */
  const runSearch = (): void => {
    const query = searchQuery.trim()
    if (query === '') return
    const mine = ++searchGeneration.current
    const filter = searchScopeOf(searchScope)
    setSearching(true)
    setSearchError('')
    void searchMemories({ query, limit: 10, ...filter }).then(result => {
      if (mine !== searchGeneration.current) return
      setSearch(result)
      setSearching(false)
    }, (reason: unknown) => {
      if (mine !== searchGeneration.current) return
      setSearchError(messageOf(reason))
      setSearching(false)
    })
  }

  /** Clear the search: the words, the answer and any answer still on its way. */
  const clearSearch = (): void => {
    searchGeneration.current += 1
    setSearchQuery('')
    setSearch(undefined)
    setSearchError('')
    setSearching(false)
  }

  /**
   * Leave the scope the search was asked in.
   *
   * The generation ends at once, so an answer that is still on its way belongs to a scope the person has already left and
   * is dropped before it can answer. The results go with it: they are not the results of the scope that is chosen now.
   */
  const changeSearchScope = (value: string): void => {
    if (value === searchScope) return
    searchGeneration.current += 1
    setSearchScope(value)
    setSearch(undefined)
    setSearchError('')
    setSearching(false)
  }

  /** One memory that the person says misled somebody. */
  const dispute = (hit: MemorySearchHitView): void => {
    action.run(
      () => disputeMemory({ memoryId: hit.memoryId, reason: '操作员在控制台标为误导。' }),
      () => '已记录：这条记忆的置信度下降，等待再次核验。')
  }

  /** A new version of one memory: the old one keeps its history and leaves the recall. */
  const saveEdit = (memory: MemoryRecordView): void => {
    const body = editText.trim()
    if (body === '') return
    action.run(
      () => editMemory({ memoryId: memory.memoryId, content: body, checksum: memory.checksum }),
      () => { setEditing(''); setEditText(''); return '已保存为新版本：旧版本保留溯源，不再参与召回。' })
  }

  /** Pin a memory, or let it go. */
  const togglePin = (memory: MemoryRecordView): void => {
    action.run(
      () => pinMemory({ memoryId: memory.memoryId, pinned: !memory.pinned, checksum: memory.checksum }),
      () => memory.pinned ? '已取消置顶。' : '已置顶：同分时它排在前面。')
  }

  /** Delete a memory for good. The second confirmation happened in the view; this is the act itself. */
  const remove = (memory: MemoryRecordView): void => {
    action.run(
      () => deleteMemory({ memoryId: memory.memoryId, checksum: memory.checksum, reason: '操作员在控制台显式永久删除。' }),
      () => { setDeleting(''); return '已永久删除：这条记忆的正文、同内容的待审副本和索引条目都已经抹去。' })
  }

  const options = [
    { value: 'user_global|global', label: '全局偏好（跨项目）' },
    ...(projects.data?.projects ?? []).map(project =>
      ({ value: `project|project:${project.id}`, label: `项目：${project.title}` })),
  ]

  const searchScopes = [
    { value: '', label: '全部作用域' },
    { value: 'user_global|global', label: '全局偏好' },
    ...(projects.data?.projects ?? []).map(project =>
      ({ value: `project|project:${project.id}`, label: `项目：${project.title}` })),
    ...(live.data?.nodes.rows ?? []).map(node =>
      ({ value: `node_env|node:${node.nodeId}`, label: `机器：${(node.displayName ?? node.nodeId)}` })),
  ]

  // The nodes a confirmation key may be registered for: the ones the control plane really holds, and nothing else. The
  // live state names them best, but it is a read of its own: until it answers, the shell's own facts name them.
  const liveNodes = live.data?.nodes.rows ?? []
  const keyNodes: MemoryKeyNode[] = liveNodes.length > 0
    ? liveNodes.filter(node => node.backends.some(backend => backend.kind === 'android')).map(node => ({
      value: node.nodeId,
      label: node.displayName === undefined ? node.nodeId : node.displayName + '（' + node.nodeId + '）',
    }))
    : (props.overview?.nodes ?? []).filter(node => node.backend === 'android').map(node => ({
      value: node.nodeId,
      label: node.backend === '' ? node.nodeId : node.nodeId + '（' + node.backend + '）',
    }))

  return (
    <LongTermMemoryView
      candidates={queue.data?.rows ?? []}
      memories={saved.data?.rows ?? []}
      reviews={reviews.data?.rows ?? []}
      reviewState={reviews.error !== '' ? 'error' : reviews.data === undefined ? 'pending' : 'ready'}
      maintenance={maintenance.data?.rows ?? []}
      maintenanceState={maintenance.error !== '' ? 'error' : maintenance.data === undefined ? 'pending' : 'ready'}
      queueState={queue.error !== '' ? 'error' : queue.data === undefined ? 'pending' : 'ready'}
      listState={saved.error !== '' ? 'error' : saved.data === undefined ? 'pending' : 'ready'}
      error={queue.error !== '' ? queue.error : saved.error}
      busy={action.state.busy}
      message={action.state.message}
      actionError={action.state.error}
      content={content}
      scope={scope}
      scopeOptions={options}
      searchQuery={searchQuery}
      search={search}
      searchScope={searchScope}
      searchScopeOptions={searchScopes}
      searchState={searchError !== '' ? 'error' : searching ? 'pending' : search === undefined ? 'idle' : 'ready'}
      searchError={searchError}
      editing={editing}
      editText={editText}
      deleting={deleting}
      includeInactive={includeInactive}
      onIncludeInactiveChange={setIncludeInactive}
      onContentChange={setContent}
      onScopeChange={setScope}
      onSubmit={propose}
      onApprove={candidate => decide(candidate, 'approve')}
      onReject={candidate => decide(candidate, 'reject')}
      onInspect={inspect}
      onSearchQueryChange={setSearchQuery}
      onSearch={runSearch}
      onSearchScopeChange={changeSearchScope}
      onClearSearch={clearSearch}
      onDispute={dispute}
      onEditStart={(memory) => { setEditing(memory.memoryId); setEditText(memory.content); setDeleting('') }}
      onEditTextChange={setEditText}
      onEditCancel={() => { setEditing(''); setEditText('') }}
      onEditSave={saveEdit}
      onTogglePin={togglePin}
      onDeleteStart={(memory) => { setDeleting(memory.memoryId); setEditing('') }}
      onDeleteCancel={() => setDeleting('')}
      onDelete={remove}
      keyFormOpen={keyFormOpen}
      onKeyFormToggle={() => setKeyFormOpen(open => !open)}
      keyNodes={keyNodes}
      onOpenProjects={props.onOpenProjects} />
  )
}

/** The scope a search filter names, as the search endpoint takes it. */
function searchScopeOf(value: string): { scopeType?: string; scopeId?: string } {
  if (value === '') return {}
  const [scopeType = '', scopeId = ''] = value.split('|')
  if (scopeType === '' || scopeId === '') return {}
  return { scopeType, scopeId }
}

/**
 * The long-term memory's own view: the queue, the memories that are in force, and the decision a person takes.
 *
 * It reads nothing and starts nothing: the rows, the flags of the read and the words of the form are given to it. A read
 * that has not answered is shown as waiting, a failed read as the failure it was, and a read that answered with no rows
 * as an empty queue — three different things, never one.
 */
export function LongTermMemoryView(props: {
  /** The proposals that wait for a decision. */
  candidates: MemoryCandidateView[]
  /** The memories that are in force, and the rows that are not when the person asks for them. */
  memories: MemoryRecordView[]
  /** The reviews the memory manager was woken for. */
  reviews: MemoryReviewRunView[]
  /** What the read of the review queue came back with. */
  reviewState: 'pending' | 'error' | 'ready'
  /** The runs of the daily inspection. */
  maintenance: MemoryMaintenanceRunView[]
  /** What the read of the inspection's record came back with. */
  maintenanceState: 'pending' | 'error' | 'ready'
  /** What the read of the queue came back with. */
  queueState: 'pending' | 'error' | 'ready'
  /** What the read of the memories came back with. */
  listState: 'pending' | 'error' | 'ready'
  /** Why a read failed, when it did. */
  error: string
  /** Whether an action is running. */
  busy: boolean
  /** What the last action did. */
  message: string
  /** Why the last action failed, when it did. */
  actionError: string
  /** The body of the proposal the person is writing. */
  content: string
  /** The scope the proposal is offered for. */
  scope: string
  /** The scopes the person may choose from. */
  scopeOptions: { value: string; label: string }[]
  /** The words the person is searching for. */
  searchQuery: string
  /** The answer of the last search, when there was one. */
  search: MemorySearchPage | undefined
  /** The scope the search was asked in; the empty string is the whole control plane. */
  searchScope: string
  /** The scopes the person may choose from. */
  searchScopeOptions: { value: string; label: string }[]
  /** What the search knows: nothing yet, waiting, failed or answered. */
  searchState: 'idle' | 'pending' | 'error' | 'ready'
  /** Why the search failed, when it did. */
  searchError: string
  /** The memory that is being edited, when one is. */
  editing: string
  /** The words of the edit that is under way. */
  editText: string
  /** The memory that waits for its second confirmation, when one does. */
  deleting: string
  /** Whether the list shows the rows that are not in force as well. */
  includeInactive: boolean
  /**
   * Whether the form for the Android confirmation key is open.
   *
   * It is closed until a person opens it: the form is a task of its own, and it stays out of the way until then.
   */
  keyFormOpen?: boolean
  /** The person opened or closed that form. */
  onKeyFormToggle?: () => void
  /** The nodes a confirmation key may be registered for. */
  keyNodes?: MemoryKeyNode[]
  onContentChange: (value: string) => void
  onScopeChange: (value: string) => void
  /** The person offered a proposal. */
  onSubmit: () => void
  /** The person approved a proposal. */
  onApprove: (candidate: MemoryCandidateView) => void
  /** The person did not adopt a proposal. */
  onReject: (candidate: MemoryCandidateView) => void
  /** The person changed the words of the search. */
  onSearchQueryChange: (value: string) => void
  /** The person asked for the search. */
  onSearch: () => void
  /** The person chose another scope for the search. */
  onSearchScopeChange: (value: string) => void
  /** The person cleared the search. */
  onClearSearch: () => void
  /** The person says that a memory misled somebody. */
  onDispute: (hit: MemorySearchHitView) => void
  /** The person began an edit of one memory. */
  onEditStart: (memory: MemoryRecordView) => void
  /** The person changed the words of the edit. */
  onEditTextChange: (value: string) => void
  /** The person gave the edit up. */
  onEditCancel: () => void
  /** The person saved the edit as a new version. */
  onEditSave: (memory: MemoryRecordView) => void
  /** The person pinned a memory, or let it go. */
  onTogglePin: (memory: MemoryRecordView) => void
  /** The person began the deletion of one memory. */
  onDeleteStart: (memory: MemoryRecordView) => void
  /** The person gave the deletion up. */
  onDeleteCancel: () => void
  /** The person confirmed the deletion. */
  onDelete: (memory: MemoryRecordView) => void
  /** The person asked for an inspection now. */
  onInspect: () => void
  /** The person turned the rows that are not in force on or off. */
  onIncludeInactiveChange: (value: boolean) => void
  onOpenProjects: () => void
}): ReactElement {
  const waiting = props.candidates.filter(candidate => REVIEWABLE_STATES.includes(candidate.status))
  const forHuman = props.candidates.filter(candidate => candidate.status === 'pending_human_confirm')
  const last = props.maintenance[0]
  // The form for the Android confirmation key: it is offered only when a page opened it, and it is closed until then.
  const openKeyForm = props.onKeyFormToggle
  return (
    <section id="memory-domain-longterm" className="memory-domain" aria-labelledby="memory-longterm-heading">
      <h2 id="memory-longterm-heading">长期记忆</h2>
      <p className="quiet">
        候选先入队，再由人决定：一条候选只有经过同库审核才会成为长期记忆。外部来源的事实会被标为不可信，
        永远不能自动进入全局作用域。
      </p>

      {props.actionError !== ''
        ? <p className="notice warning">{`操作失败：` + props.actionError}</p>
        : null}
      {props.message !== ''
        ? <p className="notice success">{props.message}</p>
        : null}

      <div className="memory-block memory-search">
        <div className="memory-block-head">
          <h3>检索长期记忆</h3>
          <span className="memory-tag">按相关度排序</span>
        </div>
        <p className="quiet">
          先按作用域与状态过滤，再按相关度排序；每条命中的评分依据写在结果里。
        </p>
        <div className="memory-form">
          <label htmlFor="memory-search-query">
            <span>要找什么</span>
            <input id="memory-search-query" type="search" value={props.searchQuery} maxLength={200}
              placeholder="例如：包管理器 / pnpm"
              onChange={event => props.onSearchQueryChange(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') props.onSearch() }} />
          </label>
          <label htmlFor="memory-search-scope">
            <span>作用域</span>
            <select id="memory-search-scope" value={props.searchScope}
              onChange={event => props.onSearchScopeChange(event.target.value)}>
              {props.searchScopeOptions.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
          <div className="detail-actions">
            <button type="button" className="action" onClick={props.onSearch}
              disabled={props.busy || props.searchQuery.trim() === ''}>
              {props.searchState === 'pending' ? '正在检索……' : '检索'}
            </button>
            <button type="button" className="action" onClick={props.onClearSearch}
              disabled={props.searchQuery === '' && props.searchState === 'idle'}>清除</button>
          </div>
        </div>
        {props.searchState === 'error'
          ? <p className="empty">{`检索失败：` + props.searchError}</p>
          : props.searchState === 'pending'
            ? <p className="empty">正在检索长期记忆……</p>
            : props.searchState === 'ready' && props.search !== undefined && props.search.hits.length === 0
              ? <p className="empty">没有匹配的记忆。检索只看生效中的记忆，作用域之外的不在候选集里。</p>
              : null}
        {props.search !== undefined && props.search.hits.length > 0
          ? <ul className="ledger-list">
            {props.search.hits.map(hit => (
              <Fragment key={hit.memoryId}>
                <LedgerRow title={hit.content} line={hitLine(hit)}
                  facts={[
                    scopeWording(hit.scopeType, hit.scopeId) + ' · ' + trustWording(hit.sourceTrust)
                      + ' · 得分 ' + hit.score.toFixed(3),
                    hit.memoryId + ' · 最后核验 ' + stampOf(hit.lastVerifiedAt),
                    hit.reasons.join('；'),
                    hit.sourceRefs.length === 0
                      ? '没有来源引用。'
                      : '来源：' + hit.sourceRefs.map(ref =>
                        ref.kind + ':' + ref.id + (ref.verified ? '' : '（未核验）')).join('、'),
                    hit.staleWarning ? '待核验时效。' : null,
                    hit.conflictWarning ? '存在未决冲突，已降权。' : null,
                    hit.tainted ? '未证实：外部来源（不可信）。' : null,
                  ]}
                  actions={
                    <button type="button" className="action" onClick={() => props.onDispute(hit)}
                      aria-label={'把记忆 ' + hit.memoryId + ' 标为误导'}
                      disabled={props.busy}>标为误导</button>
                  } />
                <LedgerSlip slip={
                  <Slip no={hit.memoryId} title={hit.content}
                    fields={[
                      { label: '作用域', value: scopeWording(hit.scopeType, hit.scopeId) },
                      { label: '来源可信度', value: trustWording(hit.sourceTrust) },
                      { label: '得分', value: hit.score.toFixed(3) },
                      { label: '最后核验', value: stampOf(hit.lastVerifiedAt) },
                      { label: '置顶', value: hit.pinned ? '是' : '否' },
                    ]}
                    log={[{ at: timeOf(hit.lastVerifiedAt), text: '最后一次核验' }]}
                    note="检索只看生效中的记忆；作用域之外的不在候选集里。" />
                } />
              </Fragment>
            ))}
          </ul>
          : null}
        {props.search !== undefined
          ? <p className="quiet">
            {`在 ` + props.search.considered + ` 条候选记忆中命中 ` + props.search.hits.length + ` 条，相关度门槛 `
              + props.search.minRelevance.toFixed(2) + `，权重 `
              + `重要性 ${props.search.weights.importance.toFixed(2)}、置信度 ${props.search.weights.confidence.toFixed(2)}、`
              + `新鲜度 ${props.search.weights.freshness.toFixed(2)}、效用 ${props.search.weights.utility.toFixed(2)}，`
              + `检索于 ${stampOf(props.search.asOf)}。`}
          </p>
          : null}
        {props.search !== undefined && props.search.degraded
          ? <p className="quiet">{`检索已降级：` + props.search.degradedReason}</p>
          : null}
      </div>

      <div className="memory-block">
        <div className="memory-block-head">
          <h3>提出一条候选</h3>
          <span className="memory-tag">入队后等待决定</span>
        </div>
        <div className="memory-form">
          <label htmlFor="memory-candidate-content">
            <span>要记住的事实</span>
            <textarea id="memory-candidate-content" rows={3} value={props.content}
              placeholder="例如：这个项目统一用 pnpm，不要用 npm。"
              onChange={event => props.onContentChange(event.target.value)} />
          </label>
          <label htmlFor="memory-candidate-scope">
            <span>作用域</span>
            <select id="memory-candidate-scope" value={props.scope}
              onChange={event => props.onScopeChange(event.target.value)}>
              {props.scopeOptions.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
          <div className="detail-actions">
            <button type="button" className="action" onClick={props.onSubmit}
              disabled={props.busy || props.content.trim() === ''}>
              {props.busy ? '正在提交……' : '提交候选'}
            </button>
          </div>
        </div>
        <p className="quiet">
          正文里不能有路径、密钥或提示词；控制面会在写入前检查并拒绝这样的候选。
        </p>
      </div>

      {openKeyForm === undefined
        ? null
        : <div className="memory-block">
          <div className="memory-block-head">
            <h3>登记 Android 安装确认公钥</h3>
            <span className="memory-tag">手机签名</span>
          </div>
          <p className="quiet">
            从手机的记忆页复制公钥 JSON，在这里登记后即可接收该手机确认的记忆候选。
          </p>
          {props.keyFormOpen === true
            ? <MemoryKeyForm nodes={props.keyNodes ?? []} onClose={openKeyForm} />
            : <div className="detail-actions">
              <button type="button" className="action" onClick={openKeyForm}>登记 Android 公钥</button>
            </div>}
        </div>}

      <div className="memory-block">
        <div className="memory-block-head">
          <h3>等待人工确认</h3>
          <span className="memory-tag">只有人能决定</span>
        </div>
        <p className="quiet">
          这些候选只能由人决定：记忆管理员不能替人通过、归并或取代它们。它们来自全局作用域、来自无法核验的来源，
          或者已经退回过一次。
        </p>
        {props.queueState === 'error'
          ? <p className="empty">{`读取候选队列失败：` + props.error}</p>
          : props.queueState === 'pending'
            ? <p className="empty">正在读取候选队列……</p>
            : forHuman.length === 0
              ? <p className="empty">没有等待人工确认的候选。</p>
              : <ul className="ledger-list">
                {forHuman.map(candidate => (
                  <Fragment key={'human-' + candidate.candidateId}>
                    <LedgerRow title={candidate.content} line={candidateLine(candidate.status)}
                      facts={[
                        scopeWording(candidate.scopeType, candidate.scopeId) + ' · ' + trustWording(candidate.sourceTrust),
                        (candidate.proposedByRole || '系统') + ' 提出 · ' + stampOf(candidate.createdAt),
                        candidate.returnedToSessionId !== ''
                          ? '已退回给 ' + candidate.returnedToSessionId + '，等待补充上下文。'
                          : null,
                      ]}
                      actions={
                        <>
                          <button type="button" className="action" onClick={() => props.onApprove(candidate)}
                            aria-label={'通过候选 ' + candidate.candidateId}
                            disabled={props.busy}>通过</button>
                          <button type="button" className="action" onClick={() => props.onReject(candidate)}
                            aria-label={'不采纳候选 ' + candidate.candidateId}
                            disabled={props.busy}>不采纳</button>
                        </>
                      } />
                    <LedgerSlip slip={candidateSlip(candidate)} />
                  </Fragment>
                ))}
              </ul>}
        {props.queueState === 'ready' && forHuman.length > 0
          ? <p className="quiet">{`共 ` + forHuman.length + ` 条候选等待人工确认。`}</p>
          : null}
      </div>

      <div className="memory-block">
        <div className="memory-block-head">
          <h3>候选队列</h3>
          <span className="memory-tag">等待决定</span>
        </div>
        {props.queueState === 'error'
          ? <p className="empty">{`读取候选队列失败：` + props.error}</p>
          : props.queueState === 'pending'
            ? <p className="empty">正在读取候选队列……</p>
            : props.candidates.length === 0
              ? <p className="empty">队列里还没有候选。</p>
              : <ul className="ledger-list">
                {props.candidates.map(candidate => (
                  <Fragment key={candidate.candidateId}>
                    <LedgerRow title={candidate.content} line={candidateLine(candidate.status)}
                      facts={[
                        scopeWording(candidate.scopeType, candidate.scopeId) + ' · ' + trustWording(candidate.sourceTrust),
                        (candidate.proposedByRole || '系统') + ' 提出 · ' + stampOf(candidate.createdAt),
                        candidate.sourceRefs.length === 0
                          ? '没有可核验的来源引用。'
                          : '来源：' + candidate.sourceRefs.map(ref =>
                            ref.kind + ':' + ref.id + (ref.verified ? '' : '（未核验）')).join('、'),
                        candidate.returnedToSessionId !== ''
                          ? '已退回给 ' + candidate.returnedToSessionId
                            + '，等待补充上下文（被动退回，不唤醒会话）。'
                          : null,
                        candidate.reviewNote !== '' ? '审核意见：' + candidate.reviewNote : null,
                      ]}
                      actions={REVIEWABLE_STATES.includes(candidate.status)
                        ? <>
                          <button type="button" className="action" onClick={() => props.onApprove(candidate)}
                            aria-label={'通过候选 ' + candidate.candidateId}
                            disabled={props.busy}>通过</button>
                          <button type="button" className="action" onClick={() => props.onReject(candidate)}
                            aria-label={'不采纳候选 ' + candidate.candidateId}
                            disabled={props.busy}>不采纳</button>
                        </>
                        : undefined} />
                    <LedgerSlip slip={candidateSlip(candidate)} />
                  </Fragment>
                ))}
              </ul>}
        {props.queueState === 'ready' && props.candidates.length > 0
          ? <p className="quiet">{`队列里共 ` + props.candidates.length + ` 条，其中 ` + waiting.length + ` 条等待决定。`}</p>
          : null}
      </div>

      <div className="memory-block">
        <div className="memory-block-head">
          <h3>记忆管理员的审核队列</h3>
          <span className="memory-tag">受限系统角色</span>
        </div>
        <p className="quiet">
          记忆管理员是控制面的受限系统角色，只带四个审核工具：读一条候选、在同一作用域里查已有记忆、提交一个结论、
          把候选退回。它没有文件、命令、网络、派工或发消息的权限；它退回候选时只写入对方的被动队列，不唤醒会话。
        </p>
        {props.reviewState === 'error'
          ? <p className="empty">读取审核队列失败。</p>
          : props.reviewState === 'pending'
            ? <p className="empty">正在读取审核队列……</p>
            : props.reviews.length === 0
              ? <p className="empty">还没有审核记录。</p>
              : <ul className="ledger-list">
                {props.reviews.map(review => (
                  <Fragment key={review.jobId}>
                    <LedgerRow title={'审核 ' + review.jobId} line={reviewLine(review.state)}
                      facts={[
                        (review.candidateId || '（无候选）') + ' · ' + review.scopeType + ':' + review.scopeId,
                        stampOf(review.preparedAt)
                          + (review.finishedAt === '' ? '' : ' · 结束于 ' + stampOf(review.finishedAt)),
                        review.detail === '' ? null : review.detail,
                      ]} />
                    <LedgerSlip slip={
                      <Slip no={review.jobId} title={'审核 ' + review.jobId}
                        fields={[
                          { label: '任务 ID', value: review.jobId },
                          { label: '运行 ID', value: review.runId },
                          { label: '候选', value: review.candidateId || '（无候选）' },
                          { label: '作用域', value: review.scopeType + ':' + review.scopeId },
                          { label: '状态', value: reviewStateWording(review.state) },
                          { label: '准备于', value: stampOf(review.preparedAt) },
                        ]}
                        log={[
                          { at: timeOf(review.preparedAt), text: '审核任务已准备' },
                          ...(review.finishedAt === ''
                            ? []
                            : [{ at: timeOf(review.finishedAt), text: reviewStateWording(review.state) }]),
                        ]}
                        note="记忆管理员只带着四个审核工具：它不能写文件、不能派工、也不能发消息。" />
                    } />
                  </Fragment>
                ))}
              </ul>}
      </div>

      <div className="memory-block">
        <div className="memory-block-head">
          <h3>每日巡检</h3>
          <span className="memory-tag">如实记录</span>
        </div>
        <p className="quiet">
          巡检每天在固定时刻检查候选队列和记忆，并把结果写进控制面自己的库。节点离线、重启中断或只做了检查没能处理时，
          记录里写的是真实状态，不会写成「已完成」。
        </p>
        {props.maintenanceState === 'error'
          ? <p className="empty">读取巡检记录失败。</p>
          : props.maintenanceState === 'pending'
            ? <p className="empty">正在读取巡检记录……</p>
            : props.maintenance.length === 0
              ? <p className="empty">还没有巡检记录。</p>
              : <ul className="ledger-list">
                {props.maintenance.map(run => (
                  <Fragment key={run.runId}>
                    <LedgerRow title={'巡检 ' + run.runId} line={maintenanceLine(run.state)}
                      facts={[
                        stampOf(run.at) + ' · 查看 ' + run.checked + ' 条 · 重复 ' + run.duplicates
                          + ' · 冲突 ' + run.conflicts + ' · 冷置 ' + run.expired + ' · 待复核 ' + run.stale,
                        run.summary === '' ? null : run.summary,
                        run.nextAt === '' ? null : '下次巡检：' + stampOf(run.nextAt),
                      ]} />
                    <LedgerSlip slip={
                      <Slip no={run.runId} title={'巡检 ' + run.runId}
                        fields={[
                          { label: '巡检 ID', value: run.runId },
                          { label: '状态', value: maintenanceStateWording(run.state) },
                          { label: '查看', value: run.checked + ' 条' },
                          { label: '重复', value: String(run.duplicates) },
                          { label: '冲突', value: String(run.conflicts) },
                          { label: '冷置', value: String(run.expired) },
                          { label: '待复核', value: String(run.stale) },
                        ]}
                        log={[
                          { at: timeOf(run.preparedAt), text: '巡检开始' },
                          ...(run.finishedAt === ''
                            ? []
                            : [{ at: timeOf(run.finishedAt), text: maintenanceStateWording(run.state) }]),
                        ]}
                        note="巡检是操作员的动作：只有控制台连接密钥能运行它，只读密钥只能查看记录。" />
                    } />
                  </Fragment>
                ))}
              </ul>}
        {props.maintenanceState === 'ready' && last !== undefined && last.nextAt !== ''
          ? <p className="quiet">{`下次巡检安排在 ` + stampOf(last.nextAt) + `。`}</p>
          : null}
        <div className="detail-actions">
          <button type="button" className="action" onClick={props.onInspect} disabled={props.busy}>
            {props.busy ? '正在巡检……' : '立即巡检一次'}
          </button>
        </div>
        <p className="quiet">巡检是操作员的动作：只有控制台连接密钥能运行它，只读密钥只能查看记录。</p>
      </div>

      <div className="memory-block">
        <div className="memory-block-head">
          <h3>已保存的长期记忆</h3>
          <span className="memory-tag">{props.includeInactive ? '含历史版本' : '生效中'}</span>
        </div>
        <p className="quiet">
          这里可以改写、置顶和永久删除。改写会存成新版本，旧版本保留溯源但不再参与召回；永久删除会真的抹掉
          这条记忆的正文、同一作用域下同内容的待审副本和关键词索引里的词项，不留指纹、不留归档副本。
        </p>
        <Segmented label="记忆列表的范围" value={props.includeInactive ? 'all' : 'active'}
          options={[
            { value: 'active', label: '只看生效中的记忆' },
            { value: 'all', label: '显示历史版本与待复核记忆' },
          ]}
          onChange={value => props.onIncludeInactiveChange(value === 'all')} />
        {props.listState === 'error'
          ? <p className="empty">{`读取长期记忆失败：` + props.error}</p>
          : props.listState === 'pending'
            ? <p className="empty">正在读取长期记忆……</p>
            : props.memories.length === 0
              ? <p className="empty">{props.includeInactive ? '还没有任何长期记忆。' : '还没有生效的长期记忆。'}</p>
              : <ul className="ledger-list">
                {props.memories.map(memory => (
                  <Fragment key={memory.memoryId}>
                    <LedgerRow title={memory.content} line={memoryLine(memory.status)}
                      facts={[
                        scopeWording(memory.scopeType, memory.scopeId) + ' · ' + trustWording(memory.sourceTrust)
                          + ' · 置信度 ' + memory.confidence.toFixed(2) + (memory.pinned ? ' · 已置顶' : ''),
                        memory.memoryId + ' · 最后核验 ' + stampOf(memory.lastVerifiedAt),
                        memory.status === 'active' ? null : '状态：' + memoryStatusWording(memory.status),
                        memory.sourceRefs.length === 0
                          ? '没有来源引用。'
                          : '来源：' + memory.sourceRefs.map(ref =>
                            ref.kind + ':' + ref.id + (ref.verified ? '' : '（未核验）')).join('、'),
                      ]}
                      actions={
                        <>
                          {props.editing === memory.memoryId
                            ? <label className="memory-edit wide">
                              <span>新版本正文</span>
                              <textarea rows={3} value={props.editText} maxLength={1000}
                                onChange={event => props.onEditTextChange(event.target.value)} />
                            </label>
                            : null}
                          {props.deleting === memory.memoryId
                            ? <span className="memory-confirm wide">
                              <span className="quiet">
                                永久删除：这条记忆的正文、同一作用域下同内容的待审副本，以及关键词索引里的词项
                                都会被抹去，不留指纹、不留归档副本。旧工单与会话按各自规则保留，已有备份不被改写；
                                同样的事实以后仍可能从原始来源再次被提取出来，那时它是一条新的记忆。
                              </span>
                              <span className="memory-action">
                                <button type="button" className="action" onClick={() => props.onDelete(memory)}
                                  aria-label={'确认永久删除记忆 ' + memory.memoryId}
                                  disabled={props.busy}>确认永久删除</button>
                                <button type="button" className="action" onClick={props.onDeleteCancel}
                                  aria-label={'取消永久删除记忆 ' + memory.memoryId}
                                  disabled={props.busy}>取消</button>
                              </span>
                            </span>
                            : null}
                          {props.editing === memory.memoryId
                            ? <>
                              <button type="button" className="action" onClick={() => props.onEditSave(memory)}
                                aria-label={'保存记忆 ' + memory.memoryId + ' 的新版本'}
                                disabled={props.busy || props.editText.trim() === ''}>保存为新版本</button>
                              <button type="button" className="action" onClick={props.onEditCancel}
                                aria-label={'取消编辑记忆 ' + memory.memoryId}
                                disabled={props.busy}>取消</button>
                            </>
                            : <>
                              <button type="button" className="action" onClick={() => props.onEditStart(memory)}
                                aria-label={'编辑记忆 ' + memory.memoryId}
                                disabled={props.busy || memory.status !== 'active'}>编辑</button>
                              <button type="button" className="action" onClick={() => props.onTogglePin(memory)}
                                aria-label={memory.pinned ? '取消置顶记忆 ' + memory.memoryId : '置顶记忆 ' + memory.memoryId}
                                disabled={props.busy || memory.status !== 'active'}>{memory.pinned ? '取消置顶' : '置顶'}</button>
                              <button type="button" className="action" onClick={() => props.onDeleteStart(memory)}
                                aria-label={'永久删除记忆 ' + memory.memoryId}
                                disabled={props.busy}>永久删除</button>
                            </>}
                        </>
                      } />
                    <LedgerSlip slip={memorySlip(memory)} />
                  </Fragment>
                ))}
              </ul>}
        {props.listState === 'ready' && props.memories.length > 0
          ? <p className="quiet">{props.includeInactive
              ? '共 ' + props.memories.length + ' 条长期记忆（含历史版本与待复核）。'
              : '共 ' + props.memories.length + ' 条生效中的长期记忆。'}</p>
          : null}
      </div>

      <div className="detail-actions">
        <button type="button" className="action" onClick={props.onOpenProjects}>去项目页记一笔</button>
      </div>
      <p className="quiet">
        「项目 › 项目备忘」里的便签由人维护，不进入候选队列，也不参与这里的检索。永久删除一条记忆是操作员自己的动作：
        只有控制台连接密钥能做，只读密钥只能查看。
      </p>
    </section>
  )
}

/** The paper slip of one candidate of the queue: the fields it was created with, and the scans it has had since. */
function candidateSlip(candidate: MemoryCandidateView): ReactElement {
  return (
    <Slip no={candidate.candidateId} title={candidate.content}
      fields={[
        { label: '候选 ID', value: candidate.candidateId },
        { label: '作用域', value: scopeWording(candidate.scopeType, candidate.scopeId) },
        { label: '来源可信度', value: trustWording(candidate.sourceTrust) },
        { label: '状态', value: candidateStatusWording(candidate.status) },
        { label: '提出者', value: candidate.proposedByRole || '系统' },
        { label: '入队于', value: stampOf(candidate.createdAt) },
      ]}
      log={[
        { at: timeOf(candidate.createdAt), text: '候选进入队列' },
        ...(candidate.returnedToSessionId === ''
          ? []
          : [{ at: timeOf(candidate.updatedAt), text: '退回给 ' + candidate.returnedToSessionId }]),
        ...(candidate.reviewedAt === '' ? [] : [{ at: timeOf(candidate.reviewedAt), text: '审核给出结论' }]),
      ]}
      note="候选本身不是记忆：只有一次决定之后它才会成为长期记忆。" />
  )
}

/** The paper slip of one memory of the library: the fields it was created with, and the scans it has had since. */
function memorySlip(memory: MemoryRecordView): ReactElement {
  return (
    <Slip no={memory.memoryId} title={memory.content}
      fields={[
        { label: '记忆 ID', value: memory.memoryId },
        { label: '作用域', value: scopeWording(memory.scopeType, memory.scopeId) },
        { label: '来源可信度', value: trustWording(memory.sourceTrust) },
        { label: '状态', value: memoryStatusWording(memory.status) },
        { label: '置信度', value: memory.confidence.toFixed(2) },
        { label: '最后核验', value: stampOf(memory.lastVerifiedAt) },
      ]}
      log={[
        { at: timeOf(memory.validFrom), text: '生效' },
        { at: timeOf(memory.lastVerifiedAt), text: '最后核验' },
        { at: timeOf(memory.updatedAt), text: '更新' },
      ]}
      note="记忆的正文、同一作用域下同内容的待审副本和关键词索引里的词项，都由控制面的记忆库持有。" />
  )
}

/** The states a candidate may be decided from. */
const REVIEWABLE_STATES: readonly string[] = ['queued', 'reviewing', 'pending_human_confirm']

/** How a candidate's state reads in the console. */
function candidateStatusWording(status: string): string {
  if (status === 'queued') return '等待审核'
  if (status === 'reviewing') return '审核中'
  if (status === 'active') return '已成为长期记忆'
  if (status === 'duplicate') return '与已有记忆重复，已归并'
  if (status === 'superseded') return '已被新版本取代'
  if (status === 'conflict_pending') return '存在冲突，等待确认'
  if (status === 'pending_human_confirm') return '等待人工确认'
  if (status === 'expired_candidate') return '已过期冷置'
  if (status === 'needs_reverify') return '需要复核'
  if (status === 'rejected') return '未被采纳'
  return status
}

/**
 * How a memory's own state reads in the console.
 *
 * The words say what the row really is: a version a newer one replaced keeps its history, a memory that waits for a
 * review is not in force, and both of them are still in the running library.
 */
function memoryStatusWording(status: string): string {
  if (status === 'active') return '生效中'
  if (status === 'superseded') return '历史版本，已被新版本取代'
  if (status === 'needs_reverify') return '需要复核，未参与召回'
  if (status === 'conflict_pending') return '存在冲突，等待确认'
  return status
}

/**
 * How a review of the memory manager reads.
 *
 * The wording says what really happened: a job that was prepared but never dispatched is not a review, and a job that
 * was interrupted is not a review that failed — nobody knows how it ended.
 */
function reviewStateWording(state: string): string {
  if (state === 'prepared') return '已准备，尚未派发'
  if (state === 'dispatched') return '审核中'
  if (state === 'completed') return '审核已完成'
  if (state === 'failed') return '审核未完成'
  if (state === 'interrupted') return '审核被中断，结果未知'
  return state
}

/**
 * How a run of the daily inspection reads.
 *
 * A run that did not happen is never worded as a success: an offline node, a switched-off inspection and a run the
 * control plane was interrupted in the middle of all say what they are.
 */
function maintenanceStateWording(state: string): string {
  if (state === 'attempted') return '巡检已开始，结果未知'
  if (state === 'succeeded') return '巡检完成'
  if (state === 'failed') return '巡检未完成'
  if (state === 'skipped_offline') return '节点离线，本轮未运行'
  if (state === 'skipped_no_node') return '没有可用的节点，本轮未运行'
  if (state === 'skipped_disabled') return '巡检已关闭，本轮未运行'
  if (state === 'interrupted') return '巡检被中断，结果未知'
  return state
}

/** What one inspection did, in the console's own words. */
function maintenanceWording(run: MemoryMaintenanceRunView | undefined): string {
  if (run === undefined) return '巡检已运行。'
  return '巡检' + maintenanceStateWording(run.state) + '：查看 ' + run.checked + ' 条候选，重复 ' + run.duplicates
    + '，冲突 ' + run.conflicts + '。'
}

/** What a decision did, in the console's own words. */
function decisionWording(code: string): string {
  if (code === 'APPROVED') return '已通过：这条候选成为了一条长期记忆。'
  if (code === 'REJECTED') return '未采纳：这条候选不会进入长期记忆。'
  if (code === 'MERGED') return '与已有记忆重复：来源已并入那条记忆，没有新建。'
  if (code === 'CONFLICT_HELD') return '已记为冲突：两边都暂时不生效，等待人工确认。'
  if (code === 'SUPERSEDED') return '已取代旧记忆：旧版本保留溯源，但不再参与召回。'
  return '已完成。'
}

/** How the trust of a fact reads in the console. */
function trustWording(trust: string): string {
  if (trust === 'operator_explicit') return '操作员明确声明'
  if (trust === 'verified_execution') return '已验收的执行结论'
  if (trust === 'external_tainted') return '外部来源（不可信）'
  return trust
}

/** How a scope reads in the console. */
function scopeWording(scopeType: string, scopeId: string): string {
  if (scopeType === 'user_global') return '全局'
  if (scopeType === 'node_env') return '机器 ' + scopeId.replace(/^node:/, '')
  if (scopeType === 'project') return '项目 ' + scopeId.replace(/^project:/, '')
  return scopeId
}
