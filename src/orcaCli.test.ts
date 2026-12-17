import { assert, test } from 'orca/testing'
import {
  LOCAL_HOST_INFO,
  botChatTitle,
  buildHostDiscovery,
  chatStateFromRead,
  createOrcaCliAdapter,
  environmentArgs,
  isBotChatSessionId,
  mapBotChatSession,
  parseInterAgentPrompt,
  type RunOrcaJson
} from './orcaCli'
import { scopeSessionId, type BoardHost, type LiveSession } from './protocol'

const AGENT_ID = '11111111-1111-4111-8111-111111111111'
const HIDDEN_ID = '22222222-2222-4222-8222-222222222222'
const CLOSED_ID = '33333333-3333-4333-8333-333333333333'
const REMOTE_AGENT_ID = '44444444-4444-4444-8444-444444444444'
const REMOTE_BOT_ID = '55555555-5555-4555-8555-555555555555'
const BOT_ID = '66666666-6666-4666-8666-666666666666'
const WORKER_ID = '77777777-7777-4777-8777-777777777777'

function mockRunner(handler: (args: string[]) => unknown): {
  run: RunOrcaJson
  calls: string[][]
  timeouts: (number | undefined)[]
  signals: (AbortSignal | undefined)[]
} {
  const calls: string[][] = []
  const timeouts: (number | undefined)[] = []
  const signals: (AbortSignal | undefined)[] = []
  const run: RunOrcaJson = async (args, timeoutMs, _cwd, signal) => {
    calls.push([...args])
    timeouts.push(timeoutMs)
    signals.push(signal)
    const reply = handler(args)
    if (reply && typeof reply === 'object' && 'ok' in reply && typeof (reply as { ok: unknown }).ok === 'boolean') {
      return reply as { ok: boolean; result?: unknown; error?: string }
    }
    return { ok: true, result: reply }
  }
  return { run, calls, timeouts, signals }
}

function baseResults(cmd: string): unknown {
  switch (cmd) {
    case 'agent list':
      return { agents: [] }
    case 'worktree ps':
      return { worktrees: [] }
    case 'orchestration inbox':
      return { messages: [] }
    case 'orchestration worker-list':
      return { workers: [] }
    case 'orchestration run-list':
      return { runs: [] }
    case 'bot list':
      return { bots: [] }
    default:
      return { ok: false, error: `unexpected command: ${cmd}` }
  }
}

function commandOf(args: string[]): string {
  if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') return 'bot chats open'
  return `${args[0] || ''} ${args[1] || ''}`
}

