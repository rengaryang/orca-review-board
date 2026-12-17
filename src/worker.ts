// Background worker for local.review-board:
// - Persists review states in orca.storage (`storage:own`)
// - Reconciles live Orca sessions + orchestration Runs/tickets + ephemeral Bot Needs you items
// - Keeps board.get fast with stale-while-revalidate while slow remotes revalidate in the background
// - Runs scheduled/manual queue scans, Doctor checks, and status bar/notification updates
// - Answers panel RPC requests for cards, Run details/actions, scan and doctor
import type { OrcaWorkerApi } from 'orca/worker'
import {
  LOCAL_HOST,
  hostLabel,
  scopeSessionId,
  sessionHost,
  sessionRefId,
  type ActionResult,
  type BoardHost,
  type BoardSettingsView,
  type BoardSnapshot,
  type DoctorStatusView,
  type HostOption,
  type LiveSession,
  type ReviewCard,
  type RunBoardSummary,
  type ScanStatusView,
  type WorkspaceOption,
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
import { OsaCli, hostEnvironment, statusDesktopWindowAvailability } from './osaCli'
import {
  collectRunsAcrossHosts,
  createRunCollectionCache,
  type HostRunCollection
} from './osaCollect'
import {
  QUEUE_SCAN_INTERVALS,
  SUPPORTED_SCHEMA_VERSION,
  emptyRunBoardSnapshot,
  type DoctorReport,
  type PersistedRunStore,
  type QueueScanEvery,
  type RunBoardSnapshot,
  type RunCardDescriptor,
  type RunStats,
  type ScanResult,
  type ScanSummary,
  workerWindowEnded
} from './osaProtocol'
import {
  buildRunDescriptors,
  buildRunRows,
  buildScanItems,
  cleanRunCards,
  confirmRunCard,
  filterRunSnapshotForQuery,
  isRunCardId,
  isRunTicketCard,
  isUrgentReviewCard,
  normalizeRunStore,
  reconcileRunCards,
  reopenRunCard,
  runRowIsPending,
  runRowIsWorking,
  runMessageCardId,
  runNoRouterCardId,
  runTaskCardId,
  summarizeRunVisibility,
  summarizeScanItems
} from './osaState'
import { cachePreview, migrateCache } from './osaCache'
import { dispatchScanNotifications, statusBarValue } from './osaNotify'
import { defaultPluginRoot, hostCapabilities, runDoctor } from './osaDoctor'
import { buildRunDetail, resolveRunSelection } from './osaDetail'
import {
  BotNeedsYouClient,
  botItemToReviewCard,
  botNeedsYouNotificationKeys,
  createBotNeedsYouClient,
  mergeBotNeedsYouBots,
  type BotNeedsYouCollection,
  type BotNeedsYouItem
} from './botNeedsYou'

const STORE_KEY = 'review-store-v1'
const RUN_STORE_KEY = 'review-runs-v1'
const RUN_CACHE_KEY = 'review-runs-cache-v1'
const SCAN_KEY = 'review-scan-v1'
const DOCTOR_KEY = 'review-doctor-v1'
const BOT_NOTIFY_KEY = 'review-bot-notify-v1'
const POLL_INTERVAL_MS = 15_000
const DEBOUNCE_MS = 400
// Background refresh gets a wider budget; slow hosts are refreshed on their own budget and never block others.
const REFRESH_BUDGET_MS = 20_000
// board.get never waits longer than this for a refresh (stale-while-revalidate).
const BOARD_GET_WAIT_MS = 800
// Remote session snapshots are reused for a minute; stale data stays visible while a slow host revalidates.
const REMOTE_HOST_TTL_MS = 60_000
// An explicit refresh still avoids re-reading a remote host that was just read.
const MANUAL_REMOTE_MIN_AGE_MS = 5_000
const REMOTE_FAILURE_BACKOFF_MS = 60_000
// A slow host with usable cache is shown as "using cache" instead of immediately warning; warn once stale.
const REMOTE_STALE_WARN_MS = 180_000
const REMOTE_HOSTS_PER_REFRESH = 1
const LOCAL_HOST_TIMEOUT_MS = 15_000
const REMOTE_HOST_TIMEOUT_MS = 15_000
const AUX_REFRESH_INTERVAL_MS = 30_000
const AUX_REFRESH_BUDGET_MS = 20_000
const AUX_REMOTE_HOSTS_PER_REFRESH = 2
const RUN_HOST_TTL_MS = 60_000
const RUN_HOST_STALE_WARN_MS = 300_000
const RUN_HISTORY_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000
const SCAN_BUDGET_MS = 30_000
const EVENT_REFRESH_THROTTLE_MS = 2_000
const EVENT_SCAN_DEBOUNCE_MS = 2_000
const DEFAULT_RUN_LIMIT = 20
const HISTORY_RUN_LIMIT = 60
const SCAN_RUN_LIMIT = 40
const MAX_RUN_CARDS = 300
const MAX_BOT_CARDS = 100

const SCAN_INTERVALS: Record<Exclude<QueueScanEvery, 'off'>, number> = {
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000
}

export interface RefreshTimingConfig {
  refreshBudgetMs: number
  boardGetWaitMs: number
  remoteHostTtlMs: number
  manualRemoteMinAgeMs: number
  remoteFailureBackoffMs: number
  remoteStaleWarnMs: number
  remoteHostsPerRefresh: number
  localHostTimeoutMs: number
  remoteHostTimeoutMs: number
  auxRefreshIntervalMs: number
  auxBudgetMs: number
  auxRemoteHostsPerRefresh: number
  runHostTtlMs: number
  runHostStaleWarnMs: number
  runHistoryMaxAgeMs: number
  scanBudgetMs: number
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
  remoteStaleWarnMs: REMOTE_STALE_WARN_MS,
  remoteHostsPerRefresh: REMOTE_HOSTS_PER_REFRESH,
  localHostTimeoutMs: LOCAL_HOST_TIMEOUT_MS,
  remoteHostTimeoutMs: REMOTE_HOST_TIMEOUT_MS,
  auxRefreshIntervalMs: AUX_REFRESH_INTERVAL_MS,
  auxBudgetMs: AUX_REFRESH_BUDGET_MS,
  auxRemoteHostsPerRefresh: AUX_REMOTE_HOSTS_PER_REFRESH,
  runHostTtlMs: RUN_HOST_TTL_MS,
  runHostStaleWarnMs: RUN_HOST_STALE_WARN_MS,
  runHistoryMaxAgeMs: RUN_HISTORY_MAX_AGE_MS,
  scanBudgetMs: SCAN_BUDGET_MS,
  eventRefreshThrottleMs: EVENT_REFRESH_THROTTLE_MS,
  eventDebounceMs: DEBOUNCE_MS,
  pollIntervalMs: POLL_INTERVAL_MS,
  initialRefresh: true
}

let injectedAdapter: OrcaCliAdapter | null = null
let injectedOsaCli: OsaCli | null = null
let injectedBotClient: BotNeedsYouClient | null = null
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
  syncing?: boolean
  lastError?: string | null
}

interface HostReadOutcome {
  host: BoardHost
  ok: boolean
  sessions: LiveSession[]
  error?: string
}

interface StoredScanRecord {
  lastScanAt: string
  lastSuccessAt: string
  lastError: string
  summary: ScanSummary | null
  notified: Record<string, string>
  lastWarnings: string[]
  notificationCount: number
}

interface CollectedRunsData {
  snapshot: RunBoardSnapshot
  descriptors: RunCardDescriptor[]
  stats: RunStats
  successCount: number
  hostCollections: Map<string, HostRunCollection>
  warnings: string[]
  more: boolean
}

interface AuxRefreshOptions {
  hosts: BoardHost[]
  hostsForCollection?: BoardHost[]
  settings: FullSettings
  forceRuns?: boolean
  includeHistory?: boolean
  limit?: number
  maxDetailedRuns?: number
  background?: boolean
}

