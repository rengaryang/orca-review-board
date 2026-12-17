import { assert, describe, test } from 'orca/testing'
import { CACHE_MAX_BYTES, cachePreview, migrateCache } from './osaCache'
import {
  emptyRunBoardSnapshot,
  type RunBoardSnapshot,
  type RunView,
  type TaskView
} from './osaProtocol'

const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length

function makeTask(runId: string, index: number): TaskView {
  return {
    id: `${runId}_task_${index}`,
    runId,
    title: `任务 ${index} ${'长标题'.repeat(20)}`,
    status: index % 5 === 0 ? 'blocked' : 'dispatched',
    spec: 'A'.repeat(400),
    result: 'B'.repeat(800),
    resultTitle: '结果摘要',
    resultSource: 'worker_report',
    dependencies: ['依赖一', '依赖二'],
    updatedAt: '2026-12-17T03:00:00Z',
    dispatchId: `${runId}_ctx_${index}`,
    assignee: '',
    ...(index % 5 === 0 ? { blockedQuestion: '问题：是否继续？' } : {})
  }
}

function makeRun(index: number, taskCount = 8, messageCount = 6): RunView {
  const runId = `run_${index}`
  return {
    runId,
    name: `运行 ${index} ${'名称'.repeat(20)}`,
    objective: '目标'.repeat(80),
    project: `project_${index % 5}`,
    projectName: `项目 ${index % 5}`,
    handle: `orca_session_id:router_${index}`,
    canReassess: true,
    activeTaskCount: taskCount,
    tasks: Array.from({ length: taskCount }, (_, taskIndex) => makeTask(runId, taskIndex)),
    workers: [
      {
        dispatchId: `${runId}_ctx_0`,
        taskId: `${runId}_task_0`,
        state: 'running',
        liveness: 'live',
        activity: 'working',
        agent: 'codex',
        agentSource: '派发记录',
        terminal: `${runId}_term`,
        terminalState: 'active',
        workspace: `ws_${index % 10}`,
        hostId: 'local',
        updatedAt: ''
      }
    ],
    messages: Array.from({ length: messageCount }, (_, messageIndex) => ({
      id: `${runId}_msg_${messageIndex}`,
      from: `${runId}_term`,
      to: `run:${runId}`,
      subject: `主题 ${messageIndex}`,
      body: '消息正文'.repeat(60),
      type: 'question',
      createdAt: `2026-12-17T03:0${messageIndex}:00Z`,
      unread: true,
      deliveredAt: '2026-12-17T03:00:01Z',
      delivered: true,
      taskId: `${runId}_task_0`,
      dispatchId: `${runId}_ctx_0`,
      threadId: '',
      replied: false,
      source: '',
      systemReceipt: false
    })),
    updatedAt: `2026-12-17T03:${String(index % 60).padStart(2, '0')}:00Z`,
    host: 'local',
    hostName: '本机'
  }
}

function makeHugeSnapshot(runCount = 60): RunBoardSnapshot {
  return {
    ...emptyRunBoardSnapshot(1_700_000_000_000),
    runs: Array.from({ length: runCount }, (_, index) => makeRun(index)),
    workspaces: Array.from({ length: 40 }, (_, index) => ({
      id: `ws_${index}`,
      name: `工作区 ${index} ${'路径'.repeat(30)}`,
      path: `/very/long/path/${'segment/'.repeat(20)}${index}`,
      project: `project_${index % 5}`,
      projectName: `项目 ${index % 5}`,
      host: 'local'
    })),
    projects: Array.from({ length: 5 }, (_, index) => ({
      id: `project_${index}`,
      name: `项目 ${index}`,
      host: 'local'
    })),
    agents: [{ id: 'codex', name: 'Codex', host: 'local' }],
    stats: {
      totalRuns: runCount,
      totalTasks: runCount * 8,
      completedTasks: 12,
      activeTasks: runCount * 8,
      blockedTasks: runCount,
      failedTasks: 2,
      overduePendingTasks: 1,
      actionableMessages: runCount * 2,
      noRouterRuns: 0,
      byRun: [{ key: 'run_0', label: '运行 0', count: 12 }],
      byProject: [{ key: 'project_0', label: '项目 0', count: 12 }],
      byWorkspace: [{ key: 'ws_0', label: '工作区 0', count: 12 }],
      byAgent: [{ key: 'codex', label: 'codex', count: 12 }]
    },
    warnings: Array.from({ length: 20 }, (_, index) => `警告 ${index} ${'详情'.repeat(60)}`)
  }
}

