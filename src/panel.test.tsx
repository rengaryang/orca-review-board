import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { ActionResult, BoardSnapshot, ReviewCard } from './protocol'
import type {
  DoctorReport,
  RunBoardSnapshot,
  RunDetail,
  RunView,
  ScanResult
} from './osaProtocol'
import { emptyRunBoardSnapshot } from './osaProtocol'
import { buildRunRows, runMessageCardId, runNoRouterCardId, runTaskCardId } from './osaState'
import { cachePreview } from './osaCache'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

async function openRunSection(target: TestPanel): Promise<void> {
  await target.toggle({ type: 'Collapsible', label: 'Run / 工单' })
}

async function openScanSection(target: TestPanel): Promise<void> {
  await target.toggle({ type: 'Collapsible', label: '队列巡检与 Doctor' })
}

async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for panel state')
}

function sampleSnapshot(showCompleted = false): BoardSnapshot {
  return {
    cards: [
      {
        id: 'c-review',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'review',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        env: 'local',
        hostName: '本机',
        isBotChat: false,
        worktreeId: 'wt-1',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-1',
        title: '首页导航改版',
        replyPreview: '首屏方案已经改好，等你确认。',
        updatedAt: 1796400000000,
        reviewSinceAt: 1796400000000,
        completedAt: null
      },
      {
        id: 'c-working',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        bucket: 'working',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        env: 'local',
        hostName: '本机',
        isBotChat: false,
        worktreeId: 'wt-2',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-2',
        title: '自动化部署流水线重构',
        replyPreview: '',
        updatedAt: 1796400100000,
        reviewSinceAt: null,
        completedAt: null
      },
      {
        id: 'c-done',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        bucket: 'done',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        env: 'local',
        hostName: '本机',
        isBotChat: false,
        worktreeId: 'wt-3',
        workspace: '运维脚本',
        repo: 'infra-ops',
        paneKey: 'p-3',
        title: '日志采集与告警复测',
        replyPreview: '已完成。',
        updatedAt: 1796390000000,
        reviewSinceAt: null,
        completedAt: 1796395000000
      }
    ],
    workspaces: [
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 },
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 0, workingCount: 1 }
    ],
    hosts: [{ key: 'local', name: '本机', kind: 'local', reviewCount: 1, workingCount: 1, error: null }],
    warnings: [],
    focusedWorkspace: '前端改版',
    settings: {
      workspaceScope: 'all',
      showCompleted,
      showLastReply: true,
      notifyOnReviewReady: false,
      includeRemoteHosts: true,
      includeBots: true,
      hiddenWorkspaces: [],
      queueScanEvery: '1h',
      notifyOnBlocked: true,
      notifyOnOverdue: true,
      notifyOnFailed: true
    },
    counts: { review: 1, working: 1, done: 1 },
    refreshedAt: 1796400100000,
    error: null
  }
}

