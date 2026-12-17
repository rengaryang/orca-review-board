import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BoardHost, BoardSnapshot, LiveSession } from './protocol'
import {
  LOCAL_HOST_INFO,
  type BotChatFocusResult,
  type FocusNativeChatOptions,
  type HostDiscovery,
  type HostRead,
  type OrcaCliAdapter,
  type ReadOptions
} from './orcaCli'
import { OsaCli, type OsaRunJson, type OsaRunText } from './osaCli'
import { BotNeedsYouClient, botItemCardId, type BotNeedsYouRunner } from './botNeedsYou'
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

/** A remote host that takes 30s to answer: tests must prove no panel request waits for it. */
function slowRemote(ms = 30_000): Promise<HostRead> {
  return new Promise<HostRead>((resolve) => {
    const timer = setTimeout(
      () => resolve({ host: LOCAL_HOST_INFO, ok: false, sessions: [], error: 'remote answered too late' }),
      ms
    ) as unknown as { unref?: () => void }
    timer.unref?.()
  })
}

async function waitForCondition(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(5)
  }
  throw new Error('timed out waiting for condition')
}

function latestPostedSnapshot(worker: { posts: readonly { event: string; payload?: unknown }[] }): BoardSnapshot | null {
  for (let i = worker.posts.length - 1; i >= 0; i -= 1) {
    const post = worker.posts[i]
    if (post.event === 'board.changed' && post.payload) return post.payload as BoardSnapshot
  }
  return null
}

function makeRemoteHost(key = 'cndev'): BoardHost {
  return {
    key,
    name: key,
    kind: 'remote',
    id: `env-${key}`,
    sshTarget: `${key}-ssh`,
    sshConnected: true
  }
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

function makeMockCli(
  sessionsRef: { list: LiveSession[] },
  options: {
    discovery?: HostDiscovery
    remote?: Record<string, (host: BoardHost, opts: ReadOptions) => HostRead | Promise<HostRead>>
    onLocalRead?: (opts: ReadOptions) => void
    onRemoteRead?: (host: BoardHost, opts: ReadOptions) => void
    botFocus?: (botName: string, sessionId: string, env?: string) => BotChatFocusResult | Promise<BotChatFocusResult>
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
      if (handler) return handler(host, readOptions)
      return { host, ok: true, sessions: [] }
    },
    async focusSession(session) {
      focused.push({ id: session.id, env: session.env })
      return { ok: true, message: `已打开 ${session.workspace}` }
    },
    async focusBotChat(botName, sessionId, env) {
      focusedBots.push({ botName, sessionId, env })
      if (options.botFocus) return options.botFocus(botName, sessionId, env)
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
  assert.equal(snap.counts.review, 1)
  const remoteCard = snap.cards.find((c) => c.id === 'cndev::r1')!
  assert.equal(remoteCard.env, 'cndev')
  assert.equal(remoteCard.hostName, 'cndev')
  assert.equal(remoteCard.isBotChat, true)
  assert.equal(remoteCard.bucket, 'done')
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

test('board.get(refresh=true) returns quickly from cache while a slow remote revalidates, keeping cache without warning', async () => {
  workerModule.__setRefreshTimingForTests({
    refreshBudgetMs: 250,
    boardGetWaitMs: 60,
    remoteHostTtlMs: 0,
    manualRemoteMinAgeMs: 0,
    remoteFailureBackoffMs: 0
  })
  const remoteHost = makeRemoteHost()
  const sessionsRef: { list: LiveSession[] } = {
    list: [makeSession('local::l1', { rawState: 'done', title: '本机待审', lastAssistantMessage: '本机回复' })]
  }
  let slow = false
  let remoteCalls = 0
  let slowOptions: ReadOptions | undefined
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    onRemoteRead: (_host, opts) => {
      if (slow) slowOptions = opts
    },
    remote: {
      cndev: (host) => {
        remoteCalls += 1
        if (slow) return slowRemote()
        return {
          host,
          ok: true,
          sessions: [
            makeSession('cndev::r1', {
              rawState: 'done',
              sessionId: 'r1',
              env: 'cndev',
              title: '远端待审',
              lastAssistantMessage: '远端回复',
              worktreeId: ''
            })
          ]
        }
      }
    }
  })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })

  const first = await worker.request('board.get', { refresh: true })
  assert.equal(first.counts.review, 2)
  assert.equal(remoteCalls, 1)

  const postsBeforeSlow = worker.posts.length
  slow = true
  const startedAt = Date.now()
  const cached = await worker.request('board.get', { refresh: true })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 1_000, `board.get must not wait for the 30s remote (took ${elapsed}ms)`)
  assert.ok(cached.cards.some((card) => card.id === 'local::l1'))
  assert.ok(cached.cards.some((card) => card.id === 'cndev::r1'))
  assert.equal(remoteCalls, 2)
  assert.ok(slowOptions?.deadlineAt && slowOptions.deadlineAt > startedAt)
  assert.ok(slowOptions?.deadlineAt && slowOptions.deadlineAt <= startedAt + 500)
  assert.ok(slowOptions?.signal instanceof AbortSignal)

  await waitForCondition(() => worker.posts.length >= postsBeforeSlow + 2)
  assert.equal(slowOptions?.signal?.aborted, true)
  const finalSnap = latestPostedSnapshot(worker)!
  assert.ok(finalSnap.cards.some((card) => card.id === 'local::l1'))
  assert.ok(finalSnap.cards.some((card) => card.id === 'cndev::r1'), 'stale remote sessions stay visible')
  assert.equal(finalSnap.hosts.find((host) => host.key === 'cndev')?.error, null)
  assert.equal(finalSnap.hosts.find((host) => host.key === 'cndev')?.stale, true)
  assert.equal(
    finalSnap.warnings.some((warning) => warning.includes('cndev') && warning.includes('同步失败')),
    false
  )
  assert.equal(remoteCalls, 2)
  await worker.deactivate()
})

