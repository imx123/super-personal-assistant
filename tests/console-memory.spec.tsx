// @vitest-environment jsdom
/**
 * The memory page as a desk of waybills.
 *
 * Every class of record — a node, a project, a ticket, a session, a plan, a filed fact, a log row, a candidate, a review,
 * an inspection, a memory — shows the console's own word for its state and a line form beside it. The line never carries
 * the state alone: every mark is a line plus a word, so a reader who cannot tell the lines apart still reads the word, and
 * the red of the flag line appears on the one state that asks the person for something.
 *
 * The actions stay where they were: a person may still decide a proposal, still mark a memory as misleading, still ask
 * twice before a memory is deleted for good, and still open the record a row is about.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement, useState, type ComponentProps, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { ConsoleProject, EventHistoryEntry, LiveStateSnapshot, MemoryCandidateView, MemoryMaintenanceRunView,
  MemoryRecordView, MemoryReviewRunView, MemorySearchHitView, MemorySearchPage } from '../src/console/api.ts'
import { EventHistoryPanel, LiveStatePanel, LongTermMemoryView, MemoryPage, PersistentHistoryView } from '../src/console/memory.tsx'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/console/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/console/api.ts')>()
  const empty = { rows: [], total: 0, omitted: 0 }
  return {
    ...actual,
    readLiveState: async () => ({
      at: '2026-12-04T08:05:00.000Z', audience: 'operator',
      nodes: empty, projects: empty, tickets: empty, assignments: empty, sessions: empty, schedules: empty,
    }) as unknown as typeof actual.readLiveState,
    readEventHistory: async () => ({ rows: [], total: 0 }) as unknown as typeof actual.readEventHistory,
    readMemoryCandidates: async () => ({ rows: [], total: 0 }) as unknown as typeof actual.readMemoryCandidates,
    readLongTermMemories: async () => ({ rows: [], total: 0 }) as unknown as typeof actual.readLongTermMemories,
    readMemoryReviews: async () => ({ rows: [] }) as unknown as typeof actual.readMemoryReviews,
    readMemoryMaintenance: async () => ({ rows: [] }) as unknown as typeof actual.readMemoryMaintenance,
    read: (async (path: string) => (path.includes('/v1/console/projects') ? { projects: [] } : { entries: [] })) as unknown as typeof actual.read,
  }
})

async function mount(node: ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(node) })
  await act(async () => { await Promise.resolve() })
  return container
}

/** The live state the control plane answered with, as the console reads it. */
function liveState(over: Partial<LiveStateSnapshot> = {}): LiveStateSnapshot {
  const capabilities = { turnInterrupt: true, twoStageReceipt: false, sessionResume: true, gitReviewDiff: true }
  return {
    at: '2026-12-04T08:05:00.000Z',
    audience: 'operator',
    nodes: { rows: [{ nodeId: 'trial-win', isPrimary: true, connection: 'online',
      lastSeenAt: '2026-12-04T08:04:00.000Z',
      backends: [{ backendId: 'dsh', kind: 'dsh', availability: 'available', capabilities }] }], total: 1, omitted: 0 },
    projects: { rows: [{ projectId: 'p1', title: '官网改版', status: 'active', pmSessionId: 'pm-p1',
      updatedAt: '2026-12-04T07:30:00.000Z' }], total: 1, omitted: 0 },
    tickets: { rows: [{ ticketId: 't1', title: '加一个更新日志页', projectId: 'p1', status: 'running', assignmentId: 'a1',
      updatedAt: '2026-12-04T07:30:00.000Z' }], total: 1, omitted: 0 },
    assignments: { rows: [], total: 0, omitted: 0 },
    sessions: { rows: [{ sessionId: 'worker-a1', role: 'worker', status: 'running', projectId: 'p1', ticketId: 't1',
      assignmentId: 'a1', nodeId: 'trial-win', updatedAt: '2026-12-04T07:30:00.000Z' }], total: 1, omitted: 0 },
    schedules: { rows: [{ planId: 's1', projectId: 'p1', name: '每夜巡检', rule: 'daily:02:00', enabled: true,
      nextAt: '2026-12-05T02:00:00.000Z' }], total: 1, omitted: 0 },
    ...over,
  }
}

