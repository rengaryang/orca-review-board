// Background worker for local.review-board:
// - Persists review states in orca.storage (`storage:own`)
// - Reconciles live Orca sessions on agent/workspace events and light background polling
// - Updates the Orca status bar badge and optionally sends desktop notifications
// - Answers panel RPC requests for complete, reopen, open workspace, reply detail, and quick reply
import type { OrcaWorkerApi } from 'orca/worker'
import {
  LOCAL_HOST,
  hostLabel,
  sessionHost,
  sessionRefId,
  type ActionResult,
  type BoardHost,
  type BoardSettingsView,
  type BoardSnapshot,
  type HostOption,
  type LiveSession,
  type WorkspaceScopeSetting
} from './protocol'
import {
  createOrcaCliAdapter,
  LOCAL_HOST_INFO,
  type HostDiscovery,
  type OrcaCliAdapter,
  type ReadOptions
} from './orcaCli'
import {
  buildCards,
  isWorkspaceHidden,
  markCardDone,
  markCardWorking,
  normalizeStore,
  parseHiddenWorkspaces,
  reconcileSessions,
  reopenCardToReview,
  type PersistedReviewStore
} from './state'

const STORE_KEY = 'review-store-v1'
const POLL_INTERVAL_MS = 15_000
const DEBOUNCE_MS = 400
// One refresh has a hard budget shared by every host; slow hosts time out independently.
const REFRESH_BUDGET_MS = 5_000
// board.get never waits longer than this for a refresh (stale-while-revalidate).
const BOARD_GET_WAIT_MS = 1_000
// Remote snapshots are reused for longer; stale data stays visible while a slow host revalidates.
const REMOTE_HOST_TTL_MS = 30_000
// An explicit refresh still avoids re-reading a remote host that was just read.
const MANUAL_REMOTE_MIN_AGE_MS = 5_000
const REMOTE_FAILURE_BACKOFF_MS = 10_000
const EVENT_REFRESH_THROTTLE_MS = 2_000

export interface RefreshTimingConfig {
  refreshBudgetMs: number
  boardGetWaitMs: number
  remoteHostTtlMs: number
  manualRemoteMinAgeMs: number
  remoteFailureBackoffMs: number
  eventRefreshThrottleMs: number
  eventDebounceMs: number
  pollIntervalMs: number
  initialRefresh: boolean
}

const DEFAULT_REFRESH_TIMING: RefreshTimingConfig = {
  refreshBudgetMs: REFRESH_BUDGET_MS,
  boardGetWaitMs: BOARD_GET_WAIT_MS,
  remoteHostTtlMs: REMOTE_HOST_TTL_MS,
  manualRemoteMinAgeMs: MANUAL_REMOTE_MIN_AGE_MS,
  remoteFailureBackoffMs: REMOTE_FAILURE_BACKOFF_MS,
  eventRefreshThrottleMs: EVENT_REFRESH_THROTTLE_MS,
  eventDebounceMs: DEBOUNCE_MS,
  pollIntervalMs: POLL_INTERVAL_MS,
  initialRefresh: true
}

let injectedAdapter: OrcaCliAdapter | null = null
let timingForTests: Partial<RefreshTimingConfig> | null = null
let activeStop: (() => void) | null = null

interface FullSettings extends BoardSettingsView {
  seedExistingDoneOnFirstRun: boolean
}

interface HostReadState {
  sessions: LiveSession[]
  ok: boolean
  error: string | null
  fetchedAt: number
  attemptedAt: number
}

interface HostReadOutcome {
  host: BoardHost
  ok: boolean
  sessions: LiveSession[]
  error?: string
}

function budgetTimeoutMessage(budgetMs: number): string {
  const label =
    budgetMs >= 1000 ? `${Math.max(1, Math.round(budgetMs / 1000))} 秒` : `${Math.max(1, Math.round(budgetMs))}ms`
  return `读取超时（超过刷新预算 ${label}）`
}

function raceDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number,
  onTimeout: () => T,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    void promise.catch(() => undefined)
    return Promise.resolve(onTimeout())
  }
  const remaining = Math.max(0, deadlineAt - Date.now())
  let timer: ReturnType<typeof setTimeout> | null = null
  let onAbort: (() => void) | null = null
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), remaining)
    if (signal) {
      onAbort = () => resolve(onTimeout())
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  })
}

function hostListSignature(hosts: BoardHost[]): string {
  return hosts
    .map((host) =>
      [
        host.key,
        host.kind,
        host.name,
        host.id,
        host.sshTarget ?? '',
        host.sshConnected === null ? 'null' : String(host.sshConnected),
        host.machineName ?? '',
        host.platform ?? ''
      ].join('|')
    )
    .join('\n')
}

function errorMessage(err: unknown, fallback: string): string {
  const message = err instanceof Error && err.message ? err.message : String(err || '').trim()
  return message || fallback
}

function toHostOption(host: BoardHost, error: string | null): HostOption {
  return {
    key: host.key,
    name: host.name,
    kind: host.kind,
    ...(host.sshTarget ? { sshTarget: host.sshTarget } : {}),
    reviewCount: 0,
    workingCount: 0,
    error
  }
}

function hostPrefix(session: LiveSession): string {
  const host = sessionHost(session)
  return host === LOCAL_HOST ? '' : `[${hostLabel(host)}] `
}

/** Test/check hook: inject a mock Orca CLI adapter so tests and `plugin check` never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

/** Test hook: shorten refresh budgets/TTLs so stale-while-revalidate and timeout regressions stay fast. */
export function __setRefreshTimingForTests(overrides: Partial<RefreshTimingConfig> | null): void {
  timingForTests = overrides
}

