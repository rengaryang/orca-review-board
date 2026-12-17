// Orca right-sidebar Review Board panel (Chinese, high information scent).
// Primary view shows ONLY「待我审查」and「进行中」;「已完成」is hidden by default.
// A second Run / ticket section exposes orchestration Runs, queue scan and control-plane doctor.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  update,
  type PanelContext
} from 'orca'
import type { BoardSnapshot, ReviewCard, WorkspaceScopeSetting } from './protocol'
import { CACHE_VERSION, migrateCache } from './osaCache'
import {
  emptyRunBoardSnapshot,
  workerWindowEnded,
  type DoctorReport,
  type MessageView,
  type RunBoardSnapshot,
  type RunDetail
} from './osaProtocol'
import {
  buildRunRows,
  groupRunRows,
  isRunTicketCard,
  isUrgentReviewCard,
  runRowIsPending,
  runRowIsUrgent,
  runRowIsWorking,
  runRowMatches,
  runRowMatchesScope,
  summarizeRunVisibility,
  type RunGroupMode,
  type RunRow
} from './osaState'
import { isWorkspaceHidden } from './state'

const ALL_HOSTS = '__all_hosts__'
const ALL_WORKSPACES = '__all__'
const FOCUSED_WORKSPACE = '__focused__'
const ALL = '__all__'

interface ScopeCounts {
  pending: number
  working: number
}

interface HostScopeEntry {
  key: string
  name: string
  kind: 'local' | 'remote'
}

interface WorkspaceScopeEntry {
  value: string
  name: string
  repo: string
}

function scopeHostKey(selectedHost: string): string | undefined {
  return selectedHost === ALL_HOSTS ? undefined : selectedHost
}

function effectiveWorkspaceName(
  data: BoardSnapshot,
  selectedWorkspace: string
): string | null {
  if (selectedWorkspace === FOCUSED_WORKSPACE) return data.focusedWorkspace
  if (selectedWorkspace === ALL_WORKSPACES) return null
  return selectedWorkspace
}

function boardMainCards(data: BoardSnapshot): ReviewCard[] {
  return data.cards.filter(
    (card) =>
      !isRunTicketCard(card) &&
      !card.historical &&
      !card.lost &&
      !isWorkspaceHidden(card.workspace, data.settings.hiddenWorkspaces)
  )
}

function hostScopeEntries(
  data: BoardSnapshot,
  mainCards: readonly ReviewCard[],
  runRows: readonly RunRow[]
): HostScopeEntry[] {
  const entries = new Map<string, HostScopeEntry>()
  for (const host of data.hosts) {
    entries.set(host.key, { key: host.key, name: host.name, kind: host.kind })
  }
  for (const card of mainCards) {
    if (entries.has(card.env)) continue
    entries.set(card.env, {
      key: card.env,
      name: card.hostName || card.env,
      kind: card.env === 'local' ? 'local' : 'remote'
    })
  }
  for (const row of runRows) {
    if (entries.has(row.host)) continue
    entries.set(row.host, {
      key: row.host,
      name: row.hostName || row.host,
      kind: row.host === 'local' ? 'local' : 'remote'
    })
  }
  return [...entries.values()]
}

function workspaceScopeEntries(
  data: BoardSnapshot,
  mainCards: readonly ReviewCard[],
  runRows: readonly RunRow[],
  host: string | undefined
): WorkspaceScopeEntry[] {
  const entries = new Map<string, WorkspaceScopeEntry>()
  const add = (name: string, repo = ''): void => {
    if (!name || entries.has(name)) return
    entries.set(name, { value: name, name, repo })
  }
  if (!host) {
    for (const workspace of data.workspaces) add(workspace.name, workspace.repo)
  }
  for (const card of mainCards) {
    if (host && card.env !== host) continue
    add(card.workspace, card.repo)
  }
  for (const row of runRows) {
    if (host && row.host !== host) continue
    add(row.workspaceName || row.workspace || '未分组工作区', row.projectName || row.project)
  }
  return [...entries.values()].sort((left, right) =>
    left.name.localeCompare(right.name, 'zh-Hans-CN')
  )
}

function scopeCounts(
  mainCards: readonly ReviewCard[],
  runRows: readonly RunRow[],
  host: string | undefined,
  workspace: string | null
): ScopeCounts {
  const visibleCards = mainCards.filter(
    (card) => (!host || card.env === host) && (!workspace || card.workspace === workspace)
  )
  let pending = visibleCards.filter((card) => card.bucket === 'review').length
  let working = visibleCards.filter((card) => card.bucket === 'working').length
  for (const row of runRows) {
    if (!runRowMatchesScope(row, { host, workspace: workspace || undefined })) continue
    if (runRowIsPending(row)) pending += 1
    else if (runRowIsWorking(row)) working += 1
  }
  return { pending, working }
}

function optionCountParts(counts: ScopeCounts, includeZero: boolean): string[] {
  const parts: string[] = []
  if (counts.pending > 0 || includeZero) parts.push(`待审 ${counts.pending}`)
  if (counts.working > 0 || includeZero) parts.push(`运行 ${counts.working}`)
  return parts
}

function optionCountText(counts: ScopeCounts, includeZero: boolean): string {
  const parts = optionCountParts(counts, includeZero)
  return parts.length > 0 ? `（${parts.join(' / ')}）` : ''
}

interface RunSelectionLike {
  key: string
  host: string
  runId: string
  taskId?: string
  dispatchId?: string
  messageId?: string
}

const board = atom<BoardSnapshot | null>(null)
const loading = atom<boolean>(true)
const hostFilter = atom<string>('hostFilter', ALL_HOSTS, { persist: 'plugin' })
const workspaceFilter = atom<string>('workspaceFilter', ALL_WORKSPACES, { persist: 'plugin' })
const lastSettingsScope = atom<WorkspaceScopeSetting | null>('lastSettingsScope', null, { persist: 'plugin' })
const notice = atom<{ tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null>(null)
const replyingId = atom<string | null>(null)
const replyDraft = atom<string>('')
const busyIds = atom<Record<string, boolean>>({})
type RunActionKind = 'open' | 'reassess' | 'reply'
type RunActionFeedbackTone = 'success' | 'warning' | 'danger' | 'neutral'
interface RunActionFeedback {
  tone: RunActionFeedbackTone
  text: string
}
const runActionFeedback = atom<Record<string, RunActionFeedback>>({})
const botOpenFeedback = atom<Record<string, RunActionFeedback>>({})
const expandedId = atom<string | null>(null)
const expandedUpdatedAt = atom<number>(0)
const expandedText = atom<string>('')
const loadingDetail = atom<boolean>(false)

const runBoard = atom<RunBoardSnapshot | null>('run-board-snapshot', null, {
  persist: 'workspace',
  version: CACHE_VERSION,
  migrate: (value) => migrateCache(value)
})
const runBoardBase = atom<RunBoardSnapshot | null>(null)
const runLoading = atom<boolean>(false)
const runQuery = atom<string>('')
const runProject = atom<string>(ALL)
const runAgent = atom<string>(ALL)
const runStatus = atom<string>(ALL)
const runGroup = atom<RunGroupMode>('run')
const runLimit = atom<number>(40)
const runShowHistory = atom<boolean>(false)
const runExpanded = atom<Record<string, boolean>>({})
const runDetails = atom<Record<string, RunDetail>>({})
const runDetailLoading = atom<Record<string, boolean>>({})
const runDetailErrors = atom<Record<string, string>>({})
const runReplyKey = atom<string | null>(null)
const runReplyDraft = atom<string>('')
const runScanBusy = atom<boolean>(false)
const runScanResult = atom<import('./osaProtocol').ScanResult | null>(null)
const runDoctorBusy = atom<boolean>(false)
const runDoctorReport = atom<DoctorReport | null>(null)
const runDoctorError = atom<string>('')
type QuickView = 'all' | 'review' | 'urgent' | 'run-pending' | 'working'
const quickView = atom<QuickView>('all')
type RunBadgeKey = 'attention' | 'run' | 'blocked' | 'failed' | 'overdue-pending' | 'completed' | 'active'
const runBadge = atom<RunBadgeKey | null>(null)
const runSectionOpen = atom<boolean>(false)
const runCleanBusy = atom<boolean>(false)

let detailSeq = 0
let searchTimer: ReturnType<typeof setTimeout> | undefined

function setBusy(id: string, flag: boolean): void {
  update(busyIds, (prev) => {
    const next = { ...prev }
    if (flag) next[id] = true
    else delete next[id]
    return next
  })
}

function runActionBusyKey(key: string, kind: RunActionKind): string {
  return `${key}:${kind}`
}

function setRunActionFeedback(key: string, feedback: RunActionFeedback | null): void {
  update(runActionFeedback, (prev) => {
    const next = { ...prev }
    if (feedback) next[key] = feedback
    else delete next[key]
    return next
  })
}

function setBotOpenFeedback(id: string, feedback: RunActionFeedback | null): void {
  update(botOpenFeedback, (prev) => {
    const next = { ...prev }
    if (feedback) next[id] = feedback
    else delete next[id]
    return next
  })
}

function botOpenFeedbackTone(ok: boolean, text: string): RunActionFeedbackTone {
  const nonFatal = /headless|无本机窗口|无法在本机显示|无法在本机打开|未获得焦点/.test(text)
  if (ok) return nonFatal ? 'warning' : 'success'
  return nonFatal ? 'warning' : 'danger'
}

interface RunActionBusyState {
  open: boolean
  reassess: boolean
  reply: boolean
  complete: boolean
  any: boolean
}

function runActionBusyState(key: string): RunActionBusyState {
  const busy = read(busyIds)
  const open = Boolean(busy[runActionBusyKey(key, 'open')])
  const reassess = Boolean(busy[runActionBusyKey(key, 'reassess')])
  const reply = Boolean(busy[runActionBusyKey(key, 'reply')])
  const complete = Boolean(busy[key])
  return { open, reassess, reply, complete, any: open || reassess || reply || complete }
}

function runActionSuccessText(kind: RunActionKind): string {
  if (kind === 'open') return '已打开执行者窗口或工作区'
  if (kind === 'reassess') return '已请求 Router 重新判断'
  return '已发送回复'
}

function runActionFeedbackTone(ok: boolean, kind: RunActionKind, text: string): RunActionFeedbackTone {
  const limited = /执行窗口已结束|已释放|headless|无法跳转|没有可显示|未确认|已请求远端/.test(text)
  if (!ok) return limited ? 'warning' : 'danger'
  return kind === 'open' && limited ? 'warning' : 'success'
}

function runActionBusyLabel(busy: RunActionBusyState): string {
  if (busy.open) return '打开中…'
  if (busy.reassess) return '重新判断中…'
  if (busy.reply) return '发送中…'
  if (busy.complete) return '确认中…'
  return ''
}

function runActionFeedbackView(selection: RunSelectionLike, busyState?: RunActionBusyState) {
  const feedback = read(runActionFeedback)[selection.key]
  const busy = busyState ?? runActionBusyState(selection.key)
  const busyText = runActionBusyLabel(busy)
  if (!feedback && !busyText) return null
  return (
    <Stack gap="xs">
      {busyText ? (
        <Row gap="xs" align="center">
          <Spinner label={busyText} />
          <Text size="xs" muted>
            {busyText}
          </Text>
        </Row>
      ) : null}
      {feedback ? (
        <Callout
          tone={feedback.tone}
          icon={
            feedback.tone === 'danger'
              ? 'error'
              : feedback.tone === 'success'
                ? 'check'
                : feedback.tone === 'warning'
                  ? 'warning'
                  : 'info'
          }
        >
          <Text size="xs">{feedback.text}</Text>
        </Callout>
      ) : null}
    </Stack>
  )
}

function setDetailLoading(key: string, flag: boolean): void {
  update(runDetailLoading, (prev) => {
    const next = { ...prev }
    if (flag) next[key] = true
    else delete next[key]
    return next
  })
}

function agentLabel(agent: string): string {
  const map: Record<string, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude',
    opencode: 'OpenCode',
    cursor: 'Cursor'
  }
  return map[agent.toLowerCase()] || agent
}

