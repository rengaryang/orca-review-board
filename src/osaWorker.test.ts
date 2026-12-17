import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BoardHost, LiveSession } from './protocol'
import { LOCAL_HOST_INFO, type HostDiscovery, type HostRead, type OrcaCliAdapter } from './orcaCli'
import { OsaCli, type OsaRunJson, type OsaRunText } from './osaCli'
import { BotNeedsYouClient, botItemCardId, type BotNeedsYouRunner } from './botNeedsYou'
import { buildRunRows, runMessageCardId, runNoRouterCardId, runRowMatches, runTaskCardId } from './osaState'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setOsaCliForTests(null)
  workerModule.__setBotNeedsYouClientForTests(null)
  workerModule.__setRefreshTimingForTests(null)
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForCondition(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(5)
  }
  throw new Error('timed out waiting for condition')
}

function makeSession(id: string, overrides: Partial<LiveSession> = {}): LiveSession {
  const scopeMatch = id.match(/^([^:]+)::(.+)$/)
  const env = overrides.env ?? scopeMatch?.[1] ?? 'local'
  const sessionId = overrides.sessionId ?? scopeMatch?.[2] ?? id
  return {
    id,
    sessionId,
    env,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'working',
    worktreeId: 'wt-1',
    workspace: '前端改版',
    repo: 'web-client',
    paneKey: 'p-1',
    title: '首页导航改版',
    lastAssistantMessage: '',
    updatedAt: 1000,
    activeChildCount: 0,
    hasLiveParent: false,
    ...overrides
  }
}

interface MockCli extends OrcaCliAdapter {
  focused: LiveSession[]
  focusedBots: { botName: string; sessionId: string; env?: string }[]
  setSessions(sessions: LiveSession[]): void
}

