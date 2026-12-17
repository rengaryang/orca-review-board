import { assert, describe, test } from 'orca/testing'
import { computeReplied, messageViews, readRunFromRaw } from './osaCollect'
import {
  ACTIVE_TASK_STATUSES,
  blockedQuestion,
  emptyRunBoardSnapshot,
  isOverduePending,
  pendingReviewDate,
  type MessageView,
  type RunBoardSnapshot,
  type RunProjectView,
  type RunView,
  type TaskView,
  type WorkerView,
  type WorkspaceView
} from './osaProtocol'
import {
  buildRunDescriptors,
  buildRunRows,
  buildScanItems,
  confirmRunCard,
  emptyRunStore,
  evaluateMessage,
  filterRunSnapshotForQuery,
  groupRunRows,
  normalizeRunStore,
  reconcileRunCards,
  reopenRunCard,
  runRowMatches,
  runTaskCardId,
  summarizeScanItems
} from './osaState'
import { LOCAL_HOST_INFO } from './orcaCli'

const NOW = Date.UTC(2026, 11, 17, 4, 0, 0) // 2026-12-17 UTC

function worker(overrides: Partial<WorkerView> = {}): WorkerView {
  return {
    dispatchId: 'ctx_1',
    taskId: 'task_1',
    state: 'running',
    liveness: 'live',
    activity: 'working',
    agent: 'codex',
    agentSource: '派发记录',
    terminal: 'term_1',
    terminalState: 'active',
    workspace: 'wt-1',
    hostId: 'local',
    updatedAt: '',
    ...overrides
  }
}

function task(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: 'task_1',
    runId: 'run_1',
    title: '修复登录问题',
    status: 'dispatched',
    spec: '修复登录问题并验证',
    result: '',
    resultTitle: '',
    resultSource: '',
    dependencies: [],
    updatedAt: '2026-12-17T03:00:00Z',
    dispatchId: 'ctx_1',
    assignee: '',
    ...overrides
  }
}

function message(overrides: Partial<MessageView> = {}): MessageView {
  return {
    id: 'msg_1',
    from: 'structworker_1',
    to: 'run:run_1',
    subject: '需要确认',
    body: '是否继续执行？',
    type: 'question',
    createdAt: '2026-12-17T03:10:00Z',
    unread: true,
    deliveredAt: '2026-12-17T03:10:01Z',
    delivered: true,
    taskId: 'task_1',
    dispatchId: 'ctx_1',
    threadId: '',
    replied: false,
    source: '',
    systemReceipt: false,
    ...overrides
  }
}

function run(overrides: Partial<RunView> = {}): RunView {
  return {
    runId: 'run_1',
    name: '登录修复',
    objective: '修复登录问题',
    project: 'project_1',
    projectName: 'Acme',
    handle: 'orca_session_id:router_1',
    canReassess: true,
    activeTaskCount: 1,
    tasks: [task()],
    workers: [worker()],
    messages: [],
    updatedAt: '2026-12-17T03:00:00Z',
    host: 'local',
    hostName: '本机',
    ...overrides
  }
}

const workspaces: WorkspaceView[] = [
  { id: 'wt-1', name: '前端改版', path: '/repo', project: 'project_1', projectName: 'Acme', host: 'local' }
]
const projects: RunProjectView[] = [{ id: 'project_1', name: 'Acme', host: 'local' }]

