// Run / ticket / message model shared by worker, panel, cache, scan and doctor.
// The board stays read-only toward Orca orchestration; only explicit user actions
// (reassess question, replying to a message) call `orchestration send|reply`.
import type { ReviewBucket, RawAgentState } from './protocol'

export const PLUGIN_VERSION = '0.2.6'
export const SUPPORTED_SCHEMA_VERSION = 1
export const PLUGIN_ENGINES = '>=1.4.248'
export const MIN_ORCA_VERSION = '1.4.248'

/** Old blocked/failed/cancelled/completed Run items are treated as history after this window. */
export const RUN_HISTORY_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000
/** A blocked/failed/overdue task whose execution window ended is archived after this short grace window. */
export const RUN_LOST_GRACE_MS = 60 * 60 * 1000
export const DEFAULT_INBOX_LIMIT = 100
export const DEFAULT_DETAIL_RUNS_PER_HOST = 8
export const RUN_METADATA_CACHE_TTL_MS = 5 * 60 * 1000
export const RUN_DETAIL_CACHE_TTL_MS = 5 * 60 * 1000
export const ACTIVE_RUN_DETAIL_CACHE_TTL_MS = 20 * 1000

export const ACTIVE_TASK_STATUSES = new Set(['pending', 'ready', 'dispatched'])
export const COMPLETED_TASK_STATUSES = new Set(['completed', 'succeeded', 'success', 'done'])
export const TERMINAL_TASK_STATUSES = new Set([
  'completed',
  'succeeded',
  'success',
  'done',
  'cancelled',
  'canceled'
])

export type QueueScanEvery = 'off' | '15m' | '30m' | '1h' | '6h'
export const QUEUE_SCAN_INTERVALS: readonly QueueScanEvery[] = ['off', '15m', '30m', '1h', '6h']

export interface RunBoardSettingsView {
  queueScanEvery: QueueScanEvery
  notifyOnBlocked: boolean
  notifyOnOverdue: boolean
  notifyOnFailed: boolean
}

export interface MessageView {
  id: string
  from: string
  to: string
  subject: string
  body: string
  type: string
  createdAt: string
  unread: boolean
  deliveredAt: string
  delivered: boolean
  taskId: string
  dispatchId: string
  threadId: string
  replied: boolean
  repliedBy?: string
  source: string
  systemReceipt: boolean
}

export function isSystemReceipt(
  message: Pick<MessageView, 'id' | 'subject' | 'body'> & { systemReceipt?: boolean }
): boolean {
  return (
    message.systemReceipt === true ||
    message.id.toLowerCase().startsWith('msg_stop_') ||
    /did\s+not\s+reach|reach\s+the\s+finished\s+worker|worker\s+stopped\s+without\s+reporting|waiting\s+on\s+a\s+prompt/i.test(
      `${message.subject} ${message.body}`
    )
  )
}

export interface WorkerView {
  dispatchId: string
  taskId: string
  state: string
  liveness: string
  activity: string
  agent: string
  agentSource: string
  terminal: string
  terminalState: string
  workspace: string
  hostId: string
  updatedAt: string
}

/**
 * True when the worker's execution window has ended/released, so a blocked or failed
 * task can no longer be resumed by switching back to its terminal.
 */
export function workerWindowEnded(
  worker: Pick<WorkerView, 'state' | 'liveness'> | undefined | null
): boolean {
  if (!worker) return false
  const outcome = (worker.state || '').trim().toLowerCase()
  const liveness = (worker.liveness || '').trim().toLowerCase()
  return (
    outcome === 'stopped' ||
    outcome === 'failed' ||
    liveness === 'exited' ||
    liveness === 'released' ||
    liveness === 'stopped'
  )
}

export interface TaskView {
  id: string
  runId: string
  title: string
  status: string
  spec: string
  result: string
  resultTitle: string
  resultSource: string
  dependencies: string[]
  updatedAt: string
  dispatchId: string
  assignee: string
  searchMatch?: string
  blockedQuestion?: string
  reviewDate?: string
  overdue?: boolean
  worker?: WorkerView
}

// `blocked` means a person must act, so the result carries one exact question; deps stay machine-checkable.
export function blockedQuestion(task: Pick<TaskView, 'result' | 'dependencies'>): string {
  const result = task.result.trim()
  const note = task.dependencies?.length ? `依赖：${task.dependencies.join('、')}` : ''
  const question = result.startsWith('问题：')
    ? result
    : `受阻但未写明要你决定什么${result ? `；记录：${result.slice(0, 120)}` : ''}`
  return [note, question].filter(Boolean).join('；')
}