/** One Project of the business store, with a Ticket of its own. */
const project: ConsoleProject = {
  id: 'p1',
  title: '官网改版',
  goal: '把官网换成新设计',
  workspace: '/workspaces/p1',
  status: 'active',
  pmSessionId: 'pm-1',
  createdAt: '2026-12-01T07:00:00.000Z',
  updatedAt: '2026-12-04T07:30:00.000Z',
  tickets: [{ id: 't1', title: '加一个更新日志页', status: 'running' }],
}

/** One fact of the durable history, as the control plane's own index holds it. */
function entry(over: Partial<EventHistoryEntry> = {}): EventHistoryEntry {
  return {
    seq: 1,
    eventId: 'event-1',
    kind: 'dispatch',
    at: '2026-12-04T08:00:00.000Z',
    scopeKey: 'ticket:t1',
    ticketId: 't1',
    projectId: 'p1',
    controlSessionId: '',
    assignmentId: '',
    nodeId: 'trial-win',
    backendId: 'dsh',
    sourceTable: 'assignments',
    sourceId: 'a1',
    sourceSeq: 1,
    summary: 'Worker 开始执行',
    detail: {},
    ...over,
  }
}

/** One proposal of the queue, as the control plane answered with it. */
function candidate(over: Partial<MemoryCandidateView> = {}): MemoryCandidateView {
  return {
    candidateId: 'cand_000000000001',
    scopeType: 'project',
    scopeId: 'project:p1',
    proposedScopeType: 'project',
    proposedScopeId: 'project:p1',
    content: '这个项目统一用 pnpm，不要用 npm。',
    status: 'queued',
    sourceTrust: 'operator_explicit',
    sourceRefs: [{ kind: 'review', id: 'r1', at: '2026-12-04T08:00:00.000Z', summary: '评审通过', verified: true }],
    proposedByRole: 'operator',
    proposedBySessionId: '',
    provisionalSameSession: false,
    revisionCount: 0,
    reevaluations: 0,
    returnedToSessionId: '',
    conflictWithId: '',
    confidence: 0.9,
    importance: 0,
    reviewNote: '',
    createdAt: '2026-12-04T08:00:00.000Z',
    updatedAt: '2026-12-04T08:00:00.000Z',
    reviewedAt: '',
    expiresAt: '2026-12-19T08:00:00.000Z',
    checksum: 'abc123',
    ...over,
  }
}

/** One memory that is in force, as the control plane answered with it. */
function memory(over: Partial<MemoryRecordView> = {}): MemoryRecordView {
  return {
    memoryId: 'mem_000000000001',
    scopeType: 'project',
    scopeId: 'project:p1',
    content: '这个项目统一用 pnpm，不要用 npm。',
    status: 'active',
    sourceTrust: 'operator_explicit',
    sourceRefs: [{ kind: 'review', id: 'r1', at: '2026-12-04T08:00:00.000Z', summary: '评审通过', verified: true }],
    supersedesId: '',
    supersededById: '',
    conflictWithId: '',
    pinned: false,
    importance: 0,
    confidence: 0.9,
    utility: 0,
    validFrom: '2026-12-04T08:00:00.000Z',
    lastVerifiedAt: '2026-12-04T08:00:00.000Z',
    deprecatedAt: '',
    createdAt: '2026-12-04T08:00:00.000Z',
    updatedAt: '2026-12-04T08:00:00.000Z',
    nodeId: 'trial-win',
    backendId: 'dsh',
    checksum: 'def456',
    ...over,
  }
}

/** One review the memory manager was woken for, as the control plane answered with it. */
function review(over: Partial<MemoryReviewRunView> = {}): MemoryReviewRunView {
  return {
    runId: 'memrun-1',
    jobId: 'memjob-1',
    kind: 'review',
    candidateId: 'cand_000000000001',
    checksum: 'abc123',
    scopeType: 'project',
    scopeId: 'project:p1',
    sourceKeys: ['review:r1'],
    sessionId: 'memory-manager',
    nodeId: 'trial-win',
    backendId: 'dsh',
    generation: '7',
    state: 'dispatched',
    detail: '',
    preparedAt: '2026-12-04T08:00:00.000Z',
    updatedAt: '2026-12-04T08:00:00.000Z',
    finishedAt: '',
    expiresAt: '2026-12-04T08:05:00.000Z',
    ...over,
  }
}