test('hides Completed module by default and completes a review card on button press', async () => {
  let completedCalled: string | null = null
  const snap = sampleSnapshot(false)
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.complete': (input: unknown) => {
        const { id } = input as { id: string }
        completedCalled = id
        const next: BoardSnapshot = {
          ...snap,
          cards: snap.cards.map((c) => (c.id === id ? { ...c, bucket: 'done', completedAt: 1796400200000 } : c)),
          counts: { review: 0, working: 1, done: 2 }
        }
        return { ok: true, message: '已确认完成', snapshot: next }
      }
    }
  })

  panel = await mount(panelModule, { host })

  // Shows Review and Working, hides Completed completely.
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)
  assert.equal(panel.find({ text: /已完成（/ }), null)

  // Press 确认完成 -> disappears from Review without leaving a stale banner.
  await panel.press({ role: 'button', text: /确认完成/ })
  assert.equal(completedCalled, 'c-review')
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.equal(panel.find({ text: /已确认完成/ }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('filters cards by workspace selection and shows Completed only when enabled', async () => {
  const snap = sampleSnapshot(true)
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /已完成（1）/ }))

  await panel.select({ label: '筛选工作区' }, '前端改版')
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)

  // Selecting a workspace with 0 review cards shows quick jump back to all workspaces.
  await panel.select({ label: '筛选工作区' }, '后端接口服务')
  assert.ok(panel.find({ role: 'button', text: /查看全部工作区（1）/ }))
  await panel.press({ role: 'button', text: /查看全部工作区（1）/ })
  assert.ok(panel.find({ text: /首页导航改版/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('no-router run renders a visible Run row, keeps top badges consistent, and opens detail without taskId', async () => {
  const recentIso = new Date().toISOString()
  const baseRun = sampleRunSnapshot().runs[0]
  const noRouterRun: RunView = {
    ...baseRun,
    runId: 'run_no_router',
    name: '无主 Run',
    objective: '没有 Router 的活跃 Run',
    handle: '',
    canReassess: false,
    workers: [],
    tasks: [
      {
        ...baseRun.tasks[0],
        id: 't_open',
        runId: 'run_no_router',
        title: '未完成任务',
        status: 'pending',
        spec: '等待执行',
        result: '',
        updatedAt: recentIso,
        dispatchId: 'ctx_open'
      }
    ],
    messages: [
      {
        ...baseRun.messages[0],
        id: 'msg_open',
        to: 'run:run_no_router',
        taskId: 't_open',
        dispatchId: 'ctx_open',
        subject: '待回复问题',
        body: '是否继续执行？',
        unread: true,
        replied: true,
        createdAt: recentIso
      }
    ],
    updatedAt: recentIso
  }
  const runSnap: RunBoardSnapshot = {
    ...sampleRunSnapshot(),
    runs: [noRouterRun]
  }

  const noRouterId = runNoRouterCardId('local', 'run_no_router')
  const {
    taskId: _taskId,
    dispatchId: _dispatchId,
    blockedQuestion: _blockedQuestion,
    ...baseCard
  } = runCard()
  const noRouterCard: ReviewCard = {
    ...baseCard,
    id: noRouterId,
    kind: 'run',
    source: 'run',
    rawState: 'blocked',
    bucket: 'review',
    needsDecision: false,
    title: '无主 Run',
    replyPreview: 'Run 没有绑定 Router · 仍有未完成任务',
    runId: 'run_no_router',
    runName: '无主 Run',
    ticketStatus: 'no-router',
    taskStatus: 'no-router',
    canReassess: false
  }
  const snap = sampleSnapshot(false)
  snap.cards = [noRouterCard]
  snap.counts = { review: 1, working: 0, done: 0 }
  snap.runSummary = {
    totalRuns: 1,
    activeTasks: 1,
    completedTasks: 0,
    blockedTasks: 0,
    failedTasks: 0,
    overduePendingTasks: 0,
    unansweredMessages: 1,
    noRouterRuns: 1,
    urgent: 0,
    todo: 1,
    truncated: false,
    omittedRuns: 0,
    omittedTasks: 0,
    omittedMessages: 0,
    omittedWorkspaces: 0,
    warnings: []
  }

  const detailInputs: unknown[] = []
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => runSnap,
      'runs.doctor': () => sampleDoctorReport(),
      'runs.detail': (input: unknown) => {
        detailInputs.push(input)
        const detail = sampleDetail({
          runId: 'run_no_router',
          workers: [],
          spec: '没有 Router 的活跃 Run',
          result: '',
          messages: noRouterRun.messages,
          text: '无路由器 Run 详情内容'
        })
        delete detail.taskId
        delete detail.dispatchId
        delete detail.task
        return detail
      }
    }
  })

  panel = await mount(panelModule, { host })
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /待审 1/ })))
  assert.ok(panel.find({ role: 'button', text: /待审 1/ }))
  assert.ok(panel.find({ role: 'button', text: /Run 待处理 1/ }))
  assert.ok(panel.find({ text: /0 条 · Run \/ 工单另 1 项/ }))
  assert.ok(panel.find({ text: /Run \/ 工单区域有 1 项待处理/ }))
  assert.equal(panel.find({ role: 'button', text: /紧急/ }), null)

  await openRunSection(panel)
  assert.ok(panel.find({ text: /无主 Run/ }))
  assert.ok(panel.find({ text: /Run 没有绑定 Router/ }))
  assert.ok(panel.findAll({ text: '无 Router' }).length >= 1)

  const detailButtons = panel.findAll({ role: 'button', text: '详情' })
  assert.ok(detailButtons.length >= 1)
  const detailButton = detailButtons[detailButtons.length - 1]
  await panel.press(detailButton)
  await waitUntil(() => Boolean(panel!.find({ text: /无路由器 Run 详情内容/ })))
  assert.equal((detailInputs[0] as { taskId?: string } | undefined)?.taskId, undefined)
  assert.equal((detailInputs[0] as { messageId?: string } | undefined)?.messageId, undefined)

  await panel.select({ label: 'Run 筛选状态' }, 'no-router')
  assert.ok(panel.find({ text: /Run 没有绑定 Router/ }))
  await panel.select({ label: 'Run 筛选状态' }, 'urgent')
  assert.equal(panel.find({ text: /Run 没有绑定 Router/ }), null)
  assert.ok(panel.find({ text: /当前范围没有匹配的 Run \/ 工单/ }))
  assert.ok(panel.find({ role: 'button', text: /待审 1/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('top badges act as clickable views and auto-expand Run/工单 with urgent or pending filters', async () => {
  const snap = sampleSnapshot(false)
  const baseReview = snap.cards[0]
  snap.cards = [
    { ...baseReview, id: 'c-review', title: '待确认回复', needsDecision: false },
    { ...baseReview, id: 'c-urgent', title: '需要拍板的会话', needsDecision: true },
    runCard(),
    { ...snap.cards[1], id: 'c-working', bucket: 'working' }
  ]
  snap.counts = { review: 3, working: 1, done: 0 }
  snap.runSummary = {
    totalRuns: 1,
    activeTasks: 1,
    completedTasks: 1,
    blockedTasks: 1,
    failedTasks: 0,
    overduePendingTasks: 0,
    unansweredMessages: 1,
    noRouterRuns: 0,
    urgent: 2,
    todo: 3,
    truncated: false,
    omittedRuns: 0,
    omittedTasks: 0,
    omittedMessages: 0,
    omittedWorkspaces: 0,
    warnings: []
  }
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => sampleRunSnapshot(),
      'runs.doctor': () => sampleDoctorReport()
    }
  })
  panel = await mount(panelModule, { host })
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /待审 4/ })))

  assert.ok(panel.find({ role: 'button', text: /待审 4/ }))
  assert.ok(panel.find({ role: 'button', text: /紧急 2/ }))
  assert.ok(panel.find({ role: 'button', text: /Run 待处理 2/ }))
  assert.ok(panel.find({ role: 'button', text: /进行中 1/ }))
  assert.ok(panel.find({ role: 'button', text: '清理' }))

  // 待审 focuses the review queue and hides the working section.
  await panel.press({ role: 'button', text: /待审 4/ })
  assert.ok(panel.find({ type: 'Heading', text: '待我审查' }))
  assert.equal(panel.find({ type: 'Heading', text: '进行中' }), null)
  assert.ok(panel.find({ role: 'button', text: '显示全部' }))
  await panel.press({ role: 'button', text: '显示全部' })
  assert.equal(panel.find({ role: 'button', text: '显示全部' }), null)
  assert.ok(panel.find({ type: 'Heading', text: '进行中' }))

  // 紧急 shows urgent main cards and opens Run/工单 filtered to urgency (history excluded).
  await panel.press({ role: 'button', text: /紧急 2/ })
  assert.ok(panel.find({ type: 'Heading', text: '紧急项' }))
  assert.ok(panel.find({ type: 'Text', text: /需要拍板的会话/ }))
  assert.ok(panel.find({ type: 'Text', text: /合并登录修复/ }))
  assert.equal(panel.find({ type: 'Text', text: /已完成工单/ }), null)
  await panel.press({ role: 'button', text: '显示全部' })
  assert.ok(panel.find({ type: 'Heading', text: '待我审查' }))

  // Run 待处理 opens Run/工单 directly with history excluded.
  await panel.press({ role: 'button', text: /Run 待处理 2/ })
  assert.ok(panel.find({ type: 'Text', text: /合并登录修复/ }))
  assert.equal(panel.find({ type: 'Text', text: /已完成工单/ }), null)
  assert.equal(panel.find({ type: 'Heading', text: '待我审查' }), null)
  await panel.press({ role: 'button', text: '显示全部' })

  // 进行中 focuses the working section; clicking it again restores all.
  await panel.press({ role: 'button', text: /进行中 1/ })
  assert.ok(panel.find({ type: 'Heading', text: '进行中' }))
  assert.equal(panel.find({ type: 'Heading', text: '待我审查' }), null)
  assert.ok(panel.find({ type: 'Text', text: /自动化部署流水线重构/ }))
  await panel.press({ role: 'button', text: /进行中 1/ })
  assert.ok(panel.find({ type: 'Heading', text: '待我审查' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('workspace scope hides global urgent 20 and explains that other ranges still have urgent items', async () => {
  const recent = new Date().toISOString()
  const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
  const lostAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
  const mobileRun = scopedRun({
    runId: 'run_mobile_hidden',
    name: '移动端旧工单',
    workspace: 'wt-mobile',
    project: 'project_1',
    updatedAt: lostAt,
    tasks: [
      scopedTask('run_mobile_hidden', 't_lost', '当前范围已失联', 'blocked', lostAt),
      scopedTask('run_mobile_hidden', 't_old', '当前范围历史阻塞', 'blocked', old),
      scopedTask('run_mobile_hidden', 't_confirmed', '当前范围已确认', 'blocked', recent)
    ],
    workers: [
      scopedWorker('t_lost', 'ctx_t_lost', 'wt-mobile', {
        state: 'stopped',
        liveness: 'exited',
        updatedAt: lostAt
      })
    ]
  })
  const otherRun = scopedRun({
    runId: 'run_other',
    name: '其他范围紧急 Run',
    workspace: 'wt-other',
    project: 'project_2',
    updatedAt: recent,
    tasks: Array.from({ length: 20 }, (_, index) =>
      scopedTask('run_other', `t_other_${index}`, `其他范围紧急任务 ${index}`, 'blocked', recent)
    ),
    workers: [scopedWorker('t_other_0', 'ctx_t_other_0', 'wt-other', { liveness: 'live', state: 'in_progress' })]
  })
  const runSnap: RunBoardSnapshot = {
    ...scopedRunSnapshot([mobileRun, otherRun]),
    confirmedIds: [runTaskCardId('local', 'run_mobile_hidden', 't_confirmed')],
    dismissedIds: [runTaskCardId('local', 'run_mobile_hidden', 't_dismissed')]
  }
  const snap = sampleSnapshot(false)
  snap.cards = []
  snap.counts = { review: 0, working: 0, done: 0 }
  snap.workspaces = [
    { name: 'orca-feishu-mobile-dashboard', repo: 'mobile-dashboard', reviewCount: 0, workingCount: 0 },
    { name: 'other-workspace', repo: 'other', reviewCount: 0, workingCount: 0 }
  ]
  snap.hosts = [{ key: 'local', name: '本机', kind: 'local', reviewCount: 0, workingCount: 0, error: null }]
  snap.runSummary = {
    totalRuns: 2,
    activeTasks: 0,
    completedTasks: 0,
    blockedTasks: 20,
    failedTasks: 0,
    overduePendingTasks: 0,
    unansweredMessages: 0,
    noRouterRuns: 0,
    urgent: 20,
    todo: 11,
    truncated: false,
    omittedRuns: 0,
    omittedTasks: 0,
    omittedMessages: 0,
    omittedWorkspaces: 0,
    warnings: []
  }
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => runSnap,
      'runs.doctor': () => sampleDoctorReport()
    }
  })

  panel = await mount(panelModule, { host })
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /紧急 20/ })))
  assert.ok(panel.find({ role: 'button', text: /待审 20/ }))
  assert.ok(panel.find({ role: 'button', text: /Run 待处理 20/ }))
  assert.ok(panel.find({ text: /待我审查 0 \+ Run \/ 工单 20/ }))

  await panel.press({ role: 'button', text: /紧急 20/ })
  assert.equal(panel.findAll({ text: /其他范围紧急任务 \d+/ }).length, 20)
  assert.equal(panel.find({ text: /当前范围已失联/ }), null)
  assert.equal(panel.find({ text: /当前范围历史阻塞/ }), null)
  assert.equal(panel.find({ text: /当前范围已确认/ }), null)

  await panel.select({ label: '筛选工作区' }, 'orca-feishu-mobile-dashboard')
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /紧急 0/ })))
  assert.equal(panel.find({ role: 'button', text: /紧急 20/ }), null)
  assert.ok(panel.find({ text: /当前范围没有紧急项/ }))
  assert.ok(panel.find({ text: /其他范围还有 20 项紧急/ }))
  assert.ok(panel.find({ role: 'button', text: /显示全部范围（20）/ }))
  assert.equal(panel.valueOf({ label: 'Run 筛选工作区' }), 'orca-feishu-mobile-dashboard')
  assert.equal(panel.findAll({ text: /其他范围紧急任务 \d+/ }).length, 0)

  await panel.press({ role: 'button', text: /显示全部范围（20）/ })
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /紧急 20/ })))
  assert.equal(panel.valueOf({ label: 'Run 筛选工作区' }), '__all__')
  assert.equal(panel.findAll({ text: /其他范围紧急任务 \d+/ }).length, 20)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('current-scope badges, Run header and quick views all match the exact visible rows', async () => {
  const recent = new Date().toISOString()
  const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
  const lostAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
  const baseMessage = sampleRun().messages[0]
  const currentRun = scopedRun({
    runId: 'run_current',
    name: '当前工作区 Run',
    workspace: 'wt-mobile',
    project: 'project_1',
    updatedAt: recent,
    tasks: [
      scopedTask('run_current', 't_blocked_1', '范围阻塞一', 'blocked', recent, {
        dispatchId: 'ctx_t_blocked_1'
      }),
      scopedTask('run_current', 't_blocked_2', '范围阻塞二', 'blocked', recent),
      scopedTask('run_current', 't_failed', '范围失败一', 'failed', recent),
      scopedTask('run_current', 't_overdue', '范围到期一', 'pending', recent)
    ],
    messages: [
      {
        ...baseMessage,
        id: 'msg_unanswered',
        to: 'run:run_current',
        subject: '范围待回复',
        body: '需要回复',
        taskId: 't_blocked_1',
        dispatchId: 'ctx_t_blocked_1',
        unread: true,
        replied: false,
        createdAt: recent
      }
    ],
    workers: [
      scopedWorker('t_blocked_1', 'ctx_t_blocked_1', 'wt-mobile', {
        liveness: 'live',
        state: 'in_progress'
      })
    ]
  })
  const hiddenRun = scopedRun({
    runId: 'run_hidden',
    name: '隐藏项 Run',
    workspace: 'wt-mobile',
    project: 'project_1',
    updatedAt: lostAt,
    tasks: [
      scopedTask('run_hidden', 't_lost', '范围失联', 'blocked', lostAt),
      scopedTask('run_hidden', 't_old', '范围历史', 'blocked', old),
      scopedTask('run_hidden', 't_confirmed', '范围已确认', 'blocked', recent)
    ],
    workers: [
      scopedWorker('t_lost', 'ctx_t_lost', 'wt-mobile', {
        liveness: 'exited',
        state: 'stopped',
        updatedAt: lostAt
      })
    ]
  })
  const otherRun = scopedRun({
    runId: 'run_other',
    name: '其他工作区 Run',
    workspace: 'wt-other',
    project: 'project_2',
    updatedAt: recent,
    tasks: [scopedTask('run_other', 't_other', '其他范围阻塞', 'blocked', recent)],
    workers: [scopedWorker('t_other', 'ctx_t_other', 'wt-other', { liveness: 'live', state: 'in_progress' })]
  })
  const remoteRun = scopedRun({
    runId: 'run_remote',
    name: '远端 Run',
    host: 'cndev',
    hostName: 'cndev',
    workspace: 'wt-remote',
    project: 'project_3',
    updatedAt: recent,
    tasks: [scopedTask('run_remote', 't_remote', '远端范围阻塞', 'blocked', recent)],
    workers: [scopedWorker('t_remote', 'ctx_t_remote', 'wt-remote', { liveness: 'live', state: 'in_progress' })]
  })
  const runSnap: RunBoardSnapshot = {
    ...scopedRunSnapshot([currentRun, hiddenRun, otherRun, remoteRun]),
    confirmedIds: [runTaskCardId('local', 'run_hidden', 't_confirmed')]
  }
  const snap = sampleSnapshot(false)
  const baseReview = snap.cards[0]
  snap.cards = [
    { ...baseReview, id: 'c-review', workspace: 'orca-feishu-mobile-dashboard', title: '范围待审对话' },
    {
      ...baseReview,
      id: 'c-urgent',
      workspace: 'orca-feishu-mobile-dashboard',
      title: '范围拍板',
      needsDecision: true
    },
    {
      ...baseReview,
      id: 'c-other',
      workspace: 'other-workspace',
      title: '其他范围拍板',
      needsDecision: true
    }
  ]
  snap.counts = { review: 3, working: 0, done: 0 }
  snap.workspaces = [
    { name: 'orca-feishu-mobile-dashboard', repo: 'mobile-dashboard', reviewCount: 2, workingCount: 0 },
    { name: 'other-workspace', repo: 'other', reviewCount: 1, workingCount: 0 },
    { name: 'remote-workspace', repo: 'remote', reviewCount: 0, workingCount: 0 }
  ]
  snap.hosts = [
    { key: 'local', name: '本机', kind: 'local', reviewCount: 3, workingCount: 0, error: null },
    { key: 'cndev', name: 'cndev', kind: 'remote', reviewCount: 0, workingCount: 0, error: null }
  ]
  snap.runSummary = {
    totalRuns: 4,
    activeTasks: 0,
    completedTasks: 0,
    blockedTasks: 3,
    failedTasks: 1,
    overduePendingTasks: 1,
    unansweredMessages: 1,
    noRouterRuns: 0,
    urgent: 99,
    todo: 99,
    truncated: false,
    omittedRuns: 0,
    omittedTasks: 0,
    omittedMessages: 0,
    omittedWorkspaces: 0,
    warnings: []
  }
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => runSnap,
      'runs.doctor': () => sampleDoctorReport()
    }
  })

  panel = await mount(panelModule, { host })
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /待审 10/ })))
  assert.ok(panel.find({ role: 'button', text: /紧急 8/ }))
  assert.ok(panel.find({ role: 'button', text: /Run 待处理 7/ }))
  await panel.select({ label: '筛选工作区' }, 'orca-feishu-mobile-dashboard')
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /待审 7/ })))
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /紧急 5/ })))
  assert.ok(panel.find({ role: 'button', text: /Run 待处理 5/ }))
  assert.ok(panel.find({ text: /待我审查 2 \+ Run \/ 工单 5/ }))
  await openRunSection(panel)
  assert.equal(panel.valueOf({ label: 'Run 筛选工作区' }), 'orca-feishu-mobile-dashboard')

  await panel.select({ label: '筛选主机' }, 'cndev')
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /待审 1/ })))
  assert.equal(panel.find({ role: 'button', text: /紧急 5/ }), null)
  assert.ok(panel.find({ role: 'button', text: /紧急 1/ }))
  assert.ok(panel.find({ role: 'button', text: /Run 待处理 1/ }))
  assert.equal(panel.valueOf({ label: 'Run 筛选工作区' }), '__all__')
  await panel.select({ label: '筛选主机' }, 'local')
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /待审 7/ })))
  assert.ok(panel.find({ role: 'button', text: /紧急 5/ }))

  await panel.press({ role: 'button', text: /紧急 5/ })
  assert.ok(panel.find({ type: 'Heading', text: '紧急项' }))
  assert.ok(panel.find({ role: 'button', text: '待处理 5' }))
  assert.ok(panel.find({ role: 'button', text: '阻塞 2' }))
  assert.ok(panel.find({ role: 'button', text: '失败 1' }))
  assert.ok(panel.find({ role: 'button', text: '到期复查 1' }))
  assert.ok(panel.find({ type: 'Text', text: /范围拍板/ }))
  assert.equal(panel.findAll({ text: /范围(阻塞一|阻塞二|失败一|到期一)/ }).length, 4)
  assert.equal(panel.find({ text: /范围待回复/ }), null)
  assert.equal(panel.find({ text: /范围失联/ }), null)
  assert.equal(panel.find({ text: /范围历史/ }), null)
  assert.equal(panel.find({ text: /范围已确认/ }), null)
  assert.equal(panel.find({ text: /其他范围阻塞/ }), null)
  assert.equal(panel.find({ text: /远端范围阻塞/ }), null)

  // A Run-local status filter must not blank the top urgent / pending quick views.
  await panel.press({ role: 'button', text: '失败 1' })
  assert.ok(panel.find({ text: /范围失败一/ }))
  assert.equal(panel.find({ text: /范围阻塞一/ }), null)
  await panel.press({ role: 'button', text: /Run 待处理 5/ })
  await waitUntil(() => Boolean(panel!.find({ text: /范围待回复/ })))
  assert.equal(panel.findAll({ text: /范围(阻塞一|阻塞二|失败一|到期一)/ }).length, 4)
  assert.ok(panel.find({ role: 'button', text: '待处理 5' }))
  assert.equal(panel.find({ text: /范围失联/ }), null)
  assert.equal(panel.find({ text: /范围已确认/ }), null)

  await panel.press({ role: 'button', text: /待审 7/ })
  await waitUntil(() => Boolean(panel!.find({ type: 'Heading', text: '待我审查' })))
  assert.ok(panel.find({ text: /范围待审对话/ }))
  assert.ok(panel.find({ text: /范围拍板/ }))
  assert.ok(panel.find({ text: /范围待回复/ }))
  assert.equal(panel.findAll({ text: /范围(阻塞一|阻塞二|失败一|到期一)/ }).length, 4)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('清理 button archives cleanable items and reports both cleaned and empty results', async () => {
  const snap = sampleSnapshot(false)
  snap.cards = [...snap.cards, runCard()]
  snap.counts = { review: 2, working: 1, done: 1 }
  snap.runSummary = {
    totalRuns: 1,
    activeTasks: 1,
    completedTasks: 1,
    blockedTasks: 1,
    failedTasks: 0,
    overduePendingTasks: 0,
    unansweredMessages: 1,
    noRouterRuns: 0,
    urgent: 1,
    todo: 2,
    truncated: false,
    omittedRuns: 0,
    omittedTasks: 0,
    omittedMessages: 0,
    omittedWorkspaces: 0,
    warnings: []
  }
  const afterClean = {
    ...snap,
    cards: snap.cards.filter((card) => card.id !== 'runcard::local::run_1::task::t_blocked'),
    counts: { review: 1, working: 1, done: 1 },
    runSummary: { ...snap.runSummary!, urgent: 0, todo: 1, blockedTasks: 0 }
  }
  let cleanCalls = 0
  let cleaned = false
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () =>
        cleaned ? { ...sampleRunSnapshot(), runs: [] } : sampleRunSnapshot(),
      'runs.doctor': () => sampleDoctorReport(),
      'runs.clean': () => {
        cleanCalls += 1
        cleaned = true
        if (cleanCalls === 1) {
          return { ok: true, cleaned: 2, message: '已清理 2 项', snapshot: afterClean }
        }
        return { ok: true, cleaned: 0, message: '没有可清理的项', snapshot: afterClean }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /待审 3/ })))

  await panel.press({ role: 'button', text: '清理' })
  assert.equal(cleanCalls, 1)
  assert.ok(panel.find({ text: /已清理 2 项/ }))
  assert.ok(panel.find({ text: /待审 1/ }))

  await panel.press({ role: 'button', text: '清理' })
  assert.equal(cleanCalls, 2)
  assert.ok(panel.find({ text: /没有可清理的项/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('labels remote/Bot cards, filters by host, and surfaces host sync warnings', async () => {
  const snap = sampleSnapshot(false)
  snap.hosts = [
    { key: 'local', name: '本机', kind: 'local', reviewCount: 1, workingCount: 1, error: null },
    { key: 'cndev', name: 'cndev', kind: 'remote', sshTarget: 'cndev', reviewCount: 1, workingCount: 0, error: null },
    {
      key: 'homelab',
      name: 'homelab',
      kind: 'remote',
      sshTarget: 'homelab',
      reviewCount: 0,
      workingCount: 0,
      error: 'SSH 隧道未连接（homelab）'
    }
  ]
  snap.warnings = ['远端主机「homelab」同步失败：SSH 隧道未连接（homelab）']
  snap.cards.push({
    id: 'cndev::r1',
    kind: 'chat',
    agent: 'omp',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    env: 'cndev',
    hostName: 'cndev',
    isBotChat: true,
    worktreeId: '',
    workspace: 'cndev-work',
    repo: 'Bots',
    paneKey: '',
    title: '远端 Bot 对话',
    replyPreview: '远端已完成，等待确认。',
    updatedAt: 1796400200000,
    reviewSinceAt: 1796400200000,
    completedAt: null
  })
  snap.counts = { review: 2, working: 1, done: 1 }

  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })
  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ text: /部分主机同步异常/ }))
  assert.ok(panel.find({ text: /远端主机「homelab」同步失败/ }))
  assert.ok(panel.find({ text: /cndev \/ cndev-work/ }))
  assert.ok(panel.find({ text: 'Bot' }))

  await panel.select({ label: '筛选主机' }, 'cndev')
  assert.ok(panel.find({ text: /远端 Bot 对话/ }))
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)

  await panel.select({ label: '筛选主机' }, 'local')
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /远端 Bot 对话/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