describe('OSA data mapping', () => {
  test('blockedQuestion keeps 问题： wording and appends unfinished dependency note', () => {
    assert.equal(
      blockedQuestion({ result: '问题：是否允许重启？', dependencies: ['接口联调'] }),
      '依赖：接口联调；问题：是否允许重启？'
    )
    assert.equal(
      blockedQuestion({ result: '卡在权限确认', dependencies: [] }),
      '受阻但未写明要你决定什么；记录：卡在权限确认'
    )
    assert.equal(blockedQuestion({ result: '', dependencies: [] }), '受阻但未写明要你决定什么')
  })

  test('pendingReviewDate parses 复查：YYYY-MM-DD and rejects invalid calendar dates', () => {
    assert.equal(pendingReviewDate('请于 复查：2026-12-31 再检查'), '2026-12-31')
    assert.equal(pendingReviewDate('复查: 2026-01-05'), '2026-01-05')
    assert.equal(pendingReviewDate('复查：2026-02-30'), undefined)
    assert.equal(pendingReviewDate('没有日期'), undefined)
    assert.equal(pendingReviewDate('复查：2026-13-01'), undefined)
  })

  test('isOverduePending only marks past review dates on pending tasks', () => {
    assert.equal(isOverduePending({ status: 'pending', reviewDate: '2026-12-16' }, '2026-12-17'), true)
    assert.equal(isOverduePending({ status: 'pending', reviewDate: '2026-12-17' }, '2026-12-17'), false)
    assert.equal(isOverduePending({ status: 'ready', reviewDate: '2026-12-16' }, '2026-12-17'), false)
    assert.equal(isOverduePending({ status: 'pending' }, '2026-12-17'), false)
  })

  test('readRunFromRaw maps tasks, dependencies, workers, messages and review dates', () => {
    const rawRun = {
      id: 'run_1',
      objective: '修复登录',
      coordinator_handle: 'orca_session_id:router_1',
      project: 'project_1',
      updated_at: '2026-12-17 03:00:00'
    }
    const rawTasks = [
      {
        id: 'task_a',
        task_title: '依赖任务',
        status: 'dispatched',
        spec: 'wait',
        deps: '[]',
        result: '{"body":"进行中"}'
      },
      {
        id: 'task_b',
        task_title: '阻塞任务',
        status: 'blocked',
        deps: '["task_a","task_done"]',
        result: '{"subject":"等待决定","body":"问题：是否合并？","provenance":"worker_report"}',
        dispatch_id: 'ctx_1',
        updated_at: '2026-12-17 03:01:00'
      },
      {
        id: 'task_done',
        task_title: '已完成依赖',
        status: 'completed',
        deps: '[]',
        result: '{"body":"完成"}'
      },
      {
        id: 'task_pending',
        task_title: '等待复查',
        status: 'pending',
        deps: '[]',
        result: '{"body":"请复查：2026-12-10"}'
      }
    ]
    const rawWorkers = [
      {
        dispatchId: 'ctx_1',
        taskId: 'task_b',
        projection: {
          outcome: 'in_progress',
          liveness: { verdict: 'live' },
          stage: { activity: 'working' },
          provider: { id: 'codex' },
          workspace: { id: 'wt-1' }
        },
        agentTerminalHandle: 'term_1',
        terminalState: 'active'
      }
    ]
    const rawMessages = [
      {
        id: 'msg_1',
        run_id: 'run_1',
        from_handle: 'structworker_1',
        to_handle: 'run:run_1',
        type: 'question',
        subject: '需要确认',
        body: '是否继续？',
        payload: JSON.stringify({ taskId: 'task_b', dispatchId: 'ctx_1' }),
        read: 0,
        delivered_at: '2026-12-17 03:02:01',
        created_at: '2026-12-17 03:02:00'
      },
      {
        id: 'msg_2',
        run_id: 'run_1',
        from_handle: 'orca_session_id:router_1',
        to_handle: 'structworker_1',
        type: 'answer',
        subject: '确认',
        body: '继续',
        thread_id: 'msg_1',
        read: 1,
        created_at: '2026-12-17 03:03:00'
      }
    ]
    const view = readRunFromRaw({
      host: LOCAL_HOST_INFO,
      rawRun,
      rawTasks,
      rawWorkers,
      rawMessages,
      workspaces,
      projects
    })
    assert.equal(view.runId, 'run_1')
    assert.equal(view.name, '修复登录')
    assert.equal(view.canReassess, true)
    assert.equal(view.tasks.length, 4)
    const blocked = view.tasks.find((candidate) => candidate.id === 'task_b')!
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.blockedQuestion, '依赖：依赖任务；问题：是否合并？')
    assert.deepEqual(blocked.dependencies, ['依赖任务'])
    assert.equal(blocked.resultTitle, '等待决定')
    assert.equal(blocked.resultSource, 'worker_report')
    assert.equal(blocked.worker?.agent, 'codex')
    const pending = view.tasks.find((candidate) => candidate.id === 'task_pending')!
    assert.equal(pending.reviewDate, '2026-12-10')
    assert.equal(view.messages.length, 2)
    const question = view.messages.find((candidate) => candidate.id === 'msg_1')!
    assert.equal(question.unread, true)
    assert.equal(question.delivered, true)
    assert.equal(question.replied, true)
    assert.equal(question.repliedBy, 'msg_2')
    assert.equal(view.workers[0].liveness, 'live')
    assert.equal(view.workers[0].agent, 'codex')
  })

  test('computeReplied uses sender/recipient direction, timestamps and shared threads', () => {
    const rawRun = { id: 'run_1', coordinator_handle: 'orca_session_id:router_1' }
    const original = message({ id: 'msg_1', createdAt: '2026-12-17T03:00:00Z', threadId: 'root_1' })
    const laterFromSameSender = message({
      id: 'msg_2',
      from: original.from,
      to: 'run:run_1',
      createdAt: '2026-12-17T03:01:00Z',
      threadId: 'root_1',
      type: 'status'
    })
    const laterAnswer = message({
      id: 'msg_3',
      from: 'orca_session_id:router_1',
      to: original.from,
      createdAt: '2026-12-17T03:02:00Z',
      threadId: 'root_1',
      type: 'answer'
    })
    assert.equal(computeReplied([original], rawRun).size, 0)
    assert.equal(computeReplied([original, laterFromSameSender], rawRun).size, 0)
    assert.equal(computeReplied([original, laterAnswer], rawRun).get('msg_1'), 'msg_3')
    // A direct reply addresses `thread_id === msg_1` even without a shared root.
    const direct = message({
      id: 'msg_4',
      from: 'orca_session_id:router_1',
      to: original.from,
      createdAt: '2026-12-17T03:03:00Z',
      threadId: 'msg_1',
      type: 'answer'
    })
    assert.equal(computeReplied([{ ...original, threadId: '' }, direct], rawRun).get('msg_1'), 'msg_4')
  })
})