test('a cached remote that fails its budget warns only once the cache becomes long stale', async () => {
  workerModule.__setRefreshTimingForTests({
    refreshBudgetMs: 180,
    boardGetWaitMs: 60,
    remoteHostTtlMs: 0,
    manualRemoteMinAgeMs: 0,
    remoteFailureBackoffMs: 0,
    remoteStaleWarnMs: 30
  })
  const remoteHost = makeRemoteHost()
  const sessionsRef: { list: LiveSession[] } = {
    list: [makeSession('local::l1', { rawState: 'done', title: '本机待审', lastAssistantMessage: '本机回复' })]
  }
  let slow = false
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    remote: {
      cndev: (host) => {
        if (slow) return slowRemote()
        return {
          host,
          ok: true,
          sessions: [
            makeSession('cndev::r1', {
              rawState: 'done',
              sessionId: 'r1',
              env: 'cndev',
              title: '远端待审',
              lastAssistantMessage: '远端回复',
              worktreeId: ''
            })
          ]
        }
      }
    }
  })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })

  const first = await worker.request('board.get', { refresh: true })
  assert.equal(first.counts.review, 2)
  await sleep(50)
  slow = true
  await worker.request('board.get', { refresh: true })
  await waitForCondition(() =>
    worker.posts.some(
      (post) =>
        post.event === 'board.changed' &&
        Boolean((post.payload as BoardSnapshot).hosts.find((host) => host.key === 'cndev')?.error)
    )
  )
  const finalSnap = latestPostedSnapshot(worker)!
  assert.ok(finalSnap.cards.some((card) => card.id === 'cndev::r1'), 'stale remote sessions stay visible')
  assert.ok(finalSnap.hosts.find((host) => host.key === 'cndev')?.error?.includes('超时'))
  assert.ok(finalSnap.warnings.some((warning) => warning.includes('cndev') && warning.includes('超时')))
  assert.ok(finalSnap.warnings.some((warning) => warning.includes('上次缓存')))
  await worker.deactivate()
})