describe('Run board cache preview', () => {
  test('returns a small snapshot unchanged without marking it truncated', () => {
    const small: RunBoardSnapshot = {
      ...emptyRunBoardSnapshot(1),
      runs: [makeRun(0, 1, 1)]
    }
    const preview = cachePreview(small)
    assert.deepEqual(preview, small)
    assert.equal(preview.cache, undefined)
  })

  test('trims oversized snapshots under the storage limit with accurate omitted counts', () => {
    const huge = makeHugeSnapshot()
    assert.ok(bytes(huge) > CACHE_MAX_BYTES)
    const preview = cachePreview(huge, ['run_55', 'run_42'])
    assert.ok(bytes(preview) <= CACHE_MAX_BYTES)
    assert.equal(preview.cache?.truncated, true)
    assert.ok(preview.runs.length > 0 && preview.runs.length < huge.runs.length)
    assert.equal(preview.cache?.omittedRuns, huge.runs.length - preview.runs.length)
    const originalTasks = huge.runs.reduce((sum, run) => sum + run.tasks.length, 0)
    const previewTasks = preview.runs.reduce((sum, run) => sum + run.tasks.length, 0)
    assert.equal(preview.cache?.omittedTasks, originalTasks - previewTasks)
    const originalMessages = huge.runs.reduce((sum, run) => sum + run.messages.length, 0)
    const previewMessages = preview.runs.reduce((sum, run) => sum + run.messages.length, 0)
    assert.equal(preview.cache?.omittedMessages, originalMessages - previewMessages)
    // Stats and aggregated completed groups are preserved even when run details are trimmed.
    assert.equal(preview.stats.completedTasks, 12)
    assert.deepEqual(preview.stats.byProject, huge.stats.byProject)
    assert.deepEqual(preview.stats.byRun, huge.stats.byRun)
  })

  test('prioritizes requested Runs (current scope / expanded items) before newest order', () => {
    const huge = makeHugeSnapshot(80)
    const preview = cachePreview(huge, ['run_5', 'run_70'])
    assert.equal(preview.cache?.truncated, true)
    assert.deepEqual(
      preview.runs.slice(0, 2).map((run) => run.runId).sort(),
      ['run_5', 'run_70']
    )
  })

  test('keeps at least one trimmed Run when a single Run exceeds the limit', () => {
    const oneRun: RunBoardSnapshot = {
      ...emptyRunBoardSnapshot(1),
      runs: [makeRun(0, 120, 60)]
    }
    assert.ok(bytes(oneRun) > CACHE_MAX_BYTES)
    const preview = cachePreview(oneRun, ['run_0'])
    assert.ok(bytes(preview) <= CACHE_MAX_BYTES)
    assert.equal(preview.cache?.truncated, true)
    assert.equal(preview.runs.length, 1)
    assert.equal(preview.runs[0].runId, 'run_0')
    assert.ok(preview.cache!.omittedTasks + preview.runs[0].tasks.length === oneRun.runs[0].tasks.length)
  })

  test('migrateCache rejects invalid persisted values and re-previews valid ones', () => {
    assert.equal(migrateCache(null), null)
    assert.equal(migrateCache({ runs: 'nope' }), null)
    assert.equal(migrateCache({ runs: [{ tasks: [] }], workspaces: [], projects: [], warnings: [] }), null)
    const huge = makeHugeSnapshot(30)
    const migrated = migrateCache(huge)
    assert.ok(migrated)
    assert.ok(bytes(migrated) <= CACHE_MAX_BYTES)
  })
})