function sampleRun(): RunView {
  return {
    runId: 'run_1',
    name: '登录修复',
    objective: '修复登录问题',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_1',
    canReassess: true,
    activeTaskCount: 1,
    tasks: [
      {
        id: 't_blocked',
        runId: 'run_1',
        title: '合并登录修复',
        status: 'blocked',
        spec: '完整 spec 内容',
        result: '问题：是否合并？',
        resultTitle: '等待确认',
        resultSource: 'worker_report',
        dependencies: [],
        updatedAt: '2026-12-17T03:10:00Z',
        dispatchId: 'ctx_b',
        assignee: '',
        blockedQuestion: '问题：是否合并？'
      },
      {
        id: 't_done',
        runId: 'run_1',
        title: '已完成工单',
        status: 'completed',
        spec: '',
        result: '全部完成',
        resultTitle: '',
        resultSource: '',
        dependencies: [],
        updatedAt: '2026-12-17T02:00:00Z',
        dispatchId: 'ctx_done',
        assignee: ''
      }
    ],
    workers: [
      {
        dispatchId: 'ctx_b',
        taskId: 't_blocked',
        state: 'in_progress',
        liveness: 'live',
        activity: 'working',
        agent: 'codex',
        agentSource: '派发记录',
        terminal: 'term_b',
        terminalState: 'active',
        workspace: 'wt-1',
        hostId: 'local',
        updatedAt: ''
      }
    ],
    messages: [
      {
        id: 'msg_1',
        from: 'structworker_b',
        to: 'run:run_1',
        subject: '确认合并',
        body: '是否合并？',
        type: 'question',
        createdAt: '2026-12-17T03:11:00Z',
        unread: true,
        deliveredAt: '2026-12-17T03:11:01Z',
        delivered: true,
        taskId: 't_blocked',
        dispatchId: 'ctx_b',
        threadId: '',
        replied: false,
        source: '',
        systemReceipt: false
      }
    ],
    updatedAt: '2026-12-17T03:10:00Z',
    host: 'local',
    hostName: '本机'
  }
}

function sampleRunSnapshot(): RunBoardSnapshot {
  return {
    runs: [sampleRun()],
    workspaces: [
      { id: 'wt-1', name: '前端改版', path: '/repo', project: 'project_1', projectName: 'Acme', host: 'local' }
    ],
    projects: [{ id: 'project_1', name: 'Acme', host: 'local' }],
    agents: [{ id: 'codex', name: 'Codex', host: 'local' }],
    stats: {
      totalRuns: 1,
      totalTasks: 2,
      completedTasks: 1,
      activeTasks: 1,
      blockedTasks: 1,
      failedTasks: 0,
      overduePendingTasks: 0,
      actionableMessages: 1,
      noRouterRuns: 0,
      byRun: [{ key: 'run_1', label: '登录修复', count: 1 }],
      byProject: [{ key: 'project_1', label: 'Acme', count: 1 }],
      byWorkspace: [{ key: 'wt-1', label: '前端改版', count: 1 }],
      byAgent: [{ key: 'codex', label: 'codex', count: 1 }]
    },
    more: false,
    warnings: [],
    cache: {
      truncated: true,
      omittedRuns: 2,
      omittedTasks: 4,
      omittedMessages: 3,
      omittedWorkers: 1,
      omittedWorkspaces: 1,
      omittedProjects: 0,
      omittedWarnings: 0
    },
    refreshedAt: 1796400100000
  }
}

