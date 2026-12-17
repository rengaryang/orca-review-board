// Render check scenarios for `orca plugin check` and `orca plugin shot`.
import { defineCheck } from 'orca/testing'
import type { BoardSnapshot } from './protocol'
import type { DoctorReport, RunBoardSnapshot, RunView } from './osaProtocol'

const now = Date.UTC(2026, 11, 5, 1, 10, 0)

function makeSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    cards: [],
    workspaces: [
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 2, workingCount: 1 },
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 }
    ],
    hosts: [{ key: 'local', name: '本机', kind: 'local', reviewCount: 0, workingCount: 0, error: null }],
    warnings: [],
    focusedWorkspace: '后端接口服务',
    settings: {
      workspaceScope: 'all',
      showCompleted: false,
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
    counts: { review: 0, working: 0, done: 0 },
    refreshedAt: now,
    error: null,
    ...overrides
  }
}

const checkRun: RunView = {
  runId: 'run_check',
  name: '登录修复',
  objective: '修复登录并验证',
  project: 'project_check',
  projectName: 'Acme',
  handle: 'orca_session_id:router_check',
  canReassess: true,
  activeTaskCount: 1,
  tasks: [
    {
      id: 'task_check',
      runId: 'run_check',
      title: '合并登录修复',
      status: 'blocked',
      spec: '完整修复说明',
      result: '问题：是否合并到主干？',
      resultTitle: '等待确认',
      resultSource: 'worker_report',
      dependencies: [],
      updatedAt: '2026-12-17T03:10:00Z',
      dispatchId: 'ctx_check',
      assignee: '',
      blockedQuestion: '问题：是否合并到主干？'
    },
    {
      id: 'task_done_check',
      runId: 'run_check',
      title: '已完成的预检查',
      status: 'completed',
      spec: '',
      result: '检查通过',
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
      dispatchId: 'ctx_check',
      taskId: 'task_check',
      state: 'in_progress',
      liveness: 'live',
      activity: 'working',
      agent: 'codex',
      agentSource: '派发记录',
      terminal: 'term_check',
      terminalState: 'active',
      workspace: 'wt-1',
      hostId: 'local',
      updatedAt: ''
    }
  ],
  messages: [
    {
      id: 'msg_check',
      from: 'structworker_check',
      to: 'run:run_check',
      subject: '确认合并',
      body: '是否合并到主干？',
      type: 'question',
      createdAt: '2026-12-17T03:11:00Z',
      unread: true,
      deliveredAt: '2026-12-17T03:11:01Z',
      delivered: true,
      taskId: 'task_check',
      dispatchId: 'ctx_check',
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

function makeRunSnapshot(): RunBoardSnapshot {
  return {
    runs: [checkRun],
    workspaces: [
      { id: 'wt-1', name: '前端改版', path: '/repo', project: 'project_check', projectName: 'Acme', host: 'local' }
    ],
    projects: [{ id: 'project_check', name: 'Acme', host: 'local' }],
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
      byRun: [{ key: 'run_check', label: '登录修复', count: 1 }],
      byProject: [{ key: 'project_check', label: 'Acme', count: 1 }],
      byWorkspace: [{ key: 'wt-1', label: '前端改版', count: 1 }],
      byAgent: [{ key: 'codex', label: 'codex', count: 1 }]
    },
    more: false,
    warnings: [],
    refreshedAt: now
  }
}

function makeDoctorReport(): DoctorReport {
  return {
    ok: true,
    checkedAt: '2026-12-17T04:00:00.000Z',
    cliVersion: '1.4.312',
    runtimeVersion: '1.4.312',
    contractOk: true,
    manifest: { version: '0.2.0', engines: '>=1.4.248', requiredVersion: '1.4.248', compatible: true },
    bundle: { applicable: false, version: '', ok: true, skills: [] },
    storage: { schemaVersion: 1, supported: 1, readOnly: false },
    host: { api: { major: 1, minor: 10 }, available: ['workspace.open'], missing: [] },
    warnings: [],
    errors: []
  }
}

const runRequests = {
  'runs.list': () => makeRunSnapshot(),
  'runs.doctor': () => makeDoctorReport()
}

export default defineCheck({
  empty: {
    requests: {
      ...runRequests,
      'board.get': () => makeSnapshot()
    }
  },
  review_queue: {
    requests: {
      ...runRequests,
      'board.get': () =>
        makeSnapshot({
          cards: [
            {
              id: 's-1',
              kind: 'chat',
              agent: 'antigravity',
              rawState: 'waiting',
              bucket: 'review',
              needsDecision: true,
              activeChildCount: 0,
              waitingForChildren: false,
              env: 'local',
              hostName: '本机',
              isBotChat: false,
              worktreeId: 'wt-1',
              workspace: '前端改版',
              repo: 'web-client',
              paneKey: 'p-1',
              title: '首页导航与交互方案确认',
              replyPreview: '已整理好两版首屏导航文案和按钮层级，请确认采用方案一还是方案二后再推送上线。',
              updatedAt: now - 3 * 60 * 1000,
              reviewSinceAt: now - 3 * 60 * 1000,
              completedAt: null
            },
            {
              id: 's-2',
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
              worktreeId: 'wt-2',
              workspace: '后端接口服务',
              repo: 'acme-platform',
              paneKey: 'p-2',
              title: '登录鉴权中间件重构',
              replyPreview: '已完成会话刷新与权限中间件拆分，42 项集成测试全部通过，可以开始代码审查。',
              updatedAt: now - 12 * 60 * 1000,
              reviewSinceAt: now - 12 * 60 * 1000,
              completedAt: null
            },
            {
              id: 's-3',
              kind: 'chat',
              agent: 'codex',
              rawState: 'done',
              bucket: 'working',
              needsDecision: false,
              activeChildCount: 2,
              waitingForChildren: true,
              env: 'local',
              hostName: '本机',
              isBotChat: false,
              worktreeId: 'wt-2',
              workspace: '后端接口服务',
              repo: 'acme-platform',
              paneKey: 'p-3',
              title: '多路并发压测与日志排查',
              replyPreview: '',
              updatedAt: now - 45 * 1000,
              reviewSinceAt: null,
              completedAt: null
            },
            {
              id: 's-4',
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
              paneKey: 'p-4',
              title: '容器镜像构建提速排查',
              replyPreview: '构建耗时已从 8 分钟降到 90 秒。',
              updatedAt: now - 2 * 60 * 60 * 1000,
              reviewSinceAt: null,
              completedAt: now - 60 * 60 * 1000
            }
          ],
          counts: { review: 2, working: 1, done: 1 }
        })
    }
  },
  with_completed_enabled: {
    requests: {
      ...runRequests,
      'board.get': () =>
        makeSnapshot({
          settings: {
            workspaceScope: 'all',
            showCompleted: true,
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
          cards: [
            {
              id: 's-4',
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
              paneKey: 'p-4',
              title: '容器镜像构建提速排查',
              replyPreview: '构建耗时已从 8 分钟降到 90 秒。',
              updatedAt: now - 2 * 60 * 60 * 1000,
              reviewSinceAt: null,
              completedAt: now - 60 * 60 * 1000
            }
          ],
          counts: { review: 0, working: 0, done: 1 }
        })
    }
  },
  remote_hosts_and_bots: {
    requests: {
      ...runRequests,
      'board.get': () =>
        makeSnapshot({
          hosts: [
            { key: 'local', name: '本机', kind: 'local', reviewCount: 0, workingCount: 1, error: null },
            {
              key: 'cndev',
              name: 'cndev',
              kind: 'remote',
              sshTarget: 'cndev',
              reviewCount: 1,
              workingCount: 0,
              error: null
            },
            {
              key: 'homelab',
              name: 'homelab',
              kind: 'remote',
              sshTarget: 'homelab',
              reviewCount: 0,
              workingCount: 0,
              error: 'SSH 隧道未连接（homelab）'
            }
          ],
          warnings: ['远端主机「homelab」同步失败：SSH 隧道未连接（homelab）'],
          cards: [
            {
              id: 'cndev::17c56a50-541f-4701-b7d9-378ccf696020',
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
              title: '迁移回执整理',
              replyPreview: '迁移结果已汇总，等待你确认。',
              updatedAt: now - 2 * 60 * 1000,
              reviewSinceAt: now - 2 * 60 * 1000,
              completedAt: null
            },
            {
              id: 'local::s-local',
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
              worktreeId: 'wt-local',
              workspace: '前端改版',
              repo: 'web-client',
              paneKey: 'p-local',
              title: '本机进行中的改版',
              replyPreview: '',
              updatedAt: now - 30 * 1000,
              reviewSinceAt: null,
              completedAt: null
            }
          ],
          counts: { review: 1, working: 1, done: 0 }
        })
    }
  },
  run_tickets: {
    requests: {
      ...runRequests,
      'board.get': () =>
        makeSnapshot({
          cards: [
            {
              id: 'runcard::local::run_check::task::task_check',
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
              replyPreview: '问题：是否合并到主干？',
              updatedAt: now - 60 * 1000,
              reviewSinceAt: now - 60 * 1000,
              completedAt: null,
              runId: 'run_check',
              runName: '登录修复',
              taskId: 'task_check',
              dispatchId: 'ctx_check',
              ticketStatus: 'blocked',
              taskStatus: 'blocked',
              blockedQuestion: '问题：是否合并到主干？',
              canReassess: true
            }
          ],
          counts: { review: 1, working: 0, done: 0 }
        })
    }
  },
  bot_needs_you: {
    requests: {
      ...runRequests,
      'runs.list': () => {
        const snapshot = makeRunSnapshot()
        return {
          ...snapshot,
          runs: [],
          stats: {
            ...snapshot.stats,
            totalRuns: 0,
            totalTasks: 0,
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
      },
      'board.get': () =>
        makeSnapshot({
          cards: [
            {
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
              updatedAt: now - 30 * 1000,
              reviewSinceAt: now - 30 * 1000,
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
              itemLinks: [{ kind: 'pr', ref: 'rengaryang/orca-review-board#2', title: 'Keep board responsive' }]
            }
          ],
          counts: { review: 1, working: 0, done: 0 },
          runSummary: {
            totalRuns: 0,
            activeTasks: 0,
            completedTasks: 0,
            blockedTasks: 0,
            failedTasks: 0,
            overduePendingTasks: 0,
            unansweredMessages: 0,
            noRouterRuns: 0,
            urgent: 1,
            todo: 1,
            truncated: false,
            omittedRuns: 0,
            omittedTasks: 0,
            omittedMessages: 0,
            omittedWorkspaces: 0,
            warnings: []
          },
          botNeedsYou: { count: 1, bots: 1, warnings: [] }
        })
    }
  }
})