export function pendingReviewDate(result: string): string | undefined {
  const match = (result || '').match(/复查\s*[：:]\s*(\d{4}-\d{2}-\d{2})/)
  if (!match) return undefined
  const date = match[1]
  const parsed = new Date(`${date}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : undefined
}

export function localDateString(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function isOverduePending(task: Pick<TaskView, 'status' | 'reviewDate'>, today: string): boolean {
  return task.status === 'pending' && !!task.reviewDate && task.reviewDate < today
}

export function taskHasTerminalStatus(status: string): boolean {
  return TERMINAL_TASK_STATUSES.has(status)
}

export function taskIsCompleted(status: string): boolean {
  return COMPLETED_TASK_STATUSES.has(status)
}

export function runCanReassess(run: Pick<RunView, 'handle'>): boolean {
  return Boolean(run.handle && run.handle.trim())
}

export function parseVersionParts(version: string): number[] | null {
  const match = (version || '').trim().match(/(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return match.slice(1, 4).map(Number)
}

export function versionAtLeast(actual: string, minimum: string): boolean {
  const left = parseVersionParts(actual)
  const right = parseVersionParts(minimum)
  if (!left || !right) return false
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index]
  }
  return true
}

export function isLiveRun(run: Pick<RunView, 'workers' | 'tasks' | 'activeTaskCount'>): boolean {
  return (
    run.workers.some((worker) => worker.liveness === 'live') ||
    Boolean(
      run.activeTaskCount ??
        run.tasks.filter((task) => ACTIVE_TASK_STATUSES.has(task.status)).length
    )
  )
}

export function isTerminalRun(run: Pick<RunView, 'workers' | 'tasks'>): boolean {
  if (run.workers.some((worker) => worker.liveness === 'live')) return false
  if (run.tasks.length === 0 && run.workers.length === 0) return false
  return run.tasks.length > 0
    ? run.tasks.every((task) => TERMINAL_TASK_STATUSES.has(task.status))
    : run.workers.every((worker) => ['exited', 'stopped', 'released', 'unknown'].includes(worker.liveness))
}

export interface RunView {
  runId: string
  name: string
  objective: string
  project: string
  projectName: string
  handle: string
  canReassess?: boolean
  activeTaskCount?: number
  actionableMessageCount?: number
  completedTasks?: Pick<TaskView, 'id' | 'dispatchId'>[]
  tasks: TaskView[]
  workers: WorkerView[]
  messages: MessageView[]
  updatedAt: string
  host: string
  hostName: string
}

export interface WorkspaceView {
  id: string
  name: string
  path: string
  project: string
  projectName: string
  host: string
}

export interface RunProjectView {
  id: string
  name: string
  host: string
}

export interface RunAgentOption {
  id: string
  name: string
  host: string
}

export interface CompletedCountGroup {
  key: string
  label: string
  count: number
}

export interface RunStats {
  totalRuns: number
  totalTasks: number
  completedTasks: number
  activeTasks: number
  blockedTasks: number
  failedTasks: number
  overduePendingTasks: number
  actionableMessages: number
  noRouterRuns: number
  byRun: CompletedCountGroup[]
  byProject: CompletedCountGroup[]
  byWorkspace: CompletedCountGroup[]
  byAgent: CompletedCountGroup[]
}

export interface CacheInfo {
  truncated: boolean
  omittedRuns: number
  omittedTasks: number
  omittedMessages: number
  omittedWorkers: number
  omittedWorkspaces: number
  omittedProjects: number
  omittedWarnings: number
}

export interface RunBoardSnapshot {
  runs: RunView[]
  workspaces: WorkspaceView[]
  projects: RunProjectView[]
  agents: RunAgentOption[]
  stats: RunStats
  more: boolean
  warnings: string[]
  cache?: CacheInfo
  refreshedAt: number
  currentWorkspace?: string
  currentProject?: string
  /** Local runcard ids manually confirmed while their fingerprint is unchanged. */
  confirmedIds?: string[]
  /** Local runcard ids archived by explicit Clean while their fingerprint is unchanged. */
  dismissedIds?: string[]
}

export function emptyRunStats(): RunStats {
  return {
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

export function emptyRunBoardSnapshot(now = 0): RunBoardSnapshot {
  return {
    runs: [],
    workspaces: [],
    projects: [],
    agents: [],
    stats: emptyRunStats(),
    more: false,
    warnings: [],
    refreshedAt: now
  }
}

export interface Selection {
  host?: string
  runId: string
  taskId?: string
  dispatchId?: string
  messageId?: string
}

export type RunActionKind = 'open' | 'reassess' | 'reply'

export interface RunAction extends Selection {
  kind: RunActionKind
  text?: string
}

export interface RunActionResult {
  ok: boolean
  message: string
  receipt?: string
}

export interface RunDetail {
  host: string
  runId: string
  taskId?: string
  dispatchId?: string
  run: {
    runId: string
    name: string
    objective: string
    project: string
    projectName: string
    handle: string
    canReassess: boolean
    updatedAt: string
    host: string
    hostName: string
  }
  task?: TaskView
  workers: WorkerView[]
  spec: string
  result: string
  messages: MessageView[]
  source: string
  text: string
  cursor: string
  limited: boolean
  history?: boolean
  warnings: string[]
}

export type ScanItemKind = 'blocked' | 'unanswered' | 'overdue-pending' | 'failed' | 'no-router'

export interface ScanItem {
  kind: ScanItemKind
  key: string
  host: string
  runId: string
  title: string
  detail: string
  taskId?: string
  messageId?: string
}

export interface ScanSummary {
  blocked: number
  unanswered: number
  overduePending: number
  failed: number
  noRouter: number
  total: number
  items: ScanItem[]
  itemsTruncated: boolean
}

export interface ScanResult {
  ok: boolean
  scannedAt: string
  summary: ScanSummary
  notified: Record<string, string>
  notificationCount: number
  warnings: string[]
  error?: string
  reason?: 'manual' | 'scheduled' | 'event' | 'startup'
}

export function emptyScanSummary(): ScanSummary {
  return {
    blocked: 0,
    unanswered: 0,
    overduePending: 0,
    failed: 0,
    noRouter: 0,
    total: 0,
    items: [],
    itemsTruncated: false
  }
}

export interface DoctorReport {
  ok: boolean
  checkedAt: string
  cliVersion: string
  runtimeVersion: string
  contractOk: boolean
  manifest: {
    version: string
    engines: string
    requiredVersion: string
    compatible: boolean
  }
  bundle: {
    applicable: boolean
    version: string
    ok: boolean
    skills: { path: string; exists: boolean; hashOk?: boolean }[]
  }
  storage: {
    schemaVersion: number
    supported: number
    readOnly: boolean
  }
  host: {
    api?: { major: number; minor: number }
    available: string[]
    missing: string[]
  }
  warnings: string[]
  errors: string[]
}

export interface RuntimeProbe {
  cliVersion: string
  runtimeVersion: string
  contractOk: boolean
  warnings: string[]
  lastProbeAt: string
}

/** Lightweight task-status bucket used by cards and filters. */
export type RunTicketState =
  | 'blocked'
  | 'failed'
  | 'overdue-pending'
  | 'pending'
  | 'ready'
  | 'dispatched'
  | 'cancelled'
  | 'completed'
  | 'unanswered'
  | 'no-router'

export interface RunCardRecord {
  id: string
  bucket: ReviewBucket
  fingerprint: string
  reviewSinceAt: number | null
  completedAt: number | null
  manualConfirmed: boolean
  manualReopenAt: number | null
  lastSeenAt: number
  /** Set by the explicit Clean action; keeps archived history hidden until its fingerprint changes. */
  dismissedAt?: number | null
}

export interface PersistedRunStore {
  version: 1
  bootstrapped: boolean
  records: Record<string, RunCardRecord>
}

export interface RunCardDescriptor {
  id: string
  host: string
  hostName: string
  runId: string
  runName: string
  taskId?: string
  messageId?: string
  dispatchId?: string
  project: string
  projectName: string
  workspace: string
  workspaceName: string
  agent: string
  title: string
  preview: string
  rawState: RawAgentState
  needsDecision: boolean
  ticketStatus: RunTicketState
  status: string
  blockedQuestion?: string
  reviewDate?: string
  overdue?: boolean
  dependencies?: string[]
  updatedAt: string
  fingerprint: string
  canReassess: boolean
  spec?: string
  result?: string
  unread?: boolean
  messageType?: string
  workerTerminal?: string
  /** True when a blocked/failed/overdue task's execution window has ended and it was auto-archived. */
  lost?: boolean
  /** Desired bucket before applying persisted local confirmation / manual reopen state. */
  desiredBucket: ReviewBucket
  /** Resolved history items only become cards if the board already tracks them. */
  trackedOnly?: boolean
  /** Historical Run/ticket item: hidden from the main queue and counts unless history is explicitly requested. */
  historical?: boolean
}