test('card.complete/reopen/reply act immediately while a slow remote refresh is in flight', async () => {
  workerModule.__setRefreshTimingForTests({
    refreshBudgetMs: 900,
    boardGetWaitMs: 30,
    remoteHostTtlMs: 0,
    manualRemoteMinAgeMs: 0,
    remoteFailureBackoffMs: 0
  })
  const remoteHost = makeRemoteHost()
  const sessionsRef: { list: LiveSession[] } = {
    list: [makeSession('local::l1', { rawState: 'done', title: '本机待审', lastAssistantMessage: '本机回复' })]
  }
  let slow = false
  let remoteCalls = 0
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    remote: {
      cndev: (host) => {
        remoteCalls += 1
        if (slow) return slowRemote()
        return {
          host,
          ok: true,
          sessions: [
            makeSession('cndev::r1', {
              rawState: 'done',
              sessionId: 'r1',
              env: 'cndev',
              title: '远端待审',
              lastAssistantMessage: '远端回复',
              worktreeId: ''
            })
          ]
        }
      }
    }
  })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })

  const first = await worker.request('board.get', { refresh: true })
  assert.equal(first.counts.review, 2)

  slow = true
  const pendingRefresh = worker.request('board.get', { refresh: true })
  await waitForCondition(() => remoteCalls === 2)

  const completeStart = Date.now()
  const done = await worker.request('card.complete', { id: 'cndev::r1' })
  assert.ok(Date.now() - completeStart < 250, 'card.complete must not wait for remote refresh')
  assert.equal(done.ok, true)
  assert.equal(done.snapshot?.counts.done, 1)
  assert.equal(done.snapshot?.cards.find((card) => card.id === 'cndev::r1')?.bucket, 'done')
  assert.equal(latestPostedSnapshot(worker)?.counts.done, 1)

  const reopenStart = Date.now()
  const reopened = await worker.request('card.reopen', { id: 'cndev::r1' })
  assert.ok(Date.now() - reopenStart < 250, 'card.reopen must not wait for remote refresh')
  assert.equal(reopened.snapshot?.cards.find((card) => card.id === 'cndev::r1')?.bucket, 'review')

  const replyStart = Date.now()
  const replied = await worker.request('card.reply', { id: 'cndev::r1', text: '请继续处理' })
  assert.ok(Date.now() - replyStart < 250, 'card.reply must not wait for remote refresh')
  assert.equal(replied.snapshot?.cards.find((card) => card.id === 'cndev::r1')?.bucket, 'working')

  const afterWaitBudget = await pendingRefresh
  assert.equal(afterWaitBudget.cards.find((card) => card.id === 'cndev::r1')?.bucket, 'working')
  await worker.deactivate()
})