function sampleBadgeRunSnapshot(): RunBoardSnapshot {
  const now = Date.now()
  const recent = new Date(now - 5 * 60 * 1000).toISOString()
  const old = new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString()
  const baseTask = (overrides: Partial<RunView['tasks'][number]>): RunView['tasks'][number] => ({
    id: 'task',
    runId: 'run_badge_1',
    title: '任务',
    status: 'blocked',
    spec: '',
    result: '',
    resultTitle: '',
    resultSource: '',
    dependencies: [],
    updatedAt: recent,
    dispatchId: '',
    assignee: '',
    ...overrides
  })
  const run1: RunView = {
    runId: 'run_badge_1',
    name: '徽章筛选 Run',
    objective: '验证徽章筛选',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_1',
    canReassess: true,
    activeTaskCount: 1,
    tasks: [
      baseTask({
        id: 't_blocked',
        title: '阻塞中的任务',
        status: 'blocked',
        result: '问题：要处理吗？',
        resultTitle: '等待确认',
        blockedQuestion: '问题：要处理吗？',
        dispatchId: 'ctx_b'
      }),
      baseTask({
        id: 't_failed',
        title: '失败的任务',
        status: 'failed',
        result: 'boom',
        dispatchId: 'ctx_f'
      }),
      baseTask({
        id: 't_overdue',
        title: '到期复查任务',
        status: 'pending',
        result: '复查：2020-01-01',
        reviewDate: '2020-01-01',
        dispatchId: 'ctx_o'
      }),
      baseTask({
        id: 't_active',
        title: '活动中的任务',
        status: 'dispatched',
        result: '正在执行',
        dispatchId: 'ctx_a'
      }),
      baseTask({
        id: 't_done',
        title: '已完成的任务',
        status: 'completed',
        result: '全部完成',
        dispatchId: 'ctx_d'
      })
    ],
    workers: [],
    messages: [
      {
        id: 'msg_pending',
        from: 'structworker_b',
        to: 'run:run_badge_1',
        subject: '待回复消息',
        body: '需要回复吗？',
        type: 'question',
        createdAt: recent,
        unread: true,
        deliveredAt: recent,
        delivered: true,
        taskId: 't_blocked',
        dispatchId: 'ctx_b',
        threadId: '',
        replied: false,
        source: '',
        systemReceipt: false
      }
    ],
    updatedAt: recent,
    host: 'local',
    hostName: '本机'
  }
  const run2: RunView = {
    runId: 'run_badge_2',
    name: '第二个 Run',
    objective: '验证活动筛选',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_2',
    canReassess: true,
    activeTaskCount: 1,
    tasks: [
      baseTask({
        id: 't_ready',
        runId: 'run_badge_2',
        title: '就绪任务',
        status: 'ready',
        result: '等待派发'
      })
    ],
    workers: [],
    messages: [],
    updatedAt: recent,
    host: 'local',
    hostName: '本机'
  }
  const run3: RunView = {
    runId: 'run_badge_3',
    name: '旧 Run',
    objective: '历史阻塞',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_3',
    canReassess: true,
    activeTaskCount: 0,
    tasks: [
      baseTask({
        id: 't_history_blocked',
        runId: 'run_badge_3',
        title: '历史阻塞任务',
        status: 'blocked',
        result: '问题：旧问题？',
        blockedQuestion: '问题：旧问题？',
        updatedAt: old
      })
    ],
    workers: [],
    messages: [],
    updatedAt: old,
    host: 'local',
    hostName: '本机'
  }
  return {
    runs: [run1, run2, run3],
    workspaces: [
      { id: 'wt-1', name: '前端改版', path: '/repo', project: 'project_1', projectName: 'Acme', host: 'local' }
    ],
    projects: [{ id: 'project_1', name: 'Acme', host: 'local' }],
    agents: [{ id: 'codex', name: 'Codex', host: 'local' }],
    stats: {
      totalRuns: 3,
      totalTasks: 7,
      completedTasks: 1,
      activeTasks: 2,
      blockedTasks: 1,
      failedTasks: 1,
      overduePendingTasks: 1,
      actionableMessages: 1,
      noRouterRuns: 0,
      byRun: [{ key: 'run_badge_1', label: '徽章筛选 Run', count: 1 }],
      byProject: [{ key: 'project_1', label: 'Acme', count: 1 }],
      byWorkspace: [{ key: 'wt-1', label: '前端改版', count: 1 }],
      byAgent: [{ key: 'codex', label: 'codex', count: 1 }]
    },
    more: false,
    warnings: [],
    refreshedAt: now
  }
}

function scopedTask(
  runId: string,
  id: string,
  title: string,
  status: 'blocked' | 'failed' | 'pending' | 'dispatched' | 'completed',
  updatedAt: string,
  overrides: Partial<RunView['tasks'][number]> = {}
): RunView['tasks'][number] {
  return {
    id,
    runId,
    title,
    status,
    spec: '',
    result:
      status === 'blocked'
        ? '问题：需要确认？'
        : status === 'failed'
          ? '执行失败'
          : status === 'pending'
            ? '复查：2020-01-01'
            : '',
    resultTitle: '',
    resultSource: '',
    dependencies: [],
    updatedAt,
    dispatchId: `ctx_${id}`,
    assignee: '',
    ...(status === 'blocked' ? { blockedQuestion: '问题：需要确认？' } : {}),
    ...(status === 'pending' ? { reviewDate: '2020-01-01' } : {}),
    ...overrides
  }
}

function scopedWorker(
  taskId: string,
  dispatchId: string,
  workspace: string,
  overrides: Partial<RunView['workers'][number]> = {}
): RunView['workers'][number] {
  return {
    dispatchId,
    taskId,
    state: 'in_progress',
    liveness: 'live',
    activity: 'working',
    agent: 'codex',
    agentSource: '派发记录',
    terminal: `term_${taskId}`,
    terminalState: 'active',
    workspace,
    hostId: 'local',
    updatedAt: '',
    ...overrides
  }
}

function scopedRun(input: {
  runId: string
  name?: string
  host?: string
  hostName?: string
  workspace?: string
  project?: string
  handle?: string
  updatedAt?: string
  tasks: RunView['tasks']
  messages?: RunView['messages']
  workers?: RunView['workers']
}): RunView {
  const base = sampleRun()
  const updatedAt = input.updatedAt ?? new Date().toISOString()
  const project = input.project ?? 'project_1'
  const handle = input.handle ?? `orca_session_id:router_${input.runId}`
  return {
    ...base,
    runId: input.runId,
    name: input.name ?? input.runId,
    objective: input.name ?? input.runId,
    project,
    projectName:
      project === 'project_2' ? 'Other' : project === 'project_3' ? 'Remote' : 'Mobile',
    handle,
    canReassess: handle !== '',
    activeTaskCount: input.tasks.filter((task) =>
      ['pending', 'ready', 'dispatched'].includes(task.status)
    ).length,
    tasks: input.tasks,
    workers: input.workers ?? [],
    messages: input.messages ?? [],
    updatedAt,
    host: input.host ?? 'local',
    hostName: input.hostName ?? (input.host === 'cndev' ? 'cndev' : '本机')
  }
}

function scopedRunSnapshot(runs: RunView[]): RunBoardSnapshot {
  return {
    ...emptyRunBoardSnapshot(Date.now()),
    runs,
    workspaces: [
      {
        id: 'wt-mobile',
        name: 'orca-feishu-mobile-dashboard',
        path: '/repo/mobile',
        project: 'project_1',
        projectName: 'Mobile',
        host: 'local'
      },
      {
        id: 'wt-other',
        name: 'other-workspace',
        path: '/repo/other',
        project: 'project_2',
        projectName: 'Other',
        host: 'local'
      },
      {
        id: 'wt-remote',
        name: 'remote-workspace',
        path: '/repo/remote',
        project: 'project_3',
        projectName: 'Remote',
        host: 'cndev'
      }
    ],
    projects: [
      { id: 'project_1', name: 'Mobile', host: 'local' },
      { id: 'project_2', name: 'Other', host: 'local' },
      { id: 'project_3', name: 'Remote', host: 'cndev' }
    ],
    agents: [
      { id: 'codex', name: 'Codex', host: 'local' },
      { id: 'codex', name: 'Codex', host: 'cndev' }
    ],
    stats: { ...emptyRunBoardSnapshot(0).stats, totalRuns: runs.length }
  }
}

function sampleConfirmRunSnapshot(): RunBoardSnapshot {
  const now = Date.now()
  const recent = new Date(now - 5 * 60 * 1000).toISOString()
  const task = (
    id: string,
    title: string,
    status: string,
    result: string,
    dispatchId: string
  ): RunView['tasks'][number] => ({
    id,
    runId: 'run_confirm',
    title,
    status,
    spec: '',
    result,
    resultTitle: '',
    resultSource: '',
    dependencies: [],
    updatedAt: recent,
    dispatchId,
    assignee: '',
    ...(status === 'blocked' ? { blockedQuestion: result } : {})
  })
  const run: RunView = {
    runId: 'run_confirm',
    name: '确认 Run',
    objective: '验证确认完成',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_confirm',
    canReassess: true,
    activeTaskCount: 1,
    tasks: [
      task('t_blocked', '待确认阻塞', 'blocked', '问题：确认吗？', 'ctx_b'),
      task('t_active', '进行中任务', 'dispatched', '正在执行', 'ctx_a')
    ],
    workers: [
      {
        dispatchId: 'ctx_b',
        taskId: 't_blocked',
        state: 'in_progress',
        liveness: 'live',
        activity: 'working',
        agent: 'codex',
        agentSource: '',
        terminal: 'term_b',
        terminalState: 'active',
        workspace: 'wt-1',
        hostId: 'local',
        updatedAt: ''
      },
      {
        dispatchId: 'ctx_a',
        taskId: 't_active',
        state: 'in_progress',
        liveness: 'live',
        activity: 'working',
        agent: 'codex',
        agentSource: '',
        terminal: 'term_a',
        terminalState: 'active',
        workspace: 'wt-1',
        hostId: 'local',
        updatedAt: ''
      }
    ],
    messages: [
      {
        id: 'msg_confirm',
        from: 'structworker_b',
        to: 'run:run_confirm',
        subject: '待回复消息',
        body: '要回复吗？',
        type: 'question',
        createdAt: recent,
        unread: true,
        deliveredAt: recent,
        delivered: true,
        taskId: 't_blocked',
        dispatchId: 'ctx_b',
        threadId: '',
        replied: false,
        source: '',
        systemReceipt: false
      }
    ],
    updatedAt: recent,
    host: 'local',
    hostName: '本机'
  }
  return {
    runs: [run],
    workspaces: [
      { id: 'wt-1', name: '前端改版', path: '/repo', project: 'project_1', projectName: 'Acme', host: 'local' }
    ],
    projects: [{ id: 'project_1', name: 'Acme', host: 'local' }],
    agents: [{ id: 'codex', name: 'Codex', host: 'local' }],
    stats: {
      totalRuns: 1,
      totalTasks: 2,
      completedTasks: 0,
      activeTasks: 1,
      blockedTasks: 1,
      failedTasks: 0,
      overduePendingTasks: 0,
      actionableMessages: 1,
      noRouterRuns: 0,
      byRun: [],
      byProject: [],
      byWorkspace: [],
      byAgent: []
    },
    more: false,
    warnings: [],
    refreshedAt: now
  }
}

function sampleLostRunSnapshot(): RunBoardSnapshot {
  const now = Date.now()
  const recent = new Date(now - 2 * 60 * 60 * 1000).toISOString()
  const run: RunView = {
    runId: 'run_lost_remote',
    name: '旧 cndev Run',
    objective: '旧的远端阻塞任务',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_remote',
    canReassess: true,
    activeTaskCount: 0,
    tasks: [
      {
        id: 't_lost',
        runId: 'run_lost_remote',
        title: '旧 cndev 工单',
        status: 'blocked',
        spec: '',
        result: '问题：还要继续吗？',
        resultTitle: '等待确认',
        resultSource: 'worker_report',
        dependencies: [],
        updatedAt: recent,
        dispatchId: 'ctx_lost',
        assignee: '',
        blockedQuestion: '问题：还要继续吗？'
      }
    ],
    workers: [
      {
        dispatchId: 'ctx_lost',
        taskId: 't_lost',
        state: 'stopped',
        liveness: 'exited',
        activity: '',
        agent: 'codex',
        agentSource: '派发记录',
        terminal: 'structworker_lost',
        terminalState: 'released',
        workspace: 'wt-lost',
        hostId: 'cndev',
        updatedAt: recent
      }
    ],
    messages: [],
    updatedAt: recent,
    host: 'cndev',
    hostName: 'cndev'
  }
  return {
    ...emptyRunBoardSnapshot(now),
    runs: [run],
    workspaces: [
      { id: 'wt-lost', name: '旧工作区', path: '/repo', project: 'project_1', projectName: 'Acme', host: 'cndev' }
    ],
    projects: [{ id: 'project_1', name: 'Acme', host: 'cndev' }],
    agents: [{ id: 'codex', name: 'Codex', host: 'cndev' }],
    stats: {
      totalRuns: 1,
      totalTasks: 1,
      completedTasks: 0,
      activeTasks: 0,
      blockedTasks: 0,
      failedTasks: 0,
      overduePendingTasks: 0,
      actionableMessages: 0,
      noRouterRuns: 0,
      byRun: [],
      byProject: [],
      byWorkspace: [],
      byAgent: []
    }
  }
}