function makeMockCli(options: {
  sessions?: LiveSession[]
  discovery?: HostDiscovery
  remote?: Record<string, (host: BoardHost) => HostRead | Promise<HostRead>>
} = {}): MockCli {
  let sessions = options.sessions ?? []
  const focused: LiveSession[] = []
  const focusedBots: { botName: string; sessionId: string; env?: string }[] = []
  return {
    focused,
    focusedBots,
    setSessions(next) {
      sessions = next
    },
    async discoverHosts() {
      return options.discovery ?? { hosts: [LOCAL_HOST_INFO], warnings: [] }
    },
    async listLocalSessions() {
      return [...sessions]
    },
    async listRemoteSessions(host) {
      const handler = options.remote?.[host.key]
      if (handler) return handler(host)
      return { host, ok: true, sessions: [] }
    },
    async focusSession(session) {
      focused.push(session)
      return { ok: true, message: `已打开 ${session.workspace}` }
    },
    async focusBotChat(botName, sessionId, env) {
      focusedBots.push({ botName, sessionId, env })
      return { ok: true }
    },
    async focusNativeChatTab() {
      return { ok: true, via: 'tab' }
    },
    async sendReply() {
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply() {
      return { ok: true, text: '' }
    }
  }
}

function argValue(args: string[], flag: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${flag}=`))
  if (inline) return inline.slice(flag.length + 1)
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

function commandOf(args: string[]): string {
  if (['orchestration', 'worktree', 'project', 'agent', 'terminal'].includes(args[0] || '')) {
    return `${args[0]} ${args[1] || ''}`
  }
  return args[0] || ''
}

interface FakeHostRuns {
  runs: Record<string, any>[]
  tasks: Record<string, Record<string, any>[]>
  workers: Record<string, Record<string, any>[]>
  messages: Record<string, any>[]
  worktrees?: Record<string, any>[]
  projects?: Record<string, any>[]
  agents?: Record<string, any>[]
}

function makeOsaCliForTest(
  hosts: Record<string, FakeHostRuns>,
  options: {
    failEnv?: string
    cliVersion?: string
    runtimeVersion?: string
    statusApp?: Record<string, unknown>
    terminalSwitch?: Record<string, unknown>
    worktreeActivate?: Record<string, unknown>
  } = {}
): { cli: OsaCli; calls: string[][] } {
  const calls: string[][] = []
  const run: OsaRunJson = async (args) => {
    calls.push([...args])
    const env = argValue(args, '--environment') || 'local'
    if (options.failEnv === env) return { ok: false, error: 'remote timeout' }
    const data = hosts[env]
    if (!data) return { ok: false, error: `unknown environment ${env}` }
    const command = commandOf(args)
    if (command === 'orchestration run-list') return { ok: true, result: { runs: data.runs, nextCursor: '' } }
    if (command === 'orchestration run-show') {
      const found = data.runs.find((candidate) => candidate.id === argValue(args, '--id'))
      return found ? { ok: true, result: { run: found } } : { ok: false, error: 'run not found' }
    }
    if (command === 'orchestration task-list') {
      const runId = argValue(args, '--run') || ''
      return { ok: true, result: { tasks: data.tasks[runId] || [] } }
    }
    if (command === 'orchestration worker-list') {
      const runId = argValue(args, '--run') || ''
      return { ok: true, result: { workers: data.workers[runId] || [], page: { nextCursor: '' } } }
    }
    if (command === 'orchestration worker-show') {
      const dispatch = argValue(args, '--dispatch') || ''
      return {
        ok: true,
        result: {
          dispatch: { id: dispatch, dispatchedAt: '2026-12-17 03:00:00' },
          worker: { dispatchId: dispatch, agentTerminalHandle: 'term_x', state: 'succeeded', worktreeId: 'wt-1' }
        }
      }
    }
    if (command === 'orchestration worker-read') {
      return {
        ok: true,
        result: {
          source: 'transcript',
          contentComplete: false,
          cursor: 'cursor_next',
          transcript: {
            messages: [
              { role: 'user', blocks: [{ type: 'text', text: '任务输入' }] },
              { role: 'assistant', blocks: [{ type: 'text', text: '执行结果' }] }
            ]
          }
        }
      }
    }
    if (command === 'orchestration inbox') return { ok: true, result: { messages: data.messages } }
    if (command === 'orchestration reply') return { ok: true, result: { messageId: 'msg_reply' } }
    if (command === 'orchestration send') return { ok: true, result: { messageId: 'msg_reassess' } }
    if (command === 'worktree list') return { ok: true, result: { worktrees: data.worktrees || [] } }
    if (command === 'project list') return { ok: true, result: { projects: data.projects || [] } }
    if (command === 'terminal list') return { ok: true, result: { terminals: [] } }
    if (command === 'terminal show') {
      return { ok: true, result: { terminal: { handle: argValue(args, '--terminal'), worktreeId: 'wt-1', agentIdentity: 'codex' } } }
    }
    if (command === 'terminal switch') {
      return {
        ok: true,
        result:
          options.terminalSwitch ?? {
            focus: { handle: argValue(args, '--terminal'), navigated: true }
          }
      }
    }
    if (command === 'worktree activate') {
      return {
        ok: true,
        result:
          options.worktreeActivate ?? {
            worktreeId: argValue(args, '--worktree'),
            hostWindow: 'requested'
          }
      }
    }
    if (command === 'agent installed') return { ok: true, result: { agents: data.agents || [] } }
    if (command === 'status') {
      return {
        ok: true,
        result: {
          ...(options.statusApp ? { app: options.statusApp } : {}),
          runtime: { reachable: true, appVersion: options.runtimeVersion || '1.4.312' }
        }
      }
    }
    return { ok: false, error: `unexpected ${command}` }
  }
  const runText: OsaRunText = async () => ({
    ok: true,
    stdout: `Orca CLI ${options.cliVersion || '1.4.312'}\n`
  })
  return { cli: new OsaCli({ run, runText, cacheTtlMs: 0 }), calls }
}

function sampleOsaHosts(): Record<string, FakeHostRuns> {
  return {
    local: {
      runs: [
        {
          id: 'run_1',
          objective: '登录修复',
          coordinator_handle: 'orca_session_id:router_1',
          project: 'project_1',
          updated_at: '2026-12-17 03:00:00'
        },
        {
          id: 'run_2',
          objective: '发布检查',
          coordinator_handle: null,
          updated_at: '2026-12-17 02:00:00'
        }
      ],
      tasks: {
        run_1: [
          {
            id: 'task_b',
            run_id: 'run_1',
            task_title: '合并登录修复',
            status: 'blocked',
            spec: '完整 spec',
            deps: '[]',
            result: '{"body":"问题：是否合并？"}',
            dispatch_id: 'ctx_b',
            updated_at: '2026-12-17 03:10:00'
          }
        ],
        run_2: [
          {
            id: 'task_p',
            run_id: 'run_2',
            task_title: '等待复查',
            status: 'pending',
            deps: '[]',
            result: '{"body":"复查：2020-01-01"}',
            updated_at: '2026-12-17 02:00:00'
          }
        ]
      },
      workers: {
        run_1: [
          {
            dispatchId: 'ctx_b',
            taskId: 'task_b',
            projection: {
              outcome: 'in_progress',
              liveness: { verdict: 'live' },
              stage: { activity: 'working' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-1' }
            },
            agentTerminalHandle: 'term_b',
            terminalState: 'active'
          }
        ],
        run_2: []
      },
      messages: [
        {
          id: 'msg_1',
          run_id: 'run_1',
          from_handle: 'structworker_b',
          to_handle: 'run:run_1',
          type: 'question',
          subject: '确认合并',
          body: '是否合并？',
          payload: JSON.stringify({ taskId: 'task_b', dispatchId: 'ctx_b' }),
          read: 0,
          delivered_at: '2026-12-17 03:11:00',
          created_at: '2026-12-17 03:11:00'
        },
        {
          id: 'msg_2',
          run_id: 'run_1',
          from_handle: 'structworker_b',
          to_handle: 'run:run_1',
          type: 'question',
          subject: '追加确认',
          body: '需要追加确认吗？',
          payload: JSON.stringify({ taskId: 'task_b', dispatchId: 'ctx_b' }),
          read: 1,
          delivered_at: '2026-12-17 03:12:00',
          created_at: '2026-12-17 03:12:00'
        }
      ],
      worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'project_1' }],
      projects: [{ id: 'project_1', displayName: 'Acme' }],
      agents: [{ id: 'codex', name: 'Codex', default: true }]
    },
    cndev: {
      runs: [
        {
          id: 'run_r',
          objective: '远端构建',
          coordinator_handle: 'orca_session_id:router_remote',
          updated_at: '2026-12-17 01:00:00'
        }
      ],
      tasks: {
        run_r: [
          {
            id: 'task_f',
            run_id: 'run_r',
            task_title: '远端失败任务',
            status: 'failed',
            deps: '[]',
            result: '{"body":"构建失败"}',
            updated_at: '2026-12-17 01:00:00'
          }
        ]
      },
      workers: { run_r: [] },
      messages: [],
      agents: [{ id: 'omp', name: 'OMP', default: true }]
    }
  }
}

test('Run/ticket cards integrate with three-state review, detail, actions, scan dedupe and doctor', async () => {
  const cndevHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const cli = makeMockCli({
    sessions: [makeSession('local::s1', { rawState: 'working', title: '本机会话' })],
    discovery: { hosts: [LOCAL_HOST_INFO, cndevHost], warnings: [] }
  })
  const hosts = sampleOsaHosts()
  const { cli: osaCli, calls: osaCalls } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-1', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-1', kind: 'worktree', name: '前端改版', project: 'Acme', path: '/repo', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true },
      'terminal.focus': { focused: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })

  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.error, null)
  const blockedCard = snap.cards.find((card) => card.taskId === 'task_b')!
  assert.ok(blockedCard)
  assert.equal(blockedCard.source, 'task')
  assert.equal(blockedCard.bucket, 'review')
  assert.equal(blockedCard.needsDecision, true)
  assert.equal(blockedCard.env, 'local')
  assert.equal(blockedCard.runId, 'run_1')
  const msgCard = snap.cards.find((card) => card.messageId === 'msg_1')!
  assert.equal(msgCard.source, 'message')
  assert.equal(msgCard.bucket, 'review')
  assert.equal(msgCard.unread, true)
  const overdueCard = snap.cards.find((card) => card.taskId === 'task_p')!
  assert.equal(overdueCard.ticketStatus, 'overdue-pending')
  assert.equal(overdueCard.overdue, true)
  const remoteCard = snap.cards.find((card) => card.taskId === 'task_f')!
  assert.equal(remoteCard.env, 'cndev')
  assert.equal(remoteCard.bucket, 'review')
  assert.equal(snap.cards.some((card) => card.ticketStatus === 'no-router'), true)
  assert.ok((snap.runSummary?.urgent || 0) >= 2)

  assert.ok(osaCalls.some((args) => argValue(args, '--environment') === 'cndev'))
  assert.ok(osaCalls.some((args) => commandOf(args) === 'orchestration run-list' && !args.includes('--environment')))

  const detail = await worker.request('runs.detail', { host: 'local', runId: 'run_1', taskId: 'task_b' })
  assert.equal(detail.spec, '完整 spec')
  assert.equal(detail.result, '问题：是否合并？')
  assert.match(detail.text, /任务输入/)
  assert.equal(detail.messages.length, 2)
  assert.equal(detail.messages.find((message) => message.id === 'msg_1')?.delivered, true)
  const afterDetail = await worker.request('board.get', {})
  assert.equal(afterDetail.cards.find((card) => card.id === blockedCard.id)?.bucket, 'review')

  const completed = await worker.request('card.complete', { id: blockedCard.id })
  assert.equal(completed.ok, true)
  assert.equal(completed.snapshot?.cards.find((card) => card.id === blockedCard.id)?.bucket, 'done')
  const reopened = await worker.request('card.reopen', { id: blockedCard.id })
  assert.equal(reopened.ok, true)
  assert.equal(reopened.snapshot?.cards.find((card) => card.id === blockedCard.id)?.bucket, 'review')

  const reply = await worker.request('runs.action', {
    host: 'local',
    runId: 'run_1',
    messageId: 'msg_1',
    kind: 'reply',
    text: '可以合并'
  })
  assert.equal(reply.ok, true)
  const replyCall = osaCalls.find((args) => commandOf(args) === 'orchestration reply')!
  assert.equal(argValue(replyCall, '--id'), 'msg_1')
  assert.equal(argValue(replyCall, '--body'), '可以合并')
  assert.equal(reply.snapshot?.cards.find((card) => card.id === msgCard.id)?.bucket, 'done')

  const reassess = await worker.request('runs.action', {
    host: 'local',
    runId: 'run_1',
    taskId: 'task_b',
    kind: 'reassess'
  })
  assert.equal(reassess.ok, true)
  assert.match(reassess.receipt || '', /msg_reassess/)
  const sendCall = osaCalls.find((args) => commandOf(args) === 'orchestration send')!
  assert.equal(argValue(sendCall, '--run'), 'run_1')
  assert.equal(argValue(sendCall, '--to'), 'run:run_1')

  const opened = await worker.request('runs.action', {
    host: 'local',
    runId: 'run_1',
    taskId: 'task_b',
    kind: 'open'
  })
  assert.equal(opened.ok, true)

  const scan1 = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan1.ok, true)
  assert.equal(scan1.summary.blocked, 1)
  assert.equal(scan1.summary.failed, 1)
  assert.equal(scan1.summary.overduePending, 1)
  assert.equal(scan1.summary.unanswered, 1)
  assert.equal(scan1.summary.noRouter, 1)
  assert.equal(scan1.notificationCount, 0)
  assert.equal(host.callsOf('notifications.show').length, 0)

  const scan2 = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan2.notificationCount, 0)
  assert.equal(host.callsOf('notifications.show').length, 0)

  hosts.local.tasks.run_1.push({
    id: 'task_b2',
    run_id: 'run_1',
    task_title: '新的阻塞任务',
    status: 'blocked',
    deps: '[]',
    result: '{"body":"问题：新问题？"}',
    updated_at: '2026-12-17 03:30:00'
  })
  const scan3 = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan3.summary.blocked, 2)
  assert.equal(scan3.notificationCount, 1)
  assert.equal(host.callsOf('notifications.show').length, 1)

  const doctor = await worker.request('runs.doctor', { force: true })
  assert.equal(doctor.cliVersion, '1.4.312')
  assert.equal(doctor.runtimeVersion, '1.4.312')
  assert.equal(doctor.manifest.version, '0.2.6')
  assert.equal(doctor.manifest.compatible, true)
  assert.equal(doctor.contractOk, true)
  assert.equal(doctor.storage.schemaVersion, 1)
  assert.equal(doctor.storage.readOnly, false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('no-router run row stays consistent across board counts, Run list, scan, status bar and confirm', async () => {
  const recent = new Date(Date.now() - 60_000).toISOString()
  const hosts: Record<string, FakeHostRuns> = {
    local: {
      runs: [
        {
          id: 'run_no_router',
          name: '无主 Run',
          objective: '没有 Router 的活跃 Run',
          coordinator_handle: null,
          project: 'project_1',
          updated_at: recent
        }
      ],
      tasks: {
        run_no_router: [
          {
            id: 'task_open',
            run_id: 'run_no_router',
            task_title: '未完成任务',
            status: 'dispatched',
            spec: '等待执行',
            deps: '[]',
            result: '{}',
            updated_at: recent
          },
          {
            id: 'task_blocked',
            run_id: 'run_no_router',
            task_title: '阻塞任务',
            status: 'blocked',
            spec: '需要决定',
            deps: '[]',
            result: '{"body":"问题：是否继续？"}',
            updated_at: recent
          }
        ]
      },
      workers: { run_no_router: [] },
      messages: [
        {
          id: 'msg_open',
          run_id: 'run_no_router',
          from_handle: 'structworker_none',
          to_handle: 'run:run_no_router',
          type: 'question',
          subject: '待回复问题',
          body: '是否继续执行？',
          payload: JSON.stringify({ taskId: 'task_open', dispatchId: 'ctx_open' }),
          read: 0,
          delivered_at: recent,
          created_at: recent
        }
      ],
      worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'project_1' }],
      projects: [{ id: 'project_1', displayName: 'Acme' }]
    }
  }
  const cli = makeMockCli({ sessions: [], discovery: { hosts: [LOCAL_HOST_INFO], warnings: [] } })
  const { cli: osaCli } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const host = mockHost()
  const worker = await mountWorker(workerModule, { host })

  const noRouterId = runNoRouterCardId('local', 'run_no_router')
  const blockedId = runTaskCardId('local', 'run_no_router', 'task_blocked')
  const messageId = runMessageCardId('local', 'run_no_router', 'msg_open')

  const snap = await worker.request('board.get', { refresh: true })
  const noRouterCard = snap.cards.find((card) => card.id === noRouterId)
  assert.ok(noRouterCard)
  assert.equal(noRouterCard.bucket, 'review')
  assert.equal(noRouterCard.ticketStatus, 'no-router')
  assert.equal(noRouterCard.source, 'run')
  assert.equal(snap.counts.review, 3, 'blocked + message + run no-router')
  assert.equal(snap.runSummary?.todo, 3)
  assert.equal(snap.runSummary?.noRouterRuns, 1)
  assert.equal(snap.runSummary?.urgent, 1)
  const statusCalls = host.callsOf('statusBar.update')
  const lastStatus = statusCalls[statusCalls.length - 1]
  assert.ok(JSON.stringify(lastStatus).includes('待办 3'))
  assert.ok(JSON.stringify(lastStatus).includes('紧急 1'))

  const listed = await worker.request('runs.list', {})
  const rows = buildRunRows(listed, Date.now())
  const noRouterRow = rows.find((row) => row.id === noRouterId)
  assert.ok(noRouterRow, 'Run / 工单 list must expose the run-level no-router row')
  assert.equal(noRouterRow.kind, 'run')
  assert.equal(noRouterRow.section, 'attention')
  assert.equal(noRouterRow.canReassess, false)
  assert.match(noRouterRow.summary, /Run 没有绑定 Router/)
  assert.equal(runRowMatches(noRouterRow, { status: 'no-router' }), true)
  assert.equal(runRowMatches(noRouterRow, { status: 'attention' }), true)
  const attentionRows = rows.filter((row) => row.section === 'attention')
  assert.equal(attentionRows.length, 3, 'each counted Run review card has a visible row')

  const detail = await worker.request('runs.detail', { host: 'local', runId: 'run_no_router' })
  assert.equal(detail.runId, 'run_no_router')
  assert.equal(detail.taskId, undefined)
  assert.equal(detail.spec, '没有 Router 的活跃 Run')

  const scan = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan.summary.noRouter, 1)
  assert.equal(scan.summary.blocked, 1)
  assert.equal(scan.summary.unanswered, 1)
  assert.equal(scan.summary.items.some((item) => item.kind === 'no-router' && item.key === noRouterId), true)

  const confirmed = await worker.request('card.complete', { id: noRouterId })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.snapshot?.cards.find((card) => card.id === noRouterId)?.bucket, 'done')
  assert.equal(confirmed.snapshot?.counts.review, 2)
  const afterConfirm = await worker.request('runs.list', {})
  assert.equal(afterConfirm.confirmedIds?.includes(noRouterId), true)
  const rowsAfterConfirm = buildRunRows(afterConfirm, Date.now())
  assert.equal(rowsAfterConfirm.find((row) => row.id === noRouterId)?.section, 'history')
  assert.equal(
    rowsAfterConfirm.some((row) => row.id === noRouterId && runRowMatches(row, { includeHistory: false })),
    false
  )
  assert.equal(rowsAfterConfirm.some((row) => row.id === blockedId && row.section === 'attention'), true)
  assert.equal(rowsAfterConfirm.some((row) => row.id === messageId && row.section === 'attention'), true)
  await worker.deactivate()
})

test('stale no-router run moves to history, is excluded from scan and is removed by clean', async () => {
  const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
  const hosts: Record<string, FakeHostRuns> = {
    local: {
      runs: [
        {
          id: 'run_stale_no_router',
          name: '陈旧无主 Run',
          objective: '陈旧 Run',
          coordinator_handle: null,
          project: 'project_1',
          updated_at: old
        }
      ],
      tasks: {
        run_stale_no_router: [
          {
            id: 'task_stale',
            run_id: 'run_stale_no_router',
            task_title: '陈旧任务',
            status: 'dispatched',
            spec: '旧任务',
            deps: '[]',
            result: '{}',
            updated_at: old
          }
        ]
      },
      workers: { run_stale_no_router: [] },
      messages: [
        {
          id: 'msg_stale',
          run_id: 'run_stale_no_router',
          from_handle: 'structworker_old',
          to_handle: 'run:run_stale_no_router',
          type: 'question',
          subject: '旧问题',
          body: '还有效吗？',
          payload: '{}',
          read: 0,
          delivered_at: old,
          created_at: old
        }
      ],
      worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'project_1' }],
      projects: [{ id: 'project_1', displayName: 'Acme' }]
    }
  }
  const cli = makeMockCli({ sessions: [], discovery: { hosts: [LOCAL_HOST_INFO], warnings: [] } })
  const { cli: osaCli } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const noRouterId = runNoRouterCardId('local', 'run_stale_no_router')
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.some((card) => card.id === noRouterId), false)
  const listed = await worker.request('runs.list', { force: true, includeHistory: true })
  const row = buildRunRows(listed, Date.now()).find((candidate) => candidate.id === noRouterId)
  assert.ok(row)
  assert.equal(row.section, 'history')
  assert.equal(runRowMatches(row, { includeHistory: false }), false)
  const scan = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan.summary.noRouter, 0)

  const cleaned = await worker.request('runs.clean', {})
  assert.equal(cleaned.ok, true)
  assert.ok((cleaned.cleaned || 0) >= 1)
  const afterClean = await worker.request('runs.list', { includeHistory: true })
  assert.equal(afterClean.dismissedIds?.includes(noRouterId), true)
  assert.equal(buildRunRows(afterClean, Date.now()).some((candidate) => candidate.id === noRouterId), false)
  await worker.deactivate()
})

test('cache trimming keeps top badges, Run stats, cards, status bar and scan aligned', async () => {
  const now = Date.now()
  const recentIso = new Date(now - 5 * 60 * 1000).toISOString()
  const recentSql = recentIso.replace('T', ' ').slice(0, 19)
  const hugeRunId = 'run_huge_cache'
  const runs: Record<string, any>[] = [
    {
      id: hugeRunId,
      objective: '超大已完成 Run',
      coordinator_handle: 'orca_session_id:router_huge',
      updated_at: recentSql
    }
  ]
  const tasks: Record<string, Record<string, any>[]> = {
    [hugeRunId]: Array.from({ length: 560 }, (_, index) => ({
      id: `bulk_${index}`,
      run_id: hugeRunId,
      task_title: `已完成任务 ${index} ${'长标题'.repeat(20)}`,
      status: 'completed',
      deps: '[]',
      result: '完成结果'.repeat(200),
      dispatch_id: `ctx_bulk_${index}`,
      updated_at: recentSql
    }))
  }
  const workers: Record<string, Record<string, any>[]> = { [hugeRunId]: [] }
  const messages: Record<string, any>[] = []

  for (let index = 0; index < 5; index += 1) {
    const runId = `run_action_${index}`
    runs.push({
      id: runId,
      objective: `待处理 Run ${index}`,
      coordinator_handle: `orca_session_id:router_action_${index}`,
      updated_at: recentSql
    })
    tasks[runId] = [
      {
        id: `blocked_${index}`,
        run_id: runId,
        task_title: `阻塞任务 ${index}`,
        status: 'blocked',
        deps: '[]',
        result: '{"body":"问题：请确认"}',
        dispatch_id: `ctx_blocked_${index}`,
        updated_at: recentSql
      },
      {
        id: `failed_${index}`,
        run_id: runId,
        task_title: `失败任务 ${index}`,
        status: 'failed',
        deps: '[]',
        result: 'boom',
        dispatch_id: `ctx_failed_${index}`,
        updated_at: recentSql
      },
      {
        id: `overdue_${index}`,
        run_id: runId,
        task_title: `到期复查 ${index}`,
        status: 'pending',
        deps: '[]',
        result: '{"body":"复查：2020-01-01"}',
        dispatch_id: `ctx_overdue_${index}`,
        updated_at: recentSql
      }
    ]
    workers[runId] = []
    messages.push({
      id: `msg_action_${index}`,
      run_id: runId,
      from_handle: `structworker_action_${index}`,
      to_handle: `run:${runId}`,
      type: 'question',
      subject: `待回复消息 ${index}`,
      body: '需要你回复吗？',
      payload: JSON.stringify({
        taskId: `blocked_${index}`,
        dispatchId: `ctx_blocked_${index}`
      }),
      read: 0,
      delivered_at: recentSql,
      created_at: recentSql
    })
  }
  const hosts: Record<string, FakeHostRuns> = {
    local: {
      runs,
      tasks,
      workers,
      messages,
      worktrees: [
        { id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'project_1' }
      ],
      projects: [{ id: 'project_1', displayName: 'Acme' }],
      agents: [{ id: 'codex', name: 'Codex', default: true }]
    }
  }
  const cli = makeMockCli({
    sessions: [],
    discovery: { hosts: [LOCAL_HOST_INFO], warnings: [] }
  })
  const { cli: osaCli } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const snap = await worker.request('board.get', { refresh: true })
  const runCards = snap.cards.filter(
    (card) => card.source === 'task' || card.source === 'message' || card.source === 'run'
  )
  assert.equal(runCards.length, 20)
  assert.equal(snap.counts.review, 20)
  assert.equal(snap.runSummary?.todo, 20)
  assert.equal(snap.runSummary?.urgent, 15)
  assert.equal(snap.runSummary?.blockedTasks, 5)
  assert.equal(snap.runSummary?.failedTasks, 5)
  assert.equal(snap.runSummary?.overduePendingTasks, 5)
  assert.equal(snap.runSummary?.unansweredMessages, 5)
  assert.equal(snap.runSummary?.truncated, true)
  assert.ok((snap.runSummary?.omittedTasks ?? 0) > 0)

  const listed = await worker.request('runs.list', {})
  const rows = buildRunRows(listed, Date.now())
  assert.equal(rows.filter((row) => row.section === 'attention').length, 20)
  assert.equal(
    rows.filter((row) => row.section !== 'history' && row.ticketStatus === 'blocked').length,
    5
  )
  assert.equal(
    rows.filter((row) => row.section !== 'history' && row.ticketStatus === 'failed').length,
    5
  )
  assert.equal(
    rows.filter((row) => row.section !== 'history' && row.ticketStatus === 'overdue-pending').length,
    5
  )
  assert.equal(listed.stats.totalRuns, listed.runs.length)
  assert.equal(listed.stats.totalTasks, listed.runs.reduce((sum, run) => sum + run.tasks.length, 0))
  assert.equal(listed.stats.blockedTasks, snap.runSummary?.blockedTasks)
  assert.equal(listed.stats.failedTasks, snap.runSummary?.failedTasks)
  assert.equal(listed.stats.overduePendingTasks, snap.runSummary?.overduePendingTasks)
  assert.equal(listed.stats.actionableMessages, snap.runSummary?.unansweredMessages)
  assert.equal(listed.cache?.truncated, true)

  const scan = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan.summary.blocked, 5)
  assert.equal(scan.summary.failed, 5)
  assert.equal(scan.summary.overduePending, 5)
  assert.equal(scan.summary.unanswered, 5)
  assert.equal(scan.summary.total, 20)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('stale blocked remote ticket is auto-archived, excluded from urgent/status/scan, and cleaned idempotently', async () => {
  const cndevHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const now = Date.now()
  const oldIso = new Date(now - (2 * 24 + 18) * 60 * 60 * 1000).toISOString()
  const releasedIso = new Date(now - (2 * 24 + 17) * 60 * 60 * 1000).toISOString()
  const recentIso = new Date(now - 5 * 60 * 1000).toISOString()
  const hosts: Record<string, FakeHostRuns> = {
    local: {
      runs: [
        {
          id: 'run_active',
          objective: '本地活跃任务',
          coordinator_handle: 'orca_session_id:router_local',
          updated_at: recentIso
        }
      ],
      tasks: {
        run_active: [
          {
            id: 'task_active',
            run_id: 'run_active',
            task_title: '本地活跃阻塞',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：仍然活跃？"}',
            dispatch_id: 'ctx_active',
            updated_at: recentIso
          }
        ]
      },
      workers: {
        run_active: [
          {
            dispatchId: 'ctx_active',
            taskId: 'task_active',
            projection: {
              outcome: 'in_progress',
              liveness: { verdict: 'live' },
              stage: { activity: 'working' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-1' }
            }
          }
        ]
      },
      messages: [],
      worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'project_1' }],
      projects: [{ id: 'project_1', displayName: 'Acme' }]
    },
    cndev: {
      runs: [
        {
          id: 'run_9058f29a5685',
          objective: '只读分析 hyctl 仓库 vedb_v2.6.0 代码',
          coordinator_handle: 'orca_session_id:router_remote',
          updated_at: oldIso
        }
      ],
      tasks: {
        run_9058f29a5685: [
          {
            id: 'task_aa838ecafca2',
            run_id: 'run_9058f29a5685',
            task_title: '只读分析 hyctl 仓库',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：下发 hyctl 安装包失败？"}',
            dispatch_id: 'ctx_48e7d269a054',
            updated_at: oldIso
          }
        ]
      },
      workers: {
        run_9058f29a5685: [
          {
            dispatchId: 'ctx_48e7d269a054',
            taskId: 'task_aa838ecafca2',
            projection: {
              outcome: 'stopped',
              liveness: { verdict: 'exited' },
              stage: { activity: '' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-lost' }
            },
            agentTerminalHandle: 'structworker_8493a570',
            terminalState: 'released',
            resource: { releaseCompletedAt: releasedIso }
          }
        ]
      },
      messages: []
    }
  }
  const cli = makeMockCli({ sessions: [], discovery: { hosts: [LOCAL_HOST_INFO, cndevHost], warnings: [] } })
  const { cli: osaCli } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const host = mockHost({ results: { 'workspace.readContext': { workspaceId: 'wt-1', branch: '', displayName: '前端改版', terminals: [] } } })
  const worker = await mountWorker(workerModule, { host })

  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.some((card) => card.taskId === 'task_aa838ecafca2'), false)
  assert.equal(snap.cards.some((card) => card.taskId === 'task_active'), true)
  assert.equal(snap.counts.review, 1)
  assert.equal(snap.runSummary?.urgent, 1)
  assert.equal(snap.runSummary?.blockedTasks, 1)
  const statusCalls = host.callsOf('statusBar.update')
  const lastStatus = statusCalls[statusCalls.length - 1]
  assert.ok(JSON.stringify(lastStatus).includes('待办 1'))
  assert.ok(JSON.stringify(lastStatus).includes('紧急 1'))

  const scanBefore = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scanBefore.summary.blocked, 1)
  assert.equal(scanBefore.summary.items.some((item) => item.taskId === 'task_aa838ecafca2'), false)
  assert.equal(scanBefore.summary.items.some((item) => item.taskId === 'task_active'), true)

  const firstClean = await worker.request('runs.clean', {})
  assert.equal(firstClean.ok, true)
  assert.equal(firstClean.cleaned, 1)
  assert.equal(firstClean.message, '已清理 1 项')
  assert.equal(firstClean.snapshot?.cards.some((card) => card.taskId === 'task_aa838ecafca2'), false)
  assert.equal(firstClean.snapshot?.cards.some((card) => card.taskId === 'task_active'), true)
  assert.equal(firstClean.snapshot?.runSummary?.urgent, 1)

  const scanAfter = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scanAfter.summary.blocked, 1)
  assert.equal(scanAfter.summary.items.some((item) => item.taskId === 'task_aa838ecafca2'), false)

  const secondClean = await worker.request('runs.clean', {})
  assert.equal(secondClean.ok, true)
  assert.equal(secondClean.cleaned, 0)
  assert.equal(secondClean.message, '没有可清理的项')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('runs.list reflects confirmed and cleaned Run rows, persists across restart, and keeps active tasks', async () => {
  const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString()
  const oldIso = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
  const hosts: Record<string, FakeHostRuns> = {
    local: {
      runs: [
        {
          id: 'run_confirm',
          objective: '确认与清理测试',
          coordinator_handle: 'orca_session_id:router_confirm',
          updated_at: recentIso
        },
        {
          id: 'run_old',
          objective: '旧历史 Run',
          coordinator_handle: 'orca_session_id:router_old',
          updated_at: oldIso
        }
      ],
      tasks: {
        run_confirm: [
          {
            id: 'task_blocked',
            run_id: 'run_confirm',
            task_title: '待确认阻塞',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：确认吗？"}',
            dispatch_id: 'ctx_blocked',
            updated_at: recentIso
          },
          {
            id: 'task_active',
            run_id: 'run_confirm',
            task_title: '进行中任务',
            status: 'dispatched',
            deps: '[]',
            result: '正在执行',
            dispatch_id: 'ctx_active',
            updated_at: recentIso
          },
          {
            id: 'task_done',
            run_id: 'run_confirm',
            task_title: '已完成任务',
            status: 'completed',
            deps: '[]',
            result: '全部完成',
            dispatch_id: 'ctx_done',
            updated_at: recentIso
          }
        ],
        run_old: [
          {
            id: 'task_old_blocked',
            run_id: 'run_old',
            task_title: '历史阻塞任务',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：旧问题？"}',
            updated_at: oldIso
          }
        ]
      },
      workers: {
        run_confirm: [
          {
            dispatchId: 'ctx_blocked',
            taskId: 'task_blocked',
            projection: {
              outcome: 'in_progress',
              liveness: { verdict: 'live' },
              stage: { activity: 'working' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-1' }
            }
          },
          {
            dispatchId: 'ctx_active',
            taskId: 'task_active',
            projection: {
              outcome: 'in_progress',
              liveness: { verdict: 'live' },
              stage: { activity: 'working' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-1' }
            }
          },
          {
            dispatchId: 'ctx_done',
            taskId: 'task_done',
            projection: {
              outcome: 'succeeded',
              liveness: { verdict: 'exited' },
              stage: { activity: '' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-1' }
            }
          }
        ],
        run_old: []
      },
      messages: [
        {
          id: 'msg_confirm',
          run_id: 'run_confirm',
          from_handle: 'structworker_blocked',
          to_handle: 'run:run_confirm',
          type: 'question',
          subject: '确认问题',
          body: '是否合并？',
          payload: JSON.stringify({ taskId: 'task_blocked', dispatchId: 'ctx_blocked' }),
          read: 0,
          delivered_at: recentIso,
          created_at: recentIso
        }
      ],
      worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'project_1' }],
      projects: [{ id: 'project_1', displayName: 'Acme' }]
    }
  }
  const cli = makeMockCli({ sessions: [], discovery: { hosts: [LOCAL_HOST_INFO], warnings: [] } })
  const { cli: osaCli } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const host = mockHost()
  let worker = await mountWorker(workerModule, { host })

  const blockedId = runTaskCardId('local', 'run_confirm', 'task_blocked')
  const activeId = runTaskCardId('local', 'run_confirm', 'task_active')
  const doneId = runTaskCardId('local', 'run_confirm', 'task_done')
  const messageId = runMessageCardId('local', 'run_confirm', 'msg_confirm')
  const oldBlockedId = runTaskCardId('local', 'run_old', 'task_old_blocked')

  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.find((card) => card.id === blockedId)?.bucket, 'review')
  assert.equal(snap.cards.find((card) => card.id === activeId)?.bucket, 'working')
  assert.equal(snap.cards.find((card) => card.id === messageId)?.bucket, 'review')
  assert.equal(snap.counts.review, 2)
  assert.equal(snap.counts.working, 1)

  const before = await worker.request('runs.list', {})
  assert.deepEqual(before.confirmedIds || [], [])
  assert.equal(buildRunRows(before, Date.now()).find((row) => row.id === blockedId)?.section, 'attention')

  const completedTask = await worker.request('card.complete', { id: blockedId })
  assert.equal(completedTask.ok, true)
  assert.equal(completedTask.snapshot?.counts.review, 1)
  const afterTask = await worker.request('runs.list', {})
  assert.equal(afterTask.confirmedIds?.includes(blockedId), true)
  assert.equal(afterTask.confirmedIds?.includes(activeId), false)
  const rowsAfterTask = buildRunRows(afterTask, Date.now())
  assert.equal(rowsAfterTask.find((row) => row.id === blockedId)?.section, 'history')
  assert.equal(rowsAfterTask.find((row) => row.id === activeId)?.section, 'working')
  assert.equal(rowsAfterTask.find((row) => row.id === messageId)?.section, 'attention')

  const replied = await worker.request('runs.action', {
    host: 'local',
    runId: 'run_confirm',
    messageId: 'msg_confirm',
    kind: 'reply',
    text: '可以合并'
  })
  assert.equal(replied.ok, true)
  assert.equal(replied.snapshot?.counts.review, 0)
  assert.equal(replied.snapshot?.counts.working, 1)
  const afterReply = await worker.request('runs.list', {})
  assert.equal(afterReply.confirmedIds?.includes(messageId), true)
  const rowsAfterReply = buildRunRows(afterReply, Date.now())
  assert.equal(rowsAfterReply.some((row) => row.section === 'attention'), false)
  assert.equal(rowsAfterReply.find((row) => row.id === activeId)?.section, 'working')

  const scan = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan.summary.blocked, 0)
  assert.equal(scan.summary.unanswered, 0)

  await worker.deactivate()
  worker = await mountWorker(workerModule, { host })
  const restarted = await worker.request('board.get', { refresh: true })
  assert.equal(restarted.counts.review, 0)
  assert.equal(restarted.counts.working, 1)
  const persisted = await worker.request('runs.list', {})
  assert.equal(persisted.confirmedIds?.includes(blockedId), true)
  assert.equal(persisted.confirmedIds?.includes(messageId), true)
  assert.equal(
    buildRunRows(persisted, Date.now()).some((row) => row.section === 'attention'),
    false
  )

  const reopened = await worker.request('card.reopen', { id: blockedId })
  assert.equal(reopened.ok, true)
  assert.ok((reopened.snapshot?.counts.review || 0) >= 1)
  const afterReopen = await worker.request('runs.list', {})
  assert.equal(afterReopen.confirmedIds?.includes(blockedId), false)
  assert.equal(
    buildRunRows(afterReopen, Date.now()).find((row) => row.id === blockedId)?.section,
    'attention'
  )
  const reconfirmed = await worker.request('card.complete', { id: blockedId })
  assert.equal(reconfirmed.ok, true)
  assert.equal(reconfirmed.snapshot?.counts.review, 0)

  const withHistory = await worker.request('runs.list', { force: true, includeHistory: true })
  assert.ok(withHistory.runs.some((run) => run.runId === 'run_old'))
  const cleaned = await worker.request('runs.clean', {})
  assert.equal(cleaned.ok, true)
  assert.ok((cleaned.cleaned || 0) >= 2)
  const afterClean = await worker.request('runs.list', { includeHistory: true })
  assert.equal(afterClean.confirmedIds?.includes(blockedId), true)
  assert.equal(afterClean.confirmedIds?.includes(messageId), true)
  assert.equal(afterClean.dismissedIds?.includes(doneId), true)
  assert.equal(afterClean.dismissedIds?.includes(oldBlockedId), true)
  assert.equal(afterClean.dismissedIds?.includes(activeId), false)
  const rowsAfterClean = buildRunRows(afterClean, Date.now())
  assert.equal(rowsAfterClean.some((row) => row.id === doneId), false)
  assert.equal(rowsAfterClean.some((row) => row.id === oldBlockedId), false)
  assert.equal(rowsAfterClean.find((row) => row.id === activeId)?.section, 'working')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('openRunSelection explains released execution windows and headless remote hosts', async () => {
  const cndevHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const oldIso = new Date(Date.now() - (2 * 24 + 18) * 60 * 60 * 1000).toISOString()
  const hosts: Record<string, FakeHostRuns> = {
    cndev: {
      runs: [
        {
          id: 'run_lost',
          objective: '远端已释放任务',
          coordinator_handle: 'orca_session_id:router_remote',
          updated_at: oldIso
        },
        {
          id: 'run_headless',
          objective: '远端无窗口任务',
          coordinator_handle: null,
          updated_at: oldIso
        }
      ],
      tasks: {
        run_lost: [
          {
            id: 'task_lost',
            run_id: 'run_lost',
            task_title: '已释放任务',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：已释放"}',
            dispatch_id: 'ctx_lost',
            updated_at: oldIso
          }
        ],
        run_headless: [
          {
            id: 'task_headless',
            run_id: 'run_headless',
            task_title: '无窗口任务',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：无窗口"}',
            updated_at: oldIso
          }
        ]
      },
      workers: {
        run_lost: [
          {
            dispatchId: 'ctx_lost',
            taskId: 'task_lost',
            projection: {
              outcome: 'stopped',
              liveness: { verdict: 'exited' },
              stage: { activity: '' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-lost' }
            },
            agentTerminalHandle: 'structworker_lost',
            terminalState: 'released'
          }
        ],
        run_headless: []
      },
      messages: []
    }
  }
  const cli = makeMockCli({ sessions: [], discovery: { hosts: [cndevHost], warnings: [] } })
  const { cli: osaCli, calls: osaCalls } = makeOsaCliForTest(hosts, {
    statusApp: { running: false, pid: null, desktopWindowStatus: 'blocked' }
  })
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const released = await worker.request('runs.action', {
    host: 'cndev',
    runId: 'run_lost',
    taskId: 'task_lost',
    kind: 'open'
  })
  assert.equal(released.ok, false)
  assert.match(released.message || '', /执行窗口已结束\/已释放/)
  assert.match(released.message || '', /无法跳转到原窗口/)
  assert.match(released.message || '', /确认完成/)

  const headless = await worker.request('runs.action', {
    host: 'cndev',
    runId: 'run_headless',
    taskId: 'task_headless',
    kind: 'open'
  })
  assert.equal(headless.ok, false)
  assert.match(headless.message || '', /headless/)
  assert.match(headless.message || '', /无法跳转/)
  assert.ok(
    osaCalls.some(
      (args) => commandOf(args) === 'status' && argValue(args, '--environment') === 'cndev'
    )
  )
  assert.equal(osaCalls.some((args) => commandOf(args) === 'terminal switch'), false)
  assert.equal(osaCalls.some((args) => commandOf(args) === 'worktree activate'), false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('remote headless host returns an honest explanation instead of a false switched success', async () => {
  const cndevHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const recentIso = new Date(Date.now() - 2 * 60 * 1000).toISOString()
  const hosts: Record<string, FakeHostRuns> = {
    cndev: {
      runs: [
        {
          id: 'run_live',
          objective: '远端执行中任务',
          coordinator_handle: 'orca_session_id:router_remote',
          updated_at: recentIso
        }
      ],
      tasks: {
        run_live: [
          {
            id: 'task_live',
            run_id: 'run_live',
            task_title: '执行中任务',
            status: 'dispatched',
            deps: '[]',
            result: '',
            dispatch_id: 'ctx_live',
            updated_at: recentIso
          }
        ]
      },
      workers: {
        run_live: [
          {
            dispatchId: 'ctx_live',
            taskId: 'task_live',
            projection: {
              outcome: 'running',
              liveness: { verdict: 'live' },
              stage: { activity: 'working' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-live' }
            },
            agentTerminalHandle: 'term_live',
            terminalState: 'active'
          }
        ]
      },
      messages: []
    }
  }
  const cli = makeMockCli({ sessions: [], discovery: { hosts: [cndevHost], warnings: [] } })
  const { cli: osaCli, calls: osaCalls } = makeOsaCliForTest(hosts, {
    statusApp: { running: false, pid: null, desktopWindowStatus: 'blocked' }
  })
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const opened = await worker.request('runs.action', {
    host: 'cndev',
    runId: 'run_live',
    taskId: 'task_live',
    kind: 'open'
  })
  assert.equal(opened.ok, false)
  assert.match(opened.message || '', /headless/)
  assert.match(opened.message || '', /没有可显示在本机/)
  assert.match(opened.message || '', /无法跳转/)
  assert.equal(/已切换/.test(opened.message || ''), false)
  assert.equal(osaCalls.some((args) => commandOf(args) === 'terminal switch'), false)
  assert.equal(osaCalls.some((args) => commandOf(args) === 'worktree activate'), false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('remote desktop open respects unconfirmed terminal switch and missing host window results', async () => {
  const cndevHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const recentIso = new Date(Date.now() - 2 * 60 * 1000).toISOString()
  const hosts: Record<string, FakeHostRuns> = {
    cndev: {
      runs: [
        {
          id: 'run_live',
          objective: '远端执行中任务',
          coordinator_handle: 'orca_session_id:router_remote',
          updated_at: recentIso
        }
      ],
      tasks: {
        run_live: [
          {
            id: 'task_live',
            run_id: 'run_live',
            task_title: '执行中任务',
            status: 'dispatched',
            deps: '[]',
            result: '',
            dispatch_id: 'ctx_live',
            updated_at: recentIso
          }
        ]
      },
      workers: {
        run_live: [
          {
            dispatchId: 'ctx_live',
            taskId: 'task_live',
            projection: {
              outcome: 'running',
              liveness: { verdict: 'live' },
              stage: { activity: 'working' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-live' }
            },
            agentTerminalHandle: 'term_live',
            terminalState: 'active'
          }
        ]
      },
      messages: []
    }
  }
  const cli = makeMockCli({ sessions: [], discovery: { hosts: [cndevHost], warnings: [] } })
  const { cli: osaCli, calls: osaCalls } = makeOsaCliForTest(hosts, {
    statusApp: { running: true, pid: 123, desktopWindowStatus: 'available' },
    terminalSwitch: { focus: { handle: 'term_live', navigated: false } },
    worktreeActivate: { worktreeId: 'wt-live', hostWindow: 'none' }
  })
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const opened = await worker.request('runs.action', {
    host: 'cndev',
    runId: 'run_live',
    taskId: 'task_live',
    kind: 'open'
  })
  assert.equal(opened.ok, false)
  assert.equal(/已切换/.test(opened.message || ''), false)
  assert.match(opened.message || '', /未能自动定位远端执行窗口或工作区/)
  assert.ok(osaCalls.some((args) => commandOf(args) === 'terminal switch'))
  assert.ok(osaCalls.some((args) => commandOf(args) === 'worktree activate'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('one failing remote Run host degrades with a warning while local continues', async () => {
  const cndevHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const cli = makeMockCli({
    sessions: [makeSession('local::s1', { rawState: 'working', title: '本机会话' })],
    discovery: { hosts: [LOCAL_HOST_INFO, cndevHost], warnings: [] }
  })
  const { cli: osaCli } = makeOsaCliForTest(sampleOsaHosts(), { failEnv: 'cndev' })
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.error, null)
  assert.ok(snap.cards.some((card) => card.taskId === 'task_b'))
  assert.equal(snap.cards.some((card) => card.taskId === 'task_f'), false)
  assert.ok(snap.warnings.some((warning) => warning.includes('cndev') && warning.includes('remote timeout')))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('old CLI/runtime fails Doctor manifest compatibility check', async () => {
  const cli = makeMockCli({ sessions: [makeSession('local::s1')] })
  const { cli: osaCli } = makeOsaCliForTest(sampleOsaHosts(), { cliVersion: '1.4.200', runtimeVersion: '1.4.200' })
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const report = await worker.request('runs.doctor', { force: true })
  assert.equal(report.ok, false)
  assert.equal(report.manifest.compatible, false)
  assert.ok(report.errors.some((error) => error.includes('不满足 manifest engines')))
  await worker.deactivate()
})

function rawBotItem(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `待确认 ${number}`,
    description: `这是第 ${number} 项待确认事项的完整说明。`,
    status: 'needs_you',
    chat: {
      id: `chat-${number}`,
      kind: number === 60 ? 'home' : 'task',
      title: number === 60 ? 'Home' : `对话 ${number}`
    },
    question: {
      eventId: `e${number}`,
      text: `是否执行第 ${number} 项？`,
      gist: `执行 ${number}？`,
      decisions: [
        {
          question: `是否执行 ${number}？`,
          replies: [
            { label: '执行', recommended: true },
            { label: '稍后', recommended: false }
          ]
        }
      ]
    },
    owner: { name: 'mac-work' },
    assignee: { name: 'mac-work' },
    lastActivityAt: 1797000000000 + number,
    updatedAt: 1797000000000 + number,
    createdAt: 1797000000000,
    links: [{ kind: 'pr', ref: 'rengaryang/orca-review-board#3', title: 'PR #3' }],
    ...overrides
  }
}

test('Bot Needs you items appear ephemerally, route remote hosts, open chats and dedupe notifications', async () => {
  const cndevHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const cli = makeMockCli({
    sessions: [],
    discovery: { hosts: [LOCAL_HOST_INFO, cndevHost], warnings: [] }
  })
  const botState = {
    mac: [rawBotItem(60)] as Record<string, unknown>[],
    cndev: [rawBotItem(61, { chat: { id: 'chat-remote-61', kind: 'task', title: '远端对话' } })] as Record<string, unknown>[],
    fail: new Set<string>(['broken-bot'])
  }
  const botCalls: string[][] = []
  const runner: BotNeedsYouRunner = async (args) => {
    botCalls.push([...args])
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        ok: true,
        result: {
          bots: [
            { name: 'mac-work', agent: 'codex' },
            { name: 'cndev-work', agent: 'omp', server: { on: 'cndev' } },
            { name: 'broken-bot', agent: 'omp', server: { on: 'homelab' } }
          ]
        }
      }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      const bot = argValue(args, '--bot') || ''
      if (botState.fail.has(bot)) return { ok: false, error: `No bot named ${bot}` }
      const items = bot === 'mac-work' ? botState.mac : bot === 'cndev-work' ? botState.cndev : []
      return { ok: true, result: { items } }
    }
    return { ok: false, error: `unexpected ${args.join(' ')}` }
  }
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setBotNeedsYouClientForTests(new BotNeedsYouClient({ run: runner, cacheTtlMs: 0 }))

  const host = mockHost({ settings: { notifyOnReviewReady: true } })
  const worker = await mountWorker(workerModule, { host })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.error, null)
  const localCard = snap.cards.find(
    (card) => card.id === botItemCardId({ host: 'local', botName: 'mac-work', number: 60 })
  )!
  assert.ok(localCard)
  assert.equal(localCard.source, 'bot-item')
  assert.equal(localCard.bucket, 'review')
  assert.equal(localCard.env, 'local')
  assert.equal(localCard.botName, 'mac-work')
  assert.equal(localCard.questionText, '是否执行第 60 项？')
  assert.equal(localCard.questionDecisions?.[0].replies[0].recommended, true)
  assert.equal(localCard.itemChatId, 'chat-60')
  const remoteCard = snap.cards.find(
    (card) => card.id === botItemCardId({ host: 'cndev', botName: 'cndev-work', number: 61 })
  )!
  assert.ok(remoteCard)
  assert.equal(remoteCard.env, 'cndev')
  assert.equal(snap.counts.review, 2)
  assert.equal(snap.botNeedsYou?.count, 2)
  assert.ok((snap.runSummary?.urgent || 0) >= 2)
  assert.ok(snap.warnings.some((warning) => warning.includes('broken-bot')))
  assert.ok(
    botCalls.some(
      (args) =>
        args[1] === 'item' &&
        argValue(args, '--bot') === 'cndev-work' &&
        argValue(args, '--environment') === 'cndev'
    )
  )
  assert.equal(
    botCalls.some(
      (args) => args[1] === 'item' && argValue(args, '--bot') === 'mac-work' && args.includes('--environment')
    ),
    false
  )
  assert.equal(host.callsOf('notifications.show').length, 0)
  assert.ok(
    host.callsOf('statusBar.update').some((call) => JSON.stringify(call).includes('Bot 待确认'))
  )

  const openedLocal = await worker.request('card.open', { id: localCard.id })
  assert.equal(openedLocal.ok, true)
  assert.deepEqual(cli.focusedBots[0], { botName: 'mac-work', sessionId: 'chat-60', env: 'local' })
  const openedRemote = await worker.request('card.open', { id: remoteCard.id })
  assert.equal(openedRemote.ok, true)
  assert.deepEqual(cli.focusedBots[1], { botName: 'cndev-work', sessionId: 'chat-remote-61', env: 'cndev' })
  const afterOpen = await worker.request('board.get', {})
  assert.equal(afterOpen.cards.some((card) => card.id === localCard.id), true)

  botState.mac = [rawBotItem(62)]
  const refreshed = await worker.request('board.get', { refresh: true })
  assert.equal(refreshed.cards.some((card) => card.id === localCard.id), false)
  assert.equal(
    refreshed.cards.some(
      (card) => card.id === botItemCardId({ host: 'local', botName: 'mac-work', number: 62 })
    ),
    true
  )
  assert.equal(refreshed.counts.review, 2)
  assert.equal(host.callsOf('notifications.show').length, 1)
  const notice = host.callsOf('notifications.show')[0] as { title?: string; body?: string }
  assert.match(notice.title || '', /mac-work/)
  assert.match(notice.body || '', /执行 62/)

  const again = await worker.request('board.get', { refresh: true })
  assert.equal(again.cards.some((card) => card.itemNumber === 62), true)
  assert.equal(host.callsOf('notifications.show').length, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('bot chat open failure returns a clear message without clearing the item', async () => {
  const cli = makeMockCli({ sessions: [] })
  cli.focusBotChat = async () => ({ ok: false, error: 'chat closed' })
  const runner: BotNeedsYouRunner = async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return { ok: true, result: { bots: [{ name: 'mac-work', agent: 'codex' }] } }
    }
    return { ok: true, result: { items: [rawBotItem(60)] } }
  }
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setBotNeedsYouClientForTests(new BotNeedsYouClient({ run: runner, cacheTtlMs: 0 }))

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const snap = await worker.request('board.get', { refresh: true })
  const card = snap.cards.find((item) => item.source === 'bot-item')!
  const opened = await worker.request('card.open', { id: card.id })
  assert.equal(opened.ok, false)
  assert.match(opened.message || '', /未能自动打开 Bot「mac-work」的对话/)
  assert.match(opened.message || '', /chat closed/)
  const after = await worker.request('board.get', {})
  assert.equal(after.cards.some((item) => item.id === card.id), true)
  await worker.deactivate()
})

test('worker drops historical Run cards from main counts and scan while recent blockers stay visible', async () => {
  const DAY = 24 * 60 * 60 * 1000
  const oldIso = new Date(Date.now() - 5 * DAY).toISOString()
  const recentIso = new Date().toISOString()
  const cli = makeMockCli({
    sessions: [makeSession('local::s1', { rawState: 'working', title: '本机会话' })],
    discovery: { hosts: [LOCAL_HOST_INFO], warnings: [] }
  })
  const hosts: Record<string, FakeHostRuns> = {
    local: {
      runs: [
        {
          id: 'run_old',
          objective: '历史阻塞 Run',
          coordinator_handle: 'orca_session_id:router_old',
          updated_at: oldIso
        },
        {
          id: 'run_new',
          objective: '近期阻塞 Run',
          coordinator_handle: 'orca_session_id:router_new',
          updated_at: recentIso
        }
      ],
      tasks: {
        run_old: [
          {
            id: 'task_old',
            run_id: 'run_old',
            task_title: '多天前的旧阻塞',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：旧问题？"}',
            updated_at: oldIso
          }
        ],
        run_new: [
          {
            id: 'task_new',
            run_id: 'run_new',
            task_title: '当前活跃阻塞',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：新问题？"}',
            updated_at: recentIso
          }
        ]
      },
      workers: { run_old: [], run_new: [] },
      messages: []
    }
  }
  const { cli: osaCli } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const host = mockHost()
  const worker = await mountWorker(workerModule, { host })

  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.some((card) => card.taskId === 'task_new'), true)
  assert.equal(snap.cards.some((card) => card.taskId === 'task_old'), false)
  assert.equal(snap.counts.review, 1, 'only the recent blocked task counts toward 待审')
  assert.equal(snap.runSummary?.urgent, 1, 'only recent/active blockers count as urgent')
  const statusCalls = host.callsOf('statusBar.update')
  const lastStatus = statusCalls[statusCalls.length - 1]
  assert.ok(JSON.stringify(lastStatus).includes('待办 1'), 'status bar excludes historical runs')
  assert.ok(JSON.stringify(lastStatus).includes('紧急 1'), 'status bar urgent excludes historical runs')

  const scan = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan.summary.blocked, 1)
  assert.equal(scan.summary.items.some((item) => item.taskId === 'task_old'), false)
  assert.equal(scan.summary.items.some((item) => item.taskId === 'task_new'), true)

  const withHistory = await worker.request('runs.list', { force: true, includeHistory: true })
  assert.equal(withHistory.runs.some((run) => run.runId === 'run_old'), true)
  assert.equal(
    withHistory.runs.some((run) => run.tasks.some((task) => task.id === 'task_old')),
    true
  )
  await worker.deactivate()
})

test('runSummary, status bar, scan and runs.list share one visible set across historical, lost and confirmed rows', async () => {
  const DAY = 24 * 60 * 60 * 1000
  const oldIso = new Date(Date.now() - 5 * DAY).toISOString()
  const lostAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
  const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString()
  const recentSql = recentIso.replace('T', ' ').slice(0, 19)
  const oldSql = oldIso.replace('T', ' ').slice(0, 19)
  const lostSql = lostAt.replace('T', ' ').slice(0, 19)
  const hosts: Record<string, FakeHostRuns> = {
    local: {
      runs: [
        {
          id: 'run_active_mix',
          objective: '混合可见项',
          coordinator_handle: 'orca_session_id:router_mix',
          updated_at: recentSql
        },
        {
          id: 'run_old_history',
          objective: '20 个历史旧任务',
          coordinator_handle: 'orca_session_id:router_old_history',
          updated_at: oldSql
        },
        {
          id: 'run_lost_history',
          objective: '失联任务',
          coordinator_handle: 'orca_session_id:router_lost',
          updated_at: lostSql
        }
      ],
      tasks: {
        run_active_mix: [
          {
            id: 'task_blocked',
            run_id: 'run_active_mix',
            task_title: '活跃阻塞',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：是否继续？"}',
            dispatch_id: 'ctx_blocked',
            updated_at: recentSql
          },
          {
            id: 'task_failed',
            run_id: 'run_active_mix',
            task_title: '活跃失败',
            status: 'failed',
            deps: '[]',
            result: 'boom',
            dispatch_id: 'ctx_failed',
            updated_at: recentSql
          },
          {
            id: 'task_overdue',
            run_id: 'run_active_mix',
            task_title: '活跃到期',
            status: 'pending',
            deps: '[]',
            result: '{"body":"复查：2020-01-01"}',
            dispatch_id: 'ctx_overdue',
            updated_at: recentSql
          },
          {
            id: 'task_dispatched',
            run_id: 'run_active_mix',
            task_title: '执行中任务',
            status: 'dispatched',
            deps: '[]',
            result: '正在执行',
            dispatch_id: 'ctx_dispatched',
            updated_at: recentSql
          }
        ],
        run_old_history: Array.from({ length: 20 }, (_, index) => ({
          id: `task_old_${index}`,
          run_id: 'run_old_history',
          task_title: `历史旧任务 ${index}`,
          status: index % 2 === 0 ? 'blocked' : 'failed',
          deps: '[]',
          result: index % 2 === 0 ? '{"body":"问题：旧问题？"}' : 'old boom',
          updated_at: oldSql
        })),
        run_lost_history: [
          {
            id: 'task_lost',
            run_id: 'run_lost_history',
            task_title: '已失联任务',
            status: 'blocked',
            deps: '[]',
            result: '{"body":"问题：失联？"}',
            dispatch_id: 'ctx_lost',
            updated_at: lostSql
          }
        ]
      },
      workers: {
        run_active_mix: [
          {
            dispatchId: 'ctx_blocked',
            taskId: 'task_blocked',
            projection: {
              outcome: 'in_progress',
              liveness: { verdict: 'live' },
              stage: { activity: 'working' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-1' }
            }
          }
        ],
        run_old_history: [],
        run_lost_history: [
          {
            dispatchId: 'ctx_lost',
            taskId: 'task_lost',
            projection: {
              outcome: 'stopped',
              liveness: { verdict: 'exited' },
              stage: { activity: '' },
              provider: { id: 'codex' },
              workspace: { id: 'wt-1' }
            },
            agentTerminalHandle: 'structworker_lost',
            terminalState: 'released'
          }
        ]
      },
      messages: [
        {
          id: 'msg_active',
          run_id: 'run_active_mix',
          from_handle: 'structworker_active',
          to_handle: 'run:run_active_mix',
          type: 'question',
          subject: '待回复消息',
          body: '需要回复吗？',
          payload: JSON.stringify({ taskId: 'task_blocked', dispatchId: 'ctx_blocked' }),
          read: 0,
          delivered_at: recentSql,
          created_at: recentSql
        }
      ],
      worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'project_1' }],
      projects: [{ id: 'project_1', displayName: 'Acme' }]
    }
  }
  const cli = makeMockCli({ sessions: [], discovery: { hosts: [LOCAL_HOST_INFO], warnings: [] } })
  const { cli: osaCli } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const host = mockHost()
  const worker = await mountWorker(workerModule, { host })

  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.counts.review, 4, 'blocked + failed + overdue + unanswered')
  assert.equal(snap.counts.working, 1, 'dispatched task')
  assert.equal(snap.runSummary?.todo, snap.counts.review)
  assert.equal(snap.runSummary?.urgent, 3, 'blocked + failed + overdue; no old/lost tasks')
  assert.equal(snap.runSummary?.blockedTasks, 1)
  assert.equal(snap.runSummary?.failedTasks, 1)
  assert.equal(snap.runSummary?.overduePendingTasks, 1)
  assert.equal(snap.runSummary?.unansweredMessages, 1)
  assert.equal(snap.runSummary?.activeTasks, 1)
  assert.equal(snap.cards.some((card) => card.taskId === 'task_lost'), false)
  assert.equal(snap.cards.some((card) => card.taskId === 'task_old_0'), false)

  const listed = await worker.request('runs.list', {})
  const rows = buildRunRows(listed, Date.now())
  const attentionRows = rows.filter((row) => row.section === 'attention')
  const urgentRows = rows.filter((row) => row.section === 'attention' && ['blocked', 'failed', 'overdue-pending'].includes(row.ticketStatus))
  assert.equal(attentionRows.length, snap.runSummary?.todo)
  assert.equal(urgentRows.length, snap.runSummary?.urgent)
  assert.equal(
    rows.filter((row) => row.section === 'working').length,
    snap.runSummary?.activeTasks
  )
  assert.equal(attentionRows.some((row) => row.taskId === 'task_lost'), false)
  assert.equal(attentionRows.some((row) => row.taskId === 'task_old_0'), false)

  const statusCalls = host.callsOf('statusBar.update')
  const statusJson = JSON.stringify(statusCalls[statusCalls.length - 1])
  assert.ok(statusJson.includes('待办 4'))
  assert.ok(statusJson.includes('紧急 3'))

  const scan = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scan.summary.blocked, 1)
  assert.equal(scan.summary.failed, 1)
  assert.equal(scan.summary.overduePending, 1)
  assert.equal(scan.summary.unanswered, 1)
  assert.equal(scan.summary.total, 4)
  assert.equal(scan.summary.items.some((item) => item.taskId === 'task_lost'), false)
  assert.equal(scan.summary.items.some((item) => item.taskId === 'task_old_0'), false)

  const blockedId = runTaskCardId('local', 'run_active_mix', 'task_blocked')
  const confirmed = await worker.request('card.complete', { id: blockedId })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.snapshot?.counts.review, 3)
  assert.equal(confirmed.snapshot?.runSummary?.urgent, 2)
  assert.equal(confirmed.snapshot?.runSummary?.blockedTasks, 0)
  const afterConfirm = await worker.request('runs.list', {})
  const afterRows = buildRunRows(afterConfirm, Date.now())
  assert.equal(afterRows.filter((row) => row.section === 'attention').length, 3)
  assert.equal(afterRows.some((row) => row.id === blockedId && row.section === 'attention'), false)
  const statusCallsAfter = host.callsOf('statusBar.update')
  const statusAfter = JSON.stringify(statusCallsAfter[statusCallsAfter.length - 1])
  assert.ok(statusAfter.includes('待办 3'))
  assert.ok(statusAfter.includes('紧急 2'))
  const scanAfter = await worker.request('runs.scan', { reason: 'manual', force: true })
  assert.equal(scanAfter.summary.blocked, 0)
  assert.equal(scanAfter.summary.failed, 1)
  assert.equal(scanAfter.summary.overduePending, 1)
  assert.equal(scanAfter.summary.unanswered, 1)
  assert.equal(scanAfter.summary.total, 3)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('background Run/ticket refresh rotates remote hosts instead of scanning all of them each cycle', async () => {
  workerModule.__setRefreshTimingForTests({
    initialRefresh: false,
    refreshBudgetMs: 5_000,
    auxRefreshIntervalMs: 0,
    auxRemoteHostsPerRefresh: 1,
    runHostTtlMs: 1,
    eventDebounceMs: 1,
    eventRefreshThrottleMs: 1
  })
  const remoteKeys = ['cndev', 'homelab', 'homelab-studio']
  const remotes: BoardHost[] = remoteKeys.map((key) => ({
    key,
    name: key,
    kind: 'remote',
    id: `env-${key}`,
    sshTarget: `${key}-ssh`,
    sshConnected: true
  }))
  const cli = makeMockCli({
    sessions: [makeSession('local::s1', { rawState: 'working' })],
    discovery: { hosts: [LOCAL_HOST_INFO, ...remotes], warnings: [] }
  })
  const emptyHost = (): FakeHostRuns => ({ runs: [], tasks: {}, workers: {}, messages: [] })
  const hosts: Record<string, FakeHostRuns> = {
    local: emptyHost(),
    cndev: emptyHost(),
    homelab: emptyHost(),
    'homelab-studio': emptyHost()
  }
  const { cli: osaCli, calls } = makeOsaCliForTest(hosts)
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setOsaCliForTests(osaCli)
  const worker = await mountWorker(workerModule, { host: mockHost() })
  const event = { workspaceId: null, paneKey: 'p-1', state: 'done' as const, receivedAt: Date.now() }

  const runListEnvsSince = (fromIndex: number): Set<string> => {
    const envs = new Set<string>()
    for (const args of calls.slice(fromIndex)) {
      if (commandOf(args) !== 'orchestration run-list') continue
      envs.add(argValue(args, '--environment') || 'local')
    }
    return envs
  }

  const firstStart = calls.length
  await worker.emit('agent.status.changed', event)
  await waitForCondition(() => worker.posts.filter((post) => post.event === 'runs.changed').length >= 1, 4_000)
  const firstBatch = runListEnvsSince(firstStart)
  assert.equal(firstBatch.has('local'), true)
  assert.equal([...firstBatch].filter((env) => env !== 'local').length, 1, 'one remote per aux cycle')

  const secondStart = calls.length
  await worker.emit('agent.status.changed', event)
  await waitForCondition(() => worker.posts.filter((post) => post.event === 'runs.changed').length >= 2, 4_000)
  const secondBatch = runListEnvsSince(secondStart)
  assert.equal([...secondBatch].filter((env) => env !== 'local').length, 1, 'one remote per aux cycle')
  const firstRemote = [...firstBatch].find((env) => env !== 'local')!
  const secondRemote = [...secondBatch].find((env) => env !== 'local')!
  assert.notEqual(firstRemote, secondRemote, 'the next aux cycle rotates to a different remote host')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