/** One run of the daily inspection, as the control plane answered with it. */
function maintenance(over: Partial<MemoryMaintenanceRunView> = {}): MemoryMaintenanceRunView {
  return {
    runId: 'mem-maint-20261204080000',
    at: '2026-12-04T08:00:00.000Z',
    state: 'succeeded',
    nodeId: 'trial-win',
    backendId: 'dsh',
    checked: 3,
    duplicates: 1,
    conflicts: 0,
    expired: 2,
    stale: 1,
    summary: '查看了 3 条候选。',
    detail: '',
    nextAt: '2026-12-05T08:00:00.000Z',
    preparedAt: '2026-12-04T08:00:00.000Z',
    finishedAt: '2026-12-04T08:00:05.000Z',
    ...over,
  }
}

/** One hit of the memory search, as the control plane answered with it. */
function searchHit(over: Partial<MemorySearchHitView> = {}): MemorySearchHitView {
  return {
    memoryId: 'mem_000000000001',
    scopeType: 'project',
    scopeId: 'project:p1',
    content: '这个项目统一用 pnpm，不要用 npm。',
    confidence: 0.9,
    importance: 0,
    utility: 0,
    freshness: 1,
    score: 0.42,
    lastVerifiedAt: '2026-12-04T08:00:00.000Z',
    sourceTrust: 'operator_explicit',
    sourceRefs: [{ kind: 'review', id: 'r1', at: '2026-12-04T08:00:00.000Z', summary: '评审通过', verified: true }],
    conflictWarning: false,
    staleWarning: false,
    tainted: false,
    pinned: false,
    breakdown: {
      relevance: 0.6,
      lexical: 0.5,
      vector: 0,
      coverage: 1,
      priority: 0.575,
      importance: 0,
      confidence: 0.9,
      freshness: 1,
      utility: 0,
      weights: { importance: 0.35, confidence: 0.25, freshness: 0.25, utility: 0.15 },
    },
    reasons: ['相关性 0.60（关键词 0.50，命中 100% 的词）'],
    ...over,
  }
}

/** The answer of the memory search, as the control plane gave it. */
function search(over: Partial<MemorySearchPage> = {}): MemorySearchPage {
  return {
    hits: [searchHit()],
    degraded: false,
    degradedReason: '',
    asOf: '2026-12-04T08:00:00.000Z',
    considered: 4,
    minRelevance: 0.3,
    weights: { importance: 0.35, confidence: 0.25, freshness: 0.25, utility: 0.15 },
    ...over,
  }
}

/** The long-term memory's own view, with the facts a control plane that answered would give it. */
function longTerm(over: Partial<ComponentProps<typeof LongTermMemoryView>> = {}): ReactElement {
  return createElement(LongTermMemoryView, {
    candidates: over.candidates ?? [],
    memories: over.memories ?? [],
    reviews: over.reviews ?? [],
    reviewState: over.reviewState ?? 'ready',
    maintenance: over.maintenance ?? [],
    maintenanceState: over.maintenanceState ?? 'ready',
    queueState: over.queueState ?? 'ready',
    listState: over.listState ?? 'ready',
    error: over.error ?? '',
    busy: over.busy ?? false,
    message: over.message ?? '',
    actionError: over.actionError ?? '',
    content: over.content ?? '',
    scope: over.scope ?? 'user_global|global',
    scopeOptions: over.scopeOptions ?? [{ value: 'user_global|global', label: '全局偏好（跨项目）' }],
    onContentChange: over.onContentChange ?? (() => {}),
    onScopeChange: over.onScopeChange ?? (() => {}),
    onSubmit: over.onSubmit ?? (() => {}),
    onApprove: over.onApprove ?? (() => {}),
    onReject: over.onReject ?? (() => {}),
    onInspect: over.onInspect ?? (() => {}),
    searchQuery: over.searchQuery ?? '',
    search: over.search,
    searchScope: over.searchScope ?? '',
    searchScopeOptions: over.searchScopeOptions ?? [{ value: '', label: '全部作用域' }],
    searchState: over.searchState ?? 'idle',
    searchError: over.searchError ?? '',
    editing: over.editing ?? '',
    editText: over.editText ?? '',
    deleting: over.deleting ?? '',
    includeInactive: over.includeInactive ?? false,
    onIncludeInactiveChange: over.onIncludeInactiveChange ?? (() => {}),
    onSearchQueryChange: over.onSearchQueryChange ?? (() => {}),
    onSearch: over.onSearch ?? (() => {}),
    onSearchScopeChange: over.onSearchScopeChange ?? (() => {}),
    onClearSearch: over.onClearSearch ?? (() => {}),
    onDispute: over.onDispute ?? (() => {}),
    onEditStart: over.onEditStart ?? (() => {}),
    onEditTextChange: over.onEditTextChange ?? (() => {}),
    onEditCancel: over.onEditCancel ?? (() => {}),
    onEditSave: over.onEditSave ?? (() => {}),
    onTogglePin: over.onTogglePin ?? (() => {}),
    onDeleteStart: over.onDeleteStart ?? (() => {}),
    onDeleteCancel: over.onDeleteCancel ?? (() => {}),
    onDelete: over.onDelete ?? (() => {}),
    onOpenProjects: over.onOpenProjects ?? (() => {}),
  })
}

