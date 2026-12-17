import { assert, describe, test } from 'orca/testing'
import {
  OsaCli,
  assertCommandAllowed,
  statusDesktopWindowAvailability,
  type ExecResult,
  type OsaRunJson,
  type OsaRunText
} from './osaCli'
import { collectHostRuns, collectRunsAcrossHosts, createRunCollectionCache } from './osaCollect'
import { buildRunDetail, formatWorkerRead, resolveRunSelection } from './osaDetail'
import { LOCAL_HOST_INFO } from './orcaCli'
import type { BoardHost } from './protocol'
import { createCliLimiter } from './cliLimiter'

const REMOTE_HOST: BoardHost = {
  key: 'cndev',
  name: 'cndev',
  kind: 'remote',
  id: 'env-cndev',
  sshTarget: 'cndev-ssh',
  sshConnected: true
}

const OFFLINE_HOST: BoardHost = {
  key: 'homelab',
  name: 'homelab',
  kind: 'remote',
  id: 'env-homelab',
  sshTarget: 'homelab-ssh',
  sshConnected: false
}

function argValue(args: string[], flag: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${flag}=`))
  if (inline) return inline.slice(flag.length + 1)
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

function commandOf(args: string[]): string {
  if (args[0] === 'orchestration' || args[0] === 'worktree' || args[0] === 'project' || args[0] === 'agent' || args[0] === 'terminal') {
    return `${args[0]} ${args[1]}`
  }
  return args[0] || ''
}

function makeCli(
  handler: (args: string[]) => unknown,
  options: { version?: string; now?: () => number } = {}
): { cli: OsaCli; calls: string[][] } {
  const calls: string[][] = []
  const run: OsaRunJson = async (args): Promise<ExecResult> => {
    calls.push([...args])
    const value = handler(args)
    if (value && typeof value === 'object' && 'ok' in value && typeof (value as { ok: unknown }).ok === 'boolean') {
      return value as ExecResult
    }
    return { ok: true, result: value }
  }
  const runText: OsaRunText = async () => ({
    ok: true,
    stdout: options.version ?? 'Orca CLI 1.4.312\n'
  })
  return { cli: new OsaCli({ run, runText, now: options.now ?? (() => 1_700_000_000_000) }), calls }
}

describe('Orca CLI read whitelist and environment routing', () => {
  test('assertCommandAllowed allows reads and rejects orchestration mutations and unapproved writes', () => {
    assertCommandAllowed(['orchestration', 'run-list', '--limit', '1', '--full', '--json'])
    assertCommandAllowed(['orchestration', 'task-list', '--run', 'run_1', '--full', '--json'])
    assertCommandAllowed(['status', '--json'])
    assert.throws(
      () => assertCommandAllowed(['orchestration', 'task-update', '--id', 'task_1']),
      /禁止调用 Orca 调度写命令/
    )
    assert.throws(() => assertCommandAllowed(['orchestration', 'worker-start']), /禁止调用/)
    assert.throws(() => assertCommandAllowed(['orchestration', 'send']), /主动发送仅允许/)
    assert.throws(() => assertCommandAllowed(['orchestration', 'reply']), /回复仅允许/)
    assertCommandAllowed(['orchestration', 'send'], { allowSend: true })
    assertCommandAllowed(['orchestration', 'reply'], { allowReply: true })
    assert.throws(() => assertCommandAllowed(['orchestration', 'nonsense']), /未允许/)
    assert.throws(() => assertCommandAllowed(['worktree', 'remove']), /未允许/)
    assertCommandAllowed(['worktree', 'activate', '--worktree', 'wt-1', '--json'], { allowNavigate: true })
  })

  test('statusDesktopWindowAvailability distinguishes headless servers from desktop windows', () => {
    assert.equal(
      statusDesktopWindowAvailability({
        app: { running: false, pid: null, desktopWindowStatus: 'blocked' },
        runtime: { reachable: true, remoteUpdateSupport: { installMode: 'unsupported-headless-serve' } }
      }),
      false
    )
    assert.equal(
      statusDesktopWindowAvailability({
        app: { running: true, pid: 42, desktopWindowStatus: 'available' },
        runtime: { reachable: true }
      }),
      true
    )
    assert.equal(statusDesktopWindowAvailability({ runtime: { reachable: true } }), null)
  })

  test('every CLI method routes remote hosts with --environment and local hosts without it', async () => {
    const { cli, calls } = makeCli((args) => {
      const cmd = commandOf(args)
      switch (cmd) {
        case 'orchestration run-list':
          return { runs: [{ id: 'run_1' }], nextCursor: '' }
        case 'orchestration run-show':
          return { run: { id: 'run_1' } }
        case 'orchestration task-list':
          return { tasks: [] }
        case 'orchestration worker-list':
          return { workers: [], page: { nextCursor: '' } }
        case 'orchestration worker-show':
          return { dispatch: {}, worker: {} }
        case 'orchestration worker-read':
          return { source: 'transcript', transcript: { messages: [] }, cursor: '' }
        case 'orchestration inbox':
          return { messages: [] }
        case 'worktree list':
          return { worktrees: [] }
        case 'worktree show':
          return { worktree: { id: 'wt-1' } }
        case 'project list':
          return { projects: [] }
        case 'agent installed':
          return { agents: [{ id: 'codex', name: 'Codex' }] }
        case 'terminal list':
          return { terminals: [] }
        case 'terminal show':
          return { terminal: {} }
        default:
          throw new Error(`unexpected ${cmd}`)
      }
    })

    await cli.runList(undefined, 5)
    await cli.runList('cndev', 5)
    await cli.runShow('cndev', 'run_1')
    await cli.taskList('cndev', 'run_1')
    await cli.workerList('cndev', 'run_1')
    await cli.workerShow('cndev', 'ctx_1')
    await cli.workerRead('cndev', 'ctx_1', { limit: 10 })
    await cli.inbox('cndev', { limit: 100, runId: 'run_1' })
    await cli.worktreeList('cndev')
    await cli.worktreeShowActive(undefined)
    await cli.projectList('cndev')
    await cli.agentInstalled('cndev', 'wt-1')
    await cli.terminalList('cndev')
    await cli.terminalShow('cndev', 'term_1')

    const localRunList = calls.find((args) => commandOf(args) === 'orchestration run-list' && !args.includes('--environment'))!
    assert.ok(localRunList.includes('--limit'))
    assert.equal(argValue(localRunList, '--limit'), '5')
    assert.ok(localRunList.includes('--full'))
    assert.ok(localRunList.includes('--json'))

    const remoteCalls = calls.filter((args) => args.includes('--environment'))
    assert.ok(remoteCalls.length >= 11)
    for (const args of remoteCalls) {
      assert.equal(argValue(args, '--environment'), 'cndev')
      assert.ok(args.includes('--json'))
    }
    const taskListCall = calls.find((args) => commandOf(args) === 'orchestration task-list')!
    assert.equal(argValue(taskListCall, '--run'), 'run_1')
    assert.ok(taskListCall.includes('--full'))
    const workerShowCall = calls.find((args) => commandOf(args) === 'orchestration worker-show')!
    assert.equal(argValue(workerShowCall, '--dispatch'), 'ctx_1')
    const workerReadCall = calls.find((args) => commandOf(args) === 'orchestration worker-read')!
    assert.equal(argValue(workerReadCall, '--dispatch'), 'ctx_1')
    assert.equal(argValue(workerReadCall, '--limit'), '10')
    const inboxCall = calls.find((args) => commandOf(args) === 'orchestration inbox')!
    assert.equal(argValue(inboxCall, '--run'), 'run_1')
    assert.equal(argValue(inboxCall, '--limit'), '100')
    const agentCall = calls.find((args) => commandOf(args) === 'agent installed')!
    assert.equal(argValue(agentCall, '--worktree'), 'wt-1')
  })

  test('collectHostRuns reads runs/tasks/workers/messages/workspaces/projects/agents and enriches terminal info', async () => {
    const { cli, calls } = makeCli((args) => {
      const cmd = commandOf(args)
      switch (cmd) {
        case 'orchestration run-list':
          return {
            runs: [
              {
                id: 'run_1',
                objective: '修复登录',
                coordinator_handle: 'orca_session_id:router_1',
                project: 'project_1',
                updated_at: '2026-12-17 03:00:00'
              }
            ],
            nextCursor: ''
          }
        case 'orchestration inbox':
          return {
            messages: [
              {
                id: 'msg_1',
                run_id: 'run_1',
                from_handle: 'structworker_1',
                to_handle: 'run:run_1',
                type: 'question',
                subject: '确认',
                body: '是否继续？',
                read: 0,
                created_at: '2026-12-17 03:01:00'
              }
            ]
          }
        case 'worktree list':
          return {
            worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'project_1' }]
          }
        case 'project list':
          return { projects: [{ id: 'project_1', displayName: 'Acme' }] }
        case 'terminal list':
          return { terminals: [{ handle: 'term_1', worktreeId: 'wt-1', agentIdentity: 'claude' }] }
        case 'agent installed':
          return { agents: [{ id: 'codex', name: 'Codex' }, { id: 'omp', name: 'OMP', default: true }] }
        case 'orchestration task-list':
          return {
            tasks: [
              {
                id: 'task_1',
                run_id: 'run_1',
                task_title: '修复登录',
                status: 'blocked',
                spec: '修复登录并验证',
                deps: '[]',
                result: '{"body":"问题：是否合并？"}',
                dispatch_id: 'ctx_1',
                updated_at: '2026-12-17 03:00:00'
              }
            ]
          }
        case 'orchestration worker-list':
          return {
            workers: [
              {
                dispatchId: 'ctx_1',
                taskId: 'task_1',
                projection: {
                  outcome: 'in_progress',
                  liveness: { verdict: 'live' },
                  stage: { activity: 'working' },
                  workspace: { id: 'wt-1' }
                },
                agentTerminalHandle: 'term_1',
                terminalState: 'active'
              }
            ],
            page: { nextCursor: '' }
          }
        default:
          throw new Error(`unexpected ${cmd}`)
      }
    })
    const outcome = await collectHostRuns(cli, LOCAL_HOST_INFO, { limit: 10 })
    assert.equal(outcome.ok, true)
    assert.equal(outcome.runs.length, 1)
    const view = outcome.runs[0]
    assert.equal(view.name, '修复登录')
    assert.equal(view.projectName, 'Acme')
    assert.equal(view.tasks[0].blockedQuestion, '问题：是否合并？')
    assert.equal(view.workers[0].agent, 'claude')
    assert.equal(view.workers[0].agentSource, '当前关联窗口')
    assert.equal(view.workers[0].workspace, 'wt-1')
    assert.equal(view.messages[0].unread, true)
    assert.equal(outcome.workspaces[0].name, '前端改版')
    assert.equal(outcome.projects[0].name, 'Acme')
    assert.deepEqual(outcome.agents.map((agent) => agent.id), ['codex', 'omp'])
    assert.equal(calls.some((args) => args.includes('--environment')), false)
  })

  test('single host failure degrades with warning while other hosts stay readable', async () => {
    const { cli, calls } = makeCli((args) => {
      const env = argValue(args, '--environment')
      if (env === 'cndev') return { ok: false, error: 'remote timeout' }
      const cmd = commandOf(args)
      switch (cmd) {
        case 'orchestration run-list':
          return { runs: [{ id: 'run_local', objective: '本机任务' }], nextCursor: '' }
        case 'orchestration task-list':
          return { tasks: [] }
        case 'orchestration worker-list':
          return { workers: [] }
        case 'orchestration inbox':
          return { messages: [] }
        case 'worktree list':
          return { worktrees: [] }
        case 'project list':
          return { projects: [] }
        case 'terminal list':
          return { terminals: [] }
        case 'agent installed':
          return { agents: [] }
        default:
          throw new Error(`unexpected ${cmd}`)
      }
    })
    const combined = await collectRunsAcrossHosts(cli, [LOCAL_HOST_INFO, REMOTE_HOST, OFFLINE_HOST])
    assert.equal(combined.hosts.find((item) => item.host.key === 'local')?.ok, true)
    assert.equal(combined.hosts.find((item) => item.host.key === 'cndev')?.ok, false)
    assert.match(combined.hosts.find((item) => item.host.key === 'cndev')?.error || '', /remote timeout/)
    assert.equal(combined.hosts.find((item) => item.host.key === 'homelab')?.ok, false)
    assert.match(combined.hosts.find((item) => item.host.key === 'homelab')?.error || '', /SSH 隧道未连接/)
    assert.ok(combined.warnings.some((warning) => warning.includes('cndev') && warning.includes('remote timeout')))
    assert.ok(combined.warnings.some((warning) => warning.includes('homelab')))
    // Offline host short-circuits before spawning any CLI process.
    assert.equal(calls.some((args) => argValue(args, '--environment') === 'homelab'), false)
  })

  test('reassess verifies the Router and sends only the fixed question payload', async () => {
    const { cli, calls } = makeCli((args) => {
      const cmd = commandOf(args)
      if (cmd === 'orchestration run-show') {
        return { run: { id: 'run_1', coordinator_handle: 'orca_session_id:router_1' } }
      }
      if (cmd === 'orchestration send') return { messageId: 'msg_9' }
      throw new Error(`unexpected ${cmd}`)
    })
    const receipt = await cli.sendReassess('cndev', { runId: 'run_1', taskId: 'task_1', dispatchId: 'ctx_1' })
    assert.deepEqual(receipt, { messageId: 'msg_9' })
    const send = calls.find((args) => commandOf(args) === 'orchestration send')!
    assert.equal(argValue(send, '--run'), 'run_1')
    assert.equal(argValue(send, '--to'), 'run:run_1')
    assert.equal(argValue(send, '--from'), 'run:run_1')
    assert.equal(argValue(send, '--type'), 'question')
    assert.equal(argValue(send, '--subject'), '条件可能具备，请重新判断')
    assert.equal(argValue(send, '--environment'), 'cndev')
    const payload = JSON.parse(argValue(send, '--payload') || '{}')
    assert.equal(payload.source, 'review-board')
    assert.equal(payload.taskId, 'task_1')
    assert.equal(payload.dispatchId, 'ctx_1')
  })

  test('reassess refuses a Run without a bound Router', async () => {
    const { cli } = makeCli(() => ({ run: { id: 'run_1', coordinator_handle: null } }))
    await assert.rejects(() => cli.sendReassess(undefined, { runId: 'run_1' }), /没有绑定的 Router/)
  })

  test('replyMessage sends an explicit orchestration reply with the owning environment', async () => {
    const { cli, calls } = makeCli((args) => {
      if (commandOf(args) === 'orchestration reply') return { messageId: 'msg_reply' }
      throw new Error('unexpected')
    })
    const result = await cli.replyMessage('cndev', { messageId: 'msg_1', body: '可以继续', runId: 'run_1' })
    assert.deepEqual(result, { messageId: 'msg_reply' })
    const call = calls[0]
    assert.equal(commandOf(call), 'orchestration reply')
    assert.equal(argValue(call, '--id'), 'msg_1')
    assert.equal(argValue(call, '--body'), '可以继续')
    assert.equal(argValue(call, '--run'), 'run_1')
    assert.equal(argValue(call, '--environment'), 'cndev')
  })

  test('probe reports compatible versions and contract warnings', async () => {
    const { cli } = makeCli(
      (args) => {
        const cmd = commandOf(args)
        if (cmd === 'status') {
          return { runtime: { reachable: true, appVersion: '1.4.312' } }
        }
        if (cmd === 'orchestration run-list') return { runs: [], nextCursor: '' }
        throw new Error(`unexpected ${cmd}`)
      },
      { version: '1.4.312\n' }
    )
    const probe = await cli.probe({ force: true })
    assert.equal(probe.cliVersion, '1.4.312')
    assert.equal(probe.runtimeVersion, '1.4.312')
    assert.equal(probe.contractOk, true)
    assert.deepEqual(probe.warnings, [])

    const { cli: oldCli } = makeCli(
      (args) => {
        const cmd = commandOf(args)
        if (cmd === 'status') return { runtime: { reachable: true, appVersion: '1.4.200' } }
        if (cmd === 'orchestration run-list') return { ok: false, error: 'Unknown command' }
        return {}
      },
      { version: '1.4.200\n' }
    )
    const oldProbe = await oldCli.probe({ force: true })
    assert.equal(oldProbe.contractOk, false)
    assert.ok(oldProbe.warnings.some((warning) => warning.includes('低于插件要求')))
    assert.ok(oldProbe.warnings.some((warning) => warning.includes('run-list 契约检查失败')))
    assert.equal(oldProbe.cliVersion, '1.4.200')
    assert.equal(oldProbe.runtimeVersion, '1.4.200')
  })
})

describe('Run detail and worker-read history', () => {
  const rawRun = {
    id: 'run_1',
    objective: '修复登录',
    coordinator_handle: 'orca_session_id:router_1',
    updated_at: '2026-12-17 03:00:00'
  }

  function detailCli(overrides: { workers?: unknown[]; workerRead?: (args: string[]) => unknown } = {}) {
    return makeCli((args) => {
      const cmd = commandOf(args)
      switch (cmd) {
        case 'orchestration run-show':
          return { run: rawRun }
        case 'orchestration task-list':
          return {
            tasks: [
              {
                id: 'task_1',
                task_title: '修复登录',
                status: 'blocked',
                spec: '完整 spec 内容',
                deps: '[]',
                result: '{"body":"问题：是否合并？"}',
                dispatch_id: 'ctx_1',
                updated_at: '2026-12-17 03:00:00'
              }
            ]
          }
        case 'orchestration worker-list':
          return { workers: overrides.workers ?? [{ dispatchId: 'ctx_1', taskId: 'task_1' }], page: { nextCursor: '' } }
        case 'orchestration inbox':
          return {
            messages: [
              {
                id: 'msg_1',
                run_id: 'run_1',
                from_handle: 'structworker_1',
                to_handle: 'run:run_1',
                type: 'question',
                subject: '需要确认',
                body: '是否合并？',
                payload: JSON.stringify({ taskId: 'task_1', dispatchId: 'ctx_1' }),
                read: 1,
                delivered_at: '2026-12-17 03:01:00',
                created_at: '2026-12-17 03:00:30'
              }
            ]
          }
        case 'orchestration worker-read':
          return overrides.workerRead?.(args) ?? {
            source: 'transcript',
            contentComplete: false,
            cursor: 'cursor_2',
            transcript: {
              messages: [
                { role: 'user', blocks: [{ type: 'text', text: '请修复登录' }] },
                { role: 'assistant', blocks: [{ type: 'tool-call', name: 'shell' }, { type: 'text', text: '已定位问题。' }] }
              ]
            },
            warnings: ['Older journal items were omitted from this page.']
          }
        case 'worktree list':
          return { worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo' }] }
        case 'project list':
          return { projects: [{ id: 'project_1', displayName: 'Acme' }] }
        case 'terminal show':
          return { terminal: { handle: 'term_1', worktreeId: 'wt-1', agentIdentity: 'codex' } }
        default:
          throw new Error(`unexpected ${cmd}`)
      }
    })
  }

  test('buildRunDetail returns spec/result, worker transcript, history cursor and messages status', async () => {
    const { cli, calls } = detailCli()
    const detail = await buildRunDetail(cli, LOCAL_HOST_INFO, { host: 'local', runId: 'run_1', taskId: 'task_1' })
    assert.equal(detail.spec, '完整 spec 内容')
    assert.equal(detail.result, '问题：是否合并？')
    assert.equal(detail.text.includes('请修复登录'), true)
    assert.equal(detail.text.includes('已定位问题。'), true)
    assert.equal(detail.source.includes('最近一轮'), true)
    assert.equal(detail.messages.length, 1)
    assert.equal(detail.messages[0].delivered, true)
    assert.equal(detail.messages[0].unread, false)
    assert.equal(detail.messages[0].replied, false)
    assert.equal(detail.cursor, '')
    assert.equal(detail.limited, true)
    assert.ok(detail.warnings.some((warning) => warning.includes('Older journal')))

    const history = await buildRunDetail(cli, LOCAL_HOST_INFO, {
      host: 'local',
      runId: 'run_1',
      taskId: 'task_1',
      history: true
    })
    assert.equal(history.history, true)
    assert.equal(history.cursor, 'cursor_2')
    assert.equal(history.text.includes('[工具 shell]'), true)
    assert.equal(history.text.includes('已定位问题。'), true)
    assert.equal(calls.some((args) => commandOf(args) === 'orchestration worker-read' && args.includes('--limit')), true)
  })

  test('resolveRunSelection falls back to worker-show when worker-list has no matching row', async () => {
    const dedicated = makeCli((args) => {
      const cmd = commandOf(args)
      switch (cmd) {
        case 'orchestration run-show':
          return { run: rawRun }
        case 'orchestration task-list':
          return { tasks: [{ id: 'task_1', task_title: '修复', status: 'dispatched', dispatch_id: 'ctx_1', result: '' }] }
        case 'orchestration worker-list':
          return { workers: [] }
        case 'orchestration inbox':
          return { messages: [] }
        case 'orchestration worker-show':
          return {
            dispatch: { id: 'ctx_1', dispatchedAt: '2026-12-17 03:00:00' },
            worker: { dispatchId: 'ctx_1', agentTerminalHandle: 'term_9', state: 'running', worktreeId: 'wt-1' }
          }
        case 'worktree list':
          return { worktrees: [{ id: 'wt-1', displayName: '前端改版' }] }
        case 'project list':
          return { projects: [] }
        case 'terminal show':
          return { terminal: { handle: 'term_9', worktreeId: 'wt-1', agentIdentity: 'codex' } }
        default:
          throw new Error(`unexpected ${cmd}`)
      }
    })
    const resolved = await resolveRunSelection(dedicated.cli, LOCAL_HOST_INFO, { runId: 'run_1', taskId: 'task_1' })
    assert.equal(resolved.worker?.dispatchId, 'ctx_1')
    assert.equal(resolved.worker?.terminal, 'term_9')
    assert.equal(dedicated.calls.some((args) => commandOf(args) === 'orchestration worker-show'), true)
  })

  test('formatWorkerRead summarizes latest turn and formats history tool blocks', () => {
    const latest = formatWorkerRead(
      {
        source: 'transcript',
        transcript: {
          messages: [
            { role: 'user', blocks: [{ type: 'text', text: '第一问' }] },
            { role: 'assistant', blocks: [{ type: 'text', text: '第一答' }] },
            { role: 'user', blocks: [{ type: 'text', text: '第二问' }] },
            { role: 'assistant', blocks: [{ type: 'text', text: '第二答' }] }
          ]
        }
      },
      false
    )
    assert.match(latest.text, /user：第二问/)
    assert.match(latest.text, /assistant：第二答/)
    assert.equal(latest.text.includes('第一答'), false)
    const history = formatWorkerRead(
      {
        source: 'terminal',
        cursor: 'c1',
        transcript: {
          messages: [
            { role: 'user', blocks: [{ type: 'text', text: 'hi' }] },
            { role: 'assistant', blocks: [{ type: 'tool-call', name: 'bash' }, { type: 'tool-result', output: 'ok' }] }
          ]
        }
      },
      true
    )
    assert.equal(history.cursor, 'c1')
    assert.match(history.text, /\[工具 bash\]/)
    assert.match(history.text, /ok/)
  })
})

describe('Run collection caching, history filtering and CLI budgets', () => {
  function sqliteUtc(ms: number): string {
    const date = new Date(ms)
    const pad = (value: number): string => String(value).padStart(2, '0')
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
      date.getUTCHours()
    )}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  }

  test('collectHostRuns caches host metadata and unchanged run details, keeps inbox small, and loads history on demand', async () => {
    const now = Date.now()
    const recent = sqliteUtc(now - 10 * 60 * 1000)
    const old = sqliteUtc(now - 10 * 24 * 60 * 60 * 1000)
    const { cli, calls } = makeCli((args) => {
      const cmd = commandOf(args)
      switch (cmd) {
        case 'orchestration run-list':
          return {
            runs: [
              { id: 'run_recent', objective: '近期阻塞', updated_at: recent, coordinator_handle: 'orca_session_id:router_1' },
              { id: 'run_old', objective: '历史阻塞', updated_at: old, coordinator_handle: 'orca_session_id:router_1' }
            ],
            nextCursor: ''
          }
        case 'orchestration inbox':
          return { messages: [] }
        case 'worktree list':
          return { worktrees: [{ id: 'wt-1', displayName: '前端改版', path: '/repo', projectId: 'p1' }] }
        case 'project list':
          return { projects: [{ id: 'p1', displayName: 'Acme' }] }
        case 'terminal list':
          return { terminals: [] }
        case 'agent installed':
          return { agents: [{ id: 'codex', name: 'Codex' }] }
        case 'orchestration task-list':
          return {
            tasks: [
              {
                id: `task_${argValue(args, '--run')}`,
                run_id: argValue(args, '--run'),
                task_title: argValue(args, '--run') === 'run_old' ? '历史阻塞任务' : '近期阻塞任务',
                status: 'blocked',
                result: '{"body":"问题：是否继续？"}',
                updated_at: argValue(args, '--run') === 'run_old' ? old : recent
              }
            ]
          }
        case 'orchestration worker-list':
          return { workers: [], page: { nextCursor: '' } }
        default:
          throw new Error(`unexpected ${cmd}`)
      }
    })
    const cache = createRunCollectionCache()
    const first = await collectHostRuns(cli, LOCAL_HOST_INFO, { limit: 10, cache, now })
    assert.equal(first.ok, true)
    assert.deepEqual(first.runs.map((run) => run.runId), ['run_recent'])
    const inboxCalls = calls.filter((args) => commandOf(args) === 'orchestration inbox')
    assert.equal(inboxCalls.length, 1)
    assert.equal(argValue(inboxCalls[0], '--limit'), '100')
    const taskCallsAfterFirst = calls.filter((args) => commandOf(args) === 'orchestration task-list').length
    assert.equal(taskCallsAfterFirst, 1)
    assert.equal(
      calls.some((args) => commandOf(args) === 'orchestration task-list' && argValue(args, '--run') === 'run_old'),
      false
    )

    const metadataBefore = calls.filter((args) =>
      ['worktree list', 'project list', 'terminal list', 'agent installed'].includes(commandOf(args))
    ).length
    const second = await collectHostRuns(cli, LOCAL_HOST_INFO, { limit: 10, cache, now })
    assert.equal(second.ok, true)
    assert.equal(
      calls.filter((args) =>
        ['worktree list', 'project list', 'terminal list', 'agent installed'].includes(commandOf(args))
      ).length,
      metadataBefore,
      'metadata is reused inside its TTL'
    )
    assert.equal(
      calls.filter((args) => commandOf(args) === 'orchestration task-list').length,
      taskCallsAfterFirst,
      'unchanged run details are reused while fresh'
    )

    const withHistory = await collectHostRuns(cli, LOCAL_HOST_INFO, {
      limit: 10,
      cache,
      now,
      includeHistory: true
    })
    assert.equal(withHistory.ok, true)
    assert.deepEqual(withHistory.runs.map((run) => run.runId).sort(), ['run_old', 'run_recent'])
    assert.equal(
      calls.some((args) => commandOf(args) === 'orchestration task-list' && argValue(args, '--run') === 'run_old'),
      true
    )
  })

  test('collectHostRuns caps detailed runs per cycle and clamps calls to its deadline', async () => {
    const now = Date.now()
    const recent = new Date(now - 60_000).toISOString()
    const timeouts: (number | undefined)[] = []
    const run: OsaRunJson = async (args, timeoutMs) => {
      timeouts.push(timeoutMs)
      const cmd = commandOf(args)
      if (cmd === 'orchestration run-list') {
        return {
          ok: true,
          result: {
            runs: [1, 2, 3].map((index) => ({
              id: `run_${index}`,
              objective: `Run ${index}`,
              updated_at: recent
            })),
            nextCursor: ''
          }
        }
      }
      if (cmd === 'orchestration inbox') return { ok: true, result: { messages: [] } }
      if (cmd === 'orchestration task-list') return { ok: true, result: { tasks: [] } }
      if (cmd === 'orchestration worker-list') return { ok: true, result: { workers: [], page: { nextCursor: '' } } }
      if (cmd === 'worktree list') return { ok: true, result: { worktrees: [] } }
      if (cmd === 'project list') return { ok: true, result: { projects: [] } }
      if (cmd === 'terminal list') return { ok: true, result: { terminals: [] } }
      if (cmd === 'agent installed') return { ok: true, result: { agents: [] } }
      return { ok: false, error: `unexpected ${cmd}` }
    }
    const cli = new OsaCli({ run, now: () => now, cacheTtlMs: 0 })
    const deadlineAt = now + 800
    const outcome = await collectHostRuns(cli, LOCAL_HOST_INFO, {
      limit: 10,
      maxDetailedRuns: 1,
      deadlineAt,
      now
    })
    assert.equal(outcome.ok, true)
    assert.equal(outcome.runs.length, 1)
    assert.equal(outcome.runs[0].runId, 'run_1')
    assert.ok(timeouts.length > 0)
    assert.ok(timeouts.every((timeout) => typeof timeout === 'number' && timeout <= 800))

    const expired = await collectHostRuns(cli, LOCAL_HOST_INFO, { limit: 10, deadlineAt: now - 1, now })
    assert.equal(expired.ok, false)
    assert.match(expired.error || '', /预算/)
  })

  test('OsaCli clamps read timeouts to deadlineAt and refuses expired budgets before spawning', async () => {
    let clock = 1_000
    const timeouts: (number | undefined)[] = []
    const run: OsaRunJson = async (args, timeoutMs) => {
      timeouts.push(timeoutMs)
      const cmd = commandOf(args)
      if (cmd === 'orchestration run-list') return { ok: true, result: { runs: [], nextCursor: '' } }
      return { ok: false, error: `unexpected ${cmd}` }
    }
    const runText: OsaRunText = async () => ({ ok: true, stdout: 'Orca CLI 1.4.312\n' })
    const cli = new OsaCli({ run, runText, now: () => clock, cacheTtlMs: 0 })
    await cli.runList(undefined, 5, '', { deadlineAt: clock + 400 })
    assert.ok(timeouts.length === 1)
    assert.ok((timeouts[0] || 0) <= 400)

    clock += 500
    let error: unknown
    try {
      await cli.runList(undefined, 5, '', { deadlineAt: clock })
    } catch (err) {
      error = err
    }
    assert.ok(error instanceof Error)
    assert.match(error.message, /预算/)
    assert.equal(timeouts.length, 1, 'expired budgets do not spawn a CLI process')
  })

  test('shared CLI limiter caps concurrent orchestration CLI calls', async () => {
    const limiter = createCliLimiter(2)
    let active = 0
    let maxActive = 0
    const run: OsaRunJson = async (args) => {
      const cmd = commandOf(args)
      if (cmd === 'orchestration run-list') {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 8))
        active -= 1
        return { ok: true, result: { runs: [], nextCursor: '' } }
      }
      return { ok: false, error: `unexpected ${cmd}` }
    }
    const cli = new OsaCli({ run, limiter, concurrency: 5, cacheTtlMs: 0 })
    await Promise.all([
      cli.runList(undefined, 1),
      cli.runList('cndev', 1),
      cli.runList('homelab', 1),
      cli.runList('homelab-studio', 1)
    ])
    assert.equal(maxActive <= 2, true, `expected <= 2 concurrent calls, saw ${maxActive}`)
  })
})