describe('message actionability', () => {
  const baseRun = run({
    tasks: [task({ id: 'task_1', status: 'dispatched' })],
    workers: [worker()]
  })
  const baseMessage = message()

  test('unread and read-but-unreplied questions are actionable while run/task active', () => {
    assert.equal(evaluateMessage(baseMessage, { run: baseRun }).actionable, true)
    assert.equal(evaluateMessage(baseMessage, { run: baseRun }).reason, 'unread')
    const readMessage = { ...baseMessage, unread: false }
    const evalRead = evaluateMessage(readMessage, { run: baseRun })
    assert.equal(evalRead.actionable, true)
    assert.equal(evalRead.reason, 'read-unanswered')
  })

  test('replied, terminal task, terminal run, local confirm and system/plugin messages are not actionable', () => {
    assert.equal(evaluateMessage({ ...baseMessage, replied: true }, { run: baseRun }).reason, 'replied')
    assert.equal(
      evaluateMessage(baseMessage, {
        run: run({ tasks: [task({ id: 'task_1', status: 'completed' })], workers: [] })
      }).reason,
      'task-terminal'
    )
    assert.equal(
      evaluateMessage(baseMessage, {
        run: run({ tasks: [], workers: [worker({ liveness: 'exited' })] })
      }).reason,
      'run-terminal'
    )
    assert.equal(
      evaluateMessage(baseMessage, { run: baseRun, localConfirmed: true }).reason,
      'locally-confirmed'
    )
    assert.equal(
      evaluateMessage(baseMessage, { run: baseRun, localConfirmed: true, fingerprintChanged: true }).actionable,
      true
    )
    assert.equal(
      evaluateMessage({ ...baseMessage, systemReceipt: true }, { run: baseRun }).reason,
      'system-receipt'
    )
    assert.equal(
      evaluateMessage({ ...baseMessage, source: 'review-board' }, { run: baseRun }).reason,
      'plugin-source'
    )
    assert.equal(evaluateMessage({ ...baseMessage, type: 'status' }, { run: baseRun }).reason, 'not-request')
    assert.equal(
      evaluateMessage({ ...baseMessage, to: 'orca_session_id:someone_else' }, { run: baseRun }).reason,
      'not-addressed'
    )
    assert.equal(evaluateMessage({ ...baseMessage, from: 'run:run_1', to: 'run:run_1' }, { run: baseRun }).reason, 'self')
  })
})