/** The durable history's own view, with the facts a control plane that answered would give it. */
function durable(over: Partial<ComponentProps<typeof PersistentHistoryView>> = {}): ReactElement {
  return createElement(PersistentHistoryView, {
    projects: over.projects ?? [],
    standaloneTickets: over.standaloneTickets ?? [],
    projectId: over.projectId ?? '',
    ticketId: over.ticketId ?? '',
    state: over.state ?? 'ready',
    rows: over.rows ?? [],
    total: over.total ?? 0,
    coverage: over.coverage,
    error: over.error ?? '',
    moreError: over.moreError ?? '',
    busy: over.busy ?? false,
    hasMore: over.hasMore ?? false,
    onProjectChange: over.onProjectChange ?? (() => {}),
    onTicketChange: over.onTicketChange ?? (() => {}),
    onClear: over.onClear ?? (() => {}),
    onLoadMore: over.onLoadMore ?? (() => {}),
  })
}

/** The history panel with the facts a control plane that answered would give it. */
function history(over: Partial<ComponentProps<typeof EventHistoryPanel>> = {}): ReactElement {
  return createElement(EventHistoryPanel, {
    projects: over.projects ?? { state: 'ready' as const, rows: [] },
    events: over.events ?? { state: 'ready' as const, rows: [] },
    gap: over.gap ?? false,
    retained: over.retained ?? 100,
    retention: over.retention ?? { eventDays: 7, eventRows: 20000, auditDays: 0 },
    onOpenProject: over.onOpenProject ?? (() => {}),
    durable: over.durable ?? durable(),
  })
}

it('gives every class of live record the state word of the console and a line form', async () => {
  const container = await mount(createElement(LiveStatePanel, { snapshot: liveState(), navigate: () => {} }))
  const text = container.textContent ?? ''
  // The node, the project, the ticket, the session and the plan each say what they are.
  expect(text).toContain('在线')
  expect(text).toContain('进行中')
  expect(text).toContain('执行中')
  expect(text).toContain('已启用')
  // Every one of them is a solid line: it is running now, or it is in force.
  expect(container.querySelectorAll('.state-line.is-live')).toHaveLength(5)
  // The old colour chip is gone: a state is a line and a word, never a coloured block.
  expect(container.querySelector('.chip')).toBeNull()
})

it('never tells a state by colour alone: every mark is a line and a word', async () => {
  const container = await mount(createElement(LiveStatePanel, { snapshot: liveState(), navigate: () => {} }))
  const marks = [...container.querySelectorAll('.state-mark')]
  expect(marks.length).toBeGreaterThan(0)
  for (const mark of marks) {
    expect(mark.querySelector('.state-line')).not.toBeNull()
    const word = mark.querySelector('.state-word')
    expect(word).not.toBeNull()
    expect((word?.textContent ?? '').trim()).not.toBe('')
  }
  expect(container.querySelectorAll('.state-line')).toHaveLength(marks.length)
})