function argValue(args: string[], flag: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${flag}=`))
  if (inline) return inline.slice(flag.length + 1)
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

test('buildHostDiscovery maps paired environments and SSH tunnel status without inventing remote hosts', () => {
  const hostList = {
    hosts: [
      { kind: 'local', id: 'local', name: 'this machine', machineName: 'mac-1', platform: 'darwin' },
      { kind: 'ssh', id: 'ssh-1', name: 'cndev-ssh', connected: true },
      { kind: 'ssh', id: 'ssh-2', name: 'homelab-ssh', connected: false },
      { kind: 'environment', id: 'env-1', name: 'cndev' }
    ]
  }
  const envList = {
    environments: [
      { id: 'env-1', name: 'cndev', orcadDeployment: { sshTargetId: 'ssh-1' } },
      { id: 'env-2', name: 'homelab', orcadDeployment: { sshTargetId: 'ssh-2' } },
      { id: 'env-3', name: 'direct-ip' }
    ]
  }
  const hosts = buildHostDiscovery(hostList, envList)
  assert.equal(hosts.length, 4)
  assert.equal(hosts[0].key, 'local')
  assert.equal(hosts[0].machineName, 'mac-1')
  assert.equal(hosts[0].sshConnected, null)

  assert.equal(hosts[1].key, 'cndev')
  assert.equal(hosts[1].sshTarget, 'cndev-ssh')
  assert.equal(hosts[1].sshConnected, true)

  assert.equal(hosts[2].key, 'homelab')
  assert.equal(hosts[2].sshTarget, 'homelab-ssh')
  assert.equal(hosts[2].sshConnected, false)

  assert.equal(hosts[3].key, 'direct-ip')
  assert.equal(hosts[3].sshTarget, undefined)
  assert.equal(hosts[3].sshConnected, null)

  // Without `orca environment list`, environment rows in `orca host list` still identify paired servers.
  const fallback = buildHostDiscovery(
    {
      hosts: [
        { kind: 'local', id: 'local', name: 'this machine' },
        { kind: 'environment', id: 'env-x', name: 'fallback-env' }
      ]
    },
    null
  )
  assert.equal(fallback.length, 2)
  assert.equal(fallback[1].key, 'fallback-env')
  assert.equal(fallback[1].sshConnected, null)
  assert.deepEqual(buildHostDiscovery(null, null), [LOCAL_HOST_INFO])
})

test('environmentArgs and scopeSessionId isolate local and paired sessions', () => {
  assert.deepEqual(environmentArgs(undefined), [])
  assert.deepEqual(environmentArgs('local'), [])
  assert.deepEqual(environmentArgs('cndev'), ['--environment', 'cndev'])
  assert.equal(scopeSessionId('local', 'orca_session_id:ABCD-1234'), 'local::abcd-1234')
  assert.equal(scopeSessionId('cndev', 'ABCD-1234'), 'cndev::abcd-1234')
  assert.notEqual(scopeSessionId('local', 'same-id'), scopeSessionId('cndev', 'same-id'))
})

test('parseInterAgentPrompt recognizes local and paired-server Bot senders', () => {
  const remoteBot = parseInterAgentPrompt(
    '──── From: cndev-work on n37-126-005-yangsiyuan-codex (status) ──── Subject: Re: 验证'
  )
  assert.equal(remoteBot?.mailType, 'status')
  assert.equal(remoteBot?.fromBotName, 'cndev-work')
  assert.equal(remoteBot?.fromRemoteMachine, 'n37-126-005-yangsiyuan-codex')
  assert.equal(remoteBot?.fromSessionId, undefined)

  const localBot = parseInterAgentPrompt('──── From: mac-work (question) ──── 帮我看下')
  assert.equal(localBot?.mailType, 'question')
  assert.equal(localBot?.fromBotName, 'mac-work')
  assert.equal(localBot?.fromRemoteMachine, undefined)

  // Non-Bot orchestration origins must not be mistaken for Bot names.
  const items = parseInterAgentPrompt('──── From: ORCA:ITEMS (orca:items) (status) ──── Subject: update')
  assert.equal(items?.fromBotName, undefined)
})

test('Bot chat helpers filter membership rows, derive readable titles, and map chats into live sessions', () => {
  assert.equal(isBotChatSessionId(AGENT_ID), true)
  assert.equal(isBotChatSessionId('bot-group-member-1234'), false)

  assert.equal(botChatTitle({ title: '迁移回执' }, 'mac-work'), '迁移回执')
  assert.equal(
    botChatTitle(
      {
        lastAsked:
          'You are working inside Orca, a multi-agent IDE. Your task ID is: task_abc123 === TASK === 做点事'
      },
      'mac-work'
    ),
    'Bot 任务 task_abc123'
  )
  assert.equal(
    botChatTitle(
      {
        lastAsked: '──── From: cndev-work on n37 (status) ──── Subject: 只读验证结果'
      },
      'mac-work'
    ),
    '只读验证结果'
  )
  assert.ok(botChatTitle({ lastAsked: 'x'.repeat(100) }, 'mac-work').endsWith('…'))

  const mapped = mapBotChatSession({
    bot: { name: 'mac-work', agent: 'codex' },
    chat: {
      id: HIDDEN_ID.toUpperCase(),
      title: null,
      lastActivityAt: 1234,
      lastAsked: '只回复 ok',
      lastSaid: 'ok',
      home: false,
      closed: false
    },
    rawState: 'done'
  })
  assert.ok(mapped)
  assert.equal(mapped.id, HIDDEN_ID)
  assert.equal(mapped.kind, 'chat')
  assert.equal(mapped.botName, 'mac-work')
  assert.equal(mapped.isBotChat, true)
  assert.equal(mapped.worktreeId, '')
  assert.equal(mapped.repo, 'Bots')
  assert.equal(mapped.title, '只回复 ok')
  assert.equal(mapped.lastAssistantMessage, 'ok')
  assert.equal(mapped.updatedAt, 1234)
  assert.equal(mapBotChatSession({ bot: { name: 'mac-work' }, chat: { id: 'bot-group-member-1' }, rawState: 'done' }), null)

  assert.equal(chatStateFromRead({ state: 'working' }), 'working')
  assert.equal(chatStateFromRead({ state: 'done' }), 'done')
  assert.equal(chatStateFromRead({ entries: [] }), null)
  assert.equal(chatStateFromRead(null), null)
})

test('readHost merges Bot chats, probes only unknown chats once, and skips memberships and remote-owned bots', async () => {
  let probeCalls = 0
  const { run, calls } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'agent list') {
      return {
        agents: [
          {
            orcaSessionId: AGENT_ID,
            kind: 'chat',
            agent: 'codex',
            state: 'done',
            worktreeId: 'folder:bot',
            workspace: 'mac-work',
            title: 'mac-work',
            lastAssistantMessage: '已有回复',
            updatedAt: 100
          }
        ]
      }
    }
    if (cmd === 'worktree ps') {
      return {
        worktrees: [
          {
            repo: 'Bots',
            bot: 'mac-work',
            displayName: 'mac-work',
            agents: [{ orcaSessionId: AGENT_ID, paneKey: 'p-bot', state: 'done', prompt: '旧提问' }]
          }
        ]
      }
    }
    if (cmd === 'bot list') {
      return {
        bots: [
          { name: 'mac-work', agent: 'codex' },
          { name: 'cndev-work', agent: 'omp', server: { on: 'cndev' } }
        ]
      }
    }
    if (cmd === 'bot chats') {
      assert.equal(argValue(args, '--bot'), 'mac-work')
      return {
        bot: 'mac-work',
        chats: [
          { id: AGENT_ID, title: null, lastActivityAt: 120, lastAsked: '你好', lastSaid: '我在', home: false, closed: false },
          {
            id: HIDDEN_ID,
            title: '隐藏任务',
            lastActivityAt: 110,
            lastAsked: '做点事',
            lastSaid: '进行中',
            home: false,
            closed: false
          },
          { id: CLOSED_ID, title: '旧任务', lastActivityAt: 90, lastAsked: '过去', lastSaid: '结束', home: false, closed: true },
          { id: 'bot-group-member-1234', title: '群组', lastActivityAt: 80, closed: false }
        ]
      }
    }
    if (cmd === 'agent read') {
      probeCalls += 1
      const id = argValue(args, '--id') || ''
      assert.equal(args.includes('--limit'), true)
      if (id.includes(HIDDEN_ID)) return { entries: [{ kind: 'message', role: 'assistant', text: '还在跑' }], state: 'working' }
      return { entries: [], state: 'done' }
    }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })

  const sessions = await adapter.listLocalSessions({ includeBots: true })
  const byBare = new Map(sessions.map((s) => [s.sessionId, s]))
  assert.equal(sessions.length, 3)
  assert.ok(byBare.has(AGENT_ID))
  assert.ok(byBare.has(HIDDEN_ID))
  assert.ok(byBare.has(CLOSED_ID))
  assert.equal(byBare.has('bot-group-member-1234'), false)

  const merged = byBare.get(AGENT_ID)!
  assert.equal(merged.id, scopeSessionId('local', AGENT_ID))
  assert.equal(merged.env, 'local')
  assert.equal(merged.isBotChat, true)
  assert.equal(merged.botName, 'mac-work')
  assert.equal(merged.title, '你好')
  assert.equal(merged.lastAssistantMessage, '已有回复')

  const hidden = byBare.get(HIDDEN_ID)!
  assert.equal(hidden.rawState, 'working')
  assert.equal(hidden.title, '隐藏任务')
  assert.equal(hidden.prompt, '做点事')

  const closed = byBare.get(CLOSED_ID)!
  assert.equal(closed.botChatClosed, true)
  assert.equal(closed.rawState, 'done')

  // Only the hidden chat needed an `agent read --limit 1` probe.
  assert.equal(probeCalls, 1)
  assert.equal(calls.some((c) => commandOf(c) === 'bot chats' && (argValue(c, '--bot') || '') !== 'mac-work'), false)

  // Unchanged activity reuses the cached probe state.
  await adapter.listLocalSessions({ includeBots: true })
  assert.equal(probeCalls, 1)
})

test('listRemoteSessions routes every read through --environment and isolates ids per host', async () => {
  const host: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-1',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const { run, calls } = mockRunner((args) => {
    if (!args.includes('--environment') || argValue(args, '--environment') !== 'cndev') {
      return { ok: false, error: `missing --environment cndev: ${args.join(' ')}` }
    }
    const cmd = commandOf(args)
    if (cmd === 'agent list') {
      return {
        agents: [
          {
            orcaSessionId: REMOTE_AGENT_ID,
            kind: 'chat',
            agent: 'omp',
            state: 'done',
            worktreeId: 'f53::/data/repo',
            workspace: 'hyctl',
            repo: 'hyctl',
            title: '远端对话',
            lastAssistantMessage: '远端回复',
            updatedAt: 200
          }
        ]
      }
    }
    if (cmd === 'bot list') {
      return { bots: [{ name: 'cndev-work', agent: 'omp' }] }
    }
    if (cmd === 'bot chats') {
      return {
        bot: 'cndev-work',
        chats: [
          { id: REMOTE_BOT_ID, title: '远端 Bot 任务', lastActivityAt: 210, lastAsked: '帮我看下', lastSaid: '处理好了', home: false, closed: false }
        ]
      }
    }
    if (cmd === 'agent read') {
      return { entries: [{ kind: 'message', role: 'assistant', text: '远端回复' }], state: 'done' }
    }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })
  const read = await adapter.listRemoteSessions(host, { includeBots: true })
  assert.equal(read.ok, true)
  assert.equal(read.sessions.length, 2)
  const localLike = read.sessions.find((s) => s.sessionId === REMOTE_AGENT_ID)!
  assert.equal(localLike.id, `cndev::${REMOTE_AGENT_ID}`)
  assert.equal(localLike.env, 'cndev')
  assert.equal(localLike.sessionId, REMOTE_AGENT_ID)
  const bot = read.sessions.find((s) => s.sessionId === REMOTE_BOT_ID)!
  assert.equal(bot.env, 'cndev')
  assert.equal(bot.botName, 'cndev-work')
  assert.equal(bot.isBotChat, true)

  // Every read command carried `--environment cndev`.
  assert.ok(calls.length >= 6)
  assert.equal(calls.every((c) => argValue(c, '--environment') === 'cndev'), true)
})

test('listRemoteSessions fails fast for disconnected tunnels and never throws on read errors', async () => {
  const disconnected: BoardHost = {
    key: 'homelab',
    name: 'homelab',
    kind: 'remote',
    id: 'env-2',
    sshTarget: 'homelab-ssh',
    sshConnected: false
  }
  const { run, calls } = mockRunner(() => ({ ok: false, error: 'boom' }))
  const adapter = createOrcaCliAdapter({ run })
  const offline = await adapter.listRemoteSessions(disconnected, { includeBots: true })
  assert.equal(offline.ok, false)
  assert.ok(offline.error?.includes('SSH 隧道未连接'))
  assert.equal(calls.length, 0)

  const host: BoardHost = { ...disconnected, sshConnected: true }
  const failing = await adapter.listRemoteSessions(host, { includeBots: true })
  assert.equal(failing.ok, false)
  assert.ok(failing.error?.includes('boom'))

  const rejecting = createOrcaCliAdapter({
    run: async () => {
      throw new Error('runner exploded')
    }
  })
  const rejected = await rejecting.listRemoteSessions(host, { includeBots: true })
  assert.equal(rejected.ok, false)
  assert.ok(rejected.error?.includes('runner exploded'))
})

test('listRemoteSessions degrades gracefully when Bot commands are unsupported', async () => {
  const host: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-1',
    sshConnected: null
  }
  const { run } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'agent list') {
      return {
        agents: [
          {
            orcaSessionId: REMOTE_AGENT_ID,
            kind: 'chat',
            agent: 'omp',
            state: 'working',
            workspace: 'hyctl',
            title: '普通对话',
            updatedAt: 200
          }
        ]
      }
    }
    if (cmd === 'bot list') return { ok: false, error: 'Unknown command bot' }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })
  const read = await adapter.listRemoteSessions(host, { includeBots: true })
  assert.equal(read.ok, true)
  assert.equal(read.sessions.length, 1)
  assert.equal(read.sessions[0].id, `cndev::${REMOTE_AGENT_ID}`)
})

test('focus, reply, and detail actions route to the session host with bare ids', async () => {
  const { run, calls } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'bot chats open') return { focused: true }
    if (cmd === 'terminal list') {
      return { terminals: [{ handle: 'term-1', tabId: 'tab-1', leafId: 'leaf-1' }] }
    }
    if (cmd === 'terminal switch' || cmd === 'worktree activate') return { ok: true }
    if (cmd === 'agent send') return { ok: true }
    if (cmd === 'agent read') {
      return {
        entries: [
          { kind: 'message', role: 'assistant', text: '旧回复' },
          { kind: 'message', role: 'user', text: '追问' },
          { kind: 'message', role: 'assistant', text: '完整的新回复' }
        ]
      }
    }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })
  const base: LiveSession = {
    id: `cndev::${REMOTE_AGENT_ID}`,
    sessionId: REMOTE_AGENT_ID,
    env: 'cndev',
    kind: 'chat',
    agent: 'omp',
    rawState: 'done',
    worktreeId: 'f53::/data/repo',
    workspace: 'hyctl',
    repo: 'hyctl',
    paneKey: 'p',
    title: '远端对话',
    lastAssistantMessage: '',
    updatedAt: 100,
    activeChildCount: 0,
    hasLiveParent: false
  }

  const sent = await adapter.sendReply(base, '继续排查')
  assert.equal(sent.ok, true)
  const sendCall = calls.find((c) => commandOf(c) === 'agent send')!
  assert.equal(argValue(sendCall, '--environment'), 'cndev')
  assert.equal(argValue(sendCall, '--id'), `orca_session_id:${REMOTE_AGENT_ID}`)
  assert.ok(sendCall.includes('--text=继续排查'))

  const detail = await adapter.readLatestReply(base)
  assert.equal(detail.ok, true)
  assert.equal(detail.text, '完整的新回复')
  const readCall = calls.find((c) => commandOf(c) === 'agent read')!
  assert.equal(argValue(readCall, '--environment'), 'cndev')
  assert.equal(argValue(readCall, '--id'), `orca_session_id:${REMOTE_AGENT_ID}`)

  const botSession: LiveSession = {
    ...base,
    id: `cndev::${REMOTE_BOT_ID}`,
    sessionId: REMOTE_BOT_ID,
    botName: 'cndev-work',
    isBotChat: true,
    worktreeId: ''
  }
  const botFocused = await adapter.focusSession(botSession)
  assert.equal(botFocused.ok, true)
  const openCall = calls.find((c) => commandOf(c) === 'bot chats open')!
  assert.equal(argValue(openCall, '--chat'), REMOTE_BOT_ID)
  assert.equal(argValue(openCall, '--bot'), 'cndev-work')
  assert.equal(argValue(openCall, '--environment'), 'cndev')
  assert.equal(openCall.includes('--focus'), true)
  assert.equal(calls.some((c) => c[0] === 'computer'), false)

  const terminalSession: LiveSession = { ...base, kind: 'terminal', paneKey: 'tab-1:leaf-1' }
  const termFocused = await adapter.focusSession(terminalSession)
  assert.equal(termFocused.ok, true)
  const termSwitch = calls.find((c) => commandOf(c) === 'terminal switch')!
  assert.equal(argValue(termSwitch, '--terminal'), 'term-1')
  assert.equal(argValue(termSwitch, '--environment'), 'cndev')

  const chatFocused = await adapter.focusSession(base)
  assert.equal(chatFocused.ok, true)
  const activate = calls.find((c) => commandOf(c) === 'worktree activate')!
  assert.equal(argValue(activate, '--worktree'), 'id:f53::/data/repo')
  assert.equal(argValue(activate, '--environment'), 'cndev')
})

test('sendReply reopens a closed Bot chat before sending mail to it', async () => {
  const { run, calls } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'bot chats open' || cmd === 'agent send') return { ok: true }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })
  const closedBot: LiveSession = {
    id: `cndev::${CLOSED_ID}`,
    sessionId: CLOSED_ID,
    env: 'cndev',
    kind: 'chat',
    agent: 'omp',
    rawState: 'done',
    worktreeId: '',
    workspace: 'cndev-work',
    repo: 'Bots',
    paneKey: '',
    title: '已关闭任务',
    lastAssistantMessage: '完成了',
    updatedAt: 100,
    activeChildCount: 0,
    hasLiveParent: false,
    botName: 'cndev-work',
    isBotChat: true,
    botChatClosed: true
  }
  const res = await adapter.sendReply(closedBot, '重新开启后继续')
  assert.equal(res.ok, true)
  const openIndex = calls.findIndex((c) => commandOf(c) === 'bot chats open')
  const sendIndex = calls.findIndex((c) => commandOf(c) === 'agent send')
  assert.ok(openIndex >= 0 && sendIndex > openIndex)
  assert.equal(argValue(calls[openIndex], '--environment'), 'cndev')
  assert.equal(calls[openIndex].includes('--focus'), false)
  assert.equal(argValue(calls[sendIndex], '--environment'), 'cndev')
})

test('launch delegation probes use the injected runner and enrich the same host session', async () => {
  const { run, calls } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'agent list') {
      return {
        agents: [
          {
            orcaSessionId: BOT_ID,
            kind: 'chat',
            agent: 'codex',
            state: 'done',
            worktreeId: 'folder:bot',
            workspace: '总控助手',
            title: '总控助手',
            lastAssistantMessage: '已收到',
            updatedAt: 500
          },
          {
            orcaSessionId: WORKER_ID,
            kind: 'chat',
            agent: 'codex',
            state: 'working',
            worktreeId: 'wt-worker',
            workspace: '实验项目',
            title: '实验任务',
            updatedAt: 510
          }
        ]
      }
    }
    if (cmd === 'worktree ps') {
      return {
        worktrees: [
          {
            repo: 'Bots',
            bot: '总控助手',
            displayName: '总控助手',
            agents: [{ orcaSessionId: BOT_ID, paneKey: 'p-bot', state: 'done', prompt: '发起任务' }]
          },
          {
            agents: [
              {
                orcaSessionId: WORKER_ID,
                paneKey: 'p-worker',
                state: 'working',
                prompt: '帮我跑完这个实验并写报告'
              }
            ]
          }
        ]
      }
    }
    if (cmd === 'agent read') {
      const id = argValue(args, '--id') || ''
      if (id.includes(WORKER_ID)) {
        return {
          entries: [
            {
              kind: 'message',
              role: 'user',
              text: `帮我跑完这个实验并写报告\n"$ORCA_CLI_COMMAND" orchestration send --to orca_session_id:${BOT_ID} --type status --subject "完工" --body "ok" --json`
            }
          ]
        }
      }
    }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })
  const sessions = await adapter.listLocalSessions({ includeBots: false })
  const worker = sessions.find((s) => s.id === `local::${WORKER_ID}`)!
  assert.equal(worker.isAgentLaunchedDelegation, true)
  assert.equal(worker.delegatedReviewerName, '总控助手')
  assert.equal(calls.some((c) => commandOf(c) === 'agent read'), true)
})

test('discoverHosts caches briefly, tolerates command failures, and never throws', async () => {
  let clock = 1000
  let hostListFails = false
  const { run, calls } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'host list') {
      if (hostListFails) return { ok: false, error: 'host list down' }
      return {
        hosts: [
          { kind: 'local', id: 'local', name: 'this machine' },
          { kind: 'ssh', id: 'ssh-1', name: 'cndev-ssh', connected: true },
          { kind: 'environment', id: 'env-1', name: 'cndev' }
        ]
      }
    }
    if (cmd === 'environment list') {
      return { environments: [{ id: 'env-1', name: 'cndev', orcadDeployment: { sshTargetId: 'ssh-1' } }] }
    }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run, now: () => clock })
  const first = await adapter.discoverHosts()
  assert.equal(first.hosts.length, 2)
  assert.equal(first.hosts[1].sshConnected, true)
  assert.equal(first.warnings.length, 0)
  assert.equal(calls.length, 2)

  await adapter.discoverHosts()
  assert.equal(calls.length, 2)

  clock += 61_000
  hostListFails = true
  const second = await adapter.discoverHosts()
  assert.equal(calls.length, 4)
  assert.ok(second.warnings.some((w) => w.includes('orca host list 失败')))
  assert.equal(second.hosts[1].key, 'cndev')
  assert.equal(second.hosts[1].sshConnected, null)

  const throwing = createOrcaCliAdapter({
    run: async () => {
      throw new Error('no orca')
    }
  })
  const fallback = await throwing.discoverHosts()
  assert.equal(fallback.hosts[0].key, 'local')
  assert.ok(fallback.warnings.length > 0)
})

test('host reads clamp every CLI timeout to the refresh deadline and never spawn once the budget is spent', async () => {
  const host: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-1',
    sshConnected: true
  }
  const clock = 1_000
  const { run, calls, timeouts, signals } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'agent list') {
      return {
        agents: [
          {
            orcaSessionId: REMOTE_AGENT_ID,
            kind: 'chat',
            agent: 'omp',
            state: 'done',
            workspace: 'hyctl',
            title: '远端对话',
            updatedAt: 200
          }
        ]
      }
    }
    if (cmd === 'bot list') return { bots: [] }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run, now: () => clock })
  const controller = new AbortController()

  const read = await adapter.listRemoteSessions(host, {
    includeBots: true,
    deadlineAt: clock + 3_000,
    signal: controller.signal
  })
  assert.equal(read.ok, true)
  assert.ok(calls.length >= 6)
  assert.ok(timeouts.every((timeout) => typeof timeout === 'number' && timeout <= 3_000))
  assert.ok(signals.every((signal) => signal === controller.signal))

  // An already-expired deadline fails without invoking the runner.
  const callsBeforeExpired = calls.length
  const expired = await adapter.listRemoteSessions(host, { includeBots: true, deadlineAt: clock - 1 })
  assert.equal(expired.ok, false)
  assert.ok(expired.error?.includes('预算'))
  assert.equal(calls.length, callsBeforeExpired)

  // An aborted refresh signal also fails before spawning anything.
  const aborted = new AbortController()
  aborted.abort()
  const cancelled = await adapter.listRemoteSessions(host, { includeBots: true, signal: aborted.signal })
  assert.equal(cancelled.ok, false)
  assert.ok(cancelled.error?.includes('取消'))
  assert.equal(calls.length, callsBeforeExpired)
})

function testUuid(index: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, '0')}`
}