function syncScopeSetting(snap: BoardSnapshot): void {
  const nextScope = snap.settings.workspaceScope
  const prevScope = read(lastSettingsScope)
  if (prevScope === nextScope) return
  set(lastSettingsScope, nextScope)
  const current = read(workspaceFilter)
  if (current === ALL_WORKSPACES || current === FOCUSED_WORKSPACE) {
    set(workspaceFilter, nextScope === 'focused' ? FOCUSED_WORKSPACE : ALL_WORKSPACES)
  }
}

function reconcileTransientUi(snap: BoardSnapshot): void {
  const openFeedback = read(botOpenFeedback)
  const liveCardIds = new Set(snap.cards.map((card) => card.id))
  const keptFeedback = Object.fromEntries(
    Object.entries(openFeedback).filter(([cardId]) => liveCardIds.has(cardId))
  )
  if (Object.keys(keptFeedback).length !== Object.keys(openFeedback).length) {
    set(botOpenFeedback, keptFeedback)
  }
  const repId = read(replyingId)
  if (repId) {
    const card = snap.cards.find((c) => c.id === repId)
    if (!card || card.bucket === 'done') {
      set(replyingId, null)
      set(replyDraft, '')
    }
  }
  const expId = read(expandedId)
  if (expId) {
    const card = snap.cards.find((c) => c.id === expId)
    if (!card || card.bucket !== 'review' || (card.updatedAt > 0 && card.updatedAt !== read(expandedUpdatedAt))) {
      set(expandedId, null)
      set(expandedUpdatedAt, 0)
      set(expandedText, '')
      set(loadingDetail, false)
    }
  }
}

function applySnapshot(snap: BoardSnapshot): void {
  set(board, snap)
  syncScopeSetting(snap)
  reconcileTransientUi(snap)
  set(loading, false)
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err)
}

async function fetchBoard(refresh: boolean): Promise<void> {
  if (!read(board)) set(loading, true)
  try {
    const snap = await plugin.request('board.get', { refresh })
    applySnapshot(snap)
    if (refresh) set(notice, null)
  } catch (err) {
    set(notice, { tone: 'danger', text: `刷新失败：${errorText(err)}` })
    set(loading, false)
  }
}

async function fetchRuns(force: boolean, limitOverride?: number, includeHistoryOverride?: boolean): Promise<void> {
  if (!read(runBoard)) set(runLoading, true)
  try {
    const query = read(runQuery).trim()
    const includeHistory =
      includeHistoryOverride === true ||
      (read(board)?.settings.showCompleted ?? false) ||
      read(runShowHistory)
    const input: {
      query?: string
      force?: boolean
      limit?: number
      priorityRunIds?: string[]
      includeHistory?: boolean
    } = {}
    if (query) input.query = query
    if (force) input.force = true
    if (limitOverride) input.limit = limitOverride
    if (includeHistory) input.includeHistory = true
    const priority = new Set<string>()
    const expanded = read(runExpanded)
    for (const [key, open] of Object.entries(expanded)) {
      if (!open) continue
      const match = key.match(/^runcard::[^:]+::([^:]+)::/)
      if (match) priority.add(match[1])
    }
    const current = read(runBoardBase) ?? read(runBoard)
    if (current) {
      const boardSnap = read(board)
      const rows = buildRunRows(current, Date.now())
      const selectedHost = read(hostFilter)
      const selectedWorkspace = read(workspaceFilter)
      for (const row of rows) {
        if (
          runRowMatches(row, {
            host: scopeHostKey(selectedHost) ?? ALL,
            workspace:
              (boardSnap
                ? effectiveWorkspaceName(boardSnap, selectedWorkspace)
                : selectedWorkspace === ALL_WORKSPACES
                  ? null
                  : selectedWorkspace) ?? ALL,
            project: read(runProject),
            agent: read(runAgent),
            status: read(runStatus),
            includeHistory: (boardSnap?.settings.showCompleted ?? false) || read(runShowHistory)
          })
        ) {
          priority.add(row.runId)
        }
      }
    }
    if (priority.size > 0) input.priorityRunIds = [...priority]
    const next = await plugin.request('runs.list', input, { timeoutMs: 60000 })
    set(runBoard, next)
    if (!query) set(runBoardBase, next)
  } catch (err) {
    const message = errorText(err)
    if (!/unknown[_\s-]?method/i.test(message)) {
      set(notice, { tone: 'warning', text: `Run / 工单读取失败：${message}` })
    }
  } finally {
    set(runLoading, false)
  }
}

async function fetchDoctor(force: boolean): Promise<void> {
  if (read(runDoctorBusy)) return
  set(runDoctorBusy, true)
  try {
    const report = await plugin.request('runs.doctor', force ? { force: true } : undefined, {
      timeoutMs: 60000
    })
    set(runDoctorReport, report)
    set(runDoctorError, '')
  } catch (err) {
    const message = errorText(err)
    if (!/unknown[_\s-]?method/i.test(message)) set(runDoctorError, message)
  } finally {
    set(runDoctorBusy, false)
  }
}

async function handleScanNow(): Promise<void> {
  if (read(runScanBusy)) return
  set(runScanBusy, true)
  try {
    const result = await plugin.request('runs.scan', { reason: 'manual', force: true }, { timeoutMs: 60000 })
    set(runScanResult, result)
    if (result.ok) set(notice, null)
  } catch (err) {
    set(notice, { tone: 'danger', text: `队列巡检失败：${errorText(err)}` })
  } finally {
    set(runScanBusy, false)
  }
}

function applyQuickView(view: QuickView): void {
  const current = read(quickView)
  const next: QuickView = current === view ? 'all' : view
  set(quickView, next)
  set(runBadge, null)
  set(runProject, ALL)
  set(runAgent, ALL)
  set(runQuery, '')
  if (next === 'urgent') {
    set(runSectionOpen, true)
    set(runStatus, 'urgent')
    set(runShowHistory, false)
    set(notice, null)
  } else if (next === 'run-pending') {
    set(runSectionOpen, true)
    set(runStatus, 'attention')
    set(runShowHistory, false)
    set(notice, null)
  } else if (next === 'review') {
    set(runSectionOpen, true)
    set(runStatus, 'attention')
    set(runShowHistory, false)
    set(notice, null)
  } else if (next === 'working') {
    set(runSectionOpen, true)
    set(runStatus, 'active')
    set(runShowHistory, false)
    set(notice, null)
  } else {
    set(runStatus, ALL)
    set(runSectionOpen, false)
  }
}

function badgeKeyForRunStatus(value: string): RunBadgeKey | null {
  switch (value) {
    case 'attention':
    case 'blocked':
    case 'failed':
    case 'overdue-pending':
    case 'active':
    case 'completed':
      return value
    default:
      return null
  }
}

function restoreRunFilter(): void {
  set(quickView, 'all')
  set(runBadge, null)
  set(runStatus, ALL)
  if (!(read(board)?.settings.showCompleted ?? false)) set(runShowHistory, false)
}

function applyRunBadge(key: RunBadgeKey): void {
  if (read(runBadge) === key) {
    restoreRunFilter()
    return
  }
  set(quickView, 'all')
  set(runSectionOpen, true)
  set(runBadge, key)
  set(notice, null)
  if (key === 'attention' || key === 'blocked' || key === 'failed' || key === 'overdue-pending' || key === 'active') {
    set(runStatus, key)
    set(runShowHistory, false)
  } else if (key === 'completed') {
    set(runStatus, 'completed')
    set(runShowHistory, true)
    void fetchRuns(true, undefined, true)
  } else {
    set(runStatus, ALL)
    set(runGroup, 'run')
    set(runShowHistory, true)
    void fetchRuns(true, undefined, true)
  }
}

async function handleClean(): Promise<void> {
  if (read(runCleanBusy)) return
  set(runCleanBusy, true)
  try {
    const res = (await plugin.request('runs.clean', {}, { timeoutMs: 30000 })) as {
      ok?: boolean
      message?: string
      cleaned?: number
      snapshot?: BoardSnapshot
    }
    if (res?.snapshot) applySnapshot(res.snapshot)
    if (res?.ok === false) {
      set(notice, { tone: 'danger', text: res.message || '清理失败' })
    } else {
      const cleaned = typeof res?.cleaned === 'number' ? res.cleaned : 0
      set(notice, {
        tone: cleaned > 0 ? 'success' : 'neutral',
        text: res?.message || (cleaned > 0 ? `已清理 ${cleaned} 项` : '没有可清理的项')
      })
      await fetchRuns(false)
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `清理失败：${errorText(err)}` })
  } finally {
    set(runCleanBusy, false)
  }
}