it('reads a node it never heard of as unknown, and a blocked ticket as one that asks for the person', async () => {
  const container = await mount(createElement(LiveStatePanel, {
    snapshot: liveState({
      nodes: { rows: [{ nodeId: 'other', isPrimary: false, connection: 'unknown',
        backends: [{ backendId: 'dsh', kind: 'dsh', availability: 'unknown',
          capabilities: { turnInterrupt: false, twoStageReceipt: false, sessionResume: false, gitReviewDiff: false } }] }],
        total: 1, omitted: 0 },
      tickets: { rows: [{ ticketId: 't2', title: '补一段文案', status: 'blocked',
        updatedAt: '2026-12-04T07:30:00.000Z' }], total: 1, omitted: 0 },
    }),
    navigate: () => {},
  }))
  expect(container.textContent).toContain('状态未知')
  expect(container.textContent).toContain('已阻塞')
  expect(container.querySelectorAll('.state-line.is-unconfirmed')).toHaveLength(1)
  expect(container.querySelectorAll('.state-line.is-flag')).toHaveLength(1)
})

it('keeps the filed facts, the log and the failure apart in the history', async () => {
  const container = await mount(history({
    projects: { state: 'ready', rows: [project] },
    durable: durable({ rows: [entry(), entry({ eventId: 'event-2', kind: 'error', summary: '节点不可用' })], total: 2 }),
    events: { state: 'ready', rows: [
      { seq: 9, at: '2026-12-04T08:00:00.000Z', type: 'session.event', kind: 'message', sessionId: 's1', nodeId: 'trial-win' },
      { seq: 10, at: '2026-12-04T08:01:00.000Z', type: 'session.event', kind: 'error', sessionId: 's1', nodeId: 'trial-win' },
    ] },
  }))
  const text = container.textContent ?? ''
  expect(text).toContain('已归档')
  expect(text).toContain('已记录')
  expect(text).toContain('失败')
  // The filed fact is confirmed, the log row only keeps its record, and the two failures ask for the person.
  expect(container.querySelectorAll('.state-line.is-live')).toHaveLength(2)
  expect(container.querySelectorAll('.state-line.is-stopped')).toHaveLength(1)
  expect(container.querySelectorAll('.state-line.is-flag')).toHaveLength(2)
})

it('gives the queue, the reviews, the inspection and the library their own state words', async () => {
  const container = await mount(longTerm({
    candidates: [candidate(), candidate({ candidateId: 'cand_000000000002', status: 'pending_human_confirm' })],
    reviews: [review(), review({ jobId: 'memjob-2', state: 'interrupted' })],
    maintenance: [maintenance(), maintenance({ runId: 'mem-maint-2', state: 'skipped_offline' })],
    memories: [memory(), memory({ memoryId: 'mem_000000000002', status: 'needs_reverify' })],
    search: search({ hits: [searchHit(), searchHit({ memoryId: 'mem_000000000003', tainted: true })] }),
    searchState: 'ready',
    searchQuery: 'pnpm',
  }))
  const text = container.textContent ?? ''
  expect(text).toContain('等待审核')
  expect(text).toContain('等待人工确认')
  expect(text).toContain('审核中')
  expect(text).toContain('审核被中断，结果未知')
  expect(text).toContain('巡检完成')
  expect(text).toContain('节点离线，本轮未运行')
  expect(text).toContain('生效中')
  expect(text).toContain('需要复核，未参与召回')
  expect(text).toContain('未证实（外部来源）')
  // A candidate that waits for a person is the only state that asks for one.
  expect(container.querySelectorAll('.state-line.is-flag')).toHaveLength(2)
  expect(container.querySelectorAll('.state-line.is-unconfirmed')).toHaveLength(2)
  expect(container.querySelectorAll('.state-line.is-waiting')).toHaveLength(2)
})


/**
 * The long-term memory with the governance state a page really keeps.
 *
 * The view reads nothing: which memory waits for its second confirmation is the parent's own state, so the panel is
 * mounted here behind a parent that keeps it.
 */