test('polling is single-flight and overlapping board.get(refresh=true) calls do not stack remote reads', async () => {
  workerModule.__setRefreshTimingForTests({
    refreshBudgetMs: 140,
    boardGetWaitMs: 15,
    remoteHostTtlMs: 0,
    manualRemoteMinAgeMs: 0,
    remoteFailureBackoffMs: 0,
    initialRefresh: true,
    pollIntervalMs: 20
  })
  const remoteHost = makeRemoteHost()
  const sessionsRef: { list: LiveSession[] } = { list: [makeSession('local::l1', { rawState: 'working' })] }
  let remoteCalls = 0
  let activeRemoteCalls = 0
  let maxActiveRemoteCalls = 0
  const slowUntilAbort = (opts: ReadOptions): Promise<HostRead> =>
    new Promise<HostRead>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve({ host: remoteHost, ok: false, sessions: [], error: 'remote cancelled' })
      }
      timer = setTimeout(finish, 30_000)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      opts.signal?.addEventListener('abort', finish, { once: true })
    })
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    remote: {
      cndev: async (host, opts) => {
        remoteCalls += 1
        activeRemoteCalls += 1
        maxActiveRemoteCalls = Math.max(maxActiveRemoteCalls, activeRemoteCalls)
        try {
          const result = await slowUntilAbort(opts)
          return { ...result, host }
        } finally {
          activeRemoteCalls -= 1
        }
      }
    }
  })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  await waitForCondition(() => remoteCalls === 1)
  await Promise.all([
    worker.request('board.get', { refresh: true }),
    worker.request('board.get', { refresh: true }),
    worker.request('board.get', { refresh: true }),
    worker.request('board.get', { refresh: true })
  ])
  assert.equal(remoteCalls, 1, 'overlapping panel requests reuse the in-flight refresh')

  await sleep(80)
  assert.equal(remoteCalls, 1, 'polls skip while the previous refresh is still running')
  assert.equal(maxActiveRemoteCalls, 1)

  await waitForCondition(() => remoteCalls >= 2)
  await sleep(30)
  assert.equal(maxActiveRemoteCalls, 1, 'a new poll starts only after the prior refresh settles')
  assert.ok(remoteCalls <= 3, `poll refreshes must not stack (saw ${remoteCalls})`)
  await worker.deactivate()
})

test('remote host reads honor their TTL so rapid refreshes do not re-read every host', async () => {
  workerModule.__setRefreshTimingForTests({
    refreshBudgetMs: 300,
    boardGetWaitMs: 30,
    remoteHostTtlMs: 120,
    manualRemoteMinAgeMs: 120,
    remoteFailureBackoffMs: 0
  })
  const remoteHost = makeRemoteHost()
  const sessionsRef: { list: LiveSession[] } = { list: [makeSession('local::l1', { rawState: 'working' })] }
  let remoteCalls = 0
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    remote: {
      cndev: (host) => {
        remoteCalls += 1
        return {
          host,
          ok: true,
          sessions: [
            makeSession('cndev::r1', {
              rawState: 'working',
              sessionId: 'r1',
              env: 'cndev',
              title: '远端对话',
              worktreeId: ''
            })
          ]
        }
      }
    }
  })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  await worker.request('board.get', { refresh: true })
  await worker.request('board.get', { refresh: true })
  assert.equal(remoteCalls, 1, 'second refresh inside the TTL reuses the cached host read')

  await sleep(140)
  await worker.request('board.get', { refresh: true })
  assert.equal(remoteCalls, 2, 'refresh after the TTL revalidates the remote host')
  await worker.deactivate()
})

test('event-triggered refreshes are debounced, throttled, and coalesced', async () => {
  workerModule.__setRefreshTimingForTests({
    refreshBudgetMs: 80,
    boardGetWaitMs: 20,
    remoteHostTtlMs: 0,
    manualRemoteMinAgeMs: 0,
    remoteFailureBackoffMs: 0,
    eventDebounceMs: 5,
    eventRefreshThrottleMs: 160
  })
  const remoteHost = makeRemoteHost()
  const sessionsRef: { list: LiveSession[] } = { list: [makeSession('local::l1', { rawState: 'working' })] }
  let remoteCalls = 0
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    remote: {
      cndev: (host) => {
        remoteCalls += 1
        return { host, ok: true, sessions: [] }
      }
    }
  })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const event = { workspaceId: null, paneKey: 'p-1', state: 'done' as const, receivedAt: Date.now() }
  await worker.emit('agent.status.changed', event)
  await waitForCondition(() => remoteCalls === 1)

  for (let i = 0; i < 5; i += 1) {
    await worker.emit('agent.status.changed', event)
  }
  await sleep(60)
  assert.equal(remoteCalls, 1, 'events inside the throttle window do not start another refresh')
  await waitForCondition(() => remoteCalls >= 2, 1_500)
  await sleep(200)
  assert.ok(remoteCalls <= 2, `burst events coalesce into one trailing refresh (saw ${remoteCalls})`)
  await worker.deactivate()
})