function sampleDoctorReport(): DoctorReport {
  return {
    ok: true,
    checkedAt: '2026-12-17T04:00:00.000Z',
    cliVersion: '1.4.312',
    runtimeVersion: '1.4.312',
    contractOk: true,
    manifest: {
      version: '0.2.1',
      engines: '>=1.4.248',
      requiredVersion: '1.4.248',
      compatible: true
    },
    bundle: { applicable: false, version: '', ok: true, skills: [] },
    storage: { schemaVersion: 1, supported: 1, readOnly: false },
    host: { api: { major: 1, minor: 10 }, available: ['workspace.open'], missing: [] },
    warnings: [],
    errors: []
  }
}

function sampleDetail(overrides: Partial<RunDetail> = {}): RunDetail {
  const run = sampleRun()
  return {
    host: 'local',
    runId: 'run_1',
    taskId: 't_blocked',
    dispatchId: 'ctx_b',
    run: {
      runId: 'run_1',
      name: '登录修复',
      objective: '修复登录问题',
      project: 'project_1',
      projectName: 'Acme',
      handle: run.handle,
      canReassess: true,
      updatedAt: run.updatedAt,
      host: 'local',
      hostName: '本机'
    },
    task: run.tasks[0],
    workers: run.workers,
    spec: '完整 spec 内容',
    result: '问题：是否合并？',
    messages: run.messages,
    source: 'transcript · 最近一轮',
    text: 'user：任务输入\\n\\nassistant：执行结果',
    cursor: '',
    limited: false,
    warnings: [],
    ...overrides
  }
}

function runCard(): ReviewCard {
  return {
    id: 'runcard::local::run_1::task::t_blocked',
    kind: 'task',
    source: 'task',
    agent: 'codex',
    rawState: 'blocked',
    bucket: 'review',
    needsDecision: true,
    activeChildCount: 0,
    waitingForChildren: false,
    env: 'local',
    hostName: '本机',
    isBotChat: false,
    worktreeId: '',
    workspace: '前端改版',
    repo: 'Acme',
    paneKey: '',
    title: '合并登录修复',
    replyPreview: '问题：是否合并？',
    updatedAt: 1796400000000,
    reviewSinceAt: 1796400000000,
    completedAt: null,
    runId: 'run_1',
    runName: '登录修复',
    taskId: 't_blocked',
    dispatchId: 'ctx_b',
    ticketStatus: 'blocked',
    taskStatus: 'blocked',
    blockedQuestion: '问题：是否合并？',
    canReassess: true
  }
}