test('Bot state probes are capped per poll while every Bot chat is still listed', async () => {
  const ids = [1, 2, 3, 4, 5].map(testUuid)
  const { run, calls } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'agent list') return { agents: [] }
    if (cmd === 'bot list') return { bots: [{ name: 'mac-work', agent: 'codex' }] }
    if (cmd === 'bot chats') {
      return {
        bot: 'mac-work',
        chats: ids.map((id, index) => ({
          id,
          title: `任务 ${index}`,
          lastActivityAt: index,
          closed: false
        }))
      }
    }
    if (cmd === 'agent read') return { state: 'done', entries: [] }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })

  const sessions = await adapter.listLocalSessions({ includeBots: true })
  assert.equal(sessions.length, 5)
  const probes = calls.filter((call) => commandOf(call) === 'agent read')
  assert.equal(probes.length, 2, 'at most two Bot state probes per host read')
  assert.ok(probes.every((call) => argValue(call, '--limit') === '1'))
  assert.ok(sessions.every((session) => session.isBotChat))
})

test('launch delegation probes are capped per poll', async () => {
  const ids = [11, 12, 13, 14, 15].map(testUuid)
  const { run, calls } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'agent list') {
      return {
        agents: ids.map((id, index) => ({
          orcaSessionId: id,
          kind: 'chat',
          agent: 'codex',
          state: 'working',
          worktreeId: `wt-${index}`,
          workspace: '实验项目',
          title: `实验任务 ${index}`,
          updatedAt: 500 + index
        }))
      }
    }
    if (cmd === 'worktree ps') {
      return {
        worktrees: ids.map((id, index) => ({
          agents: [
            {
              orcaSessionId: id,
              paneKey: `p-${index}`,
              state: 'working',
              prompt: `帮我完成实验 ${index}`
            }
          ]
        }))
      }
    }
    if (cmd === 'agent read') {
      return { entries: [{ kind: 'message', role: 'user', text: '帮我完成实验' }] }
    }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })

  const sessions = await adapter.listLocalSessions({ includeBots: false })
  assert.equal(sessions.length, 5)
  const probes = calls.filter((call) => commandOf(call) === 'agent read')
  assert.equal(probes.length, 2, 'at most two launch probes per host read')
  assert.ok(probes.every((call) => argValue(call, '--limit') === '100'))
})