test('a slow remote on first load never delays local cards and times out with a warning within the budget', async () => {
  workerModule.__setRefreshTimingForTests({
    refreshBudgetMs: 220,
    boardGetWaitMs: 50,
    remoteHostTtlMs: 0,
    manualRemoteMinAgeMs: 0,
    remoteFailureBackoffMs: 0
  })
  const remoteHost = makeRemoteHost()
  const sessionsRef: { list: LiveSession[] } = {
    list: [makeSession('local::l1', { rawState: 'working', title: '本机工作' })]
  }
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, remoteHost], warnings: [] },
    remote: {
      cndev: () => slowRemote()
    }
  })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const startedAt = Date.now()
  const first = await worker.request('board.get', { refresh: true })
  assert.ok(Date.now() - startedAt < 1_000, 'first board.get must not wait for the 30s remote')
  assert.ok(first.cards.some((card) => card.id === 'local::l1'))
  assert.equal(first.error, null)

  await waitForCondition(() =>
    worker.posts.some(
      (post) =>
        post.event === 'board.changed' &&
        Boolean((post.payload as BoardSnapshot).hosts.find((host) => host.key === 'cndev')?.error)
    )
  )
  const finalSnap = latestPostedSnapshot(worker)!
  assert.ok(finalSnap.cards.some((card) => card.id === 'local::l1'))
  assert.ok(finalSnap.hosts.find((host) => host.key === 'cndev')?.error?.includes('超时'))
  assert.ok(finalSnap.warnings.some((warning) => warning.includes('cndev') && warning.includes('超时')))
  await worker.deactivate()
})

test('background refreshes rotate four remote hosts one at a time with a widened budget and no 5s timeout warnings', async () => {
  workerModule.__setRefreshTimingForTests({
    initialRefresh: false,
    refreshBudgetMs: 20_000,
    remoteHostsPerRefresh: 1,
    remoteHostTtlMs: 60_000,
    remoteFailureBackoffMs: 0,
    eventDebounceMs: 1,
    eventRefreshThrottleMs: 1
  })
  const remoteKeys = ['cndev', 'cndev-rengar', 'homelab', 'homelab-studio']
  const remotes = remoteKeys.map((key) => makeRemoteHost(key))
  const sessionsRef: { list: LiveSession[] } = { list: [makeSession('local::l1', { rawState: 'working' })] }
  const readOrder: string[] = []
  const deadlines: number[] = []
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, ...remotes], warnings: [] },
    remote: Object.fromEntries(
      remotes.map((host) => [
        host.key,
        async (remoteHost: BoardHost, opts: ReadOptions): Promise<HostRead> => {
          readOrder.push(remoteHost.key)
          deadlines.push(opts.deadlineAt ?? 0)
          return { host: remoteHost, ok: true, sessions: [] }
        }
      ])
    )
  })
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const event = { workspaceId: null, paneKey: 'p-1', state: 'done' as const, receivedAt: Date.now() }
  for (let index = 1; index <= 4; index += 1) {
    const startedAt = Date.now()
    await worker.emit('agent.status.changed', event)
    await waitForCondition(() => readOrder.length >= index)
    assert.equal(readOrder.length, index, 'one background refresh reads only one due remote host')
    assert.ok(
      deadlines[index - 1] - startedAt > 5_000,
      'remote reads should use the widened refresh budget, not the old 5s window'
    )
    await sleep(20)
  }
  assert.deepEqual([...new Set(readOrder)].sort(), [...remoteKeys].sort())

  // Within the 60s TTL another background refresh does not re-read any remote host.
  await worker.emit('agent.status.changed', event)
  await sleep(80)
  assert.equal(readOrder.length, 4)

  const finalSnap = latestPostedSnapshot(worker)!
  assert.ok(finalSnap.hosts.every((host) => host.error === null))
  assert.equal(
    finalSnap.warnings.some((warning) => warning.includes('同步失败') || warning.includes('5 秒')),
    false
  )
  await worker.deactivate()
})