function GovernedMemory(props: {
  onApprove?: (candidate: MemoryCandidateView) => void
  onReject?: (candidate: MemoryCandidateView) => void
  onDispute?: (hit: MemorySearchHitView) => void
  onDelete?: (memory: MemoryRecordView) => void
}): ReactElement {
  const [deleting, setDeleting] = useState('')
  const [editing, setEditing] = useState('')
  const [editText, setEditText] = useState('')
  return createElement(LongTermMemoryView, {
    candidates: [candidate()],
    memories: [memory()],
    reviews: [],
    reviewState: 'ready',
    maintenance: [],
    maintenanceState: 'ready',
    queueState: 'ready',
    listState: 'ready',
    error: '',
    busy: false,
    message: '',
    actionError: '',
    content: '',
    scope: 'user_global|global',
    scopeOptions: [{ value: 'user_global|global', label: '全局偏好（跨项目）' }],
    onContentChange: () => {},
    onScopeChange: () => {},
    onSubmit: () => {},
    onApprove: props.onApprove ?? (() => {}),
    onReject: props.onReject ?? (() => {}),
    onInspect: () => {},
    searchQuery: 'pnpm',
    search: search(),
    searchScope: '',
    searchScopeOptions: [{ value: '', label: '全部作用域' }],
    searchState: 'ready',
    searchError: '',
    editing,
    editText,
    deleting,
    includeInactive: false,
    onIncludeInactiveChange: () => {},
    onSearchQueryChange: () => {},
    onSearch: () => {},
    onSearchScopeChange: () => {},
    onClearSearch: () => {},
    onDispute: props.onDispute ?? (() => {}),
    onEditStart: (row) => { setEditing(row.memoryId); setEditText(row.content); setDeleting('') },
    onEditTextChange: setEditText,
    onEditCancel: () => { setEditing(''); setEditText('') },
    onEditSave: () => {},
    onTogglePin: () => {},
    onDeleteStart: (row) => { setDeleting(row.memoryId); setEditing('') },
    onDeleteCancel: () => setDeleting(''),
    onDelete: (row) => { setDeleting(''); props.onDelete?.(row) },
    onOpenProjects: () => {},
  })
}

it('keeps the decisions and the governance of a record in reach', async () => {
  const approve = vi.fn()
  const reject = vi.fn()
  const dispute = vi.fn()
  const remove = vi.fn()
  const container = await mount(createElement(GovernedMemory, {
    onApprove: approve,
    onReject: reject,
    onDispute: dispute,
    onDelete: remove,
  }))
  const buttons = [...container.querySelectorAll('button')] as HTMLButtonElement[]
  const approveButton = buttons.find(item => item.textContent === '通过')
  expect(approveButton).toBeDefined()
  await act(async () => { approveButton!.click() })
  expect(approve).toHaveBeenCalledTimes(1)

  const rejectButton = buttons.find(item => item.textContent === '不采纳')
  await act(async () => { rejectButton!.click() })
  expect(reject).toHaveBeenCalledTimes(1)

  const misleading = buttons.find(item => item.textContent === '标为误导')
  await act(async () => { misleading!.click() })
  expect(dispute).toHaveBeenCalledTimes(1)

  // The permanent deletion asks a second time: the row only asks, and the confirmation deletes.
  const deleteButton = buttons.find(item => item.textContent === '永久删除')
  expect(deleteButton).toBeDefined()
  expect(container.textContent).not.toContain('确认永久删除')
  await act(async () => { deleteButton!.click() })
  expect(container.textContent).toContain('确认永久删除')
  const confirmButton = [...container.querySelectorAll('button')]
    .find(item => item.textContent === '确认永久删除')
  await act(async () => { confirmButton!.click() })
  expect(remove).toHaveBeenCalledTimes(1)
})

it('opens the record a row is about, and keeps the slip of the record under it', async () => {
  const navigate = vi.fn()
  const container = await mount(createElement(LiveStatePanel, { snapshot: liveState(), navigate }))
  const open = [...container.querySelectorAll('button')].find(item => item.textContent === '打开')
  await act(async () => { open!.click() })
  expect(navigate).toHaveBeenCalledWith('projects', 'p1')
  // Every row may be opened into its own paper slip: the fields it holds and the scans it had.
  expect(container.querySelectorAll('.slip').length).toBeGreaterThan(0)
  expect(container.querySelector('.slip-fields')).not.toBeNull()
})

