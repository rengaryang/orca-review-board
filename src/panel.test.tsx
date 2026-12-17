import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { BoardSnapshot } from './protocol'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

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
      hiddenWorkspaces: []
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