function botNeedsYouItemFixture(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `待确认 ${number}`,
    description: `这是第 ${number} 项待确认事项的说明。`,
    status: 'needs_you',
    chat: { id: '7b0176d7-0ef0-4e88-b845-e5cce51657e0', kind: 'home', title: 'Home' },
    question: {
      eventId: `e${number}`,
      text: `是否处理第 ${number} 项？`,
      gist: `处理 ${number}？`,
      decisions: [{ question: `是否处理第 ${number} 项？`, replies: [{ label: '处理', recommended: true }] }]
    },
    owner: { name: 'mac-work' },
    assignee: { name: 'mac-work' },
    lastActivityAt: 1797000000000 + number,
    updatedAt: 1797000000000 + number,
    createdAt: 1797000000000,
    ...overrides
  }
}

test('Bot Needs you card.open reports opened/located states, remote headless and missing-item errors', async () => {
  const homeId = '7b0176d7-0ef0-4e88-b845-e5cce51657e0'
  const homeSession = makeSession(`local::${homeId}`, {
    sessionId: homeId,
    env: 'local',
    workspace: 'mac-work',
    repo: 'Bots',
    botName: 'mac-work',
    isBotChat: true,
    rawState: 'done',
    lastAssistantMessage: '已完成本轮处理。',
    updatedAt: 2_000
  })
  const sessionsRef: { list: LiveSession[] } = { list: [homeSession] }
  let localFocus: BotChatFocusResult = { ok: true, focused: true, title: 'Home' }
  const cli = makeMockCli(sessionsRef, {
    discovery: { hosts: [LOCAL_HOST_INFO, makeRemoteHost('cndev')], warnings: [] },
    remote: {
      cndev: (host) => ({
        host,
        ok: true,
        sessions: [
          makeSession('cndev::remote-bot', {
            env: 'cndev',
            sessionId: 'remote-bot',
            workspace: 'cndev-work',
            repo: 'Bots',
            botName: 'cndev-work',
            isBotChat: true,
            rawState: 'done',
            updatedAt: 2_100
          })
        ]
      })
    },
    botFocus: (_botName, _sessionId, env) =>
      env === 'cndev'
        ? { ok: false, focused: false, headless: true, title: '远端构建对话', error: '远端环境无本机窗口（headless）' }
        : localFocus
  })
  workerModule.__setCliAdapterForTests(cli)

  const macItems: Record<string, unknown>[] = [
    botNeedsYouItemFixture(60),
    botNeedsYouItemFixture(62, { chat: {} })
  ]
  const cndevItems: Record<string, unknown>[] = [
    botNeedsYouItemFixture(61, {
      chat: { id: 'chat-remote-61', kind: 'task', title: '远端构建对话' },
      owner: { name: 'cndev-work' }
    })
  ]
  const runner: BotNeedsYouRunner = async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        ok: true,
        result: {
          bots: [
            { name: 'mac-work', agent: 'codex' },
            { name: 'cndev-work', agent: 'omp', server: { on: 'cndev' } }
          ]
        }
      }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      const botIndex = args.indexOf('--bot')
      const bot = botIndex >= 0 ? args[botIndex + 1] : ''
      return { ok: true, result: { items: bot === 'mac-work' ? macItems : cndevItems } }
    }
    return { ok: false, error: `unexpected ${args.join(' ')}` }
  }
  workerModule.__setBotNeedsYouClientForTests(new BotNeedsYouClient({ run: runner, cacheTtlMs: 0 }))

  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })
  await worker.request('board.get', { refresh: true })

  const localId = botItemCardId({ host: 'local', botName: 'mac-work', number: 60 })
  const remoteId = botItemCardId({ host: 'cndev', botName: 'cndev-work', number: 61 })
  const noChatId = botItemCardId({ host: 'local', botName: 'mac-work', number: 62 })

  const opened = await worker.request('card.open', { id: localId })
  assert.equal(opened.ok, true)
  assert.equal(opened.message, '已打开 mac-work 的对话「Home」；请在对话中回复确认')

  // Explicit alreadyActive from the CLI response.
  localFocus = { ok: true, focused: true, title: 'Home', alreadyActive: true }
  const located = await worker.request('card.open', { id: localId })
  assert.equal(located.ok, true)
  assert.equal(located.message, '已定位到 mac-work 的对话「Home」；请在对话中回复确认')

  // The chat's workspace is active in Orca → the Bot card reports it as located, not newly opened.
  localFocus = { ok: true, focused: true, title: 'Home' }
  sessionsRef.list = [{ ...homeSession, workspaceActive: true }]
  await worker.request('board.get', { refresh: true })
  const locatedByWorkspace = await worker.request('card.open', { id: localId })
  assert.equal(locatedByWorkspace.ok, true)
  assert.equal(locatedByWorkspace.message, '已定位到 mac-work 的对话「Home」；请在对话中回复确认')

  // Remote headless paired environments must not pretend the chat opened on this machine.
  const remote = await worker.request('card.open', { id: remoteId })
  assert.equal(remote.ok, false)
  assert.match(remote.message || '', /headless/)
  assert.match(remote.message || '', /无法在本机打开该对话/)
  assert.equal(/已打开/.test(remote.message || ''), false)

  // Local focus failure carries the specific reason.
  localFocus = { ok: false, focused: false, title: 'Home', error: 'bot 对话已打开但未获得焦点' }
  const focusFailed = await worker.request('card.open', { id: localId })
  assert.equal(focusFailed.ok, false)
  assert.match(focusFailed.message || '', /未能自动打开 Bot「mac-work」的对话「Home」/)
  assert.match(focusFailed.message || '', /未获得焦点/)

  // Missing chatId and already-handled items return inline-friendly errors.
  const missingChat = await worker.request('card.open', { id: noChatId })
  assert.equal(missingChat.ok, false)
  assert.match(missingChat.message || '', /未找到 Bot「mac-work」的对话编号/)
  const gone = await worker.request('card.open', { id: 'botitem::local::mac-work::999' })
  assert.equal(gone.ok, false)
  assert.match(gone.message || '', /已处理或不存在/)
  assert.deepEqual(cli.focusedBots.map((call) => call.botName), ['mac-work', 'mac-work', 'mac-work', 'cndev-work', 'mac-work'])

  await worker.deactivate()
})