export default function activate(orca: OrcaWorkerApi): void {
  // Defensive cleanup in case Orca re-activates without calling deactivate().
  activeStop?.()
  activeStop = null

  const cli = injectedAdapter ?? createOrcaCliAdapter()
  const isTestAdapter = injectedAdapter !== null
  const timing: RefreshTimingConfig = {
    ...DEFAULT_REFRESH_TIMING,
    ...(isTestAdapter ? { initialRefresh: false } : {}),
    ...(timingForTests ?? {})
  }

  let liveSessions: LiveSession[] = []
  let hostOptions: HostOption[] = [toHostOption(LOCAL_HOST_INFO, null)]
  let syncWarnings: string[] = []
  let focusedWorkspace: string | null = null
  let lastError: string | null = null
  let refreshedAt = 0
  let discoveredHosts: BoardHost[] = [LOCAL_HOST_INFO]
  let discoveryWarnings: string[] = []
  const hostCache = new Map<string, HostReadState>()
  const hostRevisions = new Map<string, number>()
  let lastCommittedHostsSignature = hostListSignature([LOCAL_HOST_INFO])
  let lastCommittedDiscoveryWarnings: string[] = []

  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let trailingRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let refreshInFlight: Promise<BoardSnapshot | null> | null = null
  let refreshPending = false
  let lastRefreshStartedAt = 0
  let activeRefreshAbort: AbortController | null = null
  let disposed = false

  // Only storage read-modify-write (and the in-memory state derived with it) is serialized; CLI reads and remote
  // refreshes must never sit in this queue.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  let publishQueue: Promise<void> = Promise.resolve()

  async function readSettings(): Promise<FullSettings> {
    try {
      const all = await orca.settings.get()
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      return {
        workspaceScope: scope,
        showCompleted: all.showCompleted === true,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
        includeRemoteHosts: all.includeRemoteHosts !== false,
        includeBots: all.includeBots !== false,
        hiddenWorkspaces: parseHiddenWorkspaces(all.hiddenWorkspaces)
      }
    } catch {
      return {
        workspaceScope: 'all',
        showCompleted: false,
        showLastReply: true,
        notifyOnReviewReady: false,
        seedExistingDoneOnFirstRun: true,
        includeRemoteHosts: true,
        includeBots: true,
        hiddenWorkspaces: []
      }
    }
  }

  async function loadStore(): Promise<PersistedReviewStore> {
    return normalizeStore(await orca.storage.get(STORE_KEY))
  }

  async function readFocusedWorkspace(): Promise<string | null> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      return ctx?.displayName || null
    } catch {
      return null
    }
  }

  async function updateStatusBar(counts: { review: number; working: number }): Promise<void> {
    try {
      if (counts.review > 0) {
        const suffix = counts.working > 0 ? ` / 进行中 ${counts.working}` : ''
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: `待审查 ${counts.review}${suffix}`,
          icon: 'bell',
          tone: 'warning',
          tooltip: `有 ${counts.review} 条对话等待你审查，点击打开审查看板`,
          visible: true
        })
      } else if (counts.working > 0) {
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: `进行中 ${counts.working}`,
          icon: 'activity',
          tone: 'accent',
          tooltip: `有 ${counts.working} 条对话正在运行，点击打开审查看板`,
          visible: true
        })
      } else {
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: '审查看板',
          icon: 'check',
          tone: 'success',
          tooltip: '当前没有待审查对话，点击打开审查看板',
          visible: true
        })
      }
    } catch {
      // Ignore status bar update errors in headless or test environments.
    }
  }

  async function buildSnapshot(store: PersistedReviewStore, preloadedSettings?: FullSettings): Promise<BoardSnapshot> {
    const fullSettings = preloadedSettings ?? (await readSettings())
    const { cards, workspaces, counts } = buildCards(store, liveSessions, fullSettings.hiddenWorkspaces)
    const countsByHost = new Map<string, { review: number; working: number }>()
    for (const card of cards) {
      const hostCounts = countsByHost.get(card.env) ?? { review: 0, working: 0 }
      if (card.bucket === 'review') hostCounts.review += 1
      if (card.bucket === 'working') hostCounts.working += 1
      countsByHost.set(card.env, hostCounts)
    }
    const hosts = hostOptions.map((host) => {
      const hostCounts = countsByHost.get(host.key)
      return {
        ...host,
        reviewCount: hostCounts?.review ?? 0,
        workingCount: hostCounts?.working ?? 0
      }
    })
    return {
      cards,
      workspaces,
      hosts,
      warnings: syncWarnings,
      focusedWorkspace,
      settings: {
        workspaceScope: fullSettings.workspaceScope,
        showCompleted: fullSettings.showCompleted,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        includeRemoteHosts: fullSettings.includeRemoteHosts,
        includeBots: fullSettings.includeBots,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces
      },
      counts,
      refreshedAt,
      error: lastError
    }
  }

  /** Order out-of-band status-bar / panel pushes the same way the storage commits were ordered. */
  function emitSnapshot(snapshot: BoardSnapshot, push = true): Promise<BoardSnapshot> {
    const run = publishQueue.then(async () => {
      await updateStatusBar(snapshot.counts)
      if (push && !disposed) orca.panels.post('board.changed', snapshot)
    })
    publishQueue = run.catch(() => undefined)
    return run.then(() => snapshot)
  }

  function selectHosts(hosts: BoardHost[], includeRemoteHosts: boolean): BoardHost[] {
    return includeRemoteHosts ? hosts : hosts.filter((host) => host.kind === 'local')
  }

  function warningsForHosts(selectedHosts: BoardHost[], notes: string[]): string[] {
    const warnings = [...notes]
    for (const host of selectedHosts) {
      if (host.kind !== 'remote') continue
      const entry = hostCache.get(host.key)
      if (!entry || entry.ok) continue
      const staleNote = entry.sessions.length > 0 ? '（展示上次缓存）' : ''
      warnings.push(`远端主机「${host.name}」同步失败：${entry.error || '未知错误'}${staleNote}`)
    }
    return warnings
  }

  function hostOptionsFor(selectedHosts: BoardHost[]): HostOption[] {
    return selectedHosts.map((host) => {
      const entry = hostCache.get(host.key)
      return toHostOption(host, entry ? entry.error : null)
    })
  }

  /**
   * Applies one consistent host-state update: derive live sessions, reconcile the store, and build the snapshot.
   * Only this short storage/critical section runs through `serial()`.
   */
  async function commitState(opts: {
    push: boolean
    localFailed?: boolean
    selectedHosts: BoardHost[]
    discoveryNotes: string[]
  }): Promise<BoardSnapshot> {
    const snapshot = await serial(async () => {
      const fullSettings = await readSettings()
      if (!opts.localFailed) {
        liveSessions = opts.selectedHosts.flatMap((host) => hostCache.get(host.key)?.sessions ?? [])
        hostOptions = hostOptionsFor(opts.selectedHosts)
        syncWarnings = warningsForHosts(opts.selectedHosts, opts.discoveryNotes)
        lastCommittedHostsSignature = hostListSignature(opts.selectedHosts)
        lastCommittedDiscoveryWarnings = [...opts.discoveryNotes]
      }
      const prevStore = await loadStore()
      if (opts.localFailed) {
        // Do not reconcile, mutate storage, or bump refreshedAt when the local CLI listing fails.
        return buildSnapshot(prevStore, fullSettings)
      }
      const now = Date.now()
      const { store: nextStore, newlyInReview } = reconcileSessions(prevStore, liveSessions, {
        now,
        seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun
      })
      refreshedAt = now
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      if (!disposed) void notifyNewlyInReview(fullSettings, newlyInReview)
      return buildSnapshot(nextStore, fullSettings)
    })
    return emitSnapshot(snapshot, opts.push)
  }

  function notifyNewlyInReview(fullSettings: FullSettings, newlyInReview: LiveSession[]): void {
    if (!fullSettings.notifyOnReviewReady || newlyInReview.length === 0) return
    const visibleNew = newlyInReview.filter((s) => !isWorkspaceHidden(s.workspace, fullSettings.hiddenWorkspaces))
    if (visibleNew.length === 1) {
      const one = visibleNew[0]
      void orca.host
        .call('notifications.show', {
          title: `待你审查：${hostPrefix(one)}${one.title}`,
          body: `工作区「${one.workspace}」已回复，等待你确认。`
        })
        .catch(() => undefined)
    } else if (visibleNew.length > 1) {
      void orca.host
        .call('notifications.show', {
          title: `有 ${visibleNew.length} 条新回复待你审查`,
          body: visibleNew
            .slice(0, 3)
            .map((s) => `${hostPrefix(s)}${s.title}`)
            .join('、')
        })
        .catch(() => undefined)
    }
  }

  async function runRefresh(opts: { forceRemote?: boolean } = {}): Promise<BoardSnapshot | null> {
    const startedAt = Date.now()
    const deadlineAt = startedAt + timing.refreshBudgetMs
    const abort = new AbortController()
    activeRefreshAbort = abort
    const deadlineTimer = setTimeout(() => abort.abort(), timing.refreshBudgetMs)
    const timeoutError = budgetTimeoutMessage(timing.refreshBudgetMs)

    try {
      const fullSettings = await readSettings()
      focusedWorkspace = await readFocusedWorkspace()
      if (disposed) return null
      const readOptions: ReadOptions = {
        includeBots: fullSettings.includeBots,
        deadlineAt,
        signal: abort.signal
      }

      const discoveryPromise = (async (): Promise<HostDiscovery> => {
        if (!fullSettings.includeRemoteHosts) return { hosts: [LOCAL_HOST_INFO], warnings: [] }
        try {
          return await cli.discoverHosts({ deadlineAt, signal: abort.signal })
        } catch (err) {
          return {
            hosts: [LOCAL_HOST_INFO],
            warnings: [`发现远端主机失败：${errorMessage(err, '未知错误')}，仅展示本机`]
          }
        }
      })()

      const localPromise = cli.listLocalSessions(readOptions).then(
        (sessions) => ({ ok: true as const, sessions }),
        (err: unknown) => ({ ok: false as const, error: errorMessage(err, '读取 Orca 会话列表失败') })
      )
      const localOutcome = await raceDeadline(
        localPromise,
        deadlineAt,
        () => ({ ok: false as const, error: timeoutError }),
        abort.signal
      )
      if (disposed) return null

      if (!localOutcome.ok) {
        lastError = localOutcome.error || '读取 Orca 会话列表失败'
        orca.log(`listLocalSessions failed: ${lastError}`)
        abort.abort()
        return commitState({
          push: true,
          localFailed: true,
          selectedHosts: selectHosts(discoveredHosts, fullSettings.includeRemoteHosts),
          discoveryNotes: discoveryWarnings
        })
      }

      lastError = null
      const localReadAt = Date.now()
      hostCache.set(LOCAL_HOST, {
        sessions: localOutcome.sessions,
        ok: true,
        error: null,
        fetchedAt: localReadAt,
        attemptedAt: localReadAt
      })

      // Publish local data immediately; never wait for slow remotes to show this machine.
      let selectedHosts = selectHosts(discoveredHosts, fullSettings.includeRemoteHosts)
      let snapshot = await commitState({
        push: true,
        selectedHosts,
        discoveryNotes: discoveryWarnings
      })
      if (disposed) return snapshot

      const discovery = await raceDeadline(
        discoveryPromise,
        deadlineAt,
        () => ({ hosts: discoveredHosts, warnings: [...discoveryWarnings, `发现远端主机超时：${timeoutError}`] }),
        abort.signal
      )
      if (disposed) return snapshot

      discoveredHosts = discovery.hosts.some((host) => host.kind === 'local')
        ? discovery.hosts
        : [LOCAL_HOST_INFO, ...discovery.hosts]
      discoveryWarnings = discovery.warnings
      selectedHosts = selectHosts(discoveredHosts, fullSettings.includeRemoteHosts)
      const hostListChanged =
        hostListSignature(selectedHosts) !== lastCommittedHostsSignature ||
        discoveryWarnings.join('\n') !== lastCommittedDiscoveryWarnings.join('\n')
      if (hostListChanged) {
        snapshot = await commitState({
          push: true,
          selectedHosts,
          discoveryNotes: discoveryWarnings
        })
        if (disposed) return snapshot
      }

      const remoteRequestStartedAt = Date.now()
      const remoteReads: Promise<void>[] = []
      for (const host of selectedHosts) {
        if (host.kind !== 'remote') continue
        const cached = hostCache.get(host.key)
        const ttl = opts.forceRemote ? timing.manualRemoteMinAgeMs : timing.remoteHostTtlMs
        const cachedFresh = Boolean(cached?.ok) && remoteRequestStartedAt - (cached?.fetchedAt ?? 0) < ttl
        const backingOff =
          Boolean(cached) &&
          !cached?.ok &&
          !opts.forceRemote &&
          remoteRequestStartedAt - (cached?.attemptedAt ?? 0) < timing.remoteFailureBackoffMs
        if (cachedFresh || backingOff) continue

        const readRevision = hostRevisions.get(host.key) ?? 0
        remoteReads.push(
          (async () => {
            let outcome: HostReadOutcome
            if (Date.now() >= deadlineAt) {
              outcome = { host, ok: false, sessions: [], error: timeoutError }
            } else {
              const rawPromise = cli
                .listRemoteSessions(host, {
                  includeBots: fullSettings.includeBots,
                  deadlineAt,
                  signal: abort.signal
                })
                .then(
                  (res): HostReadOutcome => res,
                  (err: unknown): HostReadOutcome => ({
                    host,
                    ok: false,
                    sessions: [],
                    error: errorMessage(err, '读取远端会话失败')
                  })
                )
              outcome = await raceDeadline(
                rawPromise,
                deadlineAt,
                () => ({ host, ok: false, sessions: [], error: timeoutError }),
                abort.signal
              )
            }
            if (disposed) return
            // A local action (e.g. quick reply) landed after this host read began; keep the optimistic state.
            if ((hostRevisions.get(host.key) ?? 0) !== readRevision) return
            const finishedAt = Date.now()
            const prev = hostCache.get(host.key)
            if (outcome.ok) {
              hostCache.set(host.key, {
                sessions: outcome.sessions,
                ok: true,
                error: null,
                fetchedAt: finishedAt,
                attemptedAt: finishedAt
              })
            } else {
              hostCache.set(host.key, {
                sessions: prev?.sessions ?? [],
                ok: false,
                error: outcome.error || '读取远端会话失败',
                fetchedAt: prev?.fetchedAt ?? 0,
                attemptedAt: finishedAt
              })
            }
            snapshot = await commitState({
              push: true,
              selectedHosts,
              discoveryNotes: discoveryWarnings
            })
          })()
        )
      }
      await Promise.all(remoteReads)
      return snapshot
    } finally {
      clearTimeout(deadlineTimer)
      abort.abort()
      if (activeRefreshAbort === abort) activeRefreshAbort = null
    }
  }

  async function waitForRefresh(promise: Promise<BoardSnapshot | null>, budgetMs: number): Promise<BoardSnapshot | null> {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        promise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), Math.max(0, budgetMs))
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function scheduleTrailingEventRefresh(): void {
    if (disposed || trailingRefreshTimer) return
    const wait = Math.max(0, lastRefreshStartedAt + timing.eventRefreshThrottleMs - Date.now())
    trailingRefreshTimer = setTimeout(() => {
      trailingRefreshTimer = null
      eventRefreshTick()
    }, wait)
  }

  function eventRefreshTick(): void {
    if (disposed) return
    if (refreshInFlight) {
      refreshPending = true
      return
    }
    if (lastRefreshStartedAt + timing.eventRefreshThrottleMs > Date.now()) {
      scheduleTrailingEventRefresh()
      return
    }
    startRefresh({})
  }

  function startRefresh(opts: { forceRemote?: boolean } = {}): Promise<BoardSnapshot | null> {
    if (disposed) return Promise.resolve(null)
    if (refreshInFlight) return refreshInFlight
    lastRefreshStartedAt = Date.now()
    let run: Promise<BoardSnapshot | null>
    run = runRefresh(opts)
      .catch((err: unknown) => {
        orca.log(`refresh failed: ${errorMessage(err, '未知错误')}`)
        return null
      })
      .finally(() => {
        if (refreshInFlight === run) refreshInFlight = null
        if (refreshPending && !disposed) {
          refreshPending = false
          if (trailingRefreshTimer) {
            clearTimeout(trailingRefreshTimer)
            trailingRefreshTimer = null
          }
          scheduleTrailingEventRefresh()
        }
      })
    refreshInFlight = run
    return run
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      eventRefreshTick()
    }, timing.eventDebounceMs)
  }

  orca.panels.handle('board.get', async (input) => {
    if (input?.refresh || refreshedAt === 0) {
      // Stale-while-revalidate: trigger a single-flight background refresh and wait at most a tiny budget.
      const refreshed = await waitForRefresh(
        startRefresh({ forceRemote: Boolean(input?.refresh) }),
        timing.boardGetWaitMs
      )
      if (refreshed) return refreshed
    }
    focusedWorkspace = await readFocusedWorkspace()
    const snapshot = await serial(async () => buildSnapshot(await loadStore()))
    await updateStatusBar(snapshot.counts)
    return snapshot
  })

  orca.panels.handle('card.complete', async ({ id }): Promise<ActionResult> => {
    const outcome = await serial(async () => {
      const session = liveSessions.find((s) => s.id === id)
      if (!session) return { ok: false as const, message: '该对话已关闭或不存在' }
      if (session.rawState === 'blocked' || session.rawState === 'waiting') {
        return { ok: false as const, message: '该对话正在等你拍板处理，请先点「去查看」回复或放行' }
      }
      const nextStore = markCardDone(await loadStore(), session, Date.now())
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const fullSettings = await readSettings()
      const snapshot = await buildSnapshot(nextStore, fullSettings)
      return { ok: true as const, message: '已确认完成', snapshot }
    })
    if (!outcome.ok) return outcome
    await emitSnapshot(outcome.snapshot)
    return outcome
  })

  orca.panels.handle('card.reopen', async ({ id }): Promise<ActionResult> => {
    const outcome = await serial(async () => {
      const session = liveSessions.find((s) => s.id === id)
      if (!session) return { ok: false as const, message: '该对话已关闭或不存在' }
      const nextStore = reopenCardToReview(await loadStore(), session, Date.now())
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const fullSettings = await readSettings()
      const snapshot = await buildSnapshot(nextStore, fullSettings)
      return { ok: true as const, message: '已移回待我审查', snapshot }
    })
    if (!outcome.ok) return outcome
    await emitSnapshot(outcome.snapshot)
    return outcome
  })

  // Keep `card.open` outside `serial()` so slow UI tab focus never blocks complete/reply/refresh actions.
  orca.panels.handle('card.open', async ({ id }): Promise<ActionResult> => {
    if (refreshedAt === 0) await waitForRefresh(startRefresh({}), timing.boardGetWaitMs)
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    // Never auto-complete on open: card stays in Review until user replies or confirms done.
    if (sessionHost(session) !== LOCAL_HOST) {
      // Paired servers are opened through their own `--environment` CLI; the local Orca window cannot click their tabs.
      return cli.focusSession(session)
    }
    if (session.botName) {
      const botFocused = await cli.focusBotChat(session.botName, sessionRefId(session), LOCAL_HOST)
      if (botFocused.ok) {
        return { ok: true }
      }
      orca.log(`focusBotChat fallback (${session.botName}/${sessionRefId(session)}): ${botFocused.error || 'failed'}`)
    }
    if (session.kind === 'terminal') {
      const focused = await cli.focusSession(session)
      if (focused.ok) return focused
    }
    let openedWorkspace = false
    try {
      const listed = await orca.host.call('workspace.list')
      const target =
        listed.workspaces.find((w) => w.id === session.worktreeId || w.id === `folder:${session.worktreeId}`) ??
        listed.workspaces.find(
          (w) => w.name === session.workspace && Boolean(session.repo) && w.project === session.repo
        ) ??
        listed.workspaces.find((w) => w.name === session.workspace)
      if (target) {
        await orca.host.call('workspace.open', { workspaceId: target.id })
        openedWorkspace = true
      }
    } catch (err) {
      orca.log(`workspace.open failed: ${(err as Error).message}`)
    }

    if (session.kind === 'chat') {
      const candidateTitles = [session.title, session.activityTitle].filter(
        (t, i, arr): t is string => Boolean(t && t.trim()) && arr.indexOf(t) === i
      )
      for (let i = 0; i < candidateTitles.length; i += 1) {
        const candidate = candidateTitles[i]
        // Give Orca's renderer a brief settle delay after switching workspaces so the new tab bar mounts before snapshot.
        const tabFocus = await cli.focusNativeChatTab(
          candidate,
          openedWorkspace && i === 0 ? { initialDelayMs: 180 } : undefined
        )
        if (tabFocus.ok) {
          return { ok: true }
        }
        orca.log(`focusNativeChatTab fallback (${candidate}): ${tabFocus.error || 'not found'}`)
      }
    }

    if (openedWorkspace) {
      return {
        ok: true,
        message: `已切到工作区「${session.workspace}」，点击「${session.title}」即可继续`
      }
    }
    return cli.focusSession(session)
  })

  orca.panels.handle('card.reply', async ({ id, text }): Promise<ActionResult> => {
    const original = liveSessions.find((s) => s.id === id)
    if (!original) return { ok: false, message: '该对话已关闭或不存在' }
    // The CLI send can be slow on a remote host; never hold the storage queue while it runs.
    const sent = await cli.sendReply(original, text)
    if (!sent.ok) return sent
    const outcome = await serial(async () => {
      const now = Date.now()
      const current = liveSessions.find((s) => s.id === id) ?? original
      const hostKey = sessionHost(current)
      // Invalidate any host read started before this optimistic update.
      hostRevisions.set(hostKey, (hostRevisions.get(hostKey) ?? 0) + 1)
      const optimistic: LiveSession = {
        ...current,
        rawState: 'working',
        updatedAt: now,
        stateStartedAt: now,
        prompt: text.trim(),
        promptMailType: undefined,
        promptMailFromSessionId: undefined,
        promptMailFromBotName: undefined,
        promptMailFromRemoteHost: undefined,
        promptMailFromRunId: undefined,
        lastOutgoingAgentReplyAt: undefined,
        lastOutgoingAgentReplyToIsBot: undefined,
        lastIncomingDelegationAt: undefined,
        isSupervisedWorker: undefined,
        isDispatchedWorkerPrompt: undefined,
        isAgentLaunchedDelegation: undefined,
        delegatedLaunchTargetSessionId: undefined,
        delegatedReviewerName: undefined,
        botChatClosed: undefined
      }
      const cached = hostCache.get(hostKey)
      if (cached) {
        hostCache.set(hostKey, {
          ...cached,
          sessions: cached.sessions.map((s) => (s.id === id ? optimistic : s))
        })
      }
      liveSessions = liveSessions.map((s) => (s.id === id ? optimistic : s))
      // Pass ORIGINAL session to markCardWorking so pre-reply updatedAt and replyHash are preserved.
      const nextStore = markCardWorking(await loadStore(), original, now)
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const fullSettings = await readSettings()
      const snapshot = await buildSnapshot(nextStore, fullSettings)
      return { ok: true as const, message: sent.message, snapshot }
    })
    await emitSnapshot(outcome.snapshot)
    return outcome
  })

  orca.panels.handle('card.detail', async ({ id }) => {
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, text: '', error: '该对话已关闭或不存在' }
    return cli.readLatestReply(session)
  })

  orca.commands.register('refresh', async () => {
    const snap = await waitForRefresh(startRefresh({ forceRemote: true }), timing.boardGetWaitMs)
    if (snap) return `待审查 ${snap.counts.review}，进行中 ${snap.counts.working}`
    const current = await serial(async () => buildSnapshot(await loadStore()))
    return `待审查 ${current.counts.review}，进行中 ${current.counts.working}`
  })

  const subAgent = orca.events.on('agent.status.changed', () => {
    scheduleRefresh()
  })

  const subWs = orca.events.on('workspace.changed', (ev) => {
    focusedWorkspace = ev.context?.displayName || null
    // Publish immediately so "跟随当前工作区" updates without waiting for CLI refresh.
    if (refreshedAt > 0) {
      void serial(async () => buildSnapshot(await loadStore())).then((snapshot) => emitSnapshot(snapshot))
    }
    scheduleRefresh()
  })

  const subSettings = orca.settings.onDidChange(() => {
    scheduleRefresh()
  })

  if (timing.initialRefresh) {
    startRefresh({})
    pollTimer = setInterval(() => {
      if (disposed || refreshInFlight) return
      startRefresh({})
    }, timing.pollIntervalMs)
  }

  activeStop = () => {
    disposed = true
    activeRefreshAbort?.abort()
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (trailingRefreshTimer) {
      clearTimeout(trailingRefreshTimer)
      trailingRefreshTimer = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    subAgent.dispose()
    subWs.dispose()
    subSettings.dispose()
  }
}

export function deactivate(): void {
  activeStop?.()
  activeStop = null
}
