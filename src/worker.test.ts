import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BoardHost, LiveSession } from './protocol'
import {
  LOCAL_HOST_INFO,
  type FocusNativeChatOptions,
  type HostDiscovery,
  type HostRead,
  type OrcaCliAdapter,
  type ReadOptions
} from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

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

function makeMockCli(
  sessionsRef: { list: LiveSession[] },
  options: {
    discovery?: HostDiscovery
    remote?: Record<string, (host: BoardHost) => HostRead | Promise<HostRead>>
    onLocalRead?: (opts: ReadOptions) => void
    onRemoteRead?: (host: BoardHost, opts: ReadOptions) => void
  } = {}
): OrcaCliAdapter & {
  sentReplies: { id: string; text: string; env?: string }[]
  focused: { id: string; env?: string }[]
  focusedBots: { botName: string; sessionId: string; env?: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
  detailRequests: { id: string; env?: string }[]
  discoveryCalls: number
} {
  const sentReplies: { id: string; text: string; env?: string }[] = []
  const focused: { id: string; env?: string }[] = []
  const focusedBots: { botName: string; sessionId: string; env?: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  const detailRequests: { id: string; env?: string }[] = []
  let discoveryCalls = 0
  return {
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    detailRequests,
    get discoveryCalls() {
      return discoveryCalls
    },
    async discoverHosts() {
      discoveryCalls += 1
      return options.discovery ?? { hosts: [LOCAL_HOST_INFO], warnings: [] }
    },
    async listLocalSessions(readOptions) {
      options.onLocalRead?.(readOptions)
      return [...sessionsRef.list]
    },
    async listRemoteSessions(host, readOptions) {
      options.onRemoteRead?.(host, readOptions)
      const handler = options.remote?.[host.key]
      if (handler) return handler(host)
      return { host, ok: true, sessions: [] }
    },
    async focusSession(session) {
      focused.push({ id: session.id, env: session.env })
      return { ok: true, message: `已打开 ${session.workspace}` }
    },
    async focusBotChat(botName, sessionId, env) {
      focusedBots.push({ botName, sessionId, env })
      return { ok: true }
    },
    async focusNativeChatTab(title, tabOptions) {
      focusedTabs.push(title)
      focusedTabOptions.push(tabOptions)
      return { ok: true, via: 'tab' }
    },
    async sendReply(session, text) {
      sentReplies.push({ id: session.id, text, env: session.env })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(session) {
      detailRequests.push({ id: session.id, env: session.env })
      return { ok: true, text: session.lastAssistantMessage || '最新回复' }
    }
  }
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [makeSession('local::s1')]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          {
            id: 'wt-frontend',
            kind: 'folder',
            name: '前端改版',
            project: 'web-client',
            path: '/tmp/web-client',
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)
  assert.equal(snap1.cards[0].env, 'local')
  assert.equal(snap1.cards[0].hostName, '本机')
  assert.equal(snap1.hosts[0].key, 'local')
  assert.equal(snap1.hosts[0].workingCount, 1)

  // Agent finishes reply -> automatically moves into persistent review.
  sessionsRef.list = [
    makeSession('local::s1', {
      rawState: 'done',
      lastAssistantMessage: '首屏改版已就绪，请看。',
      updatedAt: 2000
    })
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  // Opening workspace + focusing exact native chat tab does NOT clear review state.
  const openRes = await worker.request('card.open', { id: 'local::s1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 180 }])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  // Quick reply moves it back to working.
  const replyRes = await worker.request('card.reply', { id: 'local::s1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(cli.sentReplies[0].id, 'local::s1')
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Next reply moves back to review, then explicit complete moves to done.
  sessionsRef.list = [
    makeSession('local::s1', {
      rawState: 'done',
      lastAssistantMessage: '按钮文案已缩短。',
      updatedAt: 4000
    })
  ]
  await worker.request('board.get', { refresh: true })
  const doneRes = await worker.request('card.complete', { id: 'local::s1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  // Reopen brings it back to review.
  const reopenRes = await worker.request('card.reopen', { id: 'local::s1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  // Detail reads the session object so the adapter can address its host.
  const detailRes = await worker.request('card.detail', { id: 'local::s1' })
  assert.equal(detailRes.ok, true)
  assert.equal(detailRes.text, '按钮文案已缩短。')
  assert.deepEqual(cli.detailRequests, [{ id: 'local::s1', env: 'local' }])

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient local list failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      makeSession('local::old-1', {
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100
      })
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listLocalSessions(readOptions) {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listLocalSessions(readOptions)
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  // Next poll recovers -> first real snapshot still seeds historical done sessions into Done!
  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes local Bot sessions directly through native focusBotChat without fallback banner', async () => {
  const botId = 'bot-101'
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      makeSession(`local::${botId}`, {
        rawState: 'done',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '总控助手',
        botName: '总控助手',
        isBotChat: true,
        activityTitle: '日常统筹主聊天',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      })
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: `local::${botId}` })

  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: botId, env: 'local' }])
  assert.deepEqual(cli.focusedTabs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('merges paired hosts, isolates env ids, warns on failed hosts, and routes remote actions', async () => {
  const cndevHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshTarget: 'cndev-ssh',
    sshConnected: true
  }
  const homelabHost: BoardHost = {
    key: 'homelab',
    name: 'homelab',
    kind: 'remote',
    id: 'env-homelab',
    sshTarget: 'homelab-ssh',
    sshConnected: false
  }
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      makeSession('local::l1', {
        rawState: 'done',
        title: '本机对话',
        workspace: '前端改版',
        lastAssistantMessage: '本机回复'
      })
    ]
  }
  const localReads: ReadOptions[] = []
  const remoteReads: { host: string; opts: ReadOptions }[] = []
  const cli = makeMockCli(sessionsRef, {
    discovery: {
      hosts: [LOCAL_HOST_INFO, cndevHost, homelabHost],
      warnings: ['orca environment list 降级']
    },
    remote: {
      cndev: () => ({
        host: cndevHost,
        ok: true,
        sessions: [
          makeSession('cndev::r1', {
            rawState: 'done',
            sessionId: 'r1',
            env: 'cndev',
            workspace: 'hyctl',
            title: '远端 Bot 任务',
            repo: 'Bots',
            worktreeId: '',
            botName: 'cndev-work',
            isBotChat: true,
            lastAssistantMessage: '远端回复'
          })
        ]
      }),
      homelab: (host) => ({ host, ok: false, sessions: [], error: 'SSH 隧道未连接（homelab-ssh）' })
    },
    onLocalRead: (opts) => localReads.push(opts),
    onRemoteRead: (host, opts) => remoteReads.push({ host: host.key, opts })
  })
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })
  const snap = await worker.request('board.get', { refresh: true })

  assert.equal(snap.error, null)
  assert.equal(snap.counts.review, 2)
  const remoteCard = snap.cards.find((c) => c.id === 'cndev::r1')!
  assert.equal(remoteCard.env, 'cndev')
  assert.equal(remoteCard.hostName, 'cndev')
  assert.equal(remoteCard.isBotChat, true)
  assert.equal(remoteCard.bucket, 'review')
  const localCard = snap.cards.find((c) => c.id === 'local::l1')!
  assert.equal(localCard.env, 'local')
  assert.equal(localCard.hostName, '本机')

  assert.equal(snap.hosts.length, 3)
  assert.equal(snap.hosts.find((h) => h.key === 'cndev')?.error, null)
  assert.equal(snap.hosts.find((h) => h.key === 'homelab')?.error, 'SSH 隧道未连接（homelab-ssh）')
  assert.ok(snap.warnings.some((w) => w.includes('orca environment list')))
  assert.ok(snap.warnings.some((w) => w.includes('homelab')))
  assert.equal(localReads[0].includeBots, true)
  assert.equal(remoteReads.find((r) => r.host === 'cndev')?.opts.includeBots, true)
  assert.equal(remoteReads.some((r) => r.host === 'homelab'), true)

  // Remote open routes through CLI focusSession, never local workspace.open.
  const openRes = await worker.request('card.open', { id: 'cndev::r1' })
  assert.equal(openRes.ok, true)
  assert.deepEqual(cli.focused, [{ id: 'cndev::r1', env: 'cndev' }])
  assert.equal(worker.host.callsOf('workspace.open').length, 0)
  assert.equal(cli.focusedBots.length, 0)

  // Remote quick reply carries the session's env into the adapter.
  const replyRes = await worker.request('card.reply', { id: 'cndev::r1', text: '请继续处理' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies[0].id, 'cndev::r1')
  assert.equal(cli.sentReplies[0].env, 'cndev')
  assert.equal(replyRes.snapshot?.counts.review, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Remote full-reply read gets the full session object.
  const detail = await worker.request('card.detail', { id: 'cndev::r1' })
  assert.equal(detail.ok, true)
  assert.equal(detail.text, '远端回复')
  assert.deepEqual(cli.detailRequests, [{ id: 'cndev::r1', env: 'cndev' }])

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a throwing remote read does not block the local board', async () => {
  const remoteHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshConnected: true
  }
  const sessionsRef: { list: LiveSession[] } = {
    list: [makeSession('local::l1', { rawState: 'working', title: '本机工作' })]
  }
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    remote: {
      cndev: () => {
        throw new Error('remote timeout')
      }
    }
  })
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.error, null)
  assert.equal(snap.counts.working, 1)
  assert.equal(snap.cards[0].title, '本机工作')
  assert.ok(snap.warnings.some((w) => w.includes('remote timeout')))
  assert.ok(snap.hosts.find((h) => h.key === 'cndev')?.error?.includes('remote timeout'))
  await worker.deactivate()
})

test('includeRemoteHosts/includeBots settings control host discovery and Bot reads', async () => {
  const remoteHost: BoardHost = {
    key: 'cndev',
    name: 'cndev',
    kind: 'remote',
    id: 'env-cndev',
    sshConnected: true
  }
  const sessionsRef: { list: LiveSession[] } = { list: [makeSession('local::l1')] }
  const localReads: ReadOptions[] = []
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    onLocalRead: (opts) => localReads.push(opts)
  })
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { includeRemoteHosts: false, includeBots: false } })
  })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(cli.discoveryCalls, 0)
  assert.equal(localReads[0].includeBots, false)
  assert.equal(snap.hosts.length, 1)
  assert.equal(snap.hosts[0].key, 'local')
  assert.equal(snap.settings.includeRemoteHosts, false)
  assert.equal(snap.settings.includeBots, false)
  await worker.deactivate()
})