test('focusBotChat reports local focus success and honest remote headless failures', async () => {
  const { run, calls } = mockRunner((args) => {
    const cmd = commandOf(args)
    if (cmd === 'bot chats open') {
      return {
        bot: 'mac-work',
        chatId: '7b0176d7-0ef0-4e88-b845-e5cce51657e0',
        sessionId: '7b0176d7-0ef0-4e88-b845-e5cce51657e0',
        title: 'Home',
        focused: !argValue(args, '--environment')
      }
    }
    if (cmd === 'status --json') {
      return {
        app: { running: false, desktopWindowStatus: 'blocked' },
        runtime: { remoteUpdateSupport: { installMode: 'unsupported-headless-serve' } }
      }
    }
    return baseResults(cmd)
  })
  const adapter = createOrcaCliAdapter({ run })

  const local = await adapter.focusBotChat('mac-work', '7b0176d7-0ef0-4e88-b845-e5cce51657e0', 'local')
  assert.equal(local.ok, true)
  assert.equal(local.focused, true)
  assert.equal(local.title, 'Home')

  const remote = await adapter.focusBotChat('mac-work', '7b0176d7-0ef0-4e88-b845-e5cce51657e0', 'cndev')
  assert.equal(remote.ok, false)
  assert.equal(remote.headless, true)
  assert.match(remote.error || '', /headless/)
  const statusCall = calls.find((call) => commandOf(call) === 'status --json')
  assert.equal(argValue(statusCall || [], '--environment'), 'cndev')

  const localMiss = createOrcaCliAdapter({
    run: async (args) => {
      if (commandOf(args) === 'bot chats open') return { ok: true, result: { title: 'Home', focused: false } }
      return { ok: true, result: {} }
    }
  })
  const failed = await localMiss.focusBotChat('mac-work', '7b0176d7-0ef0-4e88-b845-e5cce51657e0', 'local')
  assert.equal(failed.ok, false)
  assert.match(failed.error || '', /未获得焦点/)
})