describe('Run ticket descriptors and persistent state machine', () => {
  const mixedRun = () =>
    run({
      tasks: [
        task({ id: 't_blocked', title: '阻塞任务', status: 'blocked', result: '问题：是否合并？', dependencies: ['依赖任务'] }),
        task({ id: 't_failed', title: '失败任务', status: 'failed', result: '编译失败', dispatchId: 'ctx_fail' }),
        task({ id: 't_cancel', title: '取消任务', status: 'failed', result: 'cancelled: user stopped', dispatchId: 'ctx_cancel' }),
        task({ id: 't_overdue', title: '到期任务', status: 'pending', result: '复查：2026-12-10' }),
        task({ id: 't_pending', title: '未来复查', status: 'pending', result: '复查：2026-12-30' }),
        task({ id: 't_ready', title: '就绪任务', status: 'ready' }),
        task({ id: 't_dispatched', title: '已派发', status: 'dispatched' }),
        task({ id: 't_done', title: '完成任务', status: 'completed', dispatchId: 'ctx_1', result: '{"body":"OK"}' }),
        task({ id: 't_wait', title: '依赖任务', status: 'dispatched', dispatchId: 'ctx_wait' })
      ],
      workers: [worker({ taskId: 't_done' }), worker({ taskId: 't_dispatched', dispatchId: 'ctx_2' })]
    })

  test('buildRunDescriptors maps statuses, unresolved deps, overdue flags and completed stats', () => {
    const { descriptors, stats } = buildRunDescriptors([mixedRun()], workspaces, projects, NOW)
    const byId = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]))
    const blocked = byId.get(runTaskCardId('local', 'run_1', 't_blocked'))!
    assert.equal(blocked.ticketStatus, 'blocked')
    assert.equal(blocked.desiredBucket, 'review')
    assert.equal(blocked.needsDecision, true)
    assert.deepEqual(blocked.dependencies, ['依赖任务'])
    assert.equal(blocked.blockedQuestion, '依赖：依赖任务；问题：是否合并？')

    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_failed'))!.ticketStatus, 'failed')
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_cancel'))!.ticketStatus, 'cancelled')
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_cancel'))!.desiredBucket, 'done')
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_overdue'))!.ticketStatus, 'overdue-pending')
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_overdue'))!.overdue, true)
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_pending'))!.desiredBucket, 'working')
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_ready'))!.ticketStatus, 'ready')
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_dispatched'))!.desiredBucket, 'working')
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_done'))!.desiredBucket, 'done')
    assert.equal(byId.get(runTaskCardId('local', 'run_1', 't_done'))!.trackedOnly, true)

    assert.equal(stats.completedTasks, 1)
    assert.equal(stats.blockedTasks, 1)
    assert.equal(stats.failedTasks, 1)
    assert.equal(stats.overduePendingTasks, 1)
    assert.deepEqual(stats.byRun, [{ key: 'run_1', label: '登录修复', count: 1 }])
    assert.deepEqual(stats.byProject, [{ key: 'project_1', label: 'Acme', count: 1 }])
    assert.deepEqual(stats.byWorkspace, [{ key: 'wt-1', label: '前端改版', count: 1 }])
    assert.deepEqual(stats.byAgent, [{ key: 'codex', label: 'codex', count: 1 }])
  })

  test('first run enters actionable items into review without marking them newly, and hides resolved history', () => {
    const { descriptors } = buildRunDescriptors([mixedRun()], workspaces, projects, NOW)
    const first = reconcileRunCards(emptyRunStore(), descriptors, { now: NOW, bootstrapped: true })
    assert.equal(first.store.bootstrapped, true)
    const blockedId = runTaskCardId('local', 'run_1', 't_blocked')
    assert.equal(first.store.records[blockedId].bucket, 'review')
    assert.equal(first.store.records[runTaskCardId('local', 'run_1', 't_done')], undefined)
    assert.equal(first.newlyInReview.length, 0)
    assert.ok(first.cards.some((card) => card.id === blockedId && card.bucket === 'review'))
    assert.equal(first.cards.some((card) => card.taskId === 't_done'), false)
  })

  test('manual confirm, new fingerprint and reopen follow persistent three-state rules', () => {
    const { descriptors } = buildRunDescriptors([mixedRun()], workspaces, projects, NOW)
    const first = reconcileRunCards(emptyRunStore(), descriptors, { now: NOW, bootstrapped: true })
    const blockedId = runTaskCardId('local', 'run_1', 't_blocked')
    const blockedDesc = descriptors.find((descriptor) => descriptor.id === blockedId)!
    const confirmed = confirmRunCard(first.store, blockedId, blockedDesc.fingerprint, NOW + 1000)
    assert.equal(confirmed.records[blockedId].bucket, 'done')
    assert.equal(confirmed.records[blockedId].manualConfirmed, true)

    // Same underlying issue stays done across refreshes and never resurfaces.
    const afterConfirm = reconcileRunCards(confirmed, descriptors, { now: NOW + 2000 })
    assert.equal(afterConfirm.store.records[blockedId].bucket, 'done')
    assert.equal(afterConfirm.newlyInReview.length, 0)

    // Changed task content produces a new fingerprint -> resurfaces into review.
    const changedRun = mixedRun()
    changedRun.tasks[0] = { ...changedRun.tasks[0], result: '问题：新的阻塞问题？' }
    const changed = buildRunDescriptors([changedRun], workspaces, projects, NOW + 3000)
    const resurfaced = reconcileRunCards(confirmed, changed.descriptors, { now: NOW + 3000 })
    assert.equal(resurfaced.store.records[blockedId].bucket, 'review')
    assert.equal(resurfaced.newlyInReview.length >= 1, true)

    // Manual reopen of a resolved card stays in review while fingerprint is unchanged.
    const reopened = reopenRunCard(resurfaced.store, blockedId, NOW + 4000)
    assert.equal(reopened.records[blockedId].bucket, 'review')
    const doneDescriptors = changed.descriptors.map((descriptor) =>
      descriptor.id === blockedId
        ? { ...descriptor, desiredBucket: 'done' as const, ticketStatus: 'completed' as const }
        : descriptor
    )
    const afterResolved = reconcileRunCards(reopened, doneDescriptors, { now: NOW + 5000 })
    assert.equal(afterResolved.store.records[blockedId].bucket, 'review')
  })

  test('task status transitions move cards between working, review and done', () => {
    const workingRun = run({
      tasks: [task({ id: 't1', status: 'dispatched', dispatchId: 'ctx_1' })],
      workers: [worker({ taskId: 't1' })]
    })
    const step1 = buildRunDescriptors([workingRun], workspaces, projects, NOW)
    const seeded = reconcileRunCards(emptyRunStore(), step1.descriptors, { now: NOW, bootstrapped: true })
    const id = runTaskCardId('local', 'run_1', 't1')
    assert.equal(seeded.store.records[id].bucket, 'working')

    const blockedRun = run({
      tasks: [task({ id: 't1', status: 'blocked', result: '问题：怎么办？', dispatchId: 'ctx_1' })],
      workers: [worker({ taskId: 't1', liveness: 'exited' })]
    })
    const step2 = buildRunDescriptors([blockedRun], workspaces, projects, NOW + 1000)
    const inReview = reconcileRunCards(seeded.store, step2.descriptors, { now: NOW + 1000 })
    assert.equal(inReview.store.records[id].bucket, 'review')
    assert.equal(inReview.newlyInReview.length, 1)

    const completedRun = run({
      tasks: [task({ id: 't1', status: 'completed', result: '{"body":"done"}', dispatchId: 'ctx_1' })],
      workers: [worker({ taskId: 't1', liveness: 'exited' })]
    })
    const step3 = buildRunDescriptors([completedRun], workspaces, projects, NOW + 2000)
    const autoDone = reconcileRunCards(inReview.store, step3.descriptors, { now: NOW + 2000 })
    assert.equal(autoDone.store.records[id].bucket, 'done')
    assert.equal(autoDone.cards.find((card) => card.id === id)?.bucket, 'done')
  })

  test('unanswered messages enter review only when actionable; scan respects local confirmation', () => {
    const msg = message({ id: 'msg_1', taskId: 't1' })
    const replied = message({
      id: 'msg_2',
      from: 'orca_session_id:router_1',
      to: 'structworker_1',
      type: 'answer',
      threadId: 'msg_1',
      createdAt: '2026-12-17T03:20:00Z',
      replied: false
    })
    const runWithMessages = run({
      tasks: [task({ id: 't1', status: 'dispatched', dispatchId: 'ctx_1' })],
      workers: [worker({ taskId: 't1' })],
      messages: [msg],
      handle: '',
      canReassess: false
    })
    const described = buildRunDescriptors([runWithMessages], workspaces, projects, NOW)
    const msgIds = described.descriptors.filter((descriptor) => descriptor.ticketStatus === 'unanswered')
    assert.equal(msgIds.length, 1)
    assert.equal(msgIds[0].desiredBucket, 'review')
    const noRouter = described.descriptors.find((descriptor) => descriptor.ticketStatus === 'no-router')!
    assert.equal(noRouter.desiredBucket, 'review')
    assert.equal(described.stats.actionableMessages, 1)
    assert.equal(described.stats.noRouterRuns, 1)

    const snapshot: RunBoardSnapshot = {
      ...emptyRunBoardSnapshot(NOW),
      runs: [
        {
          ...runWithMessages,
          tasks: [task({ id: 't1', status: 'blocked', result: '问题：等等', dispatchId: 'ctx_1' })],
          messages: [msg]
        },
        run({
          runId: 'run_2',
          handle: 'orca_session_id:router_2',
          tasks: [
            task({ id: 'f1', runId: 'run_2', title: '失败', status: 'failed', result: 'boom' }),
            task({ id: 'p1', runId: 'run_2', title: '到期', status: 'pending', result: '复查：2026-12-01' })
          ],
          workers: [worker({ taskId: 'f1', dispatchId: 'ctx_f' })],
          messages: [msg, replied]
        })
      ]
    }
    const items = buildScanItems(snapshot, NOW, {})
    const kinds = items.map((item) => item.kind).sort()
    assert.ok(kinds.includes('blocked'))
    assert.ok(kinds.includes('failed'))
    assert.ok(kinds.includes('overdue-pending'))
    assert.ok(kinds.includes('unanswered'))
    assert.ok(kinds.includes('no-router'))
    const summary = summarizeScanItems(items)
    assert.equal(summary.total, items.length)

    // Local confirmation hides an item from scan until its fingerprint changes.
    const { descriptors } = buildRunDescriptors(snapshot.runs, [], [], NOW)
    const blockedDesc = descriptors.find((descriptor) => descriptor.ticketStatus === 'blocked')!
    const localStore = confirmRunCard(emptyRunStore(), blockedDesc.id, blockedDesc.fingerprint, NOW)
    const afterConfirm = buildScanItems(snapshot, NOW, localStore.records)
    assert.equal(
      afterConfirm.some((item) => item.key === blockedDesc.id),
      false
    )
  })
})