test('worker snapshots auto-done completed Bot chats while blocked Bot and plain chats remain in review', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      makeSession('local::bot-done', {
        workspace: 'mac-work',
        repo: 'Bots',
        botName: 'mac-work',
        isBotChat: true,
        rawState: 'done',
        lastAssistantMessage: 'Bot 已完成本轮工作。',
        updatedAt: 2_000
      }),
      makeSession('local::bot-blocked', {
        workspace: 'mac-work',
        repo: 'Bots',
        botName: 'mac-work',
        isBotChat: true,
        rawState: 'blocked',
        lastAssistantMessage: '需要你确认是否继续。',
        updatedAt: 2_100
      }),
      makeSession('local::plain-done', {
        workspace: '前端改版',
        repo: 'web-client',
        rawState: 'done',
        lastAssistantMessage: '普通对话已完成，等待审查。',
        updatedAt: 2_200
      })
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, {
    host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.find((card) => card.id === 'local::bot-done')?.bucket, 'done')
  assert.equal(snap.cards.find((card) => card.id === 'local::bot-blocked')?.bucket, 'review')
  assert.equal(snap.cards.find((card) => card.id === 'local::plain-done')?.bucket, 'review')
  assert.equal(snap.counts.review, 2)
  assert.equal(snap.counts.done, 1)
  await worker.deactivate()
})