it('switches the three domains with the segmented control', async () => {
  const container = await mount(createElement(MemoryPage, {
    revision: 1,
    refresh: () => {},
    navigate: () => {},
    signOut: () => {},
  }))
  const group = container.querySelector('.seg')
  expect(group).not.toBeNull()
  expect(group?.getAttribute('aria-label')).toBe('记忆的三个域')
  const labels = [...(group?.querySelectorAll('button') ?? [])].map(item => item.textContent)
  expect(labels).toEqual(['实时状态', '事件历史', '长期记忆'])
  const historyButton = [...(group?.querySelectorAll('button') ?? [])]
    .find(item => item.textContent === '事件历史')
  await act(async () => { historyButton!.click() })
  expect(container.textContent).toContain('持久事件历史')
})

// The review harness: the real components' own markup beside the stylesheet, for a screenshot pass.
it('writes the review harness when asked', async () => {
  if (process.env.IMPECCABLE_REVIEW !== '1') return
  const css = readFileSync(join(process.cwd(), 'src/console/console.css'), 'utf8')
  const dir = join(process.cwd(), '..', '.impeccable', 'review')
  mkdirSync(dir, { recursive: true })
  const live = await mount(createElement(LiveStatePanel, { snapshot: liveState(), navigate: () => {} }))
  const historyPanel = await mount(history({
    projects: { state: 'ready', rows: [project] },
    durable: durable({ rows: [entry(), entry({ eventId: 'event-2', kind: 'error', summary: '节点不可用' })], total: 2 }),
    events: { state: 'ready', rows: [
      { seq: 9, at: '2026-12-04T08:00:00.000Z', type: 'session.event', kind: 'message', sessionId: 's1', nodeId: 'trial-win' },
      { seq: 10, at: '2026-12-04T08:01:00.000Z', type: 'session.event', kind: 'error', sessionId: 's1', nodeId: 'trial-win' },
    ] },
  }))
  const memoryPanel = await mount(longTerm({
    candidates: [candidate(), candidate({ candidateId: 'cand_000000000002', status: 'pending_human_confirm' })],
    reviews: [review(), review({ jobId: 'memjob-2', state: 'interrupted' })],
    maintenance: [maintenance(), maintenance({ runId: 'mem-maint-2', state: 'skipped_offline' })],
    memories: [memory(), memory({ memoryId: 'mem_000000000002', status: 'needs_reverify' })],
    search: search(),
    searchState: 'ready',
    searchQuery: 'pnpm',
  }))
  writeFileSync(join(dir, 'memory.html'),
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>记忆</title><style>' + css + '</style>'
    + '<div class="app"><aside class="side"><div class="side-heading"><div class="brand"><span class="brand-mark">S</span>'
    + '<span class="brand-name">Superagent</span></div></div><nav class="nav"><button><span class="nav-label">控制面</span></button>'
    + '<button><span class="nav-label">项目</span></button><button><span class="nav-label">PM / Worker 会话</span></button>'
    + '<button><span class="nav-label">定时任务</span></button><button aria-current="page"><span class="nav-label">记忆</span></button>'
    + '<button><span class="nav-label">节点部署</span></button><button><span class="nav-label">设置</span></button></nav>'
    + '<div class="side-status"><span class="state-mark"><i class="state-line is-live"></i><span class="state-word">DSH 节点在线</span></span></div></aside>'
    + '<main class="main"><div class="top"><span class="is-demo">实时连接</span></div>'
    + '<h1 class="page-title">记忆</h1>'
    + '<div class="toolbar"><div class="seg" role="group" aria-label="记忆的三个域">'
    + '<button aria-pressed="true">实时状态</button><button>事件历史</button><button>长期记忆</button></div></div>'
    + live.innerHTML
    + '<section class="section"><div class="section-heading"><h2>事件历史</h2></div>' + historyPanel.innerHTML + '</section>'
    + '<section class="section"><div class="section-heading"><h2>长期记忆</h2></div>' + memoryPanel.innerHTML + '</section>'
    + '</main></div>')
})