describe('Run board queries, grouping and cache helpers', () => {
  const buildSnapshot = () => {
    const r = run({
      tasks: [
        task({ id: 't_blocked', title: '阻塞工单', status: 'blocked', result: '问题：要合并吗' }),
        task({ id: 't_done', title: '已完成工单', status: 'completed', result: '全部完成', dispatchId: 'ctx_done' }),
        task({ id: 't_work', title: '运行中工单', status: 'dispatched', dispatchId: 'ctx_2' })
      ],
      workers: [
        worker({ taskId: 't_blocked', dispatchId: 'ctx_1' }),
        worker({ taskId: 't_work', dispatchId: 'ctx_2' }),
        worker({ taskId: 't_done', dispatchId: 'ctx_done', liveness: 'exited', agent: 'claude' })
      ]
    })
    const r2 = run({
      runId: 'run_2',
      name: '另一个 Run',
      objective: '检查日志',
      project: 'project_2',
      projectName: 'Beta',
      tasks: [task({ id: 't2', runId: 'run_2', title: '查日志', status: 'pending', spec: '检查日志', result: '等待复查' })],
      workers: [],
      messages: [
        message({
          id: 'msg_x',
          to: 'run:run_2',
          body: '请确认是否清理旧日志'
        })
      ]
    })
    const snapshot: RunBoardSnapshot = {
      ...emptyRunBoardSnapshot(NOW),
      runs: [r, r2],
      workspaces,
      projects,
      agents: [{ id: 'codex', name: 'Codex', host: 'local' }]
    }
    const { stats } = buildRunDescriptors(snapshot.runs, snapshot.workspaces, snapshot.projects, NOW)
    return { ...snapshot, stats }
  }

  test('buildRunRows classifies attention/working/history and groups by run/project/workspace/agent', () => {
    const snapshot = buildSnapshot()
    const rows = buildRunRows(snapshot, NOW)
    const blocked = rows.find((row) => row.taskId === 't_blocked')!
    const working = rows.find((row) => row.taskId === 't_work')!
    const done = rows.find((row) => row.taskId === 't_done')!
    const msgRow = rows.find((row) => row.messageId === 'msg_x')!
    assert.equal(blocked.section, 'attention')
    assert.equal(working.section, 'working')
    assert.equal(done.section, 'history')
    assert.equal(msgRow.section, 'attention')

    assert.equal(runRowMatches(blocked, { host: 'local', status: 'blocked' }), true)
    assert.equal(runRowMatches(blocked, { status: 'failed' }), false)
    assert.equal(runRowMatches(done, { includeHistory: false }), false)
    assert.equal(runRowMatches(done, { includeHistory: true }), true)
    assert.equal(runRowMatches(msgRow, { query: '清理旧日志' }), true)
    assert.equal(runRowMatches(blocked, { query: '不存在的词' }), false)

    const byProject = groupRunRows(rows.filter((row) => row.section !== 'history'), 'project')
    assert.ok(byProject.some((group) => group.name === 'Acme'))
    const byRun = groupRunRows(rows.filter((row) => row.section !== 'history'), 'run')
    assert.ok(byRun.some((group) => group.key === 'run_1'))
    const byAgent = groupRunRows(rows.filter((row) => row.section !== 'history'), 'agent')
    assert.ok(byAgent.some((group) => group.key === 'codex'))
  })

  test('filterRunSnapshotForQuery searches task spec/result and message bodies', () => {
    const snapshot = buildSnapshot()
    const bySpec = filterRunSnapshotForQuery(snapshot, '修复登录问题并验证')
    assert.equal(bySpec.runs.length, 1)
    assert.equal(bySpec.runs[0].runId, 'run_1')
    const byMessage = filterRunSnapshotForQuery(snapshot, '清理旧日志')
    assert.equal(byMessage.runs.length, 1)
    assert.equal(byMessage.runs[0].runId, 'run_2')
    const none = filterRunSnapshotForQuery(snapshot, '完全没有')
    assert.equal(none.runs.length, 0)
  })

  test('normalizeRunStore tolerates malformed data', () => {
    const normalized = normalizeRunStore({ version: 99, records: { x: {} } })
    assert.deepEqual(normalized, emptyRunStore())
    const valid = normalizeRunStore({ version: 1, bootstrapped: true, records: { a: { id: 'a' } } })
    assert.equal(valid.bootstrapped, true)
    assert.ok(valid.records.a)
    assert.equal(ACTIVE_TASK_STATUSES.has('dispatched'), true)
  })

  test('old blocked/failed/completed runs are classified as history and excluded from counts and scan by default', () => {
    const DAY = 24 * 60 * 60 * 1000
    const old = new Date(NOW - 5 * DAY).toISOString()
    const recent = new Date(NOW - 10 * 60 * 1000).toISOString()
    const oldRun = run({
      runId: 'run_old',
      name: '旧 Run',
      updatedAt: old,
      workers: [],
      tasks: [
        task({ id: 't_old_blocked', runId: 'run_old', title: '旧阻塞', status: 'blocked', result: '问题：旧问题？', updatedAt: old }),
        task({ id: 't_old_failed', runId: 'run_old', title: '旧失败', status: 'failed', result: 'boom', updatedAt: old }),
        task({ id: 't_old_done', runId: 'run_old', title: '旧完成', status: 'completed', updatedAt: old })
      ]
    })
    const recentRun = run({
      runId: 'run_new',
      name: '新 Run',
      updatedAt: recent,
      workers: [],
      tasks: [
        task({
          id: 't_new_blocked',
          runId: 'run_new',
          title: '近期阻塞',
          status: 'blocked',
          result: '问题：现在处理吗？',
          updatedAt: recent
        })
      ]
    })
    const { descriptors } = buildRunDescriptors([oldRun, recentRun], workspaces, projects, NOW)
    const byId = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]))
    assert.equal(byId.get(runTaskCardId('local', 'run_old', 't_old_blocked'))?.historical, true)
    assert.equal(byId.get(runTaskCardId('local', 'run_old', 't_old_failed'))?.historical, true)
    assert.equal(byId.get(runTaskCardId('local', 'run_old', 't_old_done'))?.historical, true)
    assert.equal(byId.get(runTaskCardId('local', 'run_new', 't_new_blocked'))?.historical, undefined)

    const snapshot: RunBoardSnapshot = {
      ...emptyRunBoardSnapshot(NOW),
      runs: [oldRun, recentRun],
      workspaces,
      projects
    }
    const rows = buildRunRows(snapshot, NOW)
    const oldBlocked = rows.find((row) => row.taskId === 't_old_blocked')!
    const oldFailed = rows.find((row) => row.taskId === 't_old_failed')!
    const newBlocked = rows.find((row) => row.taskId === 't_new_blocked')!
    assert.equal(oldBlocked.section, 'history')
    assert.equal(oldFailed.section, 'history')
    assert.equal(newBlocked.section, 'attention')
    assert.equal(runRowMatches(oldBlocked, { includeHistory: false }), false)
    assert.equal(runRowMatches(oldBlocked, { includeHistory: true }), true)

    const items = buildScanItems(snapshot, NOW, {})
    assert.equal(items.some((item) => item.taskId === 't_old_blocked'), false)
    assert.equal(items.some((item) => item.taskId === 't_old_failed'), false)
    assert.equal(items.some((item) => item.taskId === 't_new_blocked'), true)
  })
})