async function handleComplete(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.complete', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
      await fetchRuns(false)
    } else {
      set(notice, { tone: 'danger', text: res.message || '确认完成失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `确认完成失败：${errorText(err)}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleReopen(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.reopen', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
      await fetchRuns(false)
    } else {
      set(notice, { tone: 'danger', text: res.message || '移回待审失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `移回待审失败：${errorText(err)}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleOpen(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.open', { id })
    if (res.message) {
      set(notice, { tone: res.ok ? 'neutral' : 'warning', text: res.message })
    } else if (res.ok) {
      set(notice, null)
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `打开工作区失败：${errorText(err)}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleBotOpen(card: ReviewCard): Promise<void> {
  if (read(busyIds)[card.id]) return
  setBusy(card.id, true)
  setBotOpenFeedback(card.id, null)
  try {
    const res = await plugin.request('card.open', { id: card.id })
    const text = res.message || (res.ok ? '已打开 Bot 对话；请在对话中回复确认' : '打开 Bot 对话失败')
    setBotOpenFeedback(card.id, { tone: botOpenFeedbackTone(res.ok, text), text })
  } catch (err) {
    setBotOpenFeedback(card.id, { tone: 'danger', text: `打开 Bot 对话失败：${errorText(err)}` })
  } finally {
    setBusy(card.id, false)
  }
}

async function handleToggleDetail(card: ReviewCard): Promise<void> {
  if (read(expandedId) === card.id) {
    detailSeq += 1
    set(expandedId, null)
    set(expandedUpdatedAt, 0)
    set(expandedText, '')
    set(loadingDetail, false)
    return
  }
  const reqId = ++detailSeq
  set(expandedId, card.id)
  set(expandedUpdatedAt, card.updatedAt)
  set(expandedText, card.replyPreview)
  set(loadingDetail, true)
  try {
    const res = await plugin.request('card.detail', { id: card.id })
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, res.ok ? res.text : res.error || card.replyPreview || '读取失败')
    }
  } catch (err) {
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, `读取失败：${errorText(err)}`)
    }
  } finally {
    if (detailSeq === reqId) {
      set(loadingDetail, false)
    }
  }
}

async function handleSendReply(card: ReviewCard): Promise<void> {
  const text = read(replyDraft).trim()
  if (!text) return
  setBusy(card.id, true)
  try {
    const res = await plugin.request('card.reply', { id: card.id, text })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(replyingId, null)
      set(replyDraft, '')
      set(notice, null)
      if (card.source && card.source !== 'session') await fetchRuns(false)
    } else {
      set(notice, { tone: 'danger', text: res.message || '发送回复失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `发送回复失败：${errorText(err)}` })
  } finally {
    setBusy(card.id, false)
  }
}

function selectionFromCard(card: ReviewCard): RunSelectionLike {
  return {
    key: card.id,
    host: card.env,
    runId: card.runId || '',
    ...(card.taskId ? { taskId: card.taskId } : {}),
    ...(card.dispatchId ? { dispatchId: card.dispatchId } : {}),
    ...(card.messageId ? { messageId: card.messageId } : {})
  }
}

function selectionFromRow(row: RunRow): RunSelectionLike {
  return {
    key: row.id,
    host: row.host,
    runId: row.runId,
    ...(row.taskId ? { taskId: row.taskId } : {}),
    ...(row.dispatchId ? { dispatchId: row.dispatchId } : {}),
    ...(row.messageId ? { messageId: row.messageId } : {})
  }
}

async function loadRunDetail(
  selection: RunSelectionLike,
  mode: 'latest' | 'history' | 'next' = 'latest',
  dispatchIdOverride?: string
): Promise<void> {
  if (!selection.runId) return
  const key = mode === 'latest' ? selection.key : `${selection.key}:history`
  if (read(runDetailLoading)[key]) return
  setDetailLoading(key, true)
  try {
    const previous = read(runDetails)[key]
    const dispatchId = dispatchIdOverride || selection.dispatchId
    const detail = await plugin.request(
      'runs.detail',
      {
        host: selection.host,
        runId: selection.runId,
        ...(selection.taskId ? { taskId: selection.taskId } : {}),
        ...(dispatchId ? { dispatchId } : {}),
        ...(selection.messageId ? { messageId: selection.messageId } : {}),
        history: mode !== 'latest',
        ...(mode === 'next' && previous?.cursor ? { cursor: previous.cursor } : {})
      },
      { timeoutMs: 60000 }
    )
    const merged =
      mode === 'next' && previous
        ? { ...detail, text: `${previous.text}\n\n${detail.text}` }
        : detail
    set(runDetails, { ...read(runDetails), [key]: merged })
    set(runDetailErrors, { ...read(runDetailErrors), [key]: '' })
  } catch (err) {
    set(runDetailErrors, { ...read(runDetailErrors), [key]: errorText(err) })
  } finally {
    setDetailLoading(key, false)
  }
}

function toggleRunExpanded(key: string, selection?: RunSelectionLike): void {
  const current = read(runExpanded)
  const next = !current[key]
  set(runExpanded, { ...current, [key]: next })
  if (next && selection && !read(runDetails)[selection.key]) {
    void loadRunDetail(selection, 'latest')
  }
}

async function handleRunAction(
  selection: RunSelectionLike,
  kind: RunActionKind,
  text?: string
): Promise<void> {
  const busyKey = runActionBusyKey(selection.key, kind)
  if (read(busyIds)[busyKey]) return
  const replyText = kind === 'reply' ? (text || '').trim() : text
  if (kind === 'reply' && !replyText) {
    const message = '请输入回复内容'
    setRunActionFeedback(selection.key, { tone: 'warning', text: message })
    set(notice, { tone: 'warning', text: message })
    return
  }
  setRunActionFeedback(selection.key, null)
  setBusy(busyKey, true)
  try {
    const res = await plugin.request(
      'runs.action',
      {
        host: selection.host,
        runId: selection.runId,
        ...(selection.taskId ? { taskId: selection.taskId } : {}),
        ...(selection.dispatchId ? { dispatchId: selection.dispatchId } : {}),
        ...(selection.messageId ? { messageId: selection.messageId } : {}),
        kind,
        ...(replyText ? { text: replyText } : {})
      },
      { timeoutMs: 60000 }
    )
    if (res.snapshot) applySnapshot(res.snapshot)
    const baseMessage = res.message || (res.ok ? runActionSuccessText(kind) : '操作失败')
    const feedbackText = res.ok && res.receipt ? `${baseMessage}（已收到回执）` : baseMessage
    setRunActionFeedback(selection.key, {
      tone: runActionFeedbackTone(res.ok, kind, feedbackText),
      text: feedbackText
    })
    if (res.ok) {
      if (res.receipt) {
        set(notice, { tone: 'neutral', text: feedbackText })
      } else if (res.message) {
        set(notice, { tone: 'neutral', text: res.message })
      } else {
        set(notice, null)
      }
      if (kind === 'reply') {
        set(runReplyKey, null)
        set(runReplyDraft, '')
        await fetchRuns(false)
      }
    } else {
      set(notice, { tone: 'danger', text: baseMessage })
    }
  } catch (err) {
    const message = `操作失败：${errorText(err)}`
    setRunActionFeedback(selection.key, { tone: 'danger', text: message })
    set(notice, { tone: 'danger', text: message })
  } finally {
    setBusy(busyKey, false)
  }
}

function messageStatusLabel(message: MessageView): string {
  if (message.replied) return '已回复'
  const readLabel = message.unread ? '未读' : '已读'
  const delivered = message.delivered ? '已送达' : '待送达'
  return `${readLabel} · ${delivered}`
}

function runTicketLabel(status: string): { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } {
  switch (status) {
    case 'blocked':
      return { text: '阻塞', tone: 'danger' }
    case 'failed':
      return { text: '失败', tone: 'danger' }
    case 'overdue-pending':
      return { text: '到期复查', tone: 'danger' }
    case 'pending':
      return { text: '待复查', tone: 'neutral' }
    case 'ready':
      return { text: '就绪', tone: 'success' }
    case 'dispatched':
      return { text: '已派发', tone: 'accent' }
    case 'cancelled':
      return { text: '已取消', tone: 'neutral' }
    case 'completed':
      return { text: '已完成', tone: 'success' }
    case 'unanswered':
      return { text: '待回复', tone: 'warning' }
    case 'no-router':
      return { text: '无 Router', tone: 'warning' }
    default:
      return { text: status || '未知', tone: 'neutral' }
  }
}

function cardTicketLabel(card: ReviewCard): { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' } {
  if (card.lost) return { text: '已失联', tone: 'neutral' }
  if (card.overdue) return { text: '到期复查', tone: 'danger' }
  if (card.ticketStatus) return runTicketLabel(card.ticketStatus)
  if (card.needsDecision) return { text: '需你拍板', tone: 'danger' }
  return { text: '待审查', tone: 'warning' }
}

function sourceLabel(card: ReviewCard): string | null {
  if (card.source === 'task') return '工单'
  if (card.source === 'message') return '消息'
  if (card.source === 'run') return 'Run'
  return null
}

export function setup(ctx: PanelContext): void {
  set(quickView, 'all')
  set(runBadge, null)
  set(runSectionOpen, false)
  set(runStatus, ALL)
  set(runShowHistory, false)
  ctx.subscriptions.push(
    plugin.on('board.changed', (snap) => {
      applySnapshot(snap)
    })
  )
  ctx.subscriptions.push(plugin.on('runs.scan.done', (result) => set(runScanResult, result)))
  ctx.subscriptions.push(plugin.on('runs.doctor.done', (report) => set(runDoctorReport, report)))
  ctx.subscriptions.push(
    plugin.on('runs.changed', (snapshot) => {
      set(runBoardBase, snapshot)
      if (!read(runQuery).trim()) set(runBoard, snapshot)
    })
  )
  ctx.subscriptions.push({
    dispose: () => {
      clearTimeout(searchTimer)
    }
  })
  void fetchBoard(true)
  void fetchRuns(false)
  void fetchDoctor(false)
}

function RunDetailView({ selection }: { selection: RunSelectionLike }) {
  const detailKey = selection.key
  const historyKey = `${selection.key}:history`
  const detail = read(runDetails)[detailKey]
  const history = read(runDetails)[historyKey]
  const loading = Boolean(read(runDetailLoading)[detailKey])
  const historyLoading = Boolean(read(runDetailLoading)[historyKey])
  const error = read(runDetailErrors)[detailKey]
  const historyError = read(runDetailErrors)[historyKey]
  const expanded = read(runExpanded)
  const historyOpen = Boolean(expanded[historyKey])
  const messagesOpen = Boolean(expanded[`${detailKey}:messages`]) || (detail?.messages.length ?? 0) <= 3
  const busy = runActionBusyState(selection.key)
  const feedback = runActionFeedbackView(selection, busy)

  if (loading && !detail) {
    return (
      <Stack gap="xs">
        {feedback}
        <Row gap="xs" align="center">
          <Spinner label="读取详情" />
          <Text size="xs" muted>
            正在读取 Run / 工单详情…
          </Text>
        </Row>
      </Stack>
    )
  }
  if (error && !detail) {
    return (
      <Stack gap="xs">
        {feedback}
        <Callout tone="danger">{error}</Callout>
      </Stack>
    )
  }
  if (!detail) {
    return (
      <Stack gap="xs">
        {feedback}
        <Button size="xs" variant="ghost" onPress={() => void loadRunDetail(selection, 'latest')}>
          加载详情
        </Button>
      </Stack>
    )
  }

  return (
    <Stack gap="xs">
      {feedback}
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" muted>
          Run {detail.runId} · Router {detail.run.handle || '未绑定'} · {detail.run.hostName}
        </Text>
        <Row gap="xs">
          <Button size="xs" variant="ghost" disabled={loading} onPress={() => void loadRunDetail(selection, 'latest')}>
            刷新详情
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={historyLoading}
            onPress={() => {
              const next = !historyOpen
              set(runExpanded, { ...read(runExpanded), [historyKey]: next })
              if (next && !history) void loadRunDetail(selection, 'history')
            }}
          >
            {historyOpen ? '收起执行历史' : '查看执行历史'}
          </Button>
        </Row>
      </Row>

      {detail.task?.blockedQuestion && (
        <Callout tone="warning" title="阻塞问题">
          <Text size="xs">{detail.task.blockedQuestion}</Text>
        </Callout>
      )}
      {detail.task?.dependencies?.length ? (
        <Text size="xs" tone="warning">
          未完成依赖：{detail.task.dependencies.join('、')}
        </Text>
      ) : null}

      {detail.spec ? (
        <Stack gap="xs">
          <Text size="xs" weight="semibold">
            Spec
          </Text>
          <Box padding="xs" background="muted" radius="sm" maxHeight={160} scroll="y">
            <Text size="xs">{detail.spec.slice(0, 16000)}</Text>
          </Box>
          {detail.spec.length > 16000 ? (
            <Text size="xs" tone="warning">
              内容超过 16000 字，已截断显示；原始记录未改动。
            </Text>
          ) : null}
        </Stack>
      ) : null}

      {detail.result ? (
        <Stack gap="xs">
          <Text size="xs" weight="semibold">
            Result
          </Text>
          <Box padding="xs" background="muted" radius="sm" maxHeight={160} scroll="y">
            <Text size="xs">{detail.result.slice(0, 16000)}</Text>
          </Box>
          {detail.result.length > 16000 ? (
            <Text size="xs" tone="warning">
              内容超过 16000 字，已截断显示；原始记录未改动。
            </Text>
          ) : null}
        </Stack>
      ) : null}

      <Stack gap="xs">
        <Text size="xs" weight="semibold">
          执行者会话
        </Text>
        <Text size="xs" muted>
          {detail.workers.length > 0
            ? `派发 ${detail.dispatchId || detail.workers[0].dispatchId} · ${detail.workers.length} 个执行记录`
            : '尚无执行者会话'}
        </Text>
        {detail.workers.length > 1 ? (
          <Row gap="xs" wrap>
            {detail.workers.map((worker) => (
              <Button
                key={worker.dispatchId}
                size="xs"
                variant={worker.dispatchId === detail.dispatchId ? 'outline' : 'ghost'}
                onPress={() => void loadRunDetail(selection, 'latest', worker.dispatchId)}
              >
                {worker.agent || 'Agent'} · {worker.dispatchId.slice(-8)}
              </Button>
            ))}
          </Row>
        ) : null}
        <Text size="xs" muted>
          {detail.source}
          {detail.limited ? ' · 部分记录' : ''}
        </Text>
        <Box padding="xs" background="muted" radius="sm" maxHeight={220} scroll="y">
          <Text size="xs">{detail.text}</Text>
        </Box>
        {detail.warnings.map((warning, index) => (
          <Text key={index} size="xs" tone="warning">
            {warning}
          </Text>
        ))}
      </Stack>

      {historyOpen ? (
        <Stack gap="xs">
          <Text size="xs" weight="semibold">
            执行历史
          </Text>
          {historyError ? <Callout tone="danger">{historyError}</Callout> : null}
          {historyLoading && !history ? (
            <Spinner label="读取执行历史" />
          ) : history ? (
            <>
              <Text size="xs" muted>
                {history.source}
                {history.limited ? ' · 部分记录' : ''}
              </Text>
              <Box padding="xs" background="muted" radius="sm" maxHeight={220} scroll="y">
                <Text size="xs">{history.text}</Text>
              </Box>
              {history.warnings.map((warning, index) => (
                <Text key={index} size="xs" tone="warning">
                  {warning}
                </Text>
              ))}
              {history.cursor ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={historyLoading}
                  onPress={() => void loadRunDetail(selection, 'next')}
                >
                  读取后续记录
                </Button>
              ) : null}
            </>
          ) : (
            <Button size="xs" variant="ghost" onPress={() => void loadRunDetail(selection, 'history')}>
              加载执行历史
            </Button>
          )}
        </Stack>
      ) : null}

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Text size="xs" weight="semibold">
            Router / Executor 往来消息（{detail.messages.length}）
          </Text>
          <Button
            size="xs"
            variant="ghost"
            onPress={() =>
              set(runExpanded, { ...read(runExpanded), [`${detailKey}:messages`]: !messagesOpen })
            }
          >
            {messagesOpen ? '收起' : '展开'}
          </Button>
        </Row>
        {messagesOpen ? (
          detail.messages.length === 0 ? (
            <Text size="xs" muted>
              暂无往来消息。
            </Text>
          ) : (
            <Stack gap="xs">
              {detail.messages.slice(0, 50).map((message) => (
                <Box key={message.id} direction="column" gap="xs" padding="xs" background="muted" radius="sm">
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Text size="xs" weight="medium" truncate>
                      {message.subject || '(无主题)'}
                    </Text>
                    <Badge tone={message.replied ? 'success' : message.unread ? 'warning' : 'neutral'}>
                      {messageStatusLabel(message)}
                    </Badge>
                  </Row>
                  <Text size="xs" muted>
                    {message.from || '?'} → {message.to || '?'} · {message.type || 'status'}
                    {message.createdAt ? ` · ${message.createdAt}` : ''}
                  </Text>
                  <Box padding="xs" background="card" radius="sm" maxHeight={140} scroll="y">
                    <Text size="xs">{message.body.slice(0, 8000)}</Text>
                  </Box>
                </Box>
              ))}
              {detail.messages.length > 50 ? (
                <Text size="xs" muted>
                  仅展示前 50 条往来消息（共 {detail.messages.length} 条）。
                </Text>
              ) : null}
            </Stack>
          )
        ) : null}
      </Stack>
    </Stack>
  )
}

function BotNeedsYouCardView({ card }: { card: ReviewCard }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const isExpanded = Boolean(read(runExpanded)[card.id])
  const feedback = read(botOpenFeedback)[card.id]
  const decisions = card.questionDecisions || []
  const questionText = card.questionText || card.questionGist || ''
  const gist = card.questionGist || card.questionText || ''
  return (
    <Box direction="column" gap="xs" padding="sm" border="danger" radius="md" background="card">
      <Row justify="between" align="center" gap="xs">
        <Text weight="semibold" truncate>
          {card.title}
        </Text>
        <Row gap="xs" align="center">
          <Badge tone="danger">Needs you</Badge>
          <Badge tone="neutral">{card.botName || 'Bot'}</Badge>
          {card.itemNumber !== undefined ? <Badge tone="neutral">#{card.itemNumber}</Badge> : null}
        </Row>
      </Row>
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" muted>
          {card.hostName} / Bot {card.botName || '未知'}
          {card.itemOwner ? ` / 归属 ${card.itemOwner}` : ''}
          {card.itemChatTitle ? ` / ${card.itemChatTitle}` : ''}
        </Text>
        {card.updatedAt > 0 ? (
          <Text size="xs" muted>
            <RelativeTime at={card.updatedAt} muted />
          </Text>
        ) : null}
      </Row>
      {questionText ? (
        <Text size="sm" weight="medium">
          {questionText}
        </Text>
      ) : null}
      {gist && gist !== questionText ? (
        <Text size="xs" muted>
          {gist}
        </Text>
      ) : null}
      {card.itemDescription ? (
        <Text size="xs" muted>
          {card.itemDescription.length > 240
            ? `${card.itemDescription.slice(0, 240)}...`
            : card.itemDescription}
        </Text>
      ) : null}
      {decisions.map((decision, decisionIndex) => (
        <Stack key={decisionIndex} gap="xs">
          {decision.question && decision.question !== questionText ? (
            <Text size="xs" muted>
              {decision.question}
            </Text>
          ) : null}
          {decision.replies.length > 0 ? (
            <Row gap="xs" wrap>
              {decision.replies.map((reply, replyIndex) => (
                <Badge key={replyIndex} tone={reply.recommended ? 'success' : 'neutral'}>
                  {reply.recommended ? '推荐 · ' : ''}
                  {reply.label}
                </Badge>
              ))}
            </Row>
          ) : null}
        </Stack>
      ))}
      <Row gap="xs" wrap align="center">
        <Button
          size="xs"
          tone="danger"
          variant="solid"
          icon="open-external"
          disabled={isBusy}
          onPress={() => void handleBotOpen(card)}
        >
          {isBusy ? '打开中…' : '去处理'}
        </Button>
        <Button size="xs" variant="ghost" onPress={() => toggleRunExpanded(card.id)}>
          {isExpanded ? '收起详情' : '详情'}
        </Button>
        <Text size="xs" muted>
          在 Bot 对话中回复/处理后，下一次刷新会自动消失
        </Text>
      </Row>
      {feedback ? (
        <Callout
          tone={feedback.tone}
          icon={
            feedback.tone === 'danger'
              ? 'error'
              : feedback.tone === 'success'
                ? 'check'
                : feedback.tone === 'warning'
                  ? 'warning'
                  : 'info'
          }
        >
          <Text size="xs">{feedback.text}</Text>
        </Callout>
      ) : null}
      {isExpanded ? (
        <Box direction="column" gap="xs" padding="xs" background="muted" radius="sm">
          {card.questionGist && card.questionText && card.questionGist !== card.questionText ? (
            <Row gap="xs" align="start" wrap>
              <Text size="xs" weight="semibold">
                问题摘要：
              </Text>
              <Text size="xs">{card.questionGist}</Text>
            </Row>
          ) : null}
          {card.questionText ? (
            <Row gap="xs" align="start" wrap>
              <Text size="xs" weight="semibold">
                完整问题：
              </Text>
              <Text size="xs">{card.questionText}</Text>
            </Row>
          ) : null}
          {card.itemDescription ? (
            <Box padding="xs" background="card" radius="sm" maxHeight={180} scroll="y">
              <Text size="xs">{card.itemDescription.slice(0, 8000)}</Text>
            </Box>
          ) : null}
          {decisions.length > 0 ? (
            <Stack gap="xs">
              {decisions.map((decision, decisionIndex) => (
                <Box key={decisionIndex} direction="column" gap="xs" padding="xs" background="card" radius="sm">
                  <Text size="xs" weight="semibold">
                    {decision.question || '请选择'}
                    {decision.multi ? '（可多选）' : ''}
                  </Text>
                  {decision.replies.map((reply, replyIndex) => (
                    <Row key={replyIndex} gap="xs" align="center" wrap>
                      <Badge tone={reply.recommended ? 'success' : 'neutral'}>
                        {reply.recommended ? '推荐' : '选项'}
                      </Badge>
                      <Text size="xs">{reply.label}</Text>
                      {reply.detail ? (
                        <Text size="xs" muted>
                          {reply.detail}
                        </Text>
                      ) : null}
                    </Row>
                  ))}
                </Box>
              ))}
            </Stack>
          ) : null}
          {card.itemLinks && card.itemLinks.length > 0 ? (
            <Stack gap="xs">
              <Text size="xs" weight="semibold">
                关联
              </Text>
              {card.itemLinks.slice(0, 8).map((link, index) => (
                <Text key={index} size="xs" muted>
                  {link.kind ? `${link.kind} · ` : ''}
                  {link.title || link.ref}
                </Text>
              ))}
            </Stack>
          ) : null}
          <Text size="xs" muted>
            对话：{card.itemChatTitle || card.itemChatKind || 'Bot 对话'}
            {card.itemChatId ? `（${card.itemChatId}）` : ''}
            {card.questionEventId ? ` · 事件 ${card.questionEventId}` : ''}
          </Text>
        </Box>
      ) : null}
    </Box>
  )
}

function ReviewCardView({ card, showLastReply }: { card: ReviewCard; showLastReply: boolean }) {
  const isReplying = read(replyingId) === card.id
  const isExpanded = read(expandedId) === card.id
  const detail = read(expandedText)
  const detailLoading = read(loadingDetail)
  const draft = read(replyDraft)
  const displayTime = card.reviewSinceAt ?? card.updatedAt
  const isRunCard = Boolean(card.source && card.source !== 'session')
  const selection = isRunCard ? selectionFromCard(card) : null
  const runBusy = selection ? runActionBusyState(selection.key) : null
  const isBusy = Boolean(read(busyIds)[card.id]) || Boolean(runBusy?.any)
  const runCardExpanded = selection ? Boolean(read(runExpanded)[selection.key]) : false
  const status = cardTicketLabel(card)
  const source = sourceLabel(card)
  const canReply = card.kind === 'chat' || card.source === 'message'

  return (
    <Box
      direction="column"
      gap="xs"
      padding="sm"
      border={card.needsDecision ? 'danger' : 'warning'}
      radius="md"
      background="card"
    >
      <Row justify="between" align="center" gap="xs">
        <Text weight="semibold" truncate>
          {card.title}
        </Text>
        <Row gap="xs" align="center">
          {source ? <Badge tone="neutral">{source}</Badge> : null}
          {card.isBotChat ? <Badge tone="neutral">Bot</Badge> : null}
          <Badge tone={status.tone}>{status.text}</Badge>
        </Row>
      </Row>

      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" muted>
          {card.hostName} / {card.workspace} / {agentLabel(card.agent)}
          {card.runName ? ` / ${card.runName}` : ''}
        </Text>
        {displayTime > 0 ? (
          <Text size="xs" muted>
            <RelativeTime at={displayTime} muted />
          </Text>
        ) : null}
      </Row>

      {card.reviewDate ? (
        <Text size="xs" tone={card.overdue ? 'danger' : 'warning'}>
          复查日期：{card.reviewDate}
          {card.overdue ? '（已过期）' : ''}
        </Text>
      ) : null}

      {card.dependencies?.length ? (
        <Text size="xs" tone="warning">
          未完成依赖：{card.dependencies.join('、')}
        </Text>
      ) : null}

      {showLastReply && (isExpanded || card.replyPreview) ? (
        isExpanded && !isRunCard ? (
          <Box direction="column" gap="xs" padding="xs" background="muted" radius="sm" maxHeight={260} scroll="y">
            {detailLoading ? <Spinner label="读取完整回复" /> : <Markdown content={detail} />}
          </Box>
        ) : (
          <Text size="xs" muted>
            {card.replyPreview}
          </Text>
        )
      ) : null}

      <Row gap="xs" wrap align="center">
        {!isRunCard && !card.needsDecision ? (
          <Button
            size="xs"
            tone="success"
            variant="solid"
            icon="check"
            disabled={isBusy}
            onPress={() => handleComplete(card.id)}
          >
            确认完成
          </Button>
        ) : null}
        {isRunCard && card.bucket !== 'done' ? (
          <Button
            size="xs"
            tone="success"
            variant="solid"
            icon="check"
            disabled={isBusy}
            onPress={() => handleComplete(card.id)}
          >
            确认完成
          </Button>
        ) : null}
        <Button
          size="xs"
          tone={card.needsDecision ? 'danger' : undefined}
          variant={card.needsDecision ? 'solid' : 'outline'}
          icon="open-external"
          disabled={isBusy}
          onPress={() => {
            if (selection) void handleRunAction(selection, 'open')
            else void handleOpen(card.id)
          }}
        >
          {runBusy?.open ? '打开中…' : card.needsDecision ? '去处理' : '去查看'}
        </Button>
        {canReply ? (
          <Button
            size="xs"
            variant="ghost"
            icon="edit"
            disabled={isBusy}
            onPress={() => {
              if (isReplying) {
                set(replyingId, null)
                set(replyDraft, '')
              } else {
                set(replyingId, card.id)
                set(replyDraft, '')
              }
            }}
          >
            {isReplying ? '收起' : '回复'}
          </Button>
        ) : null}
        {isRunCard ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={isBusy}
            onPress={() => selection && toggleRunExpanded(selection.key, selection)}
          >
            {runCardExpanded ? '收起详情' : '详情'}
          </Button>
        ) : showLastReply ? (
          <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => handleToggleDetail(card)}>
            {isExpanded ? '收起摘要' : '看全文'}
          </Button>
        ) : null}
        {isRunCard &&
        card.canReassess &&
        (card.ticketStatus === 'blocked' ||
          card.ticketStatus === 'failed' ||
          card.ticketStatus === 'overdue-pending') ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={isBusy}
            onPress={() => selection && handleRunAction(selection, 'reassess')}
          >
            {runBusy?.reassess ? '重新判断中…' : '交给 Router 重新判断'}
          </Button>
        ) : null}
      </Row>

      {isReplying ? (
        <Row gap="xs" align="center">
          <Box grow>
            <Input
              label="快捷回复"
              labelHidden
              placeholder={card.source === 'message' ? '输入回复并发送给 Router / 执行者' : '输入回复，回车发送'}
              value={draft}
              disabled={isBusy}
              onChange={(val) => set(replyDraft, val)}
              onSubmit={() => handleSendReply(card)}
            />
          </Box>
          <Button
            size="xs"
            tone="accent"
            variant="solid"
            disabled={isBusy || !draft.trim()}
            onPress={() => handleSendReply(card)}
          >
            发送
          </Button>
        </Row>
      ) : null}

      {isRunCard && selection ? runActionFeedbackView(selection, runBusy ?? undefined) : null}
      {isRunCard && selection && runCardExpanded ? <RunDetailView selection={selection} /> : null}
    </Box>
  )
}

function WorkingCardView({ card }: { card: ReviewCard }) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const reviewerTag = card.delegatedReviewerName
    ? card.delegatedReviewerName.length <= 8
      ? `交 ${card.delegatedReviewerName} 审`
      : '交上游主控审'
    : null
  const statusLabel =
    card.activeChildCount > 0 && card.rawState !== 'working'
      ? `等 ${card.activeChildCount} 个子任务`
      : card.waitingForChildren && card.rawState !== 'working'
        ? '子任务收尾中'
        : card.activeChildCount > 0
          ? `进行中 / ${card.activeChildCount} 子任务`
          : reviewerTag ?? '进行中'
  const source = sourceLabel(card)
  return (
    <Box direction="column" gap="xs" padding="sm" border radius="md" background="muted">
      <Row justify="between" align="center" gap="xs">
        <Text weight="medium" truncate>
          {card.title}
        </Text>
        <Row gap="xs" align="center">
          {source ? <Badge tone="neutral">{source}</Badge> : null}
          {card.isBotChat ? <Badge tone="neutral">Bot</Badge> : null}
          <Badge tone="accent">{statusLabel}</Badge>
        </Row>
      </Row>
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" muted>
          {card.hostName} / {card.workspace} / {agentLabel(card.agent)}
          {card.runName ? ` / ${card.runName}` : ''}
          {card.updatedAt > 0 ? ' / ' : ''}
          {card.updatedAt > 0 ? <RelativeTime at={card.updatedAt} muted /> : null}
        </Text>
        <Button size="xs" variant="ghost" icon="open-external" disabled={isBusy} onPress={() => handleOpen(card.id)}>
          去查看
        </Button>
      </Row>
    </Box>
  )
}

function runOpenTooltip(row: RunRow): string {
  const workerEnded = Boolean(
    row.worker
      ? workerWindowEnded(row.worker)
      : row.run.workers.length > 0 && row.run.workers.every((candidate) => workerWindowEnded(candidate))
  )
  if (row.lost || workerEnded) {
    return '执行窗口已结束/已释放，无法跳转到原窗口；可查看详情或确认完成'
  }
  if (row.host !== 'local') {
    return '尝试定位远端执行窗口或工作区；远端为 headless 或窗口不可用时将给出真实原因'
  }
  return '打开执行者窗口或工作区'
}

function runRowView(row: RunRow) {
  const selection = selectionFromRow(row)
  const busy = runActionBusyState(selection.key)
  const isBusy = busy.any
  const expanded = Boolean(read(runExpanded)[selection.key])
  const isReplying = read(runReplyKey) === selection.key
  const draft = read(runReplyDraft)
  const ticket = row.confirmed
    ? { text: '已确认', tone: 'success' as const }
    : row.lost
      ? { text: '已失联', tone: 'neutral' as const }
      : runTicketLabel(row.ticketStatus)
  const kindLabel = row.kind === 'task' ? '工单' : row.kind === 'message' ? '消息' : 'Run'
  const updatedMs = Date.parse(row.updatedAt || '')
  const canReply = row.kind === 'message' && row.section !== 'history'
  return (
    <Box
      key={selection.key}
      direction="column"
      gap="xs"
      padding="sm"
      border={row.section === 'attention' ? (row.ticketStatus === 'blocked' || row.ticketStatus === 'failed' || row.overdue ? 'danger' : 'warning') : row.section === 'history' ? true : true}
      radius="md"
      background={row.section === 'history' ? 'muted' : 'card'}
    >
      <Row justify="between" align="center" gap="xs">
        <Text weight="semibold" truncate>
          {row.title}
        </Text>
        <Row gap="xs" align="center">
          <Badge tone="neutral">{kindLabel}</Badge>
          {row.unread ? <Badge tone="warning">未读</Badge> : null}
          <Badge tone={ticket.tone}>{ticket.text}</Badge>
        </Row>
      </Row>
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" muted>
          {row.hostName} / {row.runName} / {row.workspaceName || '未分组工作区'} / {row.projectName || '未分配项目'} /{' '}
          {agentLabel(row.agent)}
        </Text>
        {Number.isFinite(updatedMs) && updatedMs > 0 ? (
          <Text size="xs" muted>
            <RelativeTime at={updatedMs} muted />
          </Text>
        ) : null}
      </Row>
      {row.summary ? (
        <Text size="xs" muted>
          {row.summary}
        </Text>
      ) : null}
      {row.reviewDate ? (
        <Text size="xs" tone={row.overdue ? 'danger' : 'warning'}>
          复查日期：{row.reviewDate}
          {row.overdue ? '（已过期）' : ''}
        </Text>
      ) : null}
      {row.dependencies.length > 0 ? (
        <Text size="xs" tone="warning">
          未完成依赖：{row.dependencies.join('、')}
        </Text>
      ) : null}
      <Row gap="xs" wrap align="center">
        <Button
          size="xs"
          variant={expanded ? 'outline' : 'ghost'}
          disabled={isBusy}
          onPress={() => toggleRunExpanded(selection.key, selection)}
        >
          {expanded ? '收起详情' : '详情'}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          icon="open-external"
          tooltip={runOpenTooltip(row)}
          disabled={isBusy}
          onPress={() => void handleRunAction(selection, 'open')}
        >
          {busy.open ? '打开中…' : '打开'}
        </Button>
        {row.section !== 'history' ? (
          <Button
            size="xs"
            tone="success"
            variant="outline"
            disabled={isBusy}
            onPress={() => void handleComplete(selection.key)}
          >
            {busy.complete ? '确认中…' : '确认完成'}
          </Button>
        ) : null}
        {row.canReassess && row.section === 'attention' ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={isBusy}
            onPress={() => void handleRunAction(selection, 'reassess')}
          >
            {busy.reassess ? '重新判断中…' : '交给 Router 重新判断'}
          </Button>
        ) : null}
        {canReply ? (
          <Button
            size="xs"
            variant="ghost"
            icon="edit"
            disabled={isBusy}
            onPress={() => {
              if (isReplying) {
                set(runReplyKey, null)
                set(runReplyDraft, '')
              } else {
                set(runReplyKey, selection.key)
                set(runReplyDraft, '')
              }
            }}
          >
            {isReplying ? '收起' : '回复'}
          </Button>
        ) : null}
      </Row>
      {isReplying ? (
        <Row gap="xs" align="center">
          <Box grow>
            <Input
              label="回复消息"
              labelHidden
              placeholder="输入回复并发送给 Router / 执行者"
              value={draft}
              disabled={isBusy}
              onChange={(val) => set(runReplyDraft, val)}
              onSubmit={() => void handleRunAction(selection, 'reply', read(runReplyDraft))}
            />
          </Box>
          <Button
            size="xs"
            tone="accent"
            variant="solid"
            disabled={isBusy || !draft.trim()}
            onPress={() => void handleRunAction(selection, 'reply', read(runReplyDraft))}
          >
            {busy.reply ? '发送中…' : '发送'}
          </Button>
        </Row>
      ) : null}
      {runActionFeedbackView(selection, busy)}
      {expanded ? <RunDetailView selection={selection} /> : null}
    </Box>
  )
}

function doctorSummaryText(
  report: DoctorReport | null,
  snapshotDoctor: BoardSnapshot['doctor'] | undefined,
  busy: boolean,
  error: string
): string {
  if (error) return `Doctor 失败：${error}`
  if (busy) return '正在诊断控制面…'
  if (report) {
    const versions = [report.cliVersion ? `CLI ${report.cliVersion}` : '', report.runtimeVersion ? `Runtime ${report.runtimeVersion}` : '']
      .filter(Boolean)
      .join(' · ')
    return `${report.ok ? '控制面正常' : '控制面异常'}${versions ? ` · ${versions}` : ''}`
  }
  if (snapshotDoctor) {
    const versions = [
      snapshotDoctor.cliVersion ? `CLI ${snapshotDoctor.cliVersion}` : '',
      snapshotDoctor.runtimeVersion ? `Runtime ${snapshotDoctor.runtimeVersion}` : ''
    ]
      .filter(Boolean)
      .join(' · ')
    return `${snapshotDoctor.ok ? '控制面正常' : '控制面异常'}${versions ? ` · ${versions}` : ''}`
  }
  return '控制面尚未诊断'
}

function scanSummaryText(
  scan: import('./osaProtocol').ScanResult | null,
  snapshotScan: BoardSnapshot['scan'] | undefined
): string {
  if (scan?.error) return `队列扫描失败：${scan.error}`
  if (scan) {
    const summary = scan.summary
    return `最近扫描：阻塞 ${summary.blocked} · 待回复 ${summary.unanswered} · 到期 ${summary.overduePending} · 失败 ${summary.failed} · 无 Router ${summary.noRouter}${
      scan.notificationCount ? ` · 已提醒 ${scan.notificationCount} 次` : ''
    }`
  }
  if (snapshotScan?.error) return `队列扫描失败：${snapshotScan.error}`
  if (snapshotScan) {
    const summary = snapshotScan.summary
    return `最近扫描：阻塞 ${summary.blocked} · 待回复 ${summary.unanswered} · 到期 ${summary.overduePending} · 失败 ${summary.failed} · 无 Router ${summary.noRouter}${
      snapshotScan.notificationCount ? ` · 已提醒 ${snapshotScan.notificationCount} 次` : ''
    }`
  }
  return '尚未运行队列巡检'
}

function RunBoardSection({
  data,
  rows,
  scopeHost,
  scopeWorkspace,
  hostSelectValue,
  workspaceSelectValue,
  hostSelectOptions,
  workspaceSelectOptions,
  mainUrgentCount,
  otherUrgentCount
}: {
  data: BoardSnapshot
  rows: RunRow[]
  scopeHost: string | undefined
  scopeWorkspace: string | null
  hostSelectValue: string
  workspaceSelectValue: string
  hostSelectOptions: Array<{ value: string; label: string }>
  workspaceSelectOptions: Array<{ value: string; label: string }>
  mainUrgentCount: number
  otherUrgentCount: number
}) {
  const displayedBoard = read(runBoard)
  const baseBoard = read(runBoardBase)
  const loadingRuns = read(runLoading)
  const query = read(runQuery)
  const boardData = query.trim() ? displayedBoard : (baseBoard ?? displayedBoard)
  const groupMode = read(runGroup)
  const selectedProject = read(runProject)
  const selectedAgent = read(runAgent)
  const selectedStatus = read(runStatus)
  const scanBusy = read(runScanBusy)
  const scan = read(runScanResult)
  const doctorBusy = read(runDoctorBusy)
  const doctor = read(runDoctorReport)
  const doctorError = read(runDoctorError)
  const quick = read(quickView)
  const cleaning = read(runCleanBusy)
  const badgeFilter = read(runBadge)
  const quickStatus =
    quick === 'urgent'
      ? 'urgent'
      : quick === 'run-pending' || quick === 'review'
        ? 'attention'
        : quick === 'working'
          ? 'active'
          : null
  const quickActive = quickStatus !== null
  const includeHistory = (data.settings.showCompleted || read(runShowHistory)) && !quickActive

  const effective: RunBoardSnapshot = boardData || emptyRunBoardSnapshot(data.refreshedAt)
  const scopeRows = rows.filter((row) =>
    runRowMatchesScope(row, { host: scopeHost, workspace: scopeWorkspace || undefined })
  )
  const headerRows = scopeRows.filter((row) =>
    runRowMatches(row, {
      project: quickActive ? ALL : selectedProject,
      agent: quickActive ? ALL : selectedAgent,
      query: quickActive ? '' : query,
      includeHistory: true
    })
  )
  const headerVisibility = summarizeRunVisibility(headerRows)
  const historyCount = headerVisibility.history.length
  const attentionCount = headerVisibility.pending.length
  const blockedCount = headerVisibility.blocked.length
  const failedCount = headerVisibility.failed.length
  const overdueCount = headerVisibility.overdue.length
  const completedRows = headerVisibility.completed
  const completedCount = completedRows.length
  const activeCount = headerVisibility.active.length
  const runCount = new Set(headerRows.map((row) => `${row.host}::${row.runId}`)).size
  const filteredRows = scopeRows.filter((row) =>
    runRowMatches(row, {
      project: quickActive ? ALL : selectedProject,
      agent: quickActive ? ALL : selectedAgent,
      status: quickActive ? (quickStatus ?? ALL) : selectedStatus,
      query: quickActive ? '' : query,
      includeHistory: quickActive ? false : includeHistory
    })
  )
  const groups = groupRunRows(filteredRows, groupMode)

  const projectOptions = [
    { value: ALL, label: '全部项目' },
    ...Array.from(
      new Map([
        ...effective.projects.map((project) => [project.id, project.name] as const),
        ...scopeRows
          .filter((row) => row.project)
          .map((row) => [row.project, row.projectName || row.project] as const)
      ]).entries()
    ).map(([value, label]) => ({ value, label }))
  ]
  const agentOptions = [
    { value: ALL, label: '全部 Agent' },
    ...Array.from(
      new Map([
        ...effective.agents.map((agent) => [agent.id, agent.name || agent.id] as const),
        ...scopeRows
          .filter((row) => row.agent)
          .map((row) => [row.agent, agentLabel(row.agent)] as const)
      ]).entries()
    ).map(([value, label]) => ({ value, label }))
  ]
  const statusOptions = [
    { value: ALL, label: '全部状态' },
    { value: 'attention', label: '待处理' },
    { value: 'urgent', label: '紧急（阻塞/失败/到期）' },
    { value: 'blocked', label: '阻塞' },
    { value: 'failed', label: '失败' },
    { value: 'overdue-pending', label: '到期复查' },
    { value: 'unanswered', label: '待回复' },
    { value: 'active', label: '活动（待派发/就绪/已派发）' },
    { value: 'ready', label: '就绪' },
    { value: 'pending', label: '待复查' },
    { value: 'dispatched', label: '已派发' },
    { value: 'no-router', label: '无 Router' },
    ...(includeHistory
      ? [
          { value: 'cancelled', label: '已取消' },
          { value: 'completed', label: '已完成' }
        ]
      : [])
  ]
  const groupOptions = [
    { value: 'run', label: '按 Run 分组' },
    { value: 'project', label: '按项目分组' },
    { value: 'workspace', label: '按工作区分组' },
    { value: 'agent', label: '按 Agent 分组' }
  ]
  const completedGroups = groupRunRows(completedRows, groupMode).map((group) => ({
    key: group.key,
    label: group.name,
    count: group.rows.length
  }))
  const completedByKey = new Map(completedGroups.map((group) => [group.key, group.count]))
  const snapshotDoctor = data.doctor
  const snapshotScan = data.scan
  const doctorText = doctorSummaryText(doctor, snapshotDoctor, doctorBusy, doctorError)
  const scanText = scanSummaryText(scan, snapshotScan)
  const doctorErrors = doctor?.errors || snapshotDoctor?.errors || []
  const doctorWarnings = doctor?.warnings || snapshotDoctor?.warnings || []
  const scanItems = scan?.summary.items || []
  const runWarnings = effective.warnings
  const shownTasks = effective.runs.reduce((sum, run) => sum + run.tasks.length, 0)
  const shownMessages = effective.runs.reduce((sum, run) => sum + run.messages.length, 0)
  const shownWorkers = effective.runs.reduce((sum, run) => sum + run.workers.length, 0)
  const statusSelectValue = quickStatus ?? selectedStatus
  const leaveQuickForRunFilter = (): void => {
    if (read(quickView) !== 'all') {
      set(quickView, 'all')
      set(runBadge, null)
      set(runStatus, ALL)
    }
  }
  const emptyTitle =
    quick === 'urgent'
      ? mainUrgentCount > 0
        ? '当前范围没有紧急 Run / 工单'
        : '当前范围没有紧急项'
      : quick === 'run-pending' || quick === 'review'
        ? '当前范围没有待处理的 Run / 工单'
        : quick === 'working'
          ? '当前范围没有运行中的 Run / 工单'
          : '当前范围没有匹配的 Run / 工单'
  const emptyDescription =
    quick === 'urgent'
      ? otherUrgentCount > 0
        ? `其他范围还有 ${otherUrgentCount} 项紧急，可清除主机/工作区筛选查看全部。`
        : '当前主机和工作区范围内没有阻塞、失败或到期复查项。'
      : quick === 'run-pending' || quick === 'review'
        ? '当前主机和工作区范围内没有需要处理的 Run / 工单；可清除范围筛选或运行队列巡检。'
        : quick === 'working'
          ? '当前主机和工作区范围内没有活动或待派发的 Run / 工单。'
          : '可调整搜索词、主机/工作区/项目/Agent/状态筛选，或运行诊断与队列巡检。'

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center" wrap>
          <Heading level={3}>Run / 工单</Heading>
          {attentionCount > 0 ? (
            <Button
              size="xs"
              tone="danger"
              variant={badgeFilter === 'attention' ? 'solid' : 'outline'}
              tooltip="只显示当前待处理 Run / 工单（排除历史）"
              onPress={() => applyRunBadge('attention')}
            >
              待处理 {attentionCount}
            </Button>
          ) : null}
          <Button
            size="xs"
            tone="neutral"
            variant={badgeFilter === 'run' ? 'solid' : 'outline'}
            tooltip="显示全部 Run / 工单：清空状态筛选、展开历史并按 Run 分组"
            onPress={() => applyRunBadge('run')}
          >
            Run {runCount}
          </Button>
          {blockedCount > 0 ? (
            <Button
              size="xs"
              tone="danger"
              variant={badgeFilter === 'blocked' ? 'solid' : 'outline'}
              tooltip="只显示阻塞中的 Run / 工单"
              onPress={() => applyRunBadge('blocked')}
            >
              阻塞 {blockedCount}
            </Button>
          ) : null}
          {failedCount > 0 ? (
            <Button
              size="xs"
              tone="danger"
              variant={badgeFilter === 'failed' ? 'solid' : 'outline'}
              tooltip="只显示失败的 Run / 工单"
              onPress={() => applyRunBadge('failed')}
            >
              失败 {failedCount}
            </Button>
          ) : null}
          {overdueCount > 0 ? (
            <Button
              size="xs"
              tone="danger"
              variant={badgeFilter === 'overdue-pending' ? 'solid' : 'outline'}
              tooltip="只显示已到期待复查的 Run / 工单"
              onPress={() => applyRunBadge('overdue-pending')}
            >
              到期复查 {overdueCount}
            </Button>
          ) : null}
          {completedCount > 0 ? (
            <Button
              size="xs"
              tone="success"
              variant={badgeFilter === 'completed' ? 'solid' : 'outline'}
              tooltip="展开历史并只显示已完成工单"
              onPress={() => applyRunBadge('completed')}
            >
              已完成 {completedCount}
            </Button>
          ) : null}
          {activeCount > 0 ? (
            <Button
              size="xs"
              tone="accent"
              variant={badgeFilter === 'active' ? 'solid' : 'outline'}
              tooltip="只显示活动状态（待派发 / 就绪 / 已派发）的工单"
              onPress={() => applyRunBadge('active')}
            >
              活动 {activeCount}
            </Button>
          ) : null}
          {badgeFilter ? (
            <Button
              size="xs"
              variant="ghost"
              tooltip="清除 Run / 工单徽章筛选并恢复全部"
              onPress={() => restoreRunFilter()}
            >
              清除筛选
            </Button>
          ) : null}
        </Row>
        <Row gap="xs" align="center" wrap>
          <Button
            size="xs"
            variant="outline"
            icon="delete"
            disabled={cleaning}
            tooltip="清理历史与失联工单（不影响进行中、宽限期内任务、Bot 与会话）"
            onPress={() => void handleClean()}
          >
            {cleaning ? '清理中…' : '清理'}
          </Button>
          {data.settings.showCompleted ? (
            <Badge tone="neutral">已显示历史</Badge>
          ) : (
            <Button
              size="xs"
              variant="outline"
              onPress={() => {
                const next = !read(runShowHistory)
                set(runShowHistory, next)
                if (next) {
                  void fetchRuns(true, undefined, true)
                } else {
                  if (read(runStatus) === 'completed') set(runStatus, ALL)
                  if (read(runBadge) === 'run' || read(runBadge) === 'completed') set(runBadge, null)
                }
              }}
            >
              {includeHistory ? '隐藏历史' : `显示历史${historyCount > 0 ? `（${historyCount}）` : ''}`}
            </Button>
          )}
          <IconButton
            icon="refresh"
            label="刷新 Run / 工单"
            tooltip="重新读取 Run / 工单并刷新缓存"
            size="xs"
            variant="ghost"
            onPress={() => void fetchRuns(true)}
          />
        </Row>
      </Row>

      <Collapsible title="队列巡检与 Doctor" defaultOpen={false}>
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs" muted>
              {doctorText}
            </Text>
            <Button size="xs" variant="outline" disabled={doctorBusy} onPress={() => void fetchDoctor(true)}>
              {doctorBusy ? '诊断中…' : '运行诊断'}
            </Button>
          </Row>

          {doctor ? (
            <Stack gap="xs">
              <Text size="xs" muted>
                manifest {doctor.manifest.version} · engines {doctor.manifest.engines}（
                {doctor.manifest.compatible ? '兼容' : '不兼容'}） · bundle{' '}
                {doctor.bundle.applicable ? (doctor.bundle.ok ? '完整' : '异常') : '不适用'} · storage schema{' '}
                {doctor.storage.schemaVersion}/{doctor.storage.supported}
                {doctor.storage.readOnly ? '（只读）' : ''} · host API{' '}
                {doctor.host.api ? `${doctor.host.api.major}.${doctor.host.api.minor}` : '未知'}（缺失{' '}
                {doctor.host.missing.length}）
              </Text>
              {doctorErrors.slice(0, 3).map((error, index) => (
                <Text key={`de-${index}`} size="xs" tone="danger">
                  {error}
                </Text>
              ))}
              {doctorWarnings.slice(0, 3).map((warning, index) => (
                <Text key={`dw-${index}`} size="xs" tone="warning">
                  {warning}
                </Text>
              ))}
            </Stack>
          ) : snapshotDoctor && (snapshotDoctor.errors.length > 0 || snapshotDoctor.warnings.length > 0) ? (
            <Stack gap="xs">
              {snapshotDoctor.errors.slice(0, 2).map((error, index) => (
                <Text key={`sde-${index}`} size="xs" tone="danger">
                  {error}
                </Text>
              ))}
              {snapshotDoctor.warnings.slice(0, 2).map((warning, index) => (
                <Text key={`sdw-${index}`} size="xs" tone="warning">
                  {warning}
                </Text>
              ))}
            </Stack>
          ) : null}

          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs" muted>
              {scanText}
            </Text>
            <Button size="xs" variant="outline" disabled={scanBusy} onPress={() => void handleScanNow()}>
              {scanBusy ? '扫描中…' : '立即扫描'}
            </Button>
          </Row>

          {scanItems.length > 0 ? (
            <Stack gap="xs">
              {scanItems.slice(0, 5).map((item) => (
                <Text key={item.key} size="xs" muted>
                  · {item.title}
                  {item.detail ? `：${item.detail}` : ''}
                </Text>
              ))}
              {scan?.summary.itemsTruncated || scanItems.length > 5 ? (
                <Text size="xs" muted>
                  另有 {Math.max(0, scan!.summary.total - 5)} 项巡检发现，详见卡片与 Run 列表。
                </Text>
              ) : null}
            </Stack>
          ) : null}
        </Stack>
      </Collapsible>

      {effective.cache?.truncated ? (
        <Callout tone="warning" title="缓存已裁剪（已优先保留待处理项）">
          <Text size="xs">
            显示 {effective.runs.length} / 共{' '}
            {effective.runs.length + (effective.cache.omittedRuns ?? 0)} 个 Run、
            {shownTasks} / 共 {shownTasks + (effective.cache.omittedTasks ?? 0)} 个任务、
            {shownMessages} / 共 {shownMessages + (effective.cache.omittedMessages ?? 0)} 条消息、
            {shownWorkers} / 共 {shownWorkers + (effective.cache.omittedWorkers ?? 0)} 个执行记录
            {effective.cache.omittedWorkspaces
              ? `；另有 ${effective.cache.omittedWorkspaces} 个工作区已省略`
              : ''}
            。
          </Text>
        </Callout>
      ) : null}

      {runWarnings.length > 0 && data.warnings.length === 0 ? (
        <Callout tone="warning" title="部分主机 Run / 工单读取异常">
          <Stack gap="xs">
            {runWarnings.slice(0, 4).map((warning, index) => (
              <Text key={index} size="xs">
                {warning}
              </Text>
            ))}
          </Stack>
        </Callout>
      ) : null}

      <Box>
        <Input
          type="search"
          label="搜索 Run / 工单"
          labelHidden
          placeholder="搜索任务标题、spec、result、消息正文…"
          value={query}
          maxLength={500}
          onChange={(value) => {
            leaveQuickForRunFilter()
            set(runQuery, value)
            if (searchTimer) clearTimeout(searchTimer)
            searchTimer = setTimeout(() => {
              void fetchRuns(false)
            }, 300)
          }}
          onSubmit={() => void fetchRuns(false)}
        />
      </Box>

      <Row gap="xs" wrap align="center">
        <Box grow minWidth={0}>
          <Select
            label="Run 筛选主机"
            labelHidden
            value={hostSelectValue}
            options={hostSelectOptions}
            onChange={(value) => {
              set(hostFilter, value)
              set(notice, null)
            }}
          />
        </Box>
        <Box grow minWidth={0}>
          <Select
            label="Run 筛选工作区"
            labelHidden
            value={workspaceSelectValue}
            options={workspaceSelectOptions}
            onChange={(value) => {
              set(workspaceFilter, value)
              set(notice, null)
            }}
          />
        </Box>
        <Box grow minWidth={0}>
          <Select
            label="Run 筛选项目"
            labelHidden
            value={selectedProject}
            options={projectOptions}
            onChange={(value) => {
              leaveQuickForRunFilter()
              set(runProject, value)
            }}
          />
        </Box>
        <Box grow minWidth={0}>
          <Select
            label="Run 筛选 Agent"
            labelHidden
            value={selectedAgent}
            options={agentOptions}
            onChange={(value) => {
              leaveQuickForRunFilter()
              set(runAgent, value)
            }}
          />
        </Box>
        <Box grow minWidth={0}>
          <Select
            label="Run 筛选状态"
            labelHidden
            value={statusSelectValue}
            options={statusOptions}
            onChange={(value) => {
              leaveQuickForRunFilter()
              set(runStatus, value)
              set(runBadge, badgeKeyForRunStatus(value))
            }}
          />
        </Box>
        <Box grow minWidth={0}>
          <Select
            label="Run 分组"
            labelHidden
            value={groupMode}
            options={groupOptions}
            onChange={(value) => {
              set(runGroup, value as RunGroupMode)
              if (value !== 'run' && read(runBadge) === 'run') set(runBadge, null)
            }}
          />
        </Box>
      </Row>

      {quickActive ? (
        <Text size="xs" muted>
          {quick === 'urgent'
            ? `当前视图：本范围显示 ${filteredRows.length} 项紧急 Run / 工单 + ${mainUrgentCount} 项主区紧急卡片`
            : quick === 'working'
              ? `当前视图：本范围显示 ${filteredRows.length} 项活动 Run / 工单`
              : `当前视图：本范围显示 ${filteredRows.length} 项待处理 Run / 工单`}
        </Text>
      ) : null}

      {completedCount > 0 ? (
        <Text size="xs" muted>
          已完成统计：{completedCount} 项
          {completedGroups.length > 0
            ? `（${completedGroups
                .slice(0, 6)
                .map((group) => `${group.label} ${group.count}`)
                .join(' · ')}${completedGroups.length > 6 ? ' · …' : ''}）`
            : ''}
        </Text>
      ) : null}

      {loadingRuns && !boardData ? (
        <Row gap="xs" align="center">
          <Spinner label="加载 Run / 工单" />
          <Text size="xs" muted>
            正在读取 Run / 工单…
          </Text>
        </Row>
      ) : groups.length === 0 ? (
        <EmptyState
          icon="layers"
          title={emptyTitle}
          description={emptyDescription}
        />
      ) : (
        <Stack gap="md">
          {groups.map((group) => {
            const completed = completedByKey.get(group.key) || 0
            return (
              <Stack key={group.key} gap="xs">
                <Row justify="between" align="center" gap="xs">
                  <Text size="xs" weight="semibold" truncate>
                    {group.name}
                  </Text>
                  <Text size="xs" muted>
                    {group.rows.length} 项
                    {completed > 0 ? ` · 已完成 ${completed}` : ''}
                  </Text>
                </Row>
                <Stack gap="xs">{group.rows.map((row) => runRowView(row))}</Stack>
              </Stack>
            )
          })}
        </Stack>
      )}

      {effective.more ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={loadingRuns}
          onPress={() => {
            const next = read(runLimit) + 40
            set(runLimit, next)
            void fetchRuns(true, next)
          }}
        >
          加载更早的 Run（已读取 {effective.runs.length} 个）
        </Button>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const snap = read(board)
  const isLoading = read(loading)
  const selectedHost = read(hostFilter)
  const selectedWs = read(workspaceFilter)
  const msg = read(notice)

  if (isLoading && !snap) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="加载审查看板" />
          <Text muted>正在同步各工作区对话...</Text>
        </Row>
      </Stack>
    )
  }

  const data: BoardSnapshot = snap ?? {
    cards: [],
    workspaces: [],
    hosts: [],
    warnings: [],
    focusedWorkspace: null,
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
    refreshedAt: 0,
    error: null
  }

  const runBoardSnap = read(runBoard)
  const runBoardBaseSnap = read(runBoardBase) ?? runBoardSnap
  const now = Date.now()
  const runRowsVisibleBySettings = (snapshot: RunBoardSnapshot | null): RunRow[] =>
    snapshot
      ? buildRunRows(snapshot, now).filter(
          (row) =>
            !isWorkspaceHidden(
              row.workspaceName || row.workspace,
              data.settings.hiddenWorkspaces
            )
        )
      : []
  const allRunRows = runRowsVisibleBySettings(runBoardBaseSnap)
  const currentRunQuery = read(runQuery).trim()
  const listRunRows = currentRunQuery
    ? runRowsVisibleBySettings(runBoardSnap)
    : allRunRows
  const mainCards = boardMainCards(data)
  const hostEntries = hostScopeEntries(data, mainCards, allRunRows)
  const validHostFilter = hostEntries.some((host) => host.key === selectedHost)
    ? selectedHost
    : ALL_HOSTS
  const scopeHost = scopeHostKey(validHostFilter)
  const workspaceEntries = workspaceScopeEntries(data, mainCards, allRunRows, scopeHost)
  const validWorkspaceValues = new Set([
    ALL_WORKSPACES,
    FOCUSED_WORKSPACE,
    ...workspaceEntries.map((workspace) => workspace.value)
  ])
  const validFilter = validWorkspaceValues.has(selectedWs) ? selectedWs : ALL_WORKSPACES
  const effectiveWorkspace = effectiveWorkspaceName(data, validFilter)

  const hostOptions = [
    {
      value: ALL_HOSTS,
      label: `全部主机${optionCountText(
        scopeCounts(mainCards, allRunRows, undefined, effectiveWorkspace),
        true
      )}`
    },
    ...hostEntries.map((host) => {
      const parts = optionCountParts(
        scopeCounts(mainCards, allRunRows, host.key, effectiveWorkspace),
        false
      )
      const meta = data.hosts.find((candidate) => candidate.key === host.key)
      if (meta?.error) parts.push('同步失败')
      else if (meta?.syncing) parts.push('同步中')
      else if (meta?.stale) parts.push('使用缓存')
      return {
        value: host.key,
        label: `${host.name}${parts.length > 0 ? `（${parts.join(' / ')}）` : ''}`
      }
    })
  ]
  const wsOptions = [
    {
      value: ALL_WORKSPACES,
      label: `全部工作区${optionCountText(
        scopeCounts(mainCards, allRunRows, scopeHost, null),
        true
      )}`
    },
    {
      value: FOCUSED_WORKSPACE,
      label: data.focusedWorkspace ? `跟随当前工作区：${data.focusedWorkspace}` : '跟随当前工作区'
    },
    ...workspaceEntries.map((workspace) => ({
      value: workspace.value,
      label: `${workspace.name}${optionCountText(
        scopeCounts(mainCards, allRunRows, scopeHost, workspace.value),
        false
      )}`
    }))
  ]

  const hostScopedMainCards = mainCards.filter((card) => !scopeHost || card.env === scopeHost)
  const visibleMainCards = effectiveWorkspace
    ? hostScopedMainCards.filter((card) => card.workspace === effectiveWorkspace)
    : hostScopedMainCards
  const mainReviewCards = visibleMainCards.filter((card) => card.bucket === 'review')
  const botNeedsYouCards = mainReviewCards.filter((c) => c.source === 'bot-item')
  const sessionReviewCards = mainReviewCards.filter((c) => c.source !== 'bot-item')
  const mainWorkingCards = visibleMainCards.filter((card) => card.bucket === 'working')
  const doneCards = visibleMainCards.filter((card) => card.bucket === 'done')
  const scopedRunRows = allRunRows.filter((row) =>
    runRowMatchesScope(row, { host: scopeHost, workspace: effectiveWorkspace || undefined })
  )
  const scopedRunVisibility = summarizeRunVisibility(scopedRunRows)
  const pendingRunRows = scopedRunVisibility.pending
  const urgentRunRows = scopedRunVisibility.urgent
  const workingRunRows = scopedRunVisibility.working
  const urgentMainCards = mainReviewCards.filter(isUrgentReviewCard)
  const urgentCount = urgentMainCards.length + urgentRunRows.length
  const runPendingCount = pendingRunRows.length
  const pendingCount = mainReviewCards.length + runPendingCount
  const workingCount = mainWorkingCards.length + workingRunRows.length
  const globalUrgentCount =
    mainCards.filter((card) => card.bucket === 'review' && isUrgentReviewCard(card)).length +
    allRunRows.filter(runRowIsUrgent).length
  const otherUrgentCount = Math.max(0, globalUrgentCount - urgentCount)
  const hostMainReviewCards = hostScopedMainCards.filter((card) => card.bucket === 'review')
  const hostScopedReviewCount = effectiveWorkspace
    ? hostMainReviewCards.filter((card) => card.workspace !== effectiveWorkspace).length
    : hostMainReviewCards.length
  const quick = read(quickView)
  const cleaning = read(runCleanBusy)
  const showAllScope = (): void => {
    set(hostFilter, ALL_HOSTS)
    set(workspaceFilter, ALL_WORKSPACES)
    set(notice, null)
  }
  const showReviewSection = quick === 'all' || quick === 'review'
  const showWorkingSection = quick === 'all' || quick === 'working'
  const showUrgentSection = quick === 'urgent'
  const showRunSection =
    quick === 'all' ||
    quick === 'review' ||
    quick === 'urgent' ||
    quick === 'run-pending' ||
    quick === 'working'
  const showCompletedSection = quick === 'all' && data.settings.showCompleted

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center" wrap>
          <Heading level={2}>审查看板</Heading>
          <Button
            size="xs"
            tone={pendingCount > 0 ? 'warning' : 'success'}
            variant={quick === 'review' ? 'solid' : 'outline'}
            tooltip={`待审总数：待我审查 ${mainReviewCards.length} 条 + Run / 工单待处理 ${runPendingCount} 项（与当前主机/工作区范围一致）`}
            onPress={() => applyQuickView('review')}
          >
            待审 {pendingCount}
          </Button>
          <Text size="xs" muted>
            待我审查 {mainReviewCards.length} + Run / 工单 {runPendingCount}
          </Text>
          {urgentCount > 0 || quick === 'urgent' ? (
            <Button
              size="xs"
              tone="danger"
              variant={quick === 'urgent' ? 'solid' : 'outline'}
              tooltip={`当前范围紧急项：主区 ${urgentMainCards.length} + Run / 工单 ${urgentRunRows.length}；自动展开并筛选阻塞、失败与到期复查（排除历史/失联/已确认/已清理）`}
              onPress={() => applyQuickView('urgent')}
            >
              紧急 {urgentCount}
            </Button>
          ) : null}
          {runPendingCount > 0 || quick === 'run-pending' ? (
            <Button
              size="xs"
              tone="warning"
              variant={quick === 'run-pending' ? 'solid' : 'outline'}
              tooltip={`当前范围有 ${runPendingCount} 项可展示的待处理 Run / 工单（排除历史/失联/已确认/已清理）`}
              onPress={() => applyQuickView('run-pending')}
            >
              Run 待处理 {runPendingCount}
            </Button>
          ) : null}
          {workingCount > 0 || quick === 'working' ? (
            <Button
              size="xs"
              tone="accent"
              variant={quick === 'working' ? 'solid' : 'outline'}
              tooltip={`当前范围进行中：对话 ${mainWorkingCards.length} + Run / 工单活动 ${workingRunRows.length}`}
              onPress={() => applyQuickView('working')}
            >
              进行中 {workingCount}
            </Button>
          ) : null}
          {quick !== 'all' ? (
            <Button size="xs" variant="ghost" tooltip="恢复默认审查看板视图" onPress={() => applyQuickView('all')}>
              显示全部
            </Button>
          ) : null}
        </Row>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant="outline"
            icon="delete"
            disabled={cleaning}
            tooltip="清理历史与失联工单（不影响进行中、宽限期内任务、Bot 与会话）"
            onPress={() => void handleClean()}
          >
            {cleaning ? '清理中…' : '清理'}
          </Button>
          <IconButton
            icon="refresh"
            label="刷新看板"
            tooltip="立即重新同步对话与 Run / 工单状态"
            size="xs"
            variant="ghost"
            onPress={() => {
              void fetchBoard(true)
              void fetchRuns(true)
            }}
          />
        </Row>
      </Row>

      <Row gap="xs" wrap align="center">
        <Box grow>
          <Select
            label="筛选主机"
            labelHidden
            value={validHostFilter}
            options={hostOptions}
            onChange={(val) => {
              set(hostFilter, val)
              set(notice, null)
            }}
          />
        </Box>
        <Box grow>
          <Select
            label="筛选工作区"
            labelHidden
            value={validFilter}
            options={wsOptions}
            onChange={(val) => {
              set(workspaceFilter, val)
              set(notice, null)
            }}
          />
        </Box>
      </Row>

      {data.error ? (
        <Callout tone="danger" title="同步受阻" icon="error">
          <Text size="xs">{data.error}</Text>
        </Callout>
      ) : null}

      {data.warnings.length > 0 ? (
        <Callout tone="warning" title="部分主机同步异常" icon="warning">
          <Stack gap="xs">
            {data.warnings.map((warning, index) => (
              <Text key={index} size="xs">
                {warning}
              </Text>
            ))}
          </Stack>
        </Callout>
      ) : null}

      {msg ? (
        <Callout tone={msg.tone} icon={msg.tone === 'danger' ? 'error' : msg.tone === 'success' ? 'check' : 'info'}>
          <Row justify="between" align="center" gap="xs">
            <Text size="xs">{msg.text}</Text>
            <IconButton icon="close" label="关闭提示" size="xs" variant="ghost" onPress={() => set(notice, null)} />
          </Row>
        </Callout>
      ) : null}

      {showUrgentSection ? (
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs">
            <Row gap="xs" align="center">
              <Heading level={3}>紧急项</Heading>
              <Badge tone="danger">{urgentCount}</Badge>
            </Row>
            <Button size="xs" variant="ghost" onPress={() => applyQuickView('all')}>
              显示全部
            </Button>
          </Row>
          {urgentCount === 0 ? (
            <Stack gap="xs">
              <Text size="xs" muted>
                当前范围没有紧急项。
              </Text>
              {otherUrgentCount > 0 ? (
                <Row gap="xs" align="center" wrap>
                  <Text size="xs" muted>
                    其他范围还有 {otherUrgentCount} 项紧急。
                  </Text>
                  <Button size="xs" variant="outline" onPress={showAllScope}>
                    {`显示全部范围（${otherUrgentCount}）`}
                  </Button>
                </Row>
              ) : null}
            </Stack>
          ) : (
            <>
              {urgentMainCards.length > 0 ? (
                <Stack gap="xs">
                  {urgentMainCards.map((card) =>
                    card.source === 'bot-item' ? (
                      <BotNeedsYouCardView key={card.id} card={card} />
                    ) : (
                      <ReviewCardView key={card.id} card={card} showLastReply={data.settings.showLastReply} />
                    )
                  )}
                </Stack>
              ) : null}
              {urgentMainCards.length === 0 && urgentRunRows.length > 0 ? (
                <Text size="xs" muted>
                  当前没有紧急对话卡片；下方「Run / 工单」已展开并显示 {urgentRunRows.length} 项紧急 Run / 工单。
                </Text>
              ) : null}
              {urgentMainCards.length > 0 && urgentRunRows.length > 0 ? (
                <Text size="xs" muted>
                  下方「Run / 工单」另有 {urgentRunRows.length} 项紧急项。
                </Text>
              ) : null}
              {urgentMainCards.length > 0 && urgentRunRows.length === 0 ? (
                <Text size="xs" muted>
                  下方「Run / 工单」当前范围没有紧急 Run / 工单。
                </Text>
              ) : null}
            </>
          )}
          {urgentCount > 0 ? (
            <Text size="xs" muted>
              Run / 工单已自动展开并切换到紧急筛选（阻塞 / 失败 / 到期复查，排除历史）。
            </Text>
          ) : null}
        </Stack>
      ) : null}

      {showUrgentSection && (showReviewSection || showWorkingSection || showRunSection) ? <Separator /> : null}

      {showReviewSection ? (
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs">
            <Row gap="xs" align="center">
              <Heading level={3}>待我审查</Heading>
              {botNeedsYouCards.length > 0 ? (
                <Badge tone="danger">Needs you {botNeedsYouCards.length}</Badge>
              ) : null}
            </Row>
            <Text size="xs" muted>
              {mainReviewCards.length} 条
              {runPendingCount > 0 ? ` · Run / 工单另 ${runPendingCount} 项` : ''}
            </Text>
          </Row>

          {botNeedsYouCards.length > 0 ? (
            <Callout tone="warning" title={`Bot 需要你确认（${botNeedsYouCards.length}）`} icon="bell">
              <Stack gap="xs">
                {botNeedsYouCards.map((card) => (
                  <BotNeedsYouCardView key={card.id} card={card} />
                ))}
              </Stack>
            </Callout>
          ) : null}

          {mainReviewCards.length === 0 ? (
            <EmptyState
              icon="check"
              title={effectiveWorkspace ? `「${effectiveWorkspace}」暂无待审查` : '暂无待审查对话'}
              description={
                runPendingCount > 0
                  ? quick === 'review'
                    ? `Run / 工单区域有 ${runPendingCount} 项待处理，已展开下方「Run / 工单」并按当前范围筛选。`
                    : `Run / 工单区域有 ${runPendingCount} 项待处理，展开下方「Run / 工单」查看。`
                  : effectiveWorkspace && hostScopedReviewCount > 0
                    ? `其他工作区还有 ${hostScopedReviewCount} 条待审查对话。`
                    : '助手回复或 Run 工单需要处理时会自动停在这里，直到你回复或手动点「确认完成」。'
              }
            >
              {effectiveWorkspace && hostScopedReviewCount > 0 ? (
                <Button size="xs" variant="outline" onPress={() => set(workspaceFilter, ALL_WORKSPACES)}>
                  {`查看全部工作区（${hostScopedReviewCount}）`}
                </Button>
              ) : null}
            </EmptyState>
          ) : sessionReviewCards.length > 0 ? (
            <Stack gap="xs">
              {sessionReviewCards.map((card) => (
                <ReviewCardView key={card.id} card={card} showLastReply={data.settings.showLastReply} />
              ))}
            </Stack>
          ) : null}

          {mainReviewCards.length > 0 && runPendingCount > 0 ? (
            <Text size="xs" muted>
              Run / 工单区域另有 {runPendingCount} 项待处理，已归入下方独立区域，不混入主队列。
            </Text>
          ) : null}
        </Stack>
      ) : null}

      {showReviewSection && (showWorkingSection || showRunSection) ? <Separator /> : null}

      {showWorkingSection ? (
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Heading level={3}>进行中</Heading>
            <Text size="xs" muted>
              {mainWorkingCards.length} 条
              {workingRunRows.length > 0 ? ` · Run / 工单活动 ${workingRunRows.length} 项` : ''}
            </Text>
          </Row>

          {mainWorkingCards.length === 0 ? (
            <Text size="xs" muted>
              {workingRunRows.length > 0
                ? `当前没有正在运行的对话；Run / 工单有 ${workingRunRows.length} 项活动，见下方「Run / 工单」区域。`
                : '当前没有正在运行的对话。'}
            </Text>
          ) : (
            <Stack gap="xs">
              {mainWorkingCards.map((card) => (
                <WorkingCardView key={card.id} card={card} />
              ))}
            </Stack>
          )}
        </Stack>
      ) : null}

      {showWorkingSection && showRunSection ? <Separator /> : null}

      {showRunSection ? (
        <Collapsible
          title="Run / 工单"
          description={
            quick === 'urgent'
              ? `紧急筛选 · 当前范围显示 ${urgentRunRows.length} 项（阻塞 / 失败 / 到期复查，排除历史）`
              : quick === 'run-pending' || quick === 'review'
                ? `待处理筛选 · 当前范围显示 ${runPendingCount} 项（排除历史）`
                : quick === 'working'
                  ? `活动筛选 · 当前范围显示 ${workingRunRows.length} 项（待派发 / 就绪 / 已派发）`
                  : runPendingCount > 0
                    ? `次级区域 · 待处理 ${runPendingCount} 项，仅显示当前活跃或近期 Run / 工单，历史默认折叠`
                    : '次级区域 · 仅显示当前活跃或近期 Run / 工单，历史默认折叠'
          }
          open={read(runSectionOpen)}
          onChange={(next) => set(runSectionOpen, next)}
        >
          <RunBoardSection
            data={data}
            rows={listRunRows}
            scopeHost={scopeHost}
            scopeWorkspace={effectiveWorkspace}
            hostSelectValue={validHostFilter}
            workspaceSelectValue={validFilter}
            hostSelectOptions={hostOptions}
            workspaceSelectOptions={wsOptions}
            mainUrgentCount={urgentMainCards.length}
            otherUrgentCount={otherUrgentCount}
          />
        </Collapsible>
      ) : null}

      {showCompletedSection ? (
        <Stack gap="xs">
          <Separator />
          <Collapsible title={`已完成（${doneCards.length}）`} defaultOpen={false}>
            {doneCards.length === 0 ? (
              <Text size="xs" muted>
                暂无已确认完成的对话。
              </Text>
            ) : (
              <Stack gap="xs">
                {doneCards.map((card) => {
                  const isBusy = Boolean(read(busyIds)[card.id])
                  return (
                    <Row key={card.id} justify="between" align="center" gap="xs">
                      <Stack gap="none">
                        <Row gap="xs" align="center">
                          {sourceLabel(card) ? <Badge tone="neutral">{sourceLabel(card)}</Badge> : null}
                          <Text size="xs" truncate>
                            {card.title}
                          </Text>
                        </Row>
                        <Text size="xs" muted>
                          {card.hostName} / {card.workspace} / {agentLabel(card.agent)}
                        </Text>
                      </Stack>
                      <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => handleReopen(card.id)}>
                        移回待审
                      </Button>
                    </Row>
                  )
                })}
              </Stack>
            )}
          </Collapsible>
        </Stack>
      ) : null}
    </Stack>
  )
}