test('shows Run/工单 in a secondary collapsible section with cache, grouping, scan and doctor controls', async () => {
  const snap = sampleSnapshot(false)
  snap.cards.push(runCard())
  snap.counts = { review: 2, working: 1, done: 1 }
  snap.runSummary = {
    totalRuns: 1,
    activeTasks: 1,
    completedTasks: 1,
    blockedTasks: 1,
    failedTasks: 0,
    overduePendingTasks: 0,
    unansweredMessages: 1,
    noRouterRuns: 0,
    urgent: 2,
    todo: 2,
    truncated: true,
    omittedRuns: 2,
    omittedTasks: 4,
    omittedMessages: 3,
    omittedWorkspaces: 1,
    warnings: []
  }
  let scanCalls = 0
  let doctorCalls = 0
  const scanResult: ScanResult = {
    ok: true,
    scannedAt: '2026-12-17T04:00:00.000Z',
    summary: {
      blocked: 1,
      unanswered: 1,
      overduePending: 0,
      failed: 0,
      noRouter: 0,
      total: 2,
      items: [
        {
          kind: 'blocked',
          key: 'runcard::local::run_1::task::t_blocked',
          host: 'local',
          runId: 'run_1',
          taskId: 't_blocked',
          title: '合并登录修复',
          detail: '问题：是否合并？'
        }
      ],
      itemsTruncated: false
    },
    notified: {},
    notificationCount: 0,
    warnings: [],
    reason: 'manual'
  }
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => sampleRunSnapshot(),
      'runs.doctor': () => {
        doctorCalls += 1
        return sampleDoctorReport()
      },
      'runs.scan': () => {
        scanCalls += 1
        return scanResult
      }
    }
  })

  panel = await mount(panelModule, { host })

  // Main review queue stays clean: the run card is not mixed into 待我审查.
  assert.equal(panel.find({ type: 'Text', text: /合并登录修复/ }), null)
  assert.equal(panel.find({ type: 'Text', text: /登录修复/ }), null)
  assert.equal(panel.findAll({ role: 'button', text: '确认完成' }).length, 1)

  // Run / ticket area and its scan/doctor controls live in secondary collapsibles.
  await openRunSection(panel)
  assert.ok(panel.find({ text: /Run \/ 工单/ }))
  assert.equal(panel.find({ role: 'button', text: '立即扫描' }), null)
  await openScanSection(panel)
  assert.ok(panel.find({ text: /控制面正常/ }))
  assert.ok(panel.find({ text: /缓存已裁剪/ }))
  assert.ok(panel.find({ text: /显示 1 \/ 共 3 个 Run/ }))
  assert.ok(panel.find({ text: /另有 1 个工作区已省略/ }))
  assert.ok(panel.find({ text: /已完成统计：\s*1\s*项/ }))
  assert.ok(panel.find({ text: /合并登录修复/ }))
  assert.ok(panel.find({ text: /登录修复/ }))
  assert.ok(panel.findAll({ text: '工单' }).length >= 1)
  assert.ok(panel.findAll({ role: 'button', text: '确认完成' }).length >= 2)

  assert.ok(panel.find({ text: /控制面正常/ }))
  // Scan now updates the summary.
  await panel.press({ role: 'button', text: '立即扫描' })
  assert.equal(scanCalls, 1)
  assert.ok(panel.find({ text: /阻塞 1/ }))
  assert.ok(panel.find({ text: /待回复 1/ }))

  // Run doctor refreshes and renders manifest/storage/host details.
  await panel.press({ role: 'button', text: '运行诊断' })
  assert.ok(doctorCalls >= 2)
  assert.ok(panel.find({ text: /manifest 0\.2\.1/ }))
  assert.ok(panel.find({ text: /storage schema\s*1\s*\/\s*1/ }))

  // Status filter narrows rows; grouping select changes group header.
  await panel.select({ label: 'Run 筛选状态' }, 'blocked')
  assert.ok(panel.find({ text: /合并登录修复/ }))
  await panel.select({ label: 'Run 分组' }, 'project')
  assert.ok(panel.find({ text: /Acme/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('Run / 工单 header badges filter rows, reflect selection, and restore all', async () => {
  const snap = sampleSnapshot(false)
  snap.runSummary = {
    totalRuns: 3,
    activeTasks: 2,
    completedTasks: 1,
    blockedTasks: 1,
    failedTasks: 1,
    overduePendingTasks: 1,
    unansweredMessages: 1,
    noRouterRuns: 0,
    urgent: 2,
    todo: 4,
    truncated: false,
    omittedRuns: 0,
    omittedTasks: 0,
    omittedMessages: 0,
    omittedWorkspaces: 0,
    warnings: []
  }
  const runSnap = sampleBadgeRunSnapshot()
  const runListCalls: Array<Record<string, unknown>> = []
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': (input: unknown) => {
        runListCalls.push((input || {}) as Record<string, unknown>)
        return runSnap
      },
      'runs.doctor': () => sampleDoctorReport()
    }
  })
  panel = await mount(panelModule, { host })
  await openRunSection(panel)
  const button = (text: string) => panel!.find({ role: 'button', text })

  assert.ok(button('待处理 4'))
  assert.ok(button('Run 3'))
  assert.ok(button('阻塞 1'))
  assert.ok(button('失败 1'))
  assert.ok(button('到期复查 1'))
  assert.ok(button('已完成 1'))
  assert.ok(button('活动 2'))
  assert.equal(button('待处理 4')?.props.variant, 'outline')
  assert.ok(panel.find({ text: /阻塞中的任务/ }))
  assert.ok(panel.find({ text: /失败的任务/ }))
  assert.ok(panel.find({ text: /到期复查任务/ }))
  assert.ok(panel.find({ text: /活动中的任务/ }))
  assert.ok(panel.find({ text: /就绪任务/ }))
  assert.ok(panel.find({ text: /待回复消息/ }))
  assert.equal(panel.find({ text: /已完成的任务/ }), null)
  assert.equal(panel.find({ text: /历史阻塞任务/ }), null)

  await panel.press({ role: 'button', text: '待处理 4' })
  assert.equal(button('待处理 4')?.props.variant, 'solid')
  assert.ok(panel.find({ text: /阻塞中的任务/ }))
  assert.ok(panel.find({ text: /失败的任务/ }))
  assert.ok(panel.find({ text: /到期复查任务/ }))
  assert.ok(panel.find({ text: /待回复消息/ }))
  assert.equal(panel.find({ text: /活动中的任务/ }), null)
  assert.equal(panel.find({ text: /就绪任务/ }), null)
  await panel.press({ role: 'button', text: '待处理 4' })
  assert.equal(button('待处理 4')?.props.variant, 'outline')
  assert.ok(panel.find({ text: /活动中的任务/ }))

  await panel.press({ role: 'button', text: '阻塞 1' })
  assert.equal(button('阻塞 1')?.props.variant, 'solid')
  assert.ok(panel.find({ text: /阻塞中的任务/ }))
  assert.equal(panel.find({ text: /失败的任务/ }), null)
  assert.equal(panel.find({ text: /活动中的任务/ }), null)
  await panel.press({ role: 'button', text: '阻塞 1' })
  assert.equal(button('阻塞 1')?.props.variant, 'outline')
  assert.ok(panel.find({ text: /失败的任务/ }))

  await panel.press({ role: 'button', text: '失败 1' })
  assert.equal(button('失败 1')?.props.variant, 'solid')
  assert.ok(panel.find({ text: /失败的任务/ }))
  assert.equal(panel.find({ text: /阻塞中的任务/ }), null)
  await panel.press({ role: 'button', text: '失败 1' })

  await panel.press({ role: 'button', text: '到期复查 1' })
  assert.equal(button('到期复查 1')?.props.variant, 'solid')
  assert.ok(panel.find({ text: /到期复查任务/ }))
  assert.equal(panel.find({ text: /失败的任务/ }), null)
  await panel.press({ role: 'button', text: '到期复查 1' })

  await panel.press({ role: 'button', text: '活动 2' })
  assert.equal(button('活动 2')?.props.variant, 'solid')
  assert.ok(panel.find({ text: /活动中的任务/ }))
  assert.ok(panel.find({ text: /就绪任务/ }))
  assert.equal(panel.find({ text: /阻塞中的任务/ }), null)
  assert.equal(panel.find({ text: /待回复消息/ }), null)
  await panel.press({ role: 'button', text: '活动 2' })
  assert.equal(button('活动 2')?.props.variant, 'outline')
  assert.ok(panel.find({ text: /阻塞中的任务/ }))

  const beforeCompleted = runListCalls.length
  await panel.press({ role: 'button', text: '已完成 1' })
  assert.ok(
    runListCalls.slice(beforeCompleted).some((call) => call.includeHistory === true),
    'completed badge should fetch history'
  )
  assert.equal(button('已完成 1')?.props.variant, 'solid')
  assert.equal(panel.valueOf({ label: 'Run 筛选状态' }), 'completed')
  assert.ok(panel.find({ text: /已完成的任务/ }))
  assert.equal(panel.find({ text: /历史阻塞任务/ }), null)
  await panel.press({ role: 'button', text: '已完成 1' })
  assert.equal(button('已完成 1')?.props.variant, 'outline')
  assert.equal(panel.valueOf({ label: 'Run 筛选状态' }), '__all__')
  assert.equal(panel.find({ text: /已完成的任务/ }), null)

  const beforeRunAll = runListCalls.length
  await panel.press({ role: 'button', text: 'Run 3' })
  assert.ok(
    runListCalls.slice(beforeRunAll).some((call) => call.includeHistory === true),
    'Run badge should fetch history'
  )
  assert.equal(button('Run 3')?.props.variant, 'solid')
  assert.equal(panel.valueOf({ label: 'Run 分组' }), 'run')
  assert.equal(panel.valueOf({ label: 'Run 筛选状态' }), '__all__')
  assert.ok(panel.find({ text: /已完成的任务/ }))
  assert.ok(panel.find({ text: /历史阻塞任务/ }))
  await panel.press({ role: 'button', text: 'Run 3' })
  assert.equal(button('Run 3')?.props.variant, 'outline')
  assert.equal(panel.find({ text: /已完成的任务/ }), null)
  assert.ok(panel.find({ text: /活动中的任务/ }))

  await panel.press({ role: 'button', text: /紧急 3/ })
  assert.ok(panel.find({ type: 'Heading', text: '紧急项' }))
  await panel.press({ role: 'button', text: '已完成 1' })
  assert.equal(panel.find({ type: 'Heading', text: '紧急项' }), null)
  assert.equal(button('已完成 1')?.props.variant, 'solid')
  assert.ok(panel.find({ text: /已完成的任务/ }))
  await panel.press({ role: 'button', text: '已完成 1' })
  assert.ok(panel.find({ type: 'Heading', text: '待我审查' }))
  assert.equal(button('已完成 1')?.props.variant, 'outline')

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('Run / 工单 header cleanup button calls runs.clean, reports result, and refreshes rows', async () => {
  const snap = sampleSnapshot(false)
  const initialRunSnap = sampleBadgeRunSnapshot()
  const dismissedIds = [
    runTaskCardId('local', 'run_badge_1', 't_done'),
    runTaskCardId('local', 'run_badge_3', 't_history_blocked')
  ]
  let cleanCalls = 0
  let cleaned = false
  let listCalls = 0
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => {
        listCalls += 1
        return cleaned ? { ...initialRunSnap, dismissedIds } : initialRunSnap
      },
      'runs.doctor': () => sampleDoctorReport(),
      'runs.clean': () => {
        cleanCalls += 1
        cleaned = true
        return { ok: true, cleaned: 2, message: '已清理 2 项', snapshot: snap }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await openRunSection(panel)
  await panel.press({ role: 'button', text: /显示历史/ })
  assert.ok(panel.find({ text: /已完成的任务/ }))
  assert.ok(panel.find({ text: /历史阻塞任务/ }))

  const cleanButtons = panel.findAll({ role: 'button', text: '清理' })
  assert.ok(cleanButtons.length >= 2, 'header and Run / 工单 section both expose cleanup')
  await panel.press(cleanButtons[cleanButtons.length - 1])
  assert.equal(cleanCalls, 1)
  assert.ok(panel.find({ text: /已清理 2 项/ }))
  assert.equal(panel.find({ text: /已完成的任务/ }), null)
  assert.equal(panel.find({ text: /历史阻塞任务/ }), null)
  assert.ok(panel.find({ text: /活动中的任务/ }))
  assert.ok(listCalls >= 2, 'cleanup should refresh Run / 工单 rows')

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('confirming Run / 工单 rows removes attention rows immediately and keeps active work', async () => {
  const snap = sampleSnapshot(false)
  snap.cards = []
  snap.counts = { review: 0, working: 0, done: 0 }
  const runSnap = sampleConfirmRunSnapshot()
  const blockedId = runTaskCardId('local', 'run_confirm', 't_blocked')
  const activeId = runTaskCardId('local', 'run_confirm', 't_active')
  const messageId = runMessageCardId('local', 'run_confirm', 'msg_confirm')
  let confirmedIds: string[] = []
  const completeCalls: string[] = []
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => ({ ...runSnap, confirmedIds: [...confirmedIds] }),
      'runs.doctor': () => sampleDoctorReport(),
      'card.complete': (input: unknown) => {
        const { id } = input as { id: string }
        completeCalls.push(id)
        confirmedIds = [...confirmedIds, id]
        return { ok: true, message: '已确认完成', snapshot: snap }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await openRunSection(panel)

  assert.ok(panel.find({ role: 'button', text: '待处理 2' }))
  assert.ok(panel.find({ role: 'button', text: '活动 1' }))
  assert.ok(panel.find({ text: /待确认阻塞/ }))
  assert.ok(panel.find({ text: /待回复消息/ }))
  assert.ok(panel.find({ text: /进行中任务/ }))

  let confirmButtons = panel.findAll({ role: 'button', text: '确认完成' })
  assert.equal(confirmButtons.length, 3)
  await panel.press(confirmButtons[0])
  assert.equal(completeCalls[0], blockedId)
  assert.equal(panel.find({ text: /待确认阻塞/ }), null)
  assert.ok(panel.find({ text: /待回复消息/ }))
  assert.ok(panel.find({ text: /进行中任务/ }))
  assert.ok(panel.find({ role: 'button', text: '待处理 1' }))

  confirmButtons = panel.findAll({ role: 'button', text: '确认完成' })
  assert.equal(confirmButtons.length, 2)
  await panel.press(confirmButtons[confirmButtons.length - 1])
  assert.equal(completeCalls[1], messageId)
  assert.equal(panel.find({ text: /待回复消息/ }), null)
  assert.ok(panel.find({ text: /进行中任务/ }))
  assert.equal(panel.find({ role: 'button', text: '待处理 1' }), null)
  assert.ok(panel.find({ role: 'button', text: '活动 1' }))
  assert.equal(confirmedIds.includes(activeId), false)

  await panel.press({ role: 'button', text: /显示历史/ })
  assert.ok(panel.find({ text: /待确认阻塞/ }))
  assert.ok(panel.find({ text: /待回复消息/ }))
  assert.ok(panel.find({ text: /进行中任务/ }))
  assert.ok(panel.findAll({ text: '已确认' }).length >= 2)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('opens Run detail, paginates worker history and replies to a message', async () => {
  const snap = sampleSnapshot(false)
  snap.cards = []
  snap.counts = { review: 0, working: 0, done: 0 }
  const detailCalls: Record<string, unknown>[] = []
  const actionCalls: Record<string, unknown>[] = []
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => sampleRunSnapshot(),
      'runs.doctor': () => sampleDoctorReport(),
      'runs.detail': (input: unknown) => {
        detailCalls.push(input as Record<string, unknown>)
        const req = input as { history?: boolean; cursor?: string }
        if (!req.history) return sampleDetail()
        if (req.cursor === 'next_1') {
          return sampleDetail({ history: true, cursor: '', text: 'assistant：第二页记录', source: 'transcript · 历史记录' })
        }
        return sampleDetail({ history: true, cursor: 'next_1', text: 'assistant：第一页历史', source: 'transcript · 历史记录' })
      },
      'runs.action': (input: unknown) => {
        actionCalls.push(input as Record<string, unknown>)
        return { ok: true, message: '已回复消息，卡片已归档' }
      }
    }
  })

  panel = await mount(panelModule, { host })
  await openRunSection(panel)
  // Expand the blocked task row detail.
  const detailButtons = panel.findAll({ role: 'button', text: '详情' })
  assert.ok(detailButtons.length > 0)
  await panel.press(detailButtons[0])
  assert.equal(detailCalls.length, 1)
  assert.equal(detailCalls[0].runId, 'run_1')
  assert.equal(detailCalls[0].taskId, 't_blocked')
  assert.ok(panel.find({ text: /完整 spec 内容/ }))
  assert.ok(panel.find({ text: /任务输入/ }))
  assert.ok(panel.find({ text: /Router \/ Executor 往来消息（\s*1\s*）/ }))
  assert.ok(panel.find({ text: /是否合并？/ }))

  // Load history, then paginate with the returned cursor.
  await panel.press({ role: 'button', text: '查看执行历史' })
  assert.ok(panel.find({ text: /assistant：第一页历史/ }))
  await panel.press({ role: 'button', text: '读取后续记录' })
  assert.ok(panel.find({ text: /assistant：第二页记录/ }))
  assert.equal(detailCalls.some((call) => call.history === true && call.cursor === 'next_1'), true)

  // Reply to the unanswered message row.
  const replyButtons = panel.findAll({ role: 'button', text: '回复' })
  assert.ok(replyButtons.length > 0)
  await panel.press(replyButtons[replyButtons.length - 1])
  await panel.type({ label: '回复消息' }, '可以合并')
  await panel.press({ role: 'button', text: '发送' })
  const replyCall = actionCalls.find((call) => call.kind === 'reply')!
  assert.ok(replyCall)
  assert.equal(replyCall.runId, 'run_1')
  assert.equal(replyCall.messageId, 'msg_1')
  assert.equal(replyCall.text, '可以合并')

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('lost remote Run row shows open feedback inline and in the expanded detail', async () => {
  const snap = sampleSnapshot(false)
  snap.cards = []
  snap.counts = { review: 0, working: 0, done: 0 }
  const actionCalls: Record<string, unknown>[] = []
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => sampleLostRunSnapshot(),
      'runs.doctor': () => sampleDoctorReport(),
      'runs.detail': () =>
        sampleDetail({
          host: 'cndev',
          runId: 'run_lost_remote',
          taskId: 't_lost',
          dispatchId: 'ctx_lost'
        }),
      'runs.action': (input: unknown) => {
        actionCalls.push(input as Record<string, unknown>)
        return {
          ok: false,
          message: '执行窗口已结束/已释放，无法跳转到原窗口；可查看详情或在 Run / 工单中确认完成'
        }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await openRunSection(panel)
  await panel.press({ role: 'button', text: /显示历史/ })

  const openButton = panel.find({ role: 'button', text: '打开' })
  assert.ok(openButton)
  assert.match(String(openButton.props.tooltip || ''), /执行窗口已结束\/已释放/)

  const detailButtons = panel.findAll({ role: 'button', text: '详情' })
  assert.ok(detailButtons.length > 0)
  await panel.press(detailButtons[0])
  assert.ok(panel.find({ text: /完整 spec 内容/ }))

  await panel.press(openButton)
  assert.equal(actionCalls[0].kind, 'open')
  assert.equal(actionCalls[0].host, 'cndev')
  assert.ok(panel.findAll({ text: /执行窗口已结束\/已释放/ }).length >= 3)

  await panel.press({ label: '关闭提示' })
  assert.ok(
    panel.findAll({ text: /执行窗口已结束\/已释放/ }).length >= 2,
    'feedback should remain in the row and detail after the top notice is dismissed'
  )

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('Run action busy keys disable the matching button and show success/failure inline and in detail', async () => {
  const snap = sampleSnapshot(false)
  snap.cards = []
  snap.counts = { review: 0, working: 0, done: 0 }
  let resolveOpen!: (value: ActionResult) => void
  const pendingOpen = new Promise<ActionResult>((resolve) => {
    resolveOpen = resolve
  })
  const actionCalls: Record<string, unknown>[] = []
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => sampleRunSnapshot(),
      'runs.doctor': () => sampleDoctorReport(),
      'runs.detail': () => sampleDetail(),
      'runs.action': (input: unknown): ActionResult | Promise<ActionResult> => {
        actionCalls.push(input as Record<string, unknown>)
        const kind = (input as { kind?: string }).kind
        if (kind === 'open') return pendingOpen
        if (kind === 'reassess') {
          return { ok: false, message: '请求 Router 重新判断失败：Router 无响应' }
        }
        return { ok: true }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await openRunSection(panel)
  const detailButtons = panel.findAll({ role: 'button', text: '详情' })
  await panel.press(detailButtons[0])
  assert.ok(panel.find({ text: /完整 spec 内容/ }))

  const openButtons = panel.findAll({ role: 'button', text: '打开' })
  assert.ok(openButtons.length >= 2)
  const openPress = panel.press(openButtons[0])
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /打开中…/ })))
  const busyOpen = panel.find({ role: 'button', text: /打开中…/ })
  assert.equal(busyOpen?.props.disabled, true)
  assert.ok(panel.findAll({ text: /打开中…/ }).length >= 2)

  resolveOpen({ ok: true, message: '已打开执行者窗口或工作区' })
  await openPress
  assert.ok(panel.findAll({ text: /已打开执行者窗口或工作区/ }).length >= 3)
  await panel.press({ label: '关闭提示' })
  assert.ok(panel.findAll({ text: /已打开执行者窗口或工作区/ }).length >= 2)
  assert.ok(panel.find({ role: 'button', text: '打开' }))

  await panel.press({ role: 'button', text: '交给 Router 重新判断' })
  assert.equal(actionCalls.some((call) => call.kind === 'reassess'), true)
  assert.ok(panel.findAll({ text: /Router 无响应/ }).length >= 3)
  await panel.press({ label: '关闭提示' })
  assert.ok(panel.findAll({ text: /Router 无响应/ }).length >= 2)
  assert.equal(panel.find({ text: /已打开执行者窗口或工作区/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('Run reply action shows matching busy state and inline failure/success feedback', async () => {
  const snap = sampleSnapshot(false)
  snap.cards = []
  snap.counts = { review: 0, working: 0, done: 0 }
  let resolveReply!: (value: ActionResult) => void
  let replyCalls = 0
  const pendingReply = new Promise<ActionResult>((resolve) => {
    resolveReply = resolve
  })
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => sampleRunSnapshot(),
      'runs.doctor': () => sampleDoctorReport(),
      'runs.detail': () => sampleDetail(),
      'runs.action': (input: unknown): ActionResult | Promise<ActionResult> => {
        const kind = (input as { kind?: string }).kind
        if (kind !== 'reply') return { ok: true }
        replyCalls += 1
        if (replyCalls === 1) return pendingReply
        return { ok: true, message: '已回复消息，卡片已归档' }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await openRunSection(panel)
  const detailButtons = panel.findAll({ role: 'button', text: '详情' })
  assert.equal(detailButtons.length, 2)
  await panel.press(detailButtons[1])
  assert.ok(panel.find({ text: /完整 spec 内容/ }))

  const replyButtons = panel.findAll({ role: 'button', text: '回复' })
  assert.ok(replyButtons.length > 0)
  await panel.press(replyButtons[replyButtons.length - 1])
  await panel.type({ label: '回复消息' }, '可以合并')

  const sendPress = panel.press({ role: 'button', text: '发送' })
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /发送中…/ })))
  const busySend = panel.find({ role: 'button', text: /发送中…/ })
  assert.equal(busySend?.props.disabled, true)
  assert.ok(panel.findAll({ text: /发送中…/ }).length >= 2)

  resolveReply({ ok: false, message: '回复消息失败：消息已失效' })
  await sendPress
  assert.ok(panel.findAll({ text: /回复消息失败：消息已失效/ }).length >= 3)
  await panel.press({ label: '关闭提示' })
  assert.ok(panel.findAll({ text: /回复消息失败：消息已失效/ }).length >= 2)

  await panel.press({ role: 'button', text: '发送' })
  assert.ok(panel.findAll({ text: /已回复消息，卡片已归档/ }).length >= 3)
  await panel.press({ label: '关闭提示' })
  assert.ok(panel.findAll({ text: /已回复消息，卡片已归档/ }).length >= 2)
  assert.equal(panel.find({ text: /回复消息失败：消息已失效/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('Run / 工单 badges and cache banner match the previewed rows after cache trimming', async () => {
  const now = Date.now()
  const recent = new Date(now - 5 * 60 * 1000).toISOString()
  const hugeRunId = 'run_huge_completed'
  const hugeRun: RunView = {
    runId: hugeRunId,
    name: '超大已完成 Run',
    objective: '大量已完成任务',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_huge',
    canReassess: true,
    activeTaskCount: 0,
    tasks: Array.from({ length: 560 }, (_, index) => ({
      id: `bulk_${index}`,
      runId: hugeRunId,
      title: `已完成任务 ${index} ${'长标题'.repeat(20)}`,
      status: 'completed',
      spec: 'A'.repeat(400),
      result: 'B'.repeat(1200),
      resultTitle: '完成摘要'.repeat(30),
      resultSource: 'worker_report',
      dependencies: [],
      updatedAt: recent,
      dispatchId: `ctx_bulk_${index}`,
      assignee: ''
    })),
    workers: [],
    messages: [],
    updatedAt: recent,
    host: 'local',
    hostName: '本机'
  }
  const actionRun: RunView = {
    runId: 'run_actions',
    name: '待处理 Run',
    objective: '待处理任务与消息',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_actions',
    canReassess: true,
    activeTaskCount: 2,
    tasks: [
      {
        id: 't_blocked',
        runId: 'run_actions',
        title: '阻塞任务',
        status: 'blocked',
        spec: '',
        result: '问题：确认吗？',
        resultTitle: '等待确认',
        resultSource: '',
        dependencies: [],
        updatedAt: recent,
        dispatchId: 'ctx_b',
        assignee: '',
        blockedQuestion: '问题：确认吗？'
      },
      {
        id: 't_failed',
        runId: 'run_actions',
        title: '失败任务',
        status: 'failed',
        spec: '',
        result: 'boom',
        resultTitle: 'boom',
        resultSource: '',
        dependencies: [],
        updatedAt: recent,
        dispatchId: 'ctx_f',
        assignee: ''
      },
      {
        id: 't_overdue',
        runId: 'run_actions',
        title: '到期复查任务',
        status: 'pending',
        spec: '',
        result: '复查：2020-01-01',
        resultTitle: '',
        resultSource: '',
        dependencies: [],
        updatedAt: recent,
        dispatchId: 'ctx_o',
        assignee: '',
        reviewDate: '2020-01-01'
      },
      {
        id: 't_active',
        runId: 'run_actions',
        title: '进行中任务',
        status: 'dispatched',
        spec: '',
        result: '正在执行',
        resultTitle: '',
        resultSource: '',
        dependencies: [],
        updatedAt: recent,
        dispatchId: 'ctx_a',
        assignee: ''
      }
    ],
    workers: [
      {
        dispatchId: 'ctx_a',
        taskId: 't_active',
        state: 'in_progress',
        liveness: 'live',
        activity: 'working',
        agent: 'codex',
        agentSource: '',
        terminal: 'term_a',
        terminalState: 'active',
        workspace: 'wt-1',
        hostId: 'local',
        updatedAt: ''
      }
    ],
    messages: [
      {
        id: 'msg_pending',
        from: 'structworker_b',
        to: 'run:run_actions',
        subject: '待回复消息',
        body: '需要回复吗？',
        type: 'question',
        createdAt: recent,
        unread: true,
        deliveredAt: recent,
        delivered: true,
        taskId: 't_blocked',
        dispatchId: 'ctx_b',
        threadId: '',
        replied: false,
        source: '',
        systemReceipt: false
      }
    ],
    updatedAt: recent,
    host: 'local',
    hostName: '本机'
  }
  const rawSnapshot: RunBoardSnapshot = {
    ...emptyRunBoardSnapshot(now),
    runs: [hugeRun, actionRun],
    workspaces: [
      { id: 'wt-1', name: '前端改版', path: '/repo', project: 'project_1', projectName: 'Acme', host: 'local' }
    ],
    projects: [{ id: 'project_1', name: 'Acme', host: 'local' }],
    agents: [{ id: 'codex', name: 'Codex', host: 'local' }]
  }
  const preview = cachePreview(rawSnapshot, [hugeRunId])
  assert.equal(preview.cache?.truncated, true)
  assert.ok((preview.cache?.omittedTasks ?? 0) > 0)
  const previewRows = buildRunRows(preview, Date.now())
  const expectedAttention = previewRows.filter((row) => row.section === 'attention').length
  const expectedBlocked = previewRows.filter(
    (row) => row.section !== 'history' && row.ticketStatus === 'blocked'
  ).length
  const expectedFailed = previewRows.filter(
    (row) => row.section !== 'history' && row.ticketStatus === 'failed'
  ).length
  const expectedOverdue = previewRows.filter(
    (row) => row.section !== 'history' && row.ticketStatus === 'overdue-pending'
  ).length
  const expectedCompleted = previewRows.filter((row) => row.ticketStatus === 'completed').length
  assert.equal(preview.stats.blockedTasks, expectedBlocked)
  assert.equal(preview.stats.failedTasks, expectedFailed)
  assert.equal(preview.stats.overduePendingTasks, expectedOverdue)
  assert.equal(preview.stats.totalRuns, preview.runs.length)

  const snap = sampleSnapshot(false)
  snap.cards = []
  snap.counts = { review: 0, working: 0, done: 0 }
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => preview,
      'runs.doctor': () => sampleDoctorReport()
    }
  })
  panel = await mount(panelModule, { host })
  await openRunSection(panel)

  assert.ok(panel.find({ role: 'button', text: `待处理 ${expectedAttention}` }))
  assert.ok(panel.find({ role: 'button', text: `阻塞 ${expectedBlocked}` }))
  assert.ok(panel.find({ role: 'button', text: `失败 ${expectedFailed}` }))
  assert.ok(panel.find({ role: 'button', text: `到期复查 ${expectedOverdue}` }))
  assert.ok(panel.find({ role: 'button', text: `已完成 ${expectedCompleted}` }))
  assert.ok(panel.find({ role: 'button', text: `Run ${preview.runs.length}` }))
  assert.ok(
    panel.find({
      text: new RegExp(
        `显示 ${preview.runs.length} / 共 ${preview.runs.length + (preview.cache?.omittedRuns ?? 0)} 个 Run、\\s*\\d+ / 共 \\d+ 个任务`
      )
    })
  )
  assert.ok(panel.find({ text: /缓存已裁剪（已优先保留待处理项）/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

function botCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'botitem::local::mac-work::50',
    kind: 'bot-item',
    source: 'bot-item',
    agent: 'codex',
    rawState: 'blocked',
    bucket: 'review',
    needsDecision: true,
    activeChildCount: 0,
    waitingForChildren: false,
    env: 'local',
    hostName: '本机',
    isBotChat: true,
    worktreeId: '',
    workspace: 'mac-work',
    repo: 'Bots',
    paneKey: '',
    title: '确认是否合并 PR #2',
    replyPreview: '合并 PR #2？',
    updatedAt: 1797000050000,
    reviewSinceAt: 1797000050000,
    completedAt: null,
    botName: 'mac-work',
    itemNumber: 50,
    questionText: '是否现在合并 PR #2？',
    questionGist: '合并 PR #2？',
    questionEventId: 'e900',
    questionDecisions: [
      {
        question: '是否现在合并 PR #2？',
        replies: [
          { label: '立即合并', recommended: true },
          { label: '等评审', detail: '等待 reviewer 通过', recommended: false }
        ]
      }
    ],
    itemDescription: 'PR #2 已通过全部测试，等待你确认合并。',
    itemStatus: 'needs_you',
    itemChatId: 'chat-home-50',
    itemChatKind: 'home',
    itemChatTitle: 'Home',
    itemOwner: 'mac-work',
    itemLinks: [{ kind: 'pr', ref: 'rengaryang/orca-review-board#2', title: 'Keep board responsive' }],
    ...overrides
  }
}

test('renders Bot Needs you items prominently, expands details, filters by host and opens chat', async () => {
  const snap = sampleSnapshot(false)
  const local = botCard()
  const remote = botCard({
    id: 'botitem::cndev::cndev-work::8',
    env: 'cndev',
    hostName: 'cndev',
    botName: 'cndev-work',
    itemNumber: 8,
    title: '远端 Bot 待确认',
    questionText: '远端是否继续构建？',
    questionGist: '继续构建？',
    itemDescription: '远端构建等待确认。',
    itemChatId: 'chat-remote-8',
    itemChatKind: 'task',
    itemChatTitle: '远端构建对话',
    questionDecisions: [
      { question: '远端是否继续构建？', replies: [{ label: '继续', recommended: true }] }
    ]
  })
  snap.cards = [local, remote]
  snap.counts = { review: 2, working: 0, done: 0 }
  snap.hosts = [
    { key: 'local', name: '本机', kind: 'local', reviewCount: 1, workingCount: 0, error: null },
    { key: 'cndev', name: 'cndev', kind: 'remote', sshTarget: 'cndev', reviewCount: 1, workingCount: 0, error: null }
  ]
  snap.runSummary = {
    totalRuns: 0,
    activeTasks: 0,
    completedTasks: 0,
    blockedTasks: 0,
    failedTasks: 0,
    overduePendingTasks: 0,
    unansweredMessages: 0,
    noRouterRuns: 0,
    urgent: 2,
    todo: 2,
    truncated: false,
    omittedRuns: 0,
    omittedTasks: 0,
    omittedMessages: 0,
    omittedWorkspaces: 0,
    warnings: []
  }
  snap.botNeedsYou = { count: 2, bots: 2, warnings: [] }
  let openedId: string | null = null
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => emptyRunBoardSnapshot(1796400100000),
      'runs.doctor': () => sampleDoctorReport(),
      'card.open': (input: unknown) => {
        openedId = (input as { id: string }).id
        return { ok: true, message: '已打开 mac-work 的对话「Home」；请在对话中回复确认' }
      }
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /Needs you\s*2/ }))
  assert.ok(panel.find({ text: /Bot 需要你确认（\s*2\s*）/ }))
  assert.ok(panel.find({ text: /确认是否合并 PR #2/ }))
  assert.ok(panel.find({ text: /mac-work/ }))
  assert.ok(panel.find({ role: 'button', text: '去处理' }))
  assert.ok(panel.findAll({ text: /推荐/ }).length >= 1)
  assert.ok(panel.findAll({ text: /立即合并/ }).length >= 1)

  // Host filter follows the bot's environment.
  await panel.select({ label: '筛选主机' }, 'cndev')
  assert.ok(panel.find({ text: /远端 Bot 待确认/ }))
  assert.equal(panel.find({ text: /确认是否合并 PR #2/ }), null)
  await panel.select({ label: '筛选主机' }, 'local')
  assert.ok(panel.find({ text: /确认是否合并 PR #2/ }))
  assert.equal(panel.find({ text: /远端 Bot 待确认/ }), null)

  // Opening 详情 expands full question, description, options and links.
  const detailButtons = panel.findAll({ role: 'button', text: '详情' })
  assert.ok(detailButtons.length > 0)
  await panel.press(detailButtons[0])
  assert.ok(panel.find({ text: /完整问题：/ }))
  assert.ok(panel.find({ text: /是否现在合并 PR #2？/ }))
  assert.ok(panel.find({ text: /PR #2 已通过全部测试/ }))
  assert.ok(panel.find({ text: /等评审/ }))
  assert.ok(panel.find({ text: /事件 e900/ }))
  assert.ok(panel.find({ text: /Keep board responsive/ }))

  // 去处理 opens the matching Bot chat via card.open.
  await panel.press({ role: 'button', text: '去处理' })
  assert.equal(openedId, 'botitem::local::mac-work::50')
  assert.ok(panel.find({ text: /已打开 mac-work 的对话「Home」；请在对话中回复确认/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('Bot Needs you 去处理 shows per-card busy state and inline success/located/headless/failure feedback', async () => {
  const snap = sampleSnapshot(false)
  const local = botCard()
  const remote = botCard({
    id: 'botitem::cndev::cndev-work::8',
    env: 'cndev',
    hostName: 'cndev',
    botName: 'cndev-work',
    itemNumber: 8,
    title: '远端 Bot 待确认',
    questionText: '远端是否继续构建？',
    questionGist: '继续构建？',
    itemChatId: 'chat-remote-8',
    itemChatKind: 'task',
    itemChatTitle: '远端构建对话'
  })
  snap.cards = [local, remote]
  snap.counts = { review: 2, working: 0, done: 0 }
  snap.botNeedsYou = { count: 2, bots: 2, warnings: [] }
  let resolveFirst!: (value: ActionResult) => void
  const first = new Promise<ActionResult>((resolve) => {
    resolveFirst = resolve
  })
  let localCalls = 0
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': () => emptyRunBoardSnapshot(1796400100000),
      'runs.doctor': () => sampleDoctorReport(),
      'card.open': (input: unknown): ActionResult | Promise<ActionResult> => {
        const id = (input as { id: string }).id
        if (id === local.id) {
          localCalls += 1
          if (localCalls === 1) return first
          if (localCalls === 2) {
            return { ok: true, message: '已定位到 mac-work 的对话「Home」；请在对话中回复确认' }
          }
          return { ok: false, message: '该事项已处理或不存在，刷新看板' }
        }
        return {
          ok: false,
          message: '远端环境无本机窗口（headless），无法在本机打开该对话；请在对应 Bot 对话中回复处理'
        }
      }
    }
  })

  panel = await mount(panelModule, { host })
  const openButtons = panel.findAll({ role: 'button', text: '去处理' })
  assert.equal(openButtons.length, 2)

  // While the request is in flight the button is disabled and labelled 打开中….
  const inFlight = panel.press(openButtons[0])
  await waitUntil(() => Boolean(panel!.find({ role: 'button', text: /打开中…/ })))
  const busyButton = panel.find({ role: 'button', text: /打开中…/ })
  assert.equal(busyButton?.props.disabled, true)
  resolveFirst({ ok: true, message: '已打开 mac-work 的对话「Home」；请在对话中回复确认' })
  await inFlight
  assert.ok(panel.find({ text: /已打开 mac-work 的对话「Home」；请在对话中回复确认/ }))
  assert.equal(panel.find({ role: 'button', text: /打开中…/ }), null)

  // The inline feedback does not break expanding 详情.
  await panel.press(panel.findAll({ role: 'button', text: '详情' })[0])
  assert.ok(panel.find({ text: /完整问题：/ }))
  assert.ok(panel.find({ text: /是否现在合并 PR #2？/ }))

  // Already-active local chat → located message replaces the previous feedback.
  await panel.press(panel.findAll({ role: 'button', text: '去处理' })[0])
  assert.ok(panel.find({ text: /已定位到 mac-work 的对话「Home」；请在对话中回复确认/ }))
  assert.equal(panel.find({ text: /已打开 mac-work 的对话「Home」/ }), null)

  // Remote headless environment → honest warning inline on that card while the other card keeps its feedback.
  await panel.press(panel.findAll({ role: 'button', text: '去处理' })[1])
  assert.ok(panel.find({ text: /远端环境无本机窗口（headless），无法在本机打开该对话/ }))
  assert.ok(panel.find({ text: /已定位到 mac-work 的对话「Home」；请在对话中回复确认/ }))

  // Handled/missing item error → danger text inline, replacing stale local feedback.
  await panel.press(panel.findAll({ role: 'button', text: '去处理' })[0])
  assert.ok(panel.find({ text: /该事项已处理或不存在，刷新看板/ }))
  assert.equal(panel.find({ text: /已定位到 mac-work 的对话「Home」/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('keeps historical run cards out of the main queue and counts, and shows run history only on demand', async () => {
  const DAY = 24 * 60 * 60 * 1000
  const oldIso = new Date(Date.now() - 5 * DAY).toISOString()
  const recentIso = new Date().toISOString()
  const snap = sampleSnapshot(false)
  const activeRun = {
    ...runCard(),
    id: 'runcard::local::run_1::task::t_blocked',
    updatedAt: Date.now(),
    reviewSinceAt: Date.now()
  }
  const historicalRun = {
    ...runCard(),
    id: 'runcard::local::run_old::task::t_old',
    historical: true,
    title: '历史旧阻塞',
    runId: 'run_old',
    runName: '旧 Run',
    taskId: 't_old',
    updatedAt: Date.parse(oldIso),
    reviewSinceAt: Date.parse(oldIso)
  }
  snap.cards = [...snap.cards.filter((card) => card.id === 'c-review'), activeRun, historicalRun]
  snap.counts = { review: 2, working: 1, done: 1 }
  snap.runSummary = {
    totalRuns: 2,
    activeTasks: 0,
    completedTasks: 0,
    blockedTasks: 2,
    failedTasks: 0,
    overduePendingTasks: 0,
    unansweredMessages: 0,
    noRouterRuns: 0,
    urgent: 2,
    todo: 2,
    truncated: false,
    omittedRuns: 0,
    omittedTasks: 0,
    omittedMessages: 0,
    omittedWorkspaces: 0,
    warnings: []
  }
  const runSnap = sampleRunSnapshot()
  const baseRun = runSnap.runs[0]
  runSnap.runs = [
    {
      ...baseRun,
      runId: 'run_old',
      name: '旧 Run',
      updatedAt: oldIso,
      workers: [],
      messages: [],
      tasks: [
        {
          ...baseRun.tasks[0],
          id: 't_old',
          runId: 'run_old',
          title: '历史旧阻塞',
          updatedAt: oldIso
        }
      ]
    },
    {
      ...baseRun,
      runId: 'run_1',
      updatedAt: recentIso,
      workers: [{ ...baseRun.workers[0], liveness: 'exited' }],
      messages: [],
      tasks: [{ ...baseRun.tasks[0], updatedAt: recentIso }]
    }
  ]
  const runRequests: unknown[] = []
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'runs.list': (input: unknown) => {
        runRequests.push(input)
        return runSnap
      },
      'runs.doctor': () => sampleDoctorReport()
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /待审 2/ }))
  assert.ok(panel.find({ text: /Run 待处理 1/ }))
  assert.equal(panel.find({ type: 'Text', text: /历史旧阻塞/ }), null)
  assert.equal(panel.find({ type: 'Text', text: /合并登录修复/ }), null)
  assert.equal(panel.findAll({ role: 'button', text: '确认完成' }).length, 1)

  await openRunSection(panel)
  assert.ok(panel.find({ type: 'Text', text: /合并登录修复/ }))
  assert.equal(panel.find({ type: 'Text', text: /历史旧阻塞/ }), null)
  assert.equal(panel.findAll({ role: 'button', text: '确认完成' }).length, 2)

  await panel.press({ role: 'button', text: /显示历史/ })
  assert.ok(panel.find({ type: 'Text', text: /历史旧阻塞/ }))
  assert.ok(runRequests.some((request) => (request as { includeHistory?: boolean })?.includeHistory === true))
  assert.ok(panel.find({ text: /待审 2/ }), 'history must not change main counts')

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})