function defaultWorkerSettings(): FullSettings {
  return {
    workspaceScope: 'all',
    showCompleted: false,
    showLastReply: true,
    notifyOnReviewReady: false,
    seedExistingDoneOnFirstRun: true,
    includeRemoteHosts: true,
    includeBots: true,
    hiddenWorkspaces: [],
    queueScanEvery: '1h',
    notifyOnBlocked: true,
    notifyOnOverdue: true,
    notifyOnFailed: true
  }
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

function terminalSwitchUnconfirmed(result: Record<string, unknown> | null | undefined): boolean {
  const focus = result && typeof result === 'object' ? (result as { focus?: unknown }).focus : null
  return Boolean(
    focus &&
      typeof focus === 'object' &&
      (focus as { navigated?: unknown }).navigated === false
  )
}

function worktreeActivateUnavailable(result: Record<string, unknown> | null | undefined): boolean {
  const hostWindow =
    result && typeof result === 'object' ? (result as { hostWindow?: unknown }).hostWindow : undefined
  return hostWindow === 'none' || hostWindow === 'unavailable'
}

function isTimeoutOrBudgetError(message: string | null | undefined): boolean {
  return /超时|预算|timeout|timed out|aborted|取消/i.test(message || '')
}

function toHostOption(
  host: BoardHost,
  error: string | null,
  extra: { syncing?: boolean; stale?: boolean } = {}
): HostOption {
  return {
    key: host.key,
    name: host.name,
    kind: host.kind,
    ...(host.sshTarget ? { sshTarget: host.sshTarget } : {}),
    reviewCount: 0,
    workingCount: 0,
    error,
    ...(extra.syncing ? { syncing: true } : {}),
    ...(extra.stale ? { stale: true } : {})
  }
}

function hostPrefix(session: LiveSession): string {
  const host = sessionHost(session)
  return host === LOCAL_HOST ? '' : `[${hostLabel(host)}] `
}

function mergeCards(sessionCards: ReviewCard[], extraCards: ReviewCard[]): ReviewCard[] {
  const rank = (card: ReviewCard): number => (card.bucket === 'review' ? 0 : card.bucket === 'working' ? 1 : 2)
  const reviewRank = (card: ReviewCard): number =>
    card.source === 'bot-item' ? 0 : card.needsDecision ? 1 : 2
  return [...sessionCards, ...extraCards].sort((left, right) => {
    if (rank(left) !== rank(right)) return rank(left) - rank(right)
    if (left.bucket === 'review' && right.bucket === 'review') {
      if (reviewRank(left) !== reviewRank(right)) return reviewRank(left) - reviewRank(right)
      return (right.reviewSinceAt ?? right.updatedAt) - (left.reviewSinceAt ?? left.updatedAt)
    }
    if (left.bucket === 'done' && right.bucket === 'done') {
      return (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt)
    }
    return right.updatedAt - left.updatedAt
  })
}

function capRunCards(cards: ReviewCard[]): { cards: ReviewCard[]; omitted: number } {
  if (cards.length <= MAX_RUN_CARDS) return { cards, omitted: 0 }
  const priority = (card: ReviewCard): number => {
    if (card.bucket === 'review' && card.needsDecision) return 0
    if (card.bucket === 'review') return 1
    if (card.bucket === 'working') return 2
    return 3
  }
  const sorted = [...cards].sort(
    (left, right) =>
      priority(left) - priority(right) ||
      (right.reviewSinceAt ?? right.updatedAt) - (left.reviewSinceAt ?? left.updatedAt)
  )
  return { cards: sorted.slice(0, MAX_RUN_CARDS), omitted: sorted.length - MAX_RUN_CARDS }
}

function runCardPresentInSnapshot(card: ReviewCard, snapshot: RunBoardSnapshot): boolean {
  const run = snapshot.runs.find(
    (candidate) => candidate.host === card.env && candidate.runId === card.runId
  )
  if (!run) return false
  if (card.taskId) return run.tasks.some((task) => task.id === card.taskId)
  if (card.messageId) return run.messages.some((message) => message.id === card.messageId)
  return true
}

function trimBotCardForSnapshot(card: ReviewCard): ReviewCard {
  const clip = (value: string | undefined, max: number): string | undefined =>
    value && value.length > max ? `${value.slice(0, max)}...` : value
  return {
    ...card,
    questionText: clip(card.questionText, 8000),
    questionGist: clip(card.questionGist, 500),
    itemDescription: clip(card.itemDescription, 8000),
    questionDecisions: card.questionDecisions?.slice(0, 10).map((decision) => ({
      ...decision,
      replies: decision.replies.slice(0, 20).map((reply) => ({
        ...reply,
        label: clip(reply.label, 200) || reply.label,
        ...(reply.detail ? { detail: clip(reply.detail, 500) } : {})
      }))
    })),
    itemLinks: card.itemLinks?.slice(0, 12)
  }
}

function buildScanStatus(record: StoredScanRecord | null): ScanStatusView | null {
  if (!record) return null
  const summary = record.summary
  return {
    ok: !record.lastError,
    scannedAt: record.lastScanAt,
    summary: {
      blocked: summary?.blocked ?? 0,
      unanswered: summary?.unanswered ?? 0,
      overduePending: summary?.overduePending ?? 0,
      failed: summary?.failed ?? 0,
      noRouter: summary?.noRouter ?? 0,
      total: summary?.total ?? 0,
      itemsTruncated: summary?.itemsTruncated ?? false
    },
    notificationCount: record.notificationCount || 0,
    ...(record.lastError ? { error: record.lastError } : {}),
    warnings: record.lastWarnings || []
  }
}

function buildDoctorStatus(report: DoctorReport | null): DoctorStatusView | null {
  if (!report) return null
  return {
    ok: report.ok,
    checkedAt: report.checkedAt,
    cliVersion: report.cliVersion,
    runtimeVersion: report.runtimeVersion,
    errors: report.errors,
    warnings: report.warnings
  }
}

/** Test/check hook: inject a mock Orca CLI adapter so tests and `plugin check` never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

/** Test hook: shorten refresh budgets/TTLs so stale-while-revalidate and timeout regressions stay fast. */
export function __setRefreshTimingForTests(overrides: Partial<RefreshTimingConfig> | null): void {
  timingForTests = overrides
}

/** Test hook: inject a deterministic orchestration CLI for Run/ticket/scan/doctor tests. */
export function __setOsaCliForTests(cli: OsaCli | null): void {
  injectedOsaCli = cli
}

/** Test hook: inject a deterministic Bot item client for Needs you tests. */
export function __setBotNeedsYouClientForTests(client: BotNeedsYouClient | null): void {
  injectedBotClient = client
}

export default function activate(orca: OrcaWorkerApi): void {
  // Defensive cleanup in case Orca re-activates without calling deactivate().
  activeStop?.()
  activeStop = null

  const cli = injectedAdapter ?? createOrcaCliAdapter()
  const isTestAdapter = injectedAdapter !== null
  const osaCli = injectedOsaCli ?? (isTestAdapter ? null : new OsaCli())
  const botClient = injectedBotClient ?? (isTestAdapter ? null : createBotNeedsYouClient())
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
  const syncingHosts = new Set<string>()
  let lastCommittedHostsSignature = hostListSignature([LOCAL_HOST_INFO])
  let lastCommittedDiscoveryWarnings: string[] = []

  let hostRunCollections = new Map<string, HostRunCollection>()
  const runCollectionCache = createRunCollectionCache()
  const auxHostAttemptAt = new Map<string, number>()
  let lastAuxRefreshAt = 0
  let lastHistoryRefreshAt = 0
  let runStore: PersistedRunStore = normalizeRunStore(null)
  let latestRunSnapshot: RunBoardSnapshot = emptyRunBoardSnapshot(0)
  let latestRunCache: RunBoardSnapshot = emptyRunBoardSnapshot(0)
  let lastRunDescriptors: RunCardDescriptor[] = []
  let lastRunCards: ReviewCard[] = []
  let runWarnings: string[] = []
  let lastRunStoreJson = ''
  let lastRunCacheJson = ''
  let botItemsByBot = new Map<string, BotNeedsYouItem[]>()
  let botItems: BotNeedsYouItem[] = []
  let botWarnings: string[] = []
  let botNotifyKeys: Record<string, number> = {}
  let botNotifyBaselineDone = false
  let scanRecord: StoredScanRecord | null = null
  let doctorRecord: DoctorReport | null = null
  let runStateLoaded = false
  let runStatePromise: Promise<void> | null = null
  let auxRefreshInFlight: Promise<BoardSnapshot | null> | null = null
  let scanInFlight: Promise<ScanResult> | null = null
  let doctorInFlight: Promise<DoctorReport> | null = null
  let currentSettings: FullSettings = defaultWorkerSettings()

  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let trailingRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let scanTimer: ReturnType<typeof setInterval> | null = null
  let eventScanTimer: ReturnType<typeof setTimeout> | null = null
  let startupScanTimer: ReturnType<typeof setTimeout> | null = null
  let refreshInFlight: Promise<BoardSnapshot | null> | null = null
  let refreshPending = false
  let lastRefreshStartedAt = 0
  let activeRefreshAbort: AbortController | null = null
  let auxRefreshTimer: ReturnType<typeof setTimeout> | null = null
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
      const queueScanEvery: QueueScanEvery = QUEUE_SCAN_INTERVALS.includes(all.queueScanEvery as QueueScanEvery)
        ? (all.queueScanEvery as QueueScanEvery)
        : '1h'
      currentSettings = {
        workspaceScope: scope,
        showCompleted: all.showCompleted === true,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
        includeRemoteHosts: all.includeRemoteHosts !== false,
        includeBots: all.includeBots !== false,
        hiddenWorkspaces: parseHiddenWorkspaces(all.hiddenWorkspaces),
        queueScanEvery,
        notifyOnBlocked: all.notifyOnBlocked !== false,
        notifyOnOverdue: all.notifyOnOverdue !== false,
        notifyOnFailed: all.notifyOnFailed !== false
      }
      return currentSettings
    } catch {
      return currentSettings
    }
  }

  async function ensureRunStateLoaded(): Promise<void> {
    if (runStateLoaded) return
    if (!runStatePromise) {
      runStatePromise = (async () => {
        runStore = normalizeRunStore(await orca.storage.get(RUN_STORE_KEY))
        lastRunStoreJson = JSON.stringify(runStore)
        const cached = migrateCache(await orca.storage.get(RUN_CACHE_KEY))
        if (cached) {
          lastRunCacheJson = JSON.stringify(cached)
          latestRunCache = cached
          latestRunSnapshot = cached
          const { descriptors } = buildRunDescriptors(
            cached.runs,
            cached.workspaces,
            cached.projects,
            cached.refreshedAt || Date.now()
          )
          lastRunDescriptors = descriptors
          lastRunCards = reconcileRunCards(runStore, descriptors, {
            now: Date.now(),
            bootstrapped: true
          }).cards
          latestRunCache = withRunLocalState(cached)
        }
        const scanRaw = await orca.storage.get(SCAN_KEY)
        if (scanRaw && typeof scanRaw === 'object') scanRecord = scanRaw as unknown as StoredScanRecord
        const doctorRaw = await orca.storage.get(DOCTOR_KEY)
        if (doctorRaw && typeof doctorRaw === 'object') doctorRecord = doctorRaw as unknown as DoctorReport
        const botNotifyRaw = await orca.storage.get(BOT_NOTIFY_KEY)
        if (botNotifyRaw && typeof botNotifyRaw === 'object') {
          const keys = (botNotifyRaw as { keys?: unknown }).keys
          if (keys && typeof keys === 'object') {
            botNotifyKeys = { ...(keys as Record<string, number>) }
            botNotifyBaselineDone = true
          }
        }
        runStateLoaded = true
      })().catch((err) => {
        orca.log(`load run state failed: ${errorMessage(err, '未知错误')}`)
        runStateLoaded = true
      })
    }
    await runStatePromise
  }

  function withRunLocalState(snapshot: RunBoardSnapshot): RunBoardSnapshot {
    const descriptorById = new Map(lastRunDescriptors.map((descriptor) => [descriptor.id, descriptor]))
    const confirmedIds: string[] = []
    const dismissedIds: string[] = []
    const seen = new Set<string>()
    const consider = (id: string): void => {
      if (seen.has(id)) return
      seen.add(id)
      const descriptor = descriptorById.get(id)
      const record = runStore.records[id]
      if (!descriptor || !record) return
      if (record.fingerprint && record.fingerprint !== descriptor.fingerprint) return
      if (record.dismissedAt) dismissedIds.push(id)
      else if (record.manualConfirmed && record.bucket === 'done') confirmedIds.push(id)
    }
    for (const run of snapshot.runs) {
      for (const task of run.tasks) consider(runTaskCardId(run.host, run.runId, task.id))
      for (const message of run.messages) consider(runMessageCardId(run.host, run.runId, message.id))
      consider(runNoRouterCardId(run.host, run.runId))
    }
    return { ...snapshot, confirmedIds, dismissedIds }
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

  async function updateStatusBar(snapshot: BoardSnapshot): Promise<void> {
    const value = statusBarValue({
      todo: snapshot.counts.review,
      urgent: snapshot.runSummary?.urgent ?? 0,
      working: snapshot.counts.working,
      needsYou: snapshot.botNeedsYou?.count ?? 0,
      scan: scanRecord?.summary ?? null,
      scanError: scanRecord?.lastError || undefined
    })
    try {
      await orca.host.call('statusBar.update', { id: 'review-badge', ...value })
    } catch {
      // Ignore status bar update errors in headless or test environments.
    }
  }

  async function buildSnapshot(store: PersistedReviewStore, preloadedSettings?: FullSettings): Promise<BoardSnapshot> {
    await ensureRunStateLoaded()
    const fullSettings = preloadedSettings ?? (await readSettings())
    const { cards: sessionCards } = buildCards(store, liveSessions, fullSettings.hiddenWorkspaces)
    const now = Date.now()
    const runVisibility = summarizeRunVisibility(
      buildRunRows(latestRunCache, now).filter(
        (row) =>
          !isWorkspaceHidden(row.workspaceName || row.workspace, fullSettings.hiddenWorkspaces)
      )
    )
    const visibleRunRowIds = new Set(runVisibility.visible.map((row) => row.id))
    // Only current/active Run cards enter the main board and its counts; old history stays in Run / 工单.
    const visibleRunCards = lastRunCards.filter(
      (card) =>
        !card.historical &&
        !card.lost &&
        !isWorkspaceHidden(card.workspace, fullSettings.hiddenWorkspaces) &&
        runCardPresentInSnapshot(card, latestRunCache) &&
        (card.bucket === 'done' || visibleRunRowIds.has(card.id))
    )
    const cappedRun = capRunCards(visibleRunCards)
    const botCardsAll = botItems
      .map(botItemToReviewCard)
      .filter((card) => !isWorkspaceHidden(card.workspace, fullSettings.hiddenWorkspaces))
    const botCards = botCardsAll.slice(0, MAX_BOT_CARDS).map(trimBotCardForSnapshot)
    const mainCards = [...sessionCards, ...botCards].filter(
      (card) => !card.historical && !card.lost && !isRunTicketCard(card)
    )
    const cards = mergeCards(sessionCards, [...botCards, ...cappedRun.cards])
    const counts = {
      review:
        mainCards.filter((card) => card.bucket === 'review').length + runVisibility.pending.length,
      working:
        mainCards.filter((card) => card.bucket === 'working').length + runVisibility.working.length,
      done:
        mainCards.filter((card) => card.bucket === 'done').length +
        cappedRun.cards.filter((card) => card.bucket === 'done').length
    }

    const wsMap = new Map<string, WorkspaceOption>()
    const touchWorkspace = (name: string, repo: string): WorkspaceOption => {
      const existing = wsMap.get(name)
      if (existing) return existing
      const next: WorkspaceOption = { name, repo, reviewCount: 0, workingCount: 0 }
      wsMap.set(name, next)
      return next
    }
    for (const card of mainCards) {
      const ws = touchWorkspace(card.workspace, card.repo)
      if (card.bucket === 'review') ws.reviewCount += 1
      if (card.bucket === 'working') ws.workingCount += 1
    }
    for (const row of runVisibility.visible) {
      const name = row.workspaceName || row.workspace || row.projectName || '未分组工作区'
      const ws = touchWorkspace(name, row.projectName || row.project)
      if (runRowIsPending(row)) ws.reviewCount += 1
      if (runRowIsWorking(row)) ws.workingCount += 1
    }
    const workspaces = [...wsMap.values()].sort((a, b) => {
      if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount
      if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount
      return a.name.localeCompare(b.name, 'zh-Hans-CN')
    })

    const countsByHost = new Map<string, { review: number; working: number }>()
    const touchHostCounts = (key: string) => {
      const existing = countsByHost.get(key)
      if (existing) return existing
      const next = { review: 0, working: 0 }
      countsByHost.set(key, next)
      return next
    }
    for (const card of mainCards) {
      const hostCounts = touchHostCounts(card.env)
      if (card.bucket === 'review') hostCounts.review += 1
      if (card.bucket === 'working') hostCounts.working += 1
    }
    for (const row of runVisibility.visible) {
      const hostCounts = touchHostCounts(row.host)
      if (runRowIsPending(row)) hostCounts.review += 1
      if (runRowIsWorking(row)) hostCounts.working += 1
    }
    const hosts = hostOptions.map((host) => {
      const hostCounts = countsByHost.get(host.key)
      return {
        ...host,
        reviewCount: hostCounts?.review ?? 0,
        workingCount: hostCounts?.working ?? 0
      }
    })
    const knownHostKeys = new Set(hosts.map((host) => host.key))
    for (const [key, hostCounts] of countsByHost) {
      if (knownHostKeys.has(key)) continue
      const sample = runVisibility.visible.find((row) => row.host === key)
      hosts.push({
        key,
        name: sample?.hostName || hostLabel(key),
        kind: key === LOCAL_HOST ? 'local' : 'remote',
        reviewCount: hostCounts.review,
        workingCount: hostCounts.working,
        error: null
      })
    }

    const mainUrgent = mainCards.filter(
      (card) => card.bucket === 'review' && isUrgentReviewCard(card)
    ).length
    const runSummary: RunBoardSummary = {
      totalRuns: latestRunCache.runs.length,
      activeTasks: runVisibility.active.length,
      completedTasks: runVisibility.completed.length,
      blockedTasks: runVisibility.blocked.length,
      failedTasks: runVisibility.failed.length,
      overduePendingTasks: runVisibility.overdue.length,
      unansweredMessages: runVisibility.unanswered.length,
      noRouterRuns: runVisibility.noRouter.length,
      urgent: mainUrgent + runVisibility.urgent.length,
      todo: counts.review,
      truncated: Boolean(latestRunCache.cache?.truncated),
      omittedRuns: latestRunCache.cache?.omittedRuns ?? 0,
      omittedTasks: latestRunCache.cache?.omittedTasks ?? 0,
      omittedMessages: latestRunCache.cache?.omittedMessages ?? 0,
      omittedWorkspaces: latestRunCache.cache?.omittedWorkspaces ?? 0,
      warnings: [...runWarnings]
    }
    const allWarnings = [...new Set([...syncWarnings, ...runWarnings, ...botWarnings])]
    if (cappedRun.omitted > 0) {
      allWarnings.push(
        `Run / 工单卡片较多，仅展示最重要的 ${MAX_RUN_CARDS} 项（省略 ${cappedRun.omitted} 项）；可在 Run / 工单面板搜索定位。`
      )
    }
    if (botCardsAll.length > botCards.length) {
      allWarnings.push(
        `Bot Needs you 事项较多，仅展示前 ${botCards.length} 项（省略 ${botCardsAll.length - botCards.length} 项）。`
      )
    }
    return {
      cards,
      workspaces,
      hosts,
      warnings: allWarnings,
      focusedWorkspace,
      settings: {
        workspaceScope: fullSettings.workspaceScope,
        showCompleted: fullSettings.showCompleted,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        includeRemoteHosts: fullSettings.includeRemoteHosts,
        includeBots: fullSettings.includeBots,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces,
        queueScanEvery: fullSettings.queueScanEvery,
        notifyOnBlocked: fullSettings.notifyOnBlocked,
        notifyOnOverdue: fullSettings.notifyOnOverdue,
        notifyOnFailed: fullSettings.notifyOnFailed
      },
      counts,
      runSummary,
      botNeedsYou: {
        count: botCards.length,
        bots: new Set(botItems.map((item) => `${item.host}::${item.botName}`)).size,
        warnings: [...botWarnings]
      },
      scan: buildScanStatus(scanRecord),
      doctor: buildDoctorStatus(doctorRecord),
      refreshedAt,
      error: lastError
    }
  }

  /** Order out-of-band status-bar / panel pushes the same way the storage commits were ordered. */
  function emitSnapshot(snapshot: BoardSnapshot, push = true): Promise<BoardSnapshot> {
    const run = publishQueue.then(async () => {
      await updateStatusBar(snapshot)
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
      if (!entry || entry.ok || !entry.error) continue
      const staleNote = entry.sessions.length > 0 ? '（展示上次缓存）' : ''
      warnings.push(`远端主机「${host.name}」同步失败：${entry.error || '未知错误'}${staleNote}`)
    }
    return warnings
  }

  function hostOptionsFor(selectedHosts: BoardHost[]): HostOption[] {
    const now = Date.now()
    return selectedHosts.map((host) => {
      const entry = hostCache.get(host.key)
      const syncing = syncingHosts.has(host.key)
      const stale = Boolean(
        entry &&
          entry.sessions.length > 0 &&
          (syncing ||
            !entry.ok ||
            (host.kind === 'remote' && now - (entry.fetchedAt ?? 0) >= timing.remoteHostTtlMs))
      )
      return toHostOption(host, entry ? entry.error : null, { syncing, stale })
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

  function scanTimerInterval(every: QueueScanEvery): number | null {
    return every === 'off' ? null : SCAN_INTERVALS[every]
  }

  function resetScanTimer(every: QueueScanEvery): void {
    if (scanTimer) clearInterval(scanTimer)
    scanTimer = null
    if (disposed || !timing.initialRefresh || !osaCli) return
    const ms = scanTimerInterval(every)
    if (!ms) return
    scanTimer = setInterval(() => {
      if (!disposed) void enqueueScan('scheduled', false)
    }, ms)
  }

  function scheduleEventScan(): void {
    if (disposed || !timing.initialRefresh || !osaCli || currentSettings.queueScanEvery === 'off') return
    if (eventScanTimer) clearTimeout(eventScanTimer)
    eventScanTimer = setTimeout(() => {
      eventScanTimer = null
      if (!disposed) void enqueueScan('event', false)
    }, EVENT_SCAN_DEBOUNCE_MS)
  }

  async function collectRunsData(
    allHosts: BoardHost[],
    refreshHosts: BoardHost[],
    limit: number,
    force: boolean,
    opts: {
      includeHistory?: boolean
      deadlineAt?: number
      hostDeadlineMs?: number
      signal?: AbortSignal
      maxDetailedRuns?: number
    } = {}
  ): Promise<CollectedRunsData | null> {
    if (!osaCli) return null
    const collection =
      refreshHosts.length > 0
        ? await collectRunsAcrossHosts(osaCli, refreshHosts, {
            limit,
            force,
            includeHistory: opts.includeHistory === true,
            historyMaxAgeMs: timing.runHistoryMaxAgeMs,
            inboxLimit: 100,
            ...(opts.maxDetailedRuns !== undefined ? { maxDetailedRuns: opts.maxDetailedRuns } : {}),
            cache: runCollectionCache,
            ...(opts.deadlineAt !== undefined ? { deadlineAt: opts.deadlineAt } : {}),
            hostDeadlineMs: opts.hostDeadlineMs ?? timing.remoteHostTimeoutMs,
            ...(opts.signal ? { signal: opts.signal } : {})
          })
        : { hosts: [] as HostRunCollection[], warnings: [] as string[] }
    const attemptAt = Date.now()
    const nextMap = new Map(hostRunCollections)
    let successCount = 0
    const suppressedHosts: BoardHost[] = []
    for (const outcome of collection.hosts) {
      auxHostAttemptAt.set(outcome.host.key, attemptAt)
      if (outcome.ok) {
        nextMap.set(outcome.host.key, outcome)
        successCount += 1
      } else {
        const prev = hostRunCollections.get(outcome.host.key)
        if (prev?.ok && attemptAt - (prev.fetchedAt ?? 0) < timing.runHostStaleWarnMs) {
          suppressedHosts.push(outcome.host)
        }
      }
    }
    const active = allHosts
      .map((host) => nextMap.get(host.key))
      .filter((value): value is HostRunCollection => Boolean(value))
    const runs = active.flatMap((item) => item.runs)
    const workspaces = active.flatMap((item) => item.workspaces)
    const projects = active.flatMap((item) => item.projects)
    const agents = active.flatMap((item) => item.agents)
    const more = active.some((item) => item.more)
    const now = Date.now()
    const { descriptors, stats } = buildRunDescriptors(runs, workspaces, projects, now, timing.runHistoryMaxAgeMs)
    const warnings = collection.warnings.filter(
      (warning) =>
        !suppressedHosts.some((host) =>
          host.key === LOCAL_HOST
            ? warning.startsWith('本机')
            : warning.startsWith(`主机「${host.name}」`) || warning.startsWith(`${host.name}：`)
        )
    )
    return {
      snapshot: {
        runs,
        workspaces,
        projects,
        agents,
        stats,
        more,
        warnings,
        refreshedAt: now
      },
      descriptors,
      stats,
      successCount,
      hostCollections: nextMap,
      warnings,
      more
    }
  }

  async function applyRunsData(data: CollectedRunsData, now: number): Promise<void> {
    if (data.successCount === 0) {
      runWarnings = data.warnings.length ? data.warnings : ['Run / 工单读取失败']
      return
    }
    hostRunCollections = data.hostCollections
    const reconciled = reconcileRunCards(runStore, data.descriptors, {
      now,
      bootstrapped: true
    })
    runStore = reconciled.store
    lastRunDescriptors = data.descriptors
    lastRunCards = reconciled.cards
    runWarnings = data.warnings
    const priority = [
      ...new Set(
        reconciled.cards
          .filter(
            (card) =>
              (card.bucket === 'review' || card.bucket === 'working') && card.runId
          )
          .map((card) => card.runId!)
      )
    ]
    const cached = withRunLocalState(cachePreview(data.snapshot, priority))
    latestRunSnapshot = data.snapshot
    latestRunCache = cached
    try {
      const storeJson = JSON.stringify(runStore)
      if (storeJson !== lastRunStoreJson) {
        await orca.storage.set(RUN_STORE_KEY, runStore as unknown as Record<string, never>)
        lastRunStoreJson = storeJson
      }
      const cacheJson = JSON.stringify(cached)
      if (cacheJson !== lastRunCacheJson) {
        await orca.storage.set(RUN_CACHE_KEY, cached as unknown as Record<string, never>)
        lastRunCacheJson = cacheJson
      }
    } catch (err) {
      orca.log(`persist run state failed: ${errorMessage(err, '存储写入失败')}`)
    }
  }

  async function persistRunStore(): Promise<void> {
    const storeJson = JSON.stringify(runStore)
    if (storeJson === lastRunStoreJson) return
    await orca.storage.set(RUN_STORE_KEY, runStore as unknown as Record<string, never>)
    lastRunStoreJson = storeJson
  }

  async function applyBotCollection(
    collection: BotNeedsYouCollection,
    now: number
  ): Promise<BotNeedsYouItem[]> {
    const merged = mergeBotNeedsYouBots(botItemsByBot, collection)
    botItemsByBot = merged.map
    botItems = merged.items
    botWarnings = merged.warnings
    const { fresh, next } = botNeedsYouNotificationKeys(botItems, botNotifyKeys, now)
    const previousNotifyJson = JSON.stringify(botNotifyKeys)
    botNotifyKeys = next
    try {
      if (JSON.stringify(botNotifyKeys) !== previousNotifyJson) {
        await orca.storage.set(BOT_NOTIFY_KEY, { keys: botNotifyKeys } as unknown as Record<string, never>)
      }
    } catch {
      // Notification dedupe is best effort; items remain in memory.
    }
    if (!botNotifyBaselineDone) {
      botNotifyBaselineDone = true
      return []
    }
    return fresh
  }

  function notifyBotNeedsYou(fresh: BotNeedsYouItem[]): void {
    if (fresh.length === 0) return
    if (fresh.length === 1) {
      const item = fresh[0]
      const prefix = item.host === LOCAL_HOST ? '' : `[${hostLabel(item.host)}] `
      void orca.host
        .call('notifications.show', {
          title: `Bot Needs you：${prefix}${item.botName} · ${item.title}`.slice(0, 120),
          body: (item.question.gist || item.question.text || item.description || 'Bot 需要你确认').slice(0, 1000)
        })
        .catch(() => undefined)
      return
    }
    void orca.host
      .call('notifications.show', {
        title: `有 ${fresh.length} 条 Bot Needs you 待确认`,
        body: fresh
          .slice(0, 5)
          .map((item) => `${item.botName} · ${item.title}`)
          .join('\n')
          .slice(0, 1000)
      })
      .catch(() => undefined)
  }

  function allBoardHosts(settings: FullSettings): BoardHost[] {
    return selectHosts(discoveredHosts.length ? discoveredHosts : [LOCAL_HOST_INFO], settings.includeRemoteHosts)
  }

  function pickAuxHosts(allHosts: BoardHost[], force: boolean, includeHistory: boolean): BoardHost[] {
    if (force || includeHistory) return allHosts
    const now = Date.now()
    const local = allHosts.filter((host) => host.kind === 'local')
    const dueRemotes = allHosts
      .filter((host) => host.kind === 'remote')
      .filter((host) => {
        const last = auxHostAttemptAt.get(host.key) ?? 0
        return !hostRunCollections.has(host.key) || now - last >= timing.runHostTtlMs
      })
      .sort((left, right) => (auxHostAttemptAt.get(left.key) ?? 0) - (auxHostAttemptAt.get(right.key) ?? 0))
    const batch = Math.max(0, Math.trunc(timing.auxRemoteHostsPerRefresh))
    return [...local, ...dueRemotes.slice(0, batch)]
  }

  function remoteHostsForRefresh(selectedHosts: BoardHost[], force: boolean): BoardHost[] {
    const now = Date.now()
    const candidates = selectedHosts.filter((host) => {
      if (host.kind !== 'remote') return false
      const cached = hostCache.get(host.key)
      if (!cached) return true
      if (force) return now - (cached.attemptedAt ?? 0) >= timing.manualRemoteMinAgeMs
      if (cached.ok) return now - (cached.fetchedAt ?? 0) >= timing.remoteHostTtlMs
      if (now - (cached.attemptedAt ?? 0) < timing.remoteFailureBackoffMs) return false
      return true
    })
    if (force) return candidates
    return candidates
      .sort(
        (left, right) =>
          (hostCache.get(left.key)?.attemptedAt ?? 0) - (hostCache.get(right.key)?.attemptedAt ?? 0)
      )
      .slice(0, Math.max(0, Math.trunc(timing.remoteHostsPerRefresh)))
  }

  async function refreshAuxData(opts: AuxRefreshOptions): Promise<BoardSnapshot | null> {
    if (!osaCli && !botClient) return null
    const now = Date.now()
    const deadlineAt = now + timing.auxBudgetMs
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), timing.auxBudgetMs)
    const allHosts = opts.hosts.length ? opts.hosts : [LOCAL_HOST_INFO]
    const refreshHosts = opts.hostsForCollection ?? allHosts
    const limit = opts.limit ?? (opts.includeHistory ? HISTORY_RUN_LIMIT : DEFAULT_RUN_LIMIT)
    try {
      const runsPromise: Promise<CollectedRunsData | { error: string } | null> = osaCli
        ? collectRunsData(allHosts, refreshHosts, limit, opts.forceRuns === true, {
            includeHistory: opts.includeHistory === true,
            deadlineAt,
            hostDeadlineMs: timing.auxBudgetMs,
            signal: abort.signal,
            ...(opts.maxDetailedRuns !== undefined ? { maxDetailedRuns: opts.maxDetailedRuns } : {})
          }).catch((err) => ({ error: errorMessage(err, 'Run / 工单读取失败') }))
        : Promise.resolve(null)
      const botPromise: Promise<BotNeedsYouCollection | null> =
        botClient && opts.settings.includeBots
          ? botClient
              .listNeedsYou({
                includeBots: true,
                includeRemote: opts.settings.includeRemoteHosts,
                force: opts.forceRuns === true,
                deadlineAt
              })
              .catch((err) => ({
                bots: [],
                items: [],
                warnings: [`Bot Needs you 读取失败：${errorMessage(err, '未知错误')}`],
                unreachable: [],
                listFailed: true
              }))
          : Promise.resolve(null)
      const [runsData, botCollection] = await Promise.all([runsPromise, botPromise])
      let runsUpdated = false
      let botFresh: BotNeedsYouItem[] = []
      const snapshot = await serial(async () => {
        await ensureRunStateLoaded()
        if (runsData && 'snapshot' in runsData) {
          await applyRunsData(runsData, now)
          runsUpdated = runsData.successCount > 0
        } else if (runsData && 'error' in runsData) {
          runWarnings = [`Run / 工单读取失败：${runsData.error}`]
        }
        if (botCollection) {
          botFresh = await applyBotCollection(botCollection, now)
        } else if (botClient && !opts.settings.includeBots) {
          botItemsByBot = new Map()
          botItems = []
          botWarnings = []
        }
        return buildSnapshot(await loadStore(), opts.settings)
      })
      if (!disposed) {
        await emitSnapshot(snapshot, true)
        if (runsUpdated) {
          try {
            orca.panels.post('runs.changed', latestRunCache)
          } catch {
            // Panel delivery is best effort.
          }
        }
        if (opts.settings.notifyOnReviewReady && botFresh.length > 0) notifyBotNeedsYou(botFresh)
      }
      if (opts.includeHistory) lastHistoryRefreshAt = Date.now()
      return snapshot
    } finally {
      clearTimeout(timer)
      abort.abort()
    }
  }

  function startAuxRefresh(opts: AuxRefreshOptions): Promise<BoardSnapshot | null> {
    if (disposed) return Promise.resolve(null)
    if (auxRefreshInFlight) {
      if (!opts.forceRuns && !opts.includeHistory) return auxRefreshInFlight
      const current = auxRefreshInFlight
      return current.then(() => startAuxRefresh(opts))
    }
    lastAuxRefreshAt = Date.now()
    let run: Promise<BoardSnapshot | null>
    run = refreshAuxData(opts)
      .catch((err: unknown) => {
        orca.log(`aux refresh failed: ${errorMessage(err, '未知错误')}`)
        return null
      })
      .finally(() => {
        if (auxRefreshInFlight === run) auxRefreshInFlight = null
        if (refreshPending && !disposed && !refreshInFlight) {
          refreshPending = false
          eventRefreshTick()
        }
      })
    auxRefreshInFlight = run
    return run
  }

  function scheduleBackgroundAux(delayMs: number): void {
    if (disposed || (!osaCli && !botClient) || auxRefreshTimer) return
    auxRefreshTimer = setTimeout(() => {
      auxRefreshTimer = null
      if (disposed) return
      if (refreshInFlight || auxRefreshInFlight) {
        scheduleBackgroundAux(1_000)
        return
      }
      const settings = currentSettings
      const allHosts = allBoardHosts(settings)
      if (allHosts.length === 0) return
      void startAuxRefresh({
        hosts: allHosts,
        hostsForCollection: pickAuxHosts(allHosts, false, false),
        settings,
        forceRuns: false,
        includeHistory: false,
        background: true
      })
    }, Math.max(0, delayMs))
  }

  function maybeScheduleBackgroundAux(delayMs = 300): void {
    if (disposed || (!osaCli && !botClient)) return
    if (Date.now() - lastAuxRefreshAt < timing.auxRefreshIntervalMs) return
    scheduleBackgroundAux(delayMs)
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

      const localDeadlineAt = Math.min(deadlineAt, startedAt + timing.localHostTimeoutMs)
      const localTimeoutError = budgetTimeoutMessage(Math.max(1, localDeadlineAt - startedAt))
      const localPromise = cli
        .listLocalSessions({ ...readOptions, deadlineAt: localDeadlineAt })
        .then(
          (sessions) => ({ ok: true as const, sessions }),
          (err: unknown) => ({ ok: false as const, error: errorMessage(err, '读取 Orca 会话列表失败') })
        )
      const localOutcome = await raceDeadline(
        localPromise,
        localDeadlineAt,
        () => ({ ok: false as const, error: localTimeoutError }),
        abort.signal
      )
      if (disposed) return null

      if (!localOutcome.ok) {
        lastError = localOutcome.error || '读取 Orca 会话列表失败'
        orca.log(`listLocalSessions failed: ${lastError}`)
        if (osaCli || botClient) {
          const auxHosts = selectHosts(discoveredHosts, fullSettings.includeRemoteHosts)
          void startAuxRefresh({
            hosts: auxHosts,
            hostsForCollection: pickAuxHosts(auxHosts, opts.forceRemote === true, false),
            settings: fullSettings,
            forceRuns: opts.forceRemote === true
          })
        }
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

      const remoteHosts = remoteHostsForRefresh(selectedHosts, opts.forceRemote === true)
      const batchSize = opts.forceRemote ? 2 : 1
      for (let index = 0; index < remoteHosts.length; index += batchSize) {
        const batch = remoteHosts.slice(index, index + batchSize)
        const results = await Promise.all(
          batch.map(async (host): Promise<BoardSnapshot | null> => {
            const readRevision = hostRevisions.get(host.key) ?? 0
            const hostDeadlineAt = Math.min(deadlineAt, Date.now() + timing.remoteHostTimeoutMs)
            const hostTimeoutError = budgetTimeoutMessage(Math.max(1, hostDeadlineAt - startedAt))
            syncingHosts.add(host.key)
            let outcome: HostReadOutcome
            try {
              if (Date.now() >= hostDeadlineAt) {
                outcome = { host, ok: false, sessions: [], error: hostTimeoutError }
              } else {
                const rawPromise = cli
                  .listRemoteSessions(host, {
                    includeBots: fullSettings.includeBots,
                    deadlineAt: hostDeadlineAt,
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
                  hostDeadlineAt,
                  () => ({ host, ok: false, sessions: [], error: hostTimeoutError }),
                  abort.signal
                )
              }
            } finally {
              syncingHosts.delete(host.key)
            }
            if (disposed) return null
            // A local action (e.g. quick reply) landed after this host read began; keep the optimistic state.
            if ((hostRevisions.get(host.key) ?? 0) !== readRevision) return null
            const finishedAt = Date.now()
            const prev = hostCache.get(host.key)
            if (outcome.ok) {
              hostCache.set(host.key, {
                sessions: outcome.sessions,
                ok: true,
                error: null,
                fetchedAt: finishedAt,
                attemptedAt: finishedAt,
                syncing: false,
                lastError: null
              })
            } else {
              const error = outcome.error || '读取远端会话失败'
              const cachedSessions = prev?.sessions ?? []
              const hasUsableCache = cachedSessions.length > 0 || (prev?.fetchedAt ?? 0) > 0
              const staleAge = finishedAt - (prev?.fetchedAt ?? 0)
              const suppress = hasUsableCache && staleAge < timing.remoteStaleWarnMs && isTimeoutOrBudgetError(error)
              hostCache.set(host.key, {
                sessions: cachedSessions,
                ok: false,
                error: suppress ? null : error,
                fetchedAt: prev?.fetchedAt ?? 0,
                attemptedAt: finishedAt,
                syncing: false,
                lastError: error
              })
            }
            return commitState({
              push: true,
              selectedHosts,
              discoveryNotes: discoveryWarnings
            })
          })
        )
        const latest = results.filter((value): value is BoardSnapshot => value !== null).pop()
        if (latest) snapshot = latest
      }
      if (opts.forceRemote && (osaCli || botClient)) {
        const auxSnap = await waitForRefresh(
          startAuxRefresh({
            hosts: selectedHosts,
            hostsForCollection: selectedHosts,
            settings: fullSettings,
            forceRuns: true
          }),
          timing.boardGetWaitMs
        )
        if (auxSnap) snapshot = auxSnap
      } else if (osaCli || botClient) {
        maybeScheduleBackgroundAux(300)
      }
      if (disposed) return snapshot
      return await serial(async () => buildSnapshot(await loadStore(), fullSettings))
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
    if (refreshInFlight || auxRefreshInFlight) {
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
    if (!opts.forceRemote && auxRefreshInFlight) {
      refreshPending = true
      return Promise.resolve(null)
    }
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

  async function performScan(
    reason: 'manual' | 'scheduled' | 'event' | 'startup',
    force: boolean
  ): Promise<ScanResult> {
    await ensureRunStateLoaded()
    const now = new Date()
    const scannedAt = now.toISOString()
    const warnings: string[] = []
    const settings = await readSettings()
    if (!osaCli) {
      return {
        ok: false,
        scannedAt,
        summary: {
          blocked: 0,
          unanswered: 0,
          overduePending: 0,
          failed: 0,
          noRouter: 0,
          total: 0,
          items: [],
          itemsTruncated: false
        },
        notified: scanRecord?.notified || {},
        notificationCount: 0,
        warnings: ['Orca CLI 适配器不可用'],
        error: 'Orca CLI 适配器不可用',
        reason
      }
    }
    try {
      const hosts = allBoardHosts(settings)
      const data = await collectRunsData(hosts, hosts, SCAN_RUN_LIMIT, force, {
        includeHistory: false,
        deadlineAt: Date.now() + timing.scanBudgetMs,
        hostDeadlineMs: timing.scanBudgetMs,
        maxDetailedRuns: 20
      })
      if (!data) {
        return {
          ok: false,
          scannedAt,
          summary: {
            blocked: 0,
            unanswered: 0,
            overduePending: 0,
            failed: 0,
            noRouter: 0,
            total: 0,
            items: [],
            itemsTruncated: false
          },
          notified: scanRecord?.notified || {},
          notificationCount: 0,
          warnings: ['Run / 工单读取不可用'],
          error: 'Run / 工单读取不可用',
          reason
        }
      }
      const ok = data.successCount > 0
      warnings.push(...data.warnings)
      if (!ok) warnings.push('所有主机的 Run / 工单读取均失败')
      const scanPriority = [
        ...new Set(
          data.descriptors
            .filter((descriptor) => descriptor.desiredBucket === 'review' && descriptor.runId)
            .map((descriptor) => descriptor.runId)
        )
      ]
      const scanSnapshot = ok
        ? cachePreview(data.snapshot, scanPriority)
        : latestRunCache
      const items = scanSnapshot.runs.length
        ? buildScanItems(scanSnapshot, now, runStore.records, timing.runHistoryMaxAgeMs)
        : []
      const summary = summarizeScanItems(items)
      const dispatch = await dispatchScanNotifications({
        summary,
        items,
        previousNotified: scanRecord ? scanRecord.notified : null,
        settings: {
          queueScanEvery: settings.queueScanEvery,
          notifyOnBlocked: settings.notifyOnBlocked,
          notifyOnOverdue: settings.notifyOnOverdue,
          notifyOnFailed: settings.notifyOnFailed
        },
        notify: async (title, body) => {
          try {
            const delivered = await orca.host.call('notifications.show', { title, body })
            return delivered?.delivered === true
          } catch {
            return false
          }
        }
      })
      warnings.push(...dispatch.warnings)
      const error = ok ? undefined : warnings[0] || '队列巡检失败'
      const record: StoredScanRecord = {
        lastScanAt: scannedAt,
        lastSuccessAt: ok ? scannedAt : scanRecord?.lastSuccessAt || '',
        lastError: error || '',
        summary,
        notified: dispatch.notified,
        lastWarnings: warnings,
        notificationCount: dispatch.notificationCount
      }
      scanRecord = record
      const snapshot = await serial(async () => {
        try {
          await orca.storage.set(SCAN_KEY, record as unknown as Record<string, never>)
        } catch (err) {
          warnings.push(`巡检结果写入失败：${errorMessage(err, '存储写入失败')}`)
        }
        return buildSnapshot(await loadStore(), settings)
      })
      if (!disposed) await emitSnapshot(snapshot, true)
      const result: ScanResult = {
        ok,
        scannedAt,
        summary,
        notified: dispatch.notified,
        notificationCount: dispatch.notificationCount,
        warnings,
        ...(error ? { error } : {}),
        reason
      }
      try {
        orca.panels.post('runs.scan.done', result)
      } catch {
        // Panel delivery is best effort.
      }
      return result
    } catch (err) {
      const message = errorMessage(err, '队列巡检失败')
      warnings.push(message)
      const record: StoredScanRecord = {
        lastScanAt: scannedAt,
        lastSuccessAt: scanRecord?.lastSuccessAt || '',
        lastError: message,
        summary: scanRecord?.summary || null,
        notified: scanRecord?.notified || {},
        lastWarnings: warnings,
        notificationCount: 0
      }
      scanRecord = record
      const snapshot = await serial(async () => {
        try {
          await orca.storage.set(SCAN_KEY, record as unknown as Record<string, never>)
        } catch {
          // Ignore persistence failure while reporting the scan failure.
        }
        return buildSnapshot(await loadStore(), settings)
      })
      if (!disposed) await emitSnapshot(snapshot, true)
      const result: ScanResult = {
        ok: false,
        scannedAt,
        summary: record.summary || {
          blocked: 0,
          unanswered: 0,
          overduePending: 0,
          failed: 0,
          noRouter: 0,
          total: 0,
          items: [],
          itemsTruncated: false
        },
        notified: record.notified,
        notificationCount: 0,
        warnings,
        error: message,
        reason
      }
      try {
        orca.panels.post('runs.scan.done', result)
      } catch {
        // Panel delivery is best effort.
      }
      return result
    }
  }

  function enqueueScan(
    reason: 'manual' | 'scheduled' | 'event' | 'startup',
    force: boolean
  ): Promise<ScanResult> {
    if (scanInFlight) return scanInFlight
    scanInFlight = performScan(reason, force).finally(() => {
      scanInFlight = null
    })
    return scanInFlight
  }

  async function performDoctor(force: boolean): Promise<DoctorReport> {
    await ensureRunStateLoaded()
    if (!force && doctorRecord) return doctorRecord
    if (doctorInFlight) return doctorInFlight
    doctorInFlight = (async () => {
      const settings = await readSettings()
      const probe = osaCli
        ? await osaCli.probe({ force })
        : {
            cliVersion: '',
            runtimeVersion: '',
            contractOk: false,
            warnings: ['未启用 Orca CLI 适配器'],
            lastProbeAt: new Date().toISOString()
          }
      let has: (method: string) => boolean
      try {
        has = typeof orca.host.has === 'function' ? orca.host.has.bind(orca.host) : () => true
      } catch {
        has = () => false
      }
      const capabilities = hostCapabilities({
        ...(orca.api ? { api: { major: orca.api.major, minor: orca.api.minor } } : {}),
        has
      })
      let schemaVersion = SUPPORTED_SCHEMA_VERSION
      try {
        const [sessionRaw, runRaw] = await Promise.all([
          orca.storage.get(STORE_KEY),
          orca.storage.get(RUN_STORE_KEY)
        ])
        for (const raw of [sessionRaw, runRaw]) {
          const version =
            raw && typeof raw === 'object' && typeof (raw as { version?: unknown }).version === 'number'
              ? (raw as { version: number }).version
              : 0
          if (version > 0) schemaVersion = Math.max(schemaVersion, version)
        }
      } catch {
        // Keep the supported schema version when storage cannot be probed.
      }
      const report = runDoctor({
        probe,
        host: capabilities,
        storage: {
          schemaVersion,
          supported: SUPPORTED_SCHEMA_VERSION,
          readOnly: schemaVersion > SUPPORTED_SCHEMA_VERSION,
          warnings: []
        },
        pluginRoot: defaultPluginRoot(),
        now: new Date()
      })
      const snapshot = await serial(async () => {
        doctorRecord = report
        try {
          await orca.storage.set(DOCTOR_KEY, report as unknown as Record<string, never>)
        } catch {
          // Doctor result remains available in memory.
        }
        return buildSnapshot(await loadStore(), settings)
      })
      if (!disposed) await emitSnapshot(snapshot, true)
      try {
        orca.panels.post('runs.doctor.done', report)
      } catch {
        // Panel delivery is best effort.
      }
      return report
    })().finally(() => {
      doctorInFlight = null
    })
    return doctorInFlight
  }

  function resolveBoardHost(hostKey?: string): BoardHost {
    const key = hostKey || LOCAL_HOST
    const found = discoveredHosts.find((host) => host.key === key)
    if (found) return found
    return {
      ...LOCAL_HOST_INFO,
      key,
      name: hostLabel(key),
      kind: key === LOCAL_HOST ? 'local' : 'remote',
      id: key,
      sshConnected: null
    }
  }

  async function openSession(session: LiveSession): Promise<ActionResult> {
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
  }

  async function openRunSelection(
    host: BoardHost,
    selection: { runId: string; taskId?: string; dispatchId?: string; messageId?: string }
  ): Promise<ActionResult> {
    if (!osaCli) return { ok: false, message: 'Run / 工单读取不可用' }
    try {
      const resolved = await resolveRunSelection(osaCli, host, {
        host: host.key,
        runId: selection.runId,
        ...(selection.taskId ? { taskId: selection.taskId } : {}),
        ...(selection.dispatchId ? { dispatchId: selection.dispatchId } : {}),
        ...(selection.messageId ? { messageId: selection.messageId } : {})
      })
      const worker = resolved.worker
      const workspace =
        worker?.workspace || resolved.run.workers.find((candidate) => candidate.workspace)?.workspace || ''
      const handle = worker?.terminal || resolved.task?.assignee || resolved.coordinatorHandle || resolved.run.handle
      const windowEnded = worker
        ? workerWindowEnded(worker)
        : resolved.run.workers.length > 0 && resolved.run.workers.every((candidate) => workerWindowEnded(candidate))
      const endedMessage =
        '执行窗口已结束/已释放，无法跳转到原窗口；可查看详情或在 Run / 工单中确认完成'
      const headlessMessage =
        '远端环境为 headless，没有可显示在本机的窗口，无法跳转；可查看详情或在 Run / 工单中确认完成'
      const endedHeadlessMessage =
        '执行窗口已结束/已释放，且远端环境为 headless，没有可显示在本机的窗口，无法跳转到原窗口；可查看详情或在 Run / 工单中确认完成'
      if (host.key === LOCAL_HOST) {
        const matchingSession = liveSessions.find(
          (session) =>
            sessionHost(session) === host.key &&
            ((workspace && (session.worktreeId === workspace || session.workspace === workspace)) ||
              (resolved.task?.title && session.title === resolved.task.title) ||
              (handle && (session.paneKey === handle || session.id.endsWith(handle))))
        )
        if (matchingSession) return openSession(matchingSession)
        if (handle && orca.host.has('terminal.focus')) {
          try {
            const focused = await orca.host.call('terminal.focus', { terminalId: handle })
            if (focused?.focused) return { ok: true, message: '已定位执行者窗口' }
          } catch {
            // Fall through to workspace open.
          }
        }
        try {
          const listed = await orca.host.call('workspace.list')
          const target =
            listed.workspaces.find(
              (candidate) =>
                candidate.id === workspace ||
                candidate.id === `folder:${workspace}` ||
                candidate.path === workspace
            ) ??
            listed.workspaces.find(
              (candidate) => Boolean(resolved.run.project) && candidate.project === resolved.run.project
            )
          if (target) {
            const opened = await orca.host.call('workspace.open', { workspaceId: target.id })
            if (opened?.opened) {
              return {
                ok: true,
                message: windowEnded
                  ? `执行窗口已结束/已释放，已打开工作区「${target.name}」；可查看详情或在 Run / 工单中确认完成`
                  : `已打开工作区「${target.name}」`
              }
            }
          }
        } catch (err) {
          orca.log(`openRunSelection workspace.open failed: ${(err as Error).message}`)
        }
        if (windowEnded) return { ok: false, message: endedMessage }
        return { ok: false, message: '没有可定位的窗口或工作区' }
      }
      let remoteDesktopWindow: boolean | null = null
      try {
        remoteDesktopWindow = statusDesktopWindowAvailability(await osaCli.status(host.key, { force: true }))
      } catch (err) {
        orca.log(`openRunSelection status failed: ${(err as Error).message}`)
      }
      if (remoteDesktopWindow === false) {
        return { ok: false, message: windowEnded ? endedHeadlessMessage : headlessMessage }
      }
      if (windowEnded) {
        if (workspace) {
          try {
            const activated = await osaCli.activateWorktree(host.key, workspace)
            if (worktreeActivateUnavailable(activated)) {
              orca.log('openRunSelection worktree.activate reported no available host window')
              return { ok: false, message: endedMessage }
            }
            return {
              ok: true,
              message:
                '执行窗口已结束/已释放，无法跳转到原窗口；已请求远端打开仍存在的工作区，可查看详情或在 Run / 工单中确认完成'
            }
          } catch (err) {
            orca.log(`openRunSelection worktree.activate failed: ${(err as Error).message}`)
          }
        }
        return { ok: false, message: endedMessage }
      }
      if (handle) {
        try {
          const switched = await osaCli.switchTerminal(host.key, handle)
          if (!terminalSwitchUnconfirmed(switched)) {
            return { ok: true, message: '已切换到远端执行者窗口' }
          }
          orca.log('openRunSelection terminal.switch was not confirmed')
        } catch (err) {
          orca.log(`openRunSelection terminal.switch failed: ${(err as Error).message}`)
          // Try activating the worktree next.
        }
      }
      if (workspace) {
        try {
          const activated = await osaCli.activateWorktree(host.key, workspace)
          if (!worktreeActivateUnavailable(activated)) {
            return { ok: true, message: '已请求远端打开工作区' }
          }
          orca.log('openRunSelection worktree.activate reported no available host window')
        } catch (err) {
          orca.log(`openRunSelection worktree.activate failed: ${(err as Error).message}`)
        }
      }
      if (!handle && !workspace) {
        return {
          ok: false,
          message:
            '没有可定位的远端执行窗口或工作区（可能已结束/已释放）；可查看详情或在 Run / 工单中确认完成'
        }
      }
      return {
        ok: false,
        message:
          '未能自动定位远端执行窗口或工作区（窗口可能已结束/已释放或无法在本机显示）；可查看详情或在 Run / 工单中确认完成'
      }
    } catch (err) {
      return { ok: false, message: errorMessage(err, '打开失败') }
    }
  }

  async function handleRunReply(input: {
    host: string
    runId: string
    messageId: string
    text: string
  }): Promise<ActionResult> {
    if (!osaCli) return { ok: false, message: 'Run / 工单读取不可用' }
    const body = (input.text || '').trim()
    if (!body) return { ok: false, message: '请输入回复内容' }
    const host = resolveBoardHost(input.host)
    try {
      await osaCli.replyMessage(hostEnvironment(host), {
        messageId: input.messageId,
        body,
        runId: input.runId
      })
    } catch (err) {
      return { ok: false, message: errorMessage(err, '回复消息失败') }
    }
    const cardId = runMessageCardId(host.key, input.runId, input.messageId)
    const outcome = await serial(async () => {
      await ensureRunStateLoaded()
      const descriptor = lastRunDescriptors.find((candidate) => candidate.id === cardId)
      const now = Date.now()
      runStore = confirmRunCard(runStore, cardId, descriptor?.fingerprint || '', now)
      try {
        await persistRunStore()
      } catch {
        // Keep the in-memory transition even if storage is unavailable.
      }
      lastRunCards = lastRunCards.map((card) =>
        card.id === cardId
          ? { ...card, bucket: 'done', needsDecision: false, reviewSinceAt: null, completedAt: now }
          : card
      )
      latestRunCache = withRunLocalState(latestRunCache)
      return {
        ok: true as const,
        message: '已回复消息，卡片已归档',
        snapshot: await buildSnapshot(await loadStore(), await readSettings())
      }
    })
    await emitSnapshot(outcome.snapshot)
    return outcome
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
    await updateStatusBar(snapshot)
    return snapshot
  })

  orca.panels.handle('runs.list', async (input) => {
    await ensureRunStateLoaded()
    const settings = await readSettings()
    const query = (input?.query || '').trim()
    const force = input?.force === true
    const includeHistory = input?.includeHistory === true || settings.showCompleted
    const allHosts = allBoardHosts(settings)
    const needInitial = latestRunCache.refreshedAt === 0
    const needHistory =
      includeHistory && (force || lastHistoryRefreshAt === 0 || Date.now() - lastHistoryRefreshAt > timing.runHostTtlMs)
    if ((osaCli || botClient) && (force || needInitial || needHistory)) {
      const hostsForCollection = force || includeHistory ? allHosts : pickAuxHosts(allHosts, false, false)
      await startAuxRefresh({
        hosts: allHosts,
        hostsForCollection,
        settings,
        forceRuns: force,
        includeHistory,
        ...(includeHistory ? { maxDetailedRuns: 20 } : {}),
        ...(typeof input?.limit === 'number' ? { limit: input.limit } : {})
      })
    }
    const reviewPriority = [
      ...new Set(
        lastRunCards
          .filter(
            (card) =>
              (card.bucket === 'review' || card.bucket === 'working') && card.runId
          )
          .map((card) => card.runId!)
      )
    ]
    const scopedPriority = [...new Set([...(input?.priorityRunIds || []), ...reviewPriority])]
    if (query || scopedPriority.length > 0) {
      const base = latestRunSnapshot.runs.length > 0 ? latestRunSnapshot : latestRunCache
      const filtered = query ? filterRunSnapshotForQuery(base, query) : base
      return withRunLocalState(cachePreview(filtered, scopedPriority))
    }
    return withRunLocalState(latestRunCache)
  })

  orca.panels.handle('runs.detail', async (input) => {
    if (!osaCli) throw new Error('Run / 工单读取不可用')
    return buildRunDetail(osaCli, resolveBoardHost(input.host), input)
  })

  orca.panels.handle('runs.action', async (input): Promise<ActionResult> => {
    if (!osaCli) return { ok: false, message: 'Run / 工单读取不可用' }
    const host = resolveBoardHost(input.host)
    if (input.kind === 'open') {
      return openRunSelection(host, {
        runId: input.runId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {})
      })
    }
    if (input.kind === 'reply') {
      if (!input.messageId) return { ok: false, message: '缺少要回复的消息' }
      return handleRunReply({
        host: host.key,
        runId: input.runId,
        messageId: input.messageId,
        text: input.text || ''
      })
    }
    if (input.kind === 'reassess') {
      try {
        const receipt = await osaCli.sendReassess(hostEnvironment(host), {
          runId: input.runId,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.dispatchId ? { dispatchId: input.dispatchId } : {})
        })
        return {
          ok: true,
          message: '已请求 Router 重新判断；原任务状态未变。',
          receipt: JSON.stringify(receipt, null, 2)
        }
      } catch (err) {
        return { ok: false, message: errorMessage(err, '请求 Router 重新判断失败') }
      }
    }
    return { ok: false, message: '不支持的操作' }
  })

  orca.panels.handle('runs.scan', (input) =>
    enqueueScan(input?.reason || 'manual', input?.force === true)
  )

  orca.panels.handle('runs.clean', async () => {
    const outcome = await serial(async () => {
      await ensureRunStateLoaded()
      const now = Date.now()
      const { descriptors } = buildRunDescriptors(
        latestRunSnapshot.runs,
        latestRunSnapshot.workspaces,
        latestRunSnapshot.projects,
        now,
        timing.runHistoryMaxAgeMs
      )
      const cleaned = cleanRunCards(runStore, descriptors, { now })
      if (cleaned.cleanedIds.length === 0) {
        return {
          ok: true as const,
          cleaned: 0,
          message: '没有可清理的项',
          snapshot: await buildSnapshot(await loadStore(), await readSettings())
        }
      }
      runStore = cleaned.store
      lastRunDescriptors = descriptors
      const reconciled = reconcileRunCards(runStore, descriptors, { now, bootstrapped: true })
      runStore = reconciled.store
      lastRunCards = reconciled.cards
      latestRunCache = withRunLocalState(latestRunCache)
      try {
        await persistRunStore()
      } catch (err) {
        return { ok: false as const, cleaned: 0, message: errorMessage(err, '保存清理结果失败') }
      }
      if (scanRecord) {
        const items = latestRunSnapshot.runs.length
          ? buildScanItems(latestRunSnapshot, now, runStore.records, timing.runHistoryMaxAgeMs)
          : []
        scanRecord = { ...scanRecord, summary: summarizeScanItems(items) }
        try {
          await orca.storage.set(SCAN_KEY, scanRecord as unknown as Record<string, never>)
        } catch {
          // Best effort refresh of the persisted scan summary.
        }
      }
      return {
        ok: true as const,
        cleaned: cleaned.cleanedIds.length,
        message: `已清理 ${cleaned.cleanedIds.length} 项`,
        snapshot: await buildSnapshot(await loadStore(), await readSettings())
      }
    })
    if (!outcome.ok) return outcome
    await emitSnapshot(outcome.snapshot)
    return outcome
  })

  orca.panels.handle('runs.doctor', (input) => performDoctor(input?.force === true))

  orca.panels.handle('card.complete', async ({ id }): Promise<ActionResult> => {
    if (id.startsWith('botitem::')) {
      return { ok: false, message: 'Bot Needs you 事项请在 Bot 对话中回复确认，处理后会自动消失' }
    }
    if (isRunCardId(id)) {
      const outcome = await serial(async () => {
        await ensureRunStateLoaded()
        const descriptor = lastRunDescriptors.find((candidate) => candidate.id === id)
        const existingCard = lastRunCards.find((card) => card.id === id)
        if (!descriptor && !existingCard) return { ok: false as const, message: '该工单已不存在，请刷新' }
        const now = Date.now()
        runStore = confirmRunCard(runStore, id, descriptor?.fingerprint || '', now)
        try {
          await persistRunStore()
        } catch (err) {
          return { ok: false as const, message: errorMessage(err, '保存工单状态失败') }
        }
        lastRunCards = lastRunCards.map((card) =>
          card.id === id
            ? { ...card, bucket: 'done', needsDecision: false, reviewSinceAt: null, completedAt: now }
            : card
        )
        latestRunCache = withRunLocalState(latestRunCache)
        return {
          ok: true as const,
          message: '已确认完成',
          snapshot: await buildSnapshot(await loadStore(), await readSettings())
        }
      })
      if (!outcome.ok) return outcome
      await emitSnapshot(outcome.snapshot)
      return outcome
    }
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
    if (id.startsWith('botitem::')) {
      return { ok: false, message: 'Bot Needs you 事项不进入历史归档，请在 Bot 对话中处理' }
    }
    if (isRunCardId(id)) {
      const outcome = await serial(async () => {
        await ensureRunStateLoaded()
        const existingCard = lastRunCards.find((card) => card.id === id)
        if (!existingCard) return { ok: false as const, message: '该工单已不存在，请刷新' }
        const now = Date.now()
        runStore = reopenRunCard(runStore, id, now)
        try {
          await persistRunStore()
        } catch (err) {
          return { ok: false as const, message: errorMessage(err, '保存工单状态失败') }
        }
        lastRunCards = lastRunCards.map((card) =>
          card.id === id
            ? {
                ...card,
                bucket: 'review',
                completedAt: null,
                reviewSinceAt: now,
                needsDecision:
                  card.ticketStatus === 'blocked' ||
                  card.ticketStatus === 'failed' ||
                  card.ticketStatus === 'overdue-pending' ||
                  card.ticketStatus === 'unanswered'
              }
            : card
        )
        latestRunCache = withRunLocalState(latestRunCache)
        return {
          ok: true as const,
          message: '已移回待我审查',
          snapshot: await buildSnapshot(await loadStore(), await readSettings())
        }
      })
      if (!outcome.ok) return outcome
      await emitSnapshot(outcome.snapshot)
      return outcome
    }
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
    if (id.startsWith('botitem::')) {
      await ensureRunStateLoaded()
      let item = botItems.find((candidate) => candidate.id === id)
      if (!item && (osaCli || botClient)) {
        const settings = await readSettings()
        await waitForRefresh(
          startAuxRefresh({
            hosts: selectHosts(
              discoveredHosts.length ? discoveredHosts : [LOCAL_HOST_INFO],
              settings.includeRemoteHosts
            ),
            settings,
            forceRuns: true
          }),
          timing.boardGetWaitMs
        )
        item = botItems.find((candidate) => candidate.id === id)
      }
      if (!item) return { ok: false, message: '该 Bot 待确认事项已处理或不存在，请刷新看板' }
      if (!item.botName || !item.chatId) {
        return {
          ok: false,
          message: `未找到 Bot「${item.botName || '未知'}」的对话编号，请手动打开该 Bot 的对话处理`
        }
      }
      const focused = await cli.focusBotChat(item.botName, item.chatId, item.host)
      const chatTitle =
        focused.title || item.chatTitle || (item.chatKind === 'home' ? 'Home' : '') || item.chatId
      const remote = item.host !== LOCAL_HOST
      if (remote && (focused.headless || focused.focused === false)) {
        return {
          ok: false,
          message:
            '远端环境无本机窗口（headless），无法在本机打开该对话；请在对应 Bot 对话中回复处理'
        }
      }
      if (focused.ok && focused.focused !== false) {
        if (remote) {
          return {
            ok: true,
            message: `已打开远端 Bot「${item.botName}」的对话「${chatTitle}」；请在对应 Bot 对话中回复确认`
          }
        }
        const session = liveSessions.find((candidate) => candidate.id === scopeSessionId(item.host, item.chatId))
        const alreadyActive = Boolean(focused.alreadyActive) || Boolean(session?.workspaceActive)
        return {
          ok: true,
          message: `${alreadyActive ? '已定位到' : '已打开'} ${item.botName} 的对话「${chatTitle}」；请在对话中回复确认`
        }
      }
      if (focused.headless) {
        return {
          ok: false,
          message:
            '远端环境无本机窗口（headless），无法在本机打开该对话；请在对应 Bot 对话中回复处理'
        }
      }
      return {
        ok: false,
        message: `未能自动打开 Bot「${item.botName}」的对话「${chatTitle}」：${focused.error || '请手动打开'}；请在 Orca 中打开该 Bot 对话完成确认`
      }
    }
    if (isRunCardId(id)) {
      await ensureRunStateLoaded()
      let card = lastRunCards.find((candidate) => candidate.id === id)
      let descriptor = lastRunDescriptors.find((candidate) => candidate.id === id)
      if (!card && !descriptor && osaCli) {
        const settings = await readSettings()
        await waitForRefresh(
          startAuxRefresh({
            hosts: selectHosts(
              discoveredHosts.length ? discoveredHosts : [LOCAL_HOST_INFO],
              settings.includeRemoteHosts
            ),
            settings,
            forceRuns: true
          }),
          timing.boardGetWaitMs
        )
        card = lastRunCards.find((candidate) => candidate.id === id)
        descriptor = lastRunDescriptors.find((candidate) => candidate.id === id)
      }
      const runId = card?.runId || descriptor?.runId
      if (!runId) return { ok: false, message: '该工单不存在或已关闭' }
      const host = resolveBoardHost(card?.env || descriptor?.host)
      return openRunSelection(host, {
        runId,
        ...((card?.taskId || descriptor?.taskId) ? { taskId: card?.taskId || descriptor?.taskId } : {}),
        ...((card?.dispatchId || descriptor?.dispatchId)
          ? { dispatchId: card?.dispatchId || descriptor?.dispatchId }
          : {}),
        ...((card?.messageId || descriptor?.messageId)
          ? { messageId: card?.messageId || descriptor?.messageId }
          : {})
      })
    }
    if (refreshedAt === 0) await waitForRefresh(startRefresh({}), timing.boardGetWaitMs)
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    return openSession(session)
  })

  orca.panels.handle('card.reply', async ({ id, text }): Promise<ActionResult> => {
    if (id.startsWith('botitem::')) {
      return { ok: false, message: 'Bot Needs you 事项请在 Bot 对话中回复确认' }
    }
    if (isRunCardId(id)) {
      await ensureRunStateLoaded()
      const card = lastRunCards.find((candidate) => candidate.id === id)
      if (!card?.messageId || !card.runId) {
        return { ok: false, message: '该工单不支持快捷回复，请打开详情查看执行者会话' }
      }
      return handleRunReply({
        host: card.env,
        runId: card.runId,
        messageId: card.messageId,
        text
      })
    }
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
    if (id.startsWith('botitem::')) {
      const item = botItems.find((candidate) => candidate.id === id)
      if (!item) return { ok: false, text: '', error: '该 Bot 待确认事项已处理或不存在' }
      const lines = [item.question.text || item.question.gist, item.description].filter(Boolean)
      return { ok: true, text: lines.join('\n\n') }
    }
    if (isRunCardId(id)) {
      const card = lastRunCards.find((candidate) => candidate.id === id)
      if (!card) return { ok: false, text: '', error: '该工单已不存在' }
      return { ok: true, text: card.replyPreview || '' }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, text: '', error: '该对话已关闭或不存在' }
    return cli.readLatestReply(session)
  })

  orca.commands.register('refresh', async () => {
    const snap = await waitForRefresh(startRefresh({ forceRemote: true }), timing.boardGetWaitMs)
    const current =
      snap ?? (await serial(async () => buildSnapshot(await loadStore())))
    return `待审查 ${current.counts.review}，进行中 ${current.counts.working}${
      current.runSummary && current.runSummary.urgent > 0 ? `，紧急 ${current.runSummary.urgent}` : ''
    }`
  })

  const subAgent = orca.events.on('agent.status.changed', () => {
    scheduleRefresh()
    scheduleEventScan()
  })

  const subWs = orca.events.on('workspace.changed', (ev) => {
    focusedWorkspace = ev.context?.displayName || null
    // Publish immediately so "跟随当前工作区" updates without waiting for CLI refresh.
    if (refreshedAt > 0) {
      void serial(async () => buildSnapshot(await loadStore())).then((snapshot) => emitSnapshot(snapshot))
    }
    scheduleRefresh()
    scheduleEventScan()
  })

  const subSettings = orca.settings.onDidChange(() => {
    void (async () => {
      const settings = await readSettings()
      if (!disposed) resetScanTimer(settings.queueScanEvery)
    })()
    scheduleRefresh()
  })

  if (timing.initialRefresh) {
    startRefresh({})
    pollTimer = setInterval(() => {
      if (disposed || refreshInFlight || auxRefreshInFlight) return
      startRefresh({})
    }, timing.pollIntervalMs)
  }

  void (async () => {
    const settings = await readSettings()
    if (disposed) return
    resetScanTimer(settings.queueScanEvery)
    if (timing.initialRefresh && osaCli && settings.queueScanEvery !== 'off') {
      startupScanTimer = setTimeout(() => {
        startupScanTimer = null
        if (!disposed) void enqueueScan('startup', false)
      }, 1_500)
    }
  })()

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
    if (auxRefreshTimer) {
      clearTimeout(auxRefreshTimer)
      auxRefreshTimer = null
    }
    if (scanTimer) {
      clearInterval(scanTimer)
      scanTimer = null
    }
    if (eventScanTimer) {
      clearTimeout(eventScanTimer)
      eventScanTimer = null
    }
    if (startupScanTimer) {
      clearTimeout(startupScanTimer)
      startupScanTimer = null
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
