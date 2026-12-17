// Persistent three-state machine for Run / ticket / message cards plus pure query helpers.
// Mirrors the review board's session invariants:
// - blocked / failed / overdue pending / unanswered messages enter `review` and stay there
// - viewing details or opening a workspace never clears a card
// - manual completion / message reply / terminal task state moves a card to `done`
// - first run silently ignores resolved history, and completed cards stay hidden by default
import { hashText } from './state'
import type { ReviewBucket, ReviewCard } from './protocol'
import {
  ACTIVE_TASK_STATUSES,
  COMPLETED_TASK_STATUSES,
  RUN_HISTORY_MAX_AGE_MS,
  RUN_LOST_GRACE_MS,
  blockedQuestion,
  emptyRunStats,
  isOverduePending,
  isTerminalRun,
  localDateString,
  pendingReviewDate,
  taskHasTerminalStatus,
  workerWindowEnded,
  type CompletedCountGroup,
  type MessageView,
  type PersistedRunStore,
  type RunBoardSnapshot,
  type RunCardDescriptor,
  type RunCardRecord,
  type RunProjectView,
  type RunStats,
  type RunTicketState,
  type RunView,
  type ScanItem,
  type ScanSummary,
  type TaskView,
  type WorkerView,
  type WorkspaceView
} from './osaProtocol'

export const RUN_CARD_PREFIX = 'runcard::'
export const RUN_RECORD_PRUNE_MS = 30 * 24 * 60 * 60 * 1000
const MAX_RUN_RECORDS = 2000
const MAX_SCAN_SUMMARY_ITEMS = 200

export function isRunCardId(id: string): boolean {
  return typeof id === 'string' && id.startsWith(RUN_CARD_PREFIX)
}

export function runTaskCardId(host: string, runId: string, taskId: string): string {
  return `${RUN_CARD_PREFIX}${host}::${runId}::task::${taskId}`
}

export function runMessageCardId(host: string, runId: string, messageId: string): string {
  return `${RUN_CARD_PREFIX}${host}::${runId}::msg::${messageId}`
}

export function runNoRouterCardId(host: string, runId: string): string {
  return `${RUN_CARD_PREFIX}${host}::${runId}::run`
}

export function emptyRunStore(): PersistedRunStore {
  return { version: 1, bootstrapped: false, records: {} }
}

export function normalizeRunStore(raw: unknown): PersistedRunStore {
  if (!raw || typeof raw !== 'object') return emptyRunStore()
  const value = raw as Partial<PersistedRunStore>
  if (value.version !== 1 || !value.records || typeof value.records !== 'object') return emptyRunStore()
  return {
    version: 1,
    bootstrapped: Boolean(value.bootstrapped),
    records: { ...value.records }
  }
}

export function taskFingerprint(task: TaskView, overdue = false): string {
  return hashText(
    [
      task.status,
      task.updatedAt,
      task.resultTitle,
      task.result,
      task.blockedQuestion || '',
      (task.dependencies || []).join(','),
      task.reviewDate || '',
      overdue ? 'overdue' : ''
    ].join('\u0001')
  )
}

export function messageFingerprint(message: MessageView, reason = ''): string {
  return hashText(
    [
      message.type,
      message.createdAt,
      message.unread ? 'unread' : 'read',
      message.replied ? 'replied' : 'open',
      message.delivered ? 'delivered' : 'pending',
      message.taskId,
      message.dispatchId,
      message.subject,
      hashText(message.body),
      reason
    ].join('\u0001')
  )
}

export function noRouterFingerprint(run: RunView, hasUnfinished: boolean, actionableMessages: number): string {
  return hashText(
    [
      run.handle || '',
      run.updatedAt,
      hasUnfinished ? 'unfinished' : 'settled',
      String(actionableMessages),
      String(run.workers.filter((worker) => worker.liveness === 'live').length)
    ].join('\u0001')
  )
}

export interface MessageActionContext {
  run: Pick<RunView, 'runId' | 'handle' | 'tasks' | 'workers'>
  task?: Pick<TaskView, 'id' | 'status'> | null
  localConfirmed?: boolean
  fingerprintChanged?: boolean
}

export interface MessageEvaluation {
  actionable: boolean
  reason: string
  task?: Pick<TaskView, 'id' | 'status'>
}

/**
 * Actionable means the owner still needs to answer: combine read state, reply relation,
 * task/Run terminal state and local confirmation — never a bare thread id match.
 */
export function evaluateMessage(message: MessageView, context: MessageActionContext): MessageEvaluation {
  if (message.systemReceipt) return { actionable: false, reason: 'system-receipt' }
  const source = (message.source || '').toLowerCase()
  if (['osa-panel', 'osa-superagent', 'review-board', 'review_board'].includes(source)) {
    return { actionable: false, reason: 'plugin-source' }
  }
  const from = (message.from || '').trim()
  const to = (message.to || '').trim()
  if (from && to && from === to) return { actionable: false, reason: 'self' }
  const runHandle = `run:${context.run.runId}`
  if (from === runHandle && to === runHandle) return { actionable: false, reason: 'self' }
  const addressedToRun =
    to === runHandle || (!!context.run.handle && to === context.run.handle.trim())
  if (!addressedToRun) return { actionable: false, reason: 'not-addressed' }
  const type = (message.type || '').toLowerCase()
  if (type !== 'question' && type !== 'escalation') return { actionable: false, reason: 'not-request' }
  if (message.replied) return { actionable: false, reason: 'replied' }

  const task =
    context.task ||
    (message.taskId ? context.run.tasks.find((candidate) => candidate.id === message.taskId) : undefined) ||
    context.run.tasks.find(
      (candidate) => Boolean(message.dispatchId) && candidate.dispatchId === message.dispatchId
    )
  if (task && taskHasTerminalStatus(task.status)) {
    return { actionable: false, reason: 'task-terminal', task }
  }
  if (isTerminalRun(context.run)) {
    return { actionable: false, reason: 'run-terminal', task }
  }
  if (context.localConfirmed && !context.fingerprintChanged) {
    return { actionable: false, reason: 'locally-confirmed', task }
  }
  return { actionable: true, reason: message.unread ? 'unread' : 'read-unanswered', task }
}

export function isActionableMessage(message: MessageView, context: MessageActionContext): boolean {
  return evaluateMessage(message, context).actionable
}

function compactPreview(text: string, max = 240): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max).trimEnd()}...` : clean
}

function timestampMs(value: string): number {
  const ms = Date.parse(value || '')
  return Number.isFinite(ms) ? ms : 0
}

interface Located {
  workspace: string
  workspaceName: string
  project: string
  projectName: string
  agent: string
}

function locateRunContext(
  run: RunView,
  workspaces: readonly WorkspaceView[],
  projects: readonly RunProjectView[],
  worker?: WorkerView
): Located {
  const fallbackWorker = run.workers.find((candidate) => candidate.workspace) || run.workers[0]
  const workspaceId = worker?.workspace || fallbackWorker?.workspace || ''
  const workspace = workspaces.find((candidate) => candidate.id === workspaceId)
  const projectId = workspace?.project || run.project || ''
  const projectName =
    workspace?.projectName ||
    run.projectName ||
    projects.find((candidate) => candidate.id === projectId)?.name ||
    projectId
  return {
    workspace: workspaceId,
    workspaceName: workspace?.name || (workspaceId ? workspaceId.split(/[\\/]/).pop() || workspaceId : ''),
    project: projectId,
    projectName: projectName || '未分配项目',
    agent: worker?.agent || '未指定'
  }
}

function cancelledFailed(task: TaskView): boolean {
  return task.status === 'failed' && /^cancelled(?::|：|\s|$)/i.test(task.result || '')
}

function taskTicketState(task: TaskView, overdue: boolean): RunTicketState {
  if (task.status === 'blocked') return 'blocked'
  if (task.status === 'failed') return cancelledFailed(task) ? 'cancelled' : 'failed'
  if (task.status === 'pending' && overdue) return 'overdue-pending'
  if (task.status === 'pending') return 'pending'
  if (task.status === 'ready') return 'ready'
  if (task.status === 'dispatched') return 'dispatched'
  if (task.status === 'cancelled' || task.status === 'canceled') return 'cancelled'
  if (COMPLETED_TASK_STATUSES.has(task.status)) return 'completed'
  return 'pending'
}

function taskPreview(task: TaskView, ticketState: RunTicketState, worker?: WorkerView, lost = false): string {
  const prefix = lost ? '执行窗口已结束/已失联 · ' : ''
  const preview = taskPreviewBody(task, ticketState, worker)
  return `${prefix}${preview}`
}

function taskPreviewBody(task: TaskView, ticketState: RunTicketState, worker?: WorkerView): string {
  if (ticketState === 'blocked') return task.blockedQuestion || blockedQuestion(task)
  if (ticketState === 'failed') {
    return compactPreview(task.resultTitle || task.result || '任务状态为 failed')
  }
  if (ticketState === 'overdue-pending') {
    const suffix = task.resultTitle || task.result
    return compactPreview(`复查日期 ${task.reviewDate} 已过${suffix ? ` · ${suffix}` : ''}`)
  }
  if (ticketState === 'cancelled') return compactPreview(task.resultTitle || task.result || '任务已取消')
  if (ticketState === 'completed') return compactPreview(task.resultTitle || task.result || '任务已完成')
  if (task.dependencies?.length) return `等待：${task.dependencies.join('、')}`
  if (ticketState === 'ready') return '就绪 · 等待派发'
  if (ticketState === 'dispatched') {
    return worker?.liveness === 'live'
      ? worker.activity === 'working'
        ? '正在执行'
        : '执行窗口在线'
      : '已派发 · 运行情况待确认'
  }
  return compactPreview(task.resultTitle || task.result || '待派发 · 等外部事件')
}

interface LostTaskContext {
  actionable: boolean
  runHasLiveWorker: boolean
  task: Pick<TaskView, 'updatedAt'>
  worker?: WorkerView | null
  run: Pick<RunView, 'updatedAt'>
  nowMs: number
  lostGraceMs: number
}

function latestActivityMs(task: Pick<TaskView, 'updatedAt'>, worker: WorkerView | null | undefined, run: Pick<RunView, 'updatedAt'>): number {
  const values = [task.updatedAt, worker?.updatedAt || '', run.updatedAt]
    .map(timestampMs)
    .filter((ms) => ms > 0)
  return values.length ? Math.max(...values) : 0
}

/**
 * A blocked/failed/overdue task is considered lost when its run has no live worker,
 * its worker window ended (stopped/failed/exited/released), and the last activity
 * (task, worker release or run update) is older than the short grace window.
 */
export function isLostActionableTask(context: LostTaskContext): boolean {
  if (!context.actionable) return false
  if (context.runHasLiveWorker) return false
  const worker = context.worker
  if (!worker) return false
  if ((worker.liveness || '').trim().toLowerCase() === 'live') return false
  if (!workerWindowEnded(worker)) return false
  const activityMs = latestActivityMs(context.task, worker, context.run)
  if (activityMs <= 0) return false
  return context.nowMs - activityMs > Math.max(0, context.lostGraceMs)
}

function addCompletedGroup(map: Map<string, { label: string; count: number }>, key: string, label: string): void {
  const cleanKey = key || '__none__'
  const existing = map.get(cleanKey)
  if (existing) existing.count += 1
  else map.set(cleanKey, { label: label || cleanKey, count: 1 })
}

function groupsFromMap(map: Map<string, { label: string; count: number }>): CompletedCountGroup[] {
  return [...map.entries()]
    .map(([key, value]) => ({ key, label: value.label, count: value.count }))
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label, 'zh-Hans-CN'))
}

export interface DescriptorBuildResult {
  descriptors: RunCardDescriptor[]
  stats: RunStats
}

export function computeRunStats(
  runs: readonly RunView[],
  workspaces: readonly WorkspaceView[],
  projects: readonly RunProjectView[],
  now: number | Date = Date.now()
): RunStats {
  return buildRunDescriptors(runs, workspaces, projects, now).stats
}

export function buildRunDescriptors(
  runs: readonly RunView[],
  workspaces: readonly WorkspaceView[],
  projects: readonly RunProjectView[],
  now: number | Date = Date.now(),
  historyMaxAgeMs: number = RUN_HISTORY_MAX_AGE_MS,
  lostGraceMs: number = RUN_LOST_GRACE_MS
): DescriptorBuildResult {
  const today = localDateString(now instanceof Date ? now : new Date(now))
  const nowMs = now instanceof Date ? now.getTime() : now
  const historyCutoff = historyMaxAgeMs > 0 ? nowMs - historyMaxAgeMs : Number.NEGATIVE_INFINITY
  const isStale = (updatedAt: string): boolean => {
    const ms = timestampMs(updatedAt)
    return ms > 0 && ms < historyCutoff
  }
  const descriptors: RunCardDescriptor[] = []
  const stats = emptyRunStats()
  stats.totalRuns = runs.length
  const completedByRun = new Map<string, { label: string; count: number }>()
  const completedByProject = new Map<string, { label: string; count: number }>()
  const completedByWorkspace = new Map<string, { label: string; count: number }>()
  const completedByAgent = new Map<string, { label: string; count: number }>()

  for (const run of runs) {
    const runLoc = locateRunContext(run, workspaces, projects)
    let actionableMessages = 0
    let runHasUnfinished = false
    const runHasLiveWorker = run.workers.some((worker) => worker.liveness === 'live')

    for (const task of run.tasks) {
      stats.totalTasks += 1
      const worker =
        task.worker ||
        run.workers.find((candidate) => task.dispatchId && candidate.dispatchId === task.dispatchId) ||
        run.workers.find((candidate) => candidate.taskId === task.id)
      const loc = locateRunContext(run, workspaces, projects, worker)
      const reviewDate =
        task.reviewDate || (task.status === 'pending' ? pendingReviewDate(task.result) : undefined)
      const blockedText =
        task.blockedQuestion || (task.status === 'blocked' ? blockedQuestion(task) : undefined)
      const normalizedTask: TaskView = {
        ...task,
        ...(reviewDate ? { reviewDate } : {}),
        ...(blockedText ? { blockedQuestion: blockedText } : {})
      }
      const overdue = isOverduePending(normalizedTask, today)
      const ticketStatus = taskTicketState(normalizedTask, overdue)
      const terminal = taskHasTerminalStatus(task.status) || ticketStatus === 'cancelled'
      const baseActionable =
        ticketStatus === 'blocked' || ticketStatus === 'failed' || ticketStatus === 'overdue-pending'
      const activeTask = ACTIVE_TASK_STATUSES.has(task.status) && ticketStatus !== 'overdue-pending'
      const lost = isLostActionableTask({
        actionable: baseActionable,
        runHasLiveWorker,
        task: normalizedTask,
        worker,
        run,
        nowMs,
        lostGraceMs
      })
      const historical =
        !runHasLiveWorker &&
        (ticketStatus === 'completed' ||
          ticketStatus === 'cancelled' ||
          lost ||
          (!activeTask && isStale(normalizedTask.updatedAt || run.updatedAt)))
      const actionable = baseActionable && !historical
      if (!terminal && !historical) runHasUnfinished = true
      if (!historical && ACTIVE_TASK_STATUSES.has(task.status)) stats.activeTasks += 1
      if (!historical) {
        if (task.status === 'blocked') stats.blockedTasks += 1
        if (task.status === 'failed' && ticketStatus !== 'cancelled') stats.failedTasks += 1
        if (overdue) stats.overduePendingTasks += 1
      }

      const completed = COMPLETED_TASK_STATUSES.has(task.status)
      if (completed) {
        stats.completedTasks += 1
        addCompletedGroup(completedByRun, run.runId, run.name)
        addCompletedGroup(completedByProject, loc.project, loc.projectName)
        addCompletedGroup(completedByWorkspace, loc.workspace, loc.workspaceName || '未分组工作区')
        addCompletedGroup(completedByAgent, loc.agent, loc.agent)
      }

      const desiredBucket: ReviewBucket = actionable
        ? 'review'
        : !historical && activeTask
          ? 'working'
          : 'done'
      descriptors.push({
        id: runTaskCardId(run.host, run.runId, task.id),
        host: run.host,
        hostName: run.hostName,
        runId: run.runId,
        runName: run.name,
        taskId: task.id,
        dispatchId: task.dispatchId || worker?.dispatchId || '',
        project: loc.project,
        projectName: loc.projectName,
        workspace: loc.workspace,
        workspaceName: loc.workspaceName,
        agent: loc.agent,
        title: normalizedTask.title,
        preview: taskPreview(normalizedTask, ticketStatus, worker, lost),
        rawState: actionable ? 'blocked' : !historical && activeTask ? 'working' : 'done',
        needsDecision: actionable,
        ticketStatus,
        status: task.status,
        ...(normalizedTask.blockedQuestion ? { blockedQuestion: normalizedTask.blockedQuestion } : {}),
        ...(normalizedTask.reviewDate ? { reviewDate: normalizedTask.reviewDate } : {}),
        ...(overdue ? { overdue: true } : {}),
        ...(task.dependencies.length ? { dependencies: task.dependencies } : {}),
        updatedAt: task.updatedAt || run.updatedAt,
        fingerprint: taskFingerprint(normalizedTask, overdue),
        canReassess: Boolean(run.canReassess ?? run.handle),
        spec: compactPreview(task.spec, 300),
        result: compactPreview(task.result, 300),
        ...(worker?.terminal ? { workerTerminal: worker.terminal } : {}),
        ...(lost ? { lost: true } : {}),
        desiredBucket,
        ...(desiredBucket === 'done' ? { trackedOnly: true } : {}),
        ...(historical ? { historical: true } : {})
      })
    }

    for (const message of run.messages) {
      const type = (message.type || '').toLowerCase()
      const runHandle = `run:${run.runId}`
      const addressedToRun =
        message.to === runHandle || (!!run.handle && message.to === run.handle.trim())
      if (!addressedToRun || (type !== 'question' && type !== 'escalation')) continue
      const evaluation = evaluateMessage(message, { run })
      if (evaluation.actionable) actionableMessages += 1
      const task =
        run.tasks.find((candidate) => message.taskId && candidate.id === message.taskId) ||
        run.tasks.find((candidate) => message.dispatchId && candidate.dispatchId === message.dispatchId)
      const worker =
        run.workers.find((candidate) => message.dispatchId && candidate.dispatchId === message.dispatchId) ||
        run.workers.find((candidate) => candidate.terminal && candidate.terminal === message.from)
      const loc = locateRunContext(run, workspaces, projects, worker)
      const actionable = evaluation.actionable
      const targetTask = task || evaluation.task
      const historical = !runHasLiveWorker && isStale(message.createdAt || run.updatedAt)
      descriptors.push({
        id: runMessageCardId(run.host, run.runId, message.id),
        host: run.host,
        hostName: run.hostName,
        runId: run.runId,
        runName: run.name,
        ...(targetTask?.id ? { taskId: targetTask.id } : {}),
        ...(message.dispatchId ? { dispatchId: message.dispatchId } : {}),
        messageId: message.id,
        project: loc.project,
        projectName: loc.projectName,
        workspace: loc.workspace,
        workspaceName: loc.workspaceName,
        agent: loc.agent,
        title: message.subject || (actionable ? '等待你回复' : '已处理消息'),
        preview: compactPreview(
          actionable
            ? `${message.unread ? '未读待回复' : '已读待回复'} · ${message.body || message.subject}`
            : message.body || message.subject
        ),
        rawState: actionable ? 'blocked' : 'done',
        needsDecision: actionable,
        ticketStatus: 'unanswered',
        status: message.type,
        ...(task?.dependencies?.length ? { dependencies: task.dependencies } : {}),
        updatedAt: message.createdAt || run.updatedAt,
        fingerprint: messageFingerprint(message, evaluation.reason),
        canReassess: Boolean(run.canReassess ?? run.handle),
        spec: compactPreview(task?.spec || run.objective || '', 300),
        result: compactPreview(task?.result || '', 300),
        unread: message.unread,
        messageType: message.type,
        ...(worker?.terminal ? { workerTerminal: worker.terminal } : {}),
        desiredBucket: actionable ? 'review' : 'done',
        ...(actionable ? {} : { trackedOnly: true }),
        ...(historical ? { historical: true } : {})
      })
    }

    const noRouter =
      !(run.canReassess ?? Boolean(run.handle)) &&
      (runHasUnfinished || actionableMessages > 0 || runHasLiveWorker)
    if (noRouter) stats.noRouterRuns += 1
    const loc = runLoc
    const noRouterHistorical = !runHasLiveWorker && isStale(run.updatedAt)
    descriptors.push({
      id: runNoRouterCardId(run.host, run.runId),
      host: run.host,
      hostName: run.hostName,
      runId: run.runId,
      runName: run.name,
      project: loc.project,
      projectName: loc.projectName,
      workspace: loc.workspace,
      workspaceName: loc.workspaceName,
      agent: loc.agent,
      title: run.name,
      preview: noRouter
        ? `Run 没有绑定 Router${runHasUnfinished ? ' · 仍有未完成任务' : actionableMessages > 0 ? ` · ${actionableMessages} 条待回复消息` : ''}`
        : 'Run 已恢复 Router',
      rawState: noRouter ? 'blocked' : 'done',
      needsDecision: false,
      ticketStatus: 'no-router',
      status: 'no-router',
      updatedAt: run.updatedAt,
      fingerprint: noRouterFingerprint(run, runHasUnfinished, actionableMessages),
      canReassess: false,
      spec: compactPreview(run.objective || '', 300),
      result: '',
      desiredBucket: noRouter ? 'review' : 'done',
      ...(noRouter ? {} : { trackedOnly: true }),
      ...(noRouterHistorical ? { historical: true } : {})
    })
  }

  stats.completedTasks = Math.max(stats.completedTasks, 0)
  stats.blockedTasks = stats.blockedTasks
  stats.failedTasks = stats.failedTasks
  stats.overduePendingTasks = stats.overduePendingTasks
  stats.actionableMessages = descriptors.filter(
    (descriptor) =>
      descriptor.ticketStatus === 'unanswered' && descriptor.desiredBucket === 'review' && !descriptor.historical
  ).length
  stats.noRouterRuns = descriptors.filter(
    (descriptor) =>
      descriptor.ticketStatus === 'no-router' && descriptor.desiredBucket === 'review' && !descriptor.historical
  ).length
  stats.byRun = groupsFromMap(completedByRun)
  stats.byProject = groupsFromMap(completedByProject)
  stats.byWorkspace = groupsFromMap(completedByWorkspace)
  stats.byAgent = groupsFromMap(completedByAgent)
  return { descriptors, stats }
}

function rawStateForBucket(bucket: ReviewBucket, descriptor: RunCardDescriptor): ReviewCard['rawState'] {
  if (bucket === 'done') return 'done'
  if (bucket === 'working') return 'working'
  return descriptor.rawState === 'blocked' ? 'blocked' : 'done'
}

function cardFromDescriptor(descriptor: RunCardDescriptor, record: RunCardRecord): ReviewCard {
  const bucket = record.bucket
  return {
    id: descriptor.id,
    kind: descriptor.messageId ? 'message' : descriptor.taskId ? 'task' : 'run',
    source: descriptor.messageId ? 'message' : descriptor.taskId ? 'task' : 'run',
    agent: descriptor.agent,
    rawState: rawStateForBucket(bucket, descriptor),
    bucket,
    needsDecision: bucket === 'review' && descriptor.needsDecision,
    activeChildCount: 0,
    waitingForChildren: false,
    env: descriptor.host,
    hostName: descriptor.hostName,
    isBotChat: false,
    worktreeId: '',
    workspace: descriptor.workspaceName || descriptor.workspace || descriptor.projectName || '未分组工作区',
    repo: descriptor.projectName || descriptor.project,
    paneKey: '',
    title: descriptor.title,
    replyPreview: descriptor.preview,
    updatedAt: timestampMs(descriptor.updatedAt),
    reviewSinceAt: record.reviewSinceAt,
    completedAt: record.completedAt,
    runId: descriptor.runId,
    runName: descriptor.runName,
    ...(descriptor.taskId ? { taskId: descriptor.taskId } : {}),
    ...(descriptor.messageId ? { messageId: descriptor.messageId } : {}),
    ...(descriptor.dispatchId ? { dispatchId: descriptor.dispatchId } : {}),
    ...(descriptor.project ? { project: descriptor.project } : {}),
    ...(descriptor.projectName ? { projectName: descriptor.projectName } : {}),
    ticketStatus: descriptor.ticketStatus,
    taskStatus: descriptor.status,
    ...(descriptor.blockedQuestion ? { blockedQuestion: descriptor.blockedQuestion } : {}),
    ...(descriptor.reviewDate ? { reviewDate: descriptor.reviewDate } : {}),
    ...(descriptor.overdue ? { overdue: true } : {}),
    ...(descriptor.dependencies?.length ? { dependencies: descriptor.dependencies } : {}),
    canReassess: descriptor.canReassess,
    ...(descriptor.unread !== undefined ? { unread: descriptor.unread } : {}),
    ...(descriptor.messageType ? { messageType: descriptor.messageType } : {}),
    ...(descriptor.spec ? { spec: descriptor.spec } : {}),
    ...(descriptor.result ? { result: descriptor.result } : {}),
    ...(descriptor.workerTerminal ? { workerTerminal: descriptor.workerTerminal } : {}),
    ...(descriptor.historical || record.dismissedAt ? { historical: true } : {}),
    ...(descriptor.lost ? { lost: true } : {})
  }
}

export interface ReconcileRunOptions {
  now: number
  /** True when at least one host was read successfully; a failed read must not bootstrap history. */
  bootstrapped?: boolean
}

export interface ReconcileRunResult {
  store: PersistedRunStore
  cards: ReviewCard[]
  newlyInReview: ReviewCard[]
}

export function reconcileRunCards(
  prevInput: PersistedRunStore,
  descriptors: readonly RunCardDescriptor[],
  options: ReconcileRunOptions
): ReconcileRunResult {
  const prev = normalizeRunStore(prevInput)
  const isFirstRun = !prev.bootstrapped
  const nextRecords: Record<string, RunCardRecord> = { ...prev.records }
  const cards: ReviewCard[] = []
  const newlyInReview: ReviewCard[] = []
  const seenIds = new Set<string>()

  for (const descriptor of descriptors) {
    seenIds.add(descriptor.id)
    const old = prev.records[descriptor.id]
    const fingerprintChanged = Boolean(old && old.fingerprint !== descriptor.fingerprint)
    if (old?.dismissedAt && !fingerprintChanged && (descriptor.historical || descriptor.desiredBucket === 'done')) {
      const record: RunCardRecord = {
        ...old,
        bucket: 'done',
        reviewSinceAt: null,
        lastSeenAt: options.now
      }
      nextRecords[descriptor.id] = record
      cards.push(cardFromDescriptor(descriptor, record))
      continue
    }
    if (old?.manualConfirmed && !fingerprintChanged && old.bucket === 'done') {
      const record: RunCardRecord = { ...old, lastSeenAt: options.now }
      nextRecords[descriptor.id] = record
      cards.push(cardFromDescriptor(descriptor, record))
      continue
    }
    if (descriptor.trackedOnly && !old) continue

    let record: RunCardRecord
    if (descriptor.desiredBucket === 'done') {
      if (!old) continue
      if (!descriptor.historical && old.bucket === 'review' && old.manualReopenAt && !fingerprintChanged) {
        // A manually reopened card stays visible until the user confirms it or its underlying state changes.
        record = { ...old, lastSeenAt: options.now }
        nextRecords[descriptor.id] = record
        cards.push(cardFromDescriptor(descriptor, record))
        continue
      }
      record = {
        id: descriptor.id,
        bucket: 'done',
        fingerprint: descriptor.fingerprint,
        reviewSinceAt: null,
        completedAt: old.completedAt ?? options.now,
        manualConfirmed: old.manualConfirmed,
        manualReopenAt: old.manualReopenAt ?? null,
        lastSeenAt: options.now,
        ...(old.dismissedAt && !fingerprintChanged ? { dismissedAt: old.dismissedAt } : {})
      }
    } else if (descriptor.desiredBucket === 'review') {
      if (old && old.bucket === 'done' && !fingerprintChanged && !old.dismissedAt) {
        record = { ...old, lastSeenAt: options.now, fingerprint: descriptor.fingerprint }
      } else {
        const enteringReview = !old || old.bucket !== 'review'
        record = {
          id: descriptor.id,
          bucket: 'review',
          fingerprint: descriptor.fingerprint,
          reviewSinceAt: old && old.bucket === 'review' ? (old.reviewSinceAt ?? options.now) : options.now,
          completedAt: null,
          manualConfirmed: false,
          manualReopenAt: old?.manualReopenAt ?? null,
          lastSeenAt: options.now
        }
        if (enteringReview && !isFirstRun) newlyInReview.push(cardFromDescriptor(descriptor, record))
      }
    } else {
      // desiredBucket === 'working'
      const movingFromReview = old?.bucket === 'review'
      record = {
        id: descriptor.id,
        bucket: 'working',
        fingerprint: descriptor.fingerprint,
        reviewSinceAt: null,
        completedAt: null,
        manualConfirmed: false,
        manualReopenAt: old?.manualReopenAt ?? null,
        lastSeenAt: options.now
      }
      if (movingFromReview && !isFirstRun) {
        // A task moving back to active is not a new review prompt; only record the transition.
      }
    }
    nextRecords[descriptor.id] = record
    cards.push(cardFromDescriptor(descriptor, record))
  }

  // Prune absent records after retention, then cap total records to keep storage bounded.
  for (const [id, record] of Object.entries(nextRecords)) {
    if (seenIds.has(id)) continue
    if (options.now - record.lastSeenAt > RUN_RECORD_PRUNE_MS) delete nextRecords[id]
  }
  const entries = Object.entries(nextRecords)
  if (entries.length > MAX_RUN_RECORDS) {
    entries.sort((left, right) => right[1].lastSeenAt - left[1].lastSeenAt)
    const kept = new Set(entries.slice(0, MAX_RUN_RECORDS).map(([id]) => id))
    for (const id of Object.keys(nextRecords)) {
      if (!kept.has(id)) delete nextRecords[id]
    }
  }

  return {
    store: {
      version: 1,
      bootstrapped: prev.bootstrapped || options.bootstrapped === true || descriptors.length > 0,
      records: nextRecords
    },
    cards,
    newlyInReview
  }
}

/**
 * One-click clean for history / lost Run cards. Only historical descriptors and
 * completed/cancelled tasks are archived; active/live/grace-period tasks, sessions,
 * bots and review work are untouched.
 * Records keep a `dismissedAt` marker so the same unchanged item stays hidden, while a
 * changed fingerprint can still surface the task again later.
 */
export function cleanRunCards(
  prevInput: PersistedRunStore,
  descriptors: readonly RunCardDescriptor[],
  options: { now: number }
): { store: PersistedRunStore; cleanedIds: string[] } {
  const prev = normalizeRunStore(prevInput)
  const nextRecords: Record<string, RunCardRecord> = { ...prev.records }
  const cleanedIds: string[] = []
  for (const descriptor of descriptors) {
    const cleanable =
      descriptor.historical ||
      descriptor.ticketStatus === 'completed' ||
      descriptor.ticketStatus === 'cancelled'
    if (!cleanable || descriptor.desiredBucket === 'working') continue
    const old = prev.records[descriptor.id]
    if (old?.dismissedAt && old.bucket === 'done' && old.fingerprint === descriptor.fingerprint) continue
    cleanedIds.push(descriptor.id)
    nextRecords[descriptor.id] = {
      id: descriptor.id,
      bucket: 'done',
      fingerprint: descriptor.fingerprint,
      reviewSinceAt: null,
      completedAt: old?.completedAt ?? options.now,
      manualConfirmed: old?.manualConfirmed ?? false,
      manualReopenAt: null,
      lastSeenAt: options.now,
      dismissedAt: options.now
    }
  }
  return {
    store: {
      ...prev,
      bootstrapped: true,
      records: nextRecords
    },
    cleanedIds
  }
}

export function confirmRunCard(
  prevInput: PersistedRunStore,
  id: string,
  fingerprint: string,
  now: number
): PersistedRunStore {
  const prev = normalizeRunStore(prevInput)
  const old = prev.records[id]
  const record: RunCardRecord = {
    id,
    bucket: 'done',
    fingerprint: fingerprint || old?.fingerprint || '',
    reviewSinceAt: null,
    completedAt: now,
    manualConfirmed: true,
    manualReopenAt: null,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: { ...prev.records, [id]: record }
  }
}

export function reopenRunCard(prevInput: PersistedRunStore, id: string, now: number): PersistedRunStore {
  const prev = normalizeRunStore(prevInput)
  const old = prev.records[id]
  const record: RunCardRecord = {
    id,
    bucket: 'review',
    fingerprint: old?.fingerprint || '',
    reviewSinceAt: now,
    completedAt: null,
    manualConfirmed: false,
    manualReopenAt: now,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: { ...prev.records, [id]: record }
  }
}

export function buildScanItems(
  snapshot: RunBoardSnapshot,
  now: number | Date = Date.now(),
  localRecords: Readonly<Record<string, RunCardRecord>> = {},
  historyMaxAgeMs: number = RUN_HISTORY_MAX_AGE_MS,
  lostGraceMs: number = RUN_LOST_GRACE_MS
): ScanItem[] {
  const { descriptors } = buildRunDescriptors(
    snapshot.runs,
    snapshot.workspaces,
    snapshot.projects,
    now,
    historyMaxAgeMs,
    lostGraceMs
  )
  const confirmedIds: string[] = [...(snapshot.confirmedIds || [])]
  const dismissedIds: string[] = [...(snapshot.dismissedIds || [])]
  for (const descriptor of descriptors) {
    const local = localRecords[descriptor.id]
    if (!local) continue
    if (local.fingerprint && local.fingerprint !== descriptor.fingerprint) continue
    if (local.dismissedAt) dismissedIds.push(descriptor.id)
    else if (local.manualConfirmed && local.bucket === 'done') confirmedIds.push(descriptor.id)
  }
  const rows = buildRunRows(
    { ...snapshot, confirmedIds, dismissedIds },
    now,
    historyMaxAgeMs,
    lostGraceMs
  )
  const items: ScanItem[] = []
  for (const row of rows) {
    if (!runRowIsPending(row)) continue
    const detail = row.summary.replace(/\s+/g, ' ').trim().slice(0, 180)
    const title = row.runName && row.runName !== row.title
      ? `${row.runName} · ${row.title}`
      : row.title
    if (row.ticketStatus === 'blocked') {
      items.push({
        kind: 'blocked',
        key: row.id,
        host: row.host,
        runId: row.runId,
        taskId: row.taskId,
        title,
        detail
      })
    } else if (row.ticketStatus === 'failed') {
      items.push({
        kind: 'failed',
        key: row.id,
        host: row.host,
        runId: row.runId,
        taskId: row.taskId,
        title,
        detail: detail || '任务状态为 failed'
      })
    } else if (row.ticketStatus === 'overdue-pending') {
      items.push({
        kind: 'overdue-pending',
        key: row.id,
        host: row.host,
        runId: row.runId,
        taskId: row.taskId,
        title,
        detail: detail || `复查日期 ${row.reviewDate || ''} 已过`
      })
    } else if (row.ticketStatus === 'unanswered') {
      items.push({
        kind: 'unanswered',
        key: row.id,
        host: row.host,
        runId: row.runId,
        ...(row.taskId ? { taskId: row.taskId } : {}),
        ...(row.messageId ? { messageId: row.messageId } : {}),
        title,
        detail
      })
    } else if (row.ticketStatus === 'no-router') {
      items.push({
        kind: 'no-router',
        key: row.id,
        host: row.host,
        runId: row.runId,
        title,
        detail: 'Run 没有绑定 Router'
      })
    }
  }
  items.sort(
    (left, right) =>
      left.kind.localeCompare(right.kind) ||
      left.runId.localeCompare(right.runId) ||
      left.title.localeCompare(right.title, 'zh-Hans-CN')
  )
  return items
}

export function summarizeScanItems(items: readonly ScanItem[]): ScanSummary {
  const count = (kind: ScanItem['kind']) => items.filter((item) => item.kind === kind).length
  const blocked = count('blocked')
  const unanswered = count('unanswered')
  const overduePending = count('overdue-pending')
  const failed = count('failed')
  const noRouter = count('no-router')
  return {
    blocked,
    unanswered,
    overduePending,
    failed,
    noRouter,
    total: blocked + unanswered + overduePending + failed + noRouter,
    items: items.slice(0, MAX_SCAN_SUMMARY_ITEMS),
    itemsTruncated: items.length > MAX_SCAN_SUMMARY_ITEMS
  }
}

export interface RunRow {
  key: string
  id: string
  host: string
  hostName: string
  runId: string
  runName: string
  kind: 'task' | 'message' | 'run'
  taskId?: string
  messageId?: string
  dispatchId?: string
  title: string
  status: string
  ticketStatus: RunTicketState | string
  section: 'attention' | 'working' | 'history'
  agent: string
  workspace: string
  workspaceName: string
  project: string
  projectName: string
  summary: string
  updatedAt: string
  overdue: boolean
  lost?: boolean
  dependencies: string[]
  blockedQuestion?: string
  reviewDate?: string
  canReassess: boolean
  unread: boolean
  /** Locally confirmed or replied; kept out of attention/working and shown only in history. */
  confirmed?: boolean
  spec: string
  result: string
  run: RunView
  task?: TaskView
  worker?: WorkerView
  messages: MessageView[]
}

export function buildRunRows(
  snapshot: RunBoardSnapshot,
  now: number | Date = Date.now(),
  historyMaxAgeMs: number = RUN_HISTORY_MAX_AGE_MS,
  lostGraceMs: number = RUN_LOST_GRACE_MS
): RunRow[] {
  const today = localDateString(now instanceof Date ? now : new Date(now))
  const nowMs = now instanceof Date ? now.getTime() : now
  const historyCutoff = historyMaxAgeMs > 0 ? nowMs - historyMaxAgeMs : Number.NEGATIVE_INFINITY
  const confirmedIds = new Set(snapshot.confirmedIds || [])
  const dismissedIds = new Set(snapshot.dismissedIds || [])
  const isStale = (updatedAt: string): boolean => {
    const ms = timestampMs(updatedAt)
    return ms > 0 && ms < historyCutoff
  }
  const rows: RunRow[] = []
  for (const run of snapshot.runs) {
    const runHasLiveWorker = run.workers.some((candidate) => candidate.liveness === 'live')
    let runHasUnfinished = false
    let actionableMessages = 0
    for (const task of run.tasks) {
      const rowId = runTaskCardId(run.host, run.runId, task.id)
      if (dismissedIds.has(rowId)) continue
      const confirmed = confirmedIds.has(rowId)
      const worker =
        task.worker ||
        run.workers.find((candidate) => task.dispatchId && candidate.dispatchId === task.dispatchId) ||
        run.workers.find((candidate) => candidate.taskId === task.id)
      const loc = locateRunContext(run, snapshot.workspaces, snapshot.projects, worker)
      const reviewDate =
        task.reviewDate || (task.status === 'pending' ? pendingReviewDate(task.result) : undefined)
      const blockedText =
        task.blockedQuestion || (task.status === 'blocked' ? blockedQuestion(task) : undefined)
      const normalizedTask: TaskView = {
        ...task,
        ...(reviewDate ? { reviewDate } : {}),
        ...(blockedText ? { blockedQuestion: blockedText } : {})
      }
      const overdue = isOverduePending(normalizedTask, today)
      const ticketStatus = taskTicketState(normalizedTask, overdue)
      const terminal = taskHasTerminalStatus(task.status) || ticketStatus === 'cancelled'
      const baseActionable =
        ticketStatus === 'blocked' || ticketStatus === 'failed' || ticketStatus === 'overdue-pending'
      const activeTask = ACTIVE_TASK_STATUSES.has(task.status) && ticketStatus !== 'overdue-pending'
      const lost = isLostActionableTask({
        actionable: baseActionable,
        runHasLiveWorker,
        task: normalizedTask,
        worker,
        run,
        nowMs,
        lostGraceMs
      })
      const historical =
        !runHasLiveWorker &&
        (ticketStatus === 'completed' ||
          ticketStatus === 'cancelled' ||
          lost ||
          (!activeTask && isStale(normalizedTask.updatedAt || run.updatedAt)))
      if (!terminal && !historical) runHasUnfinished = true
      const actionable = baseActionable && !historical
      const section: RunRow['section'] = confirmed
        ? 'history'
        : historical
          ? 'history'
          : actionable
            ? 'attention'
            : terminal || ticketStatus === 'completed'
              ? 'history'
              : 'working'
      const messages = run.messages.filter(
        (message) =>
          (message.taskId && message.taskId === task.id) ||
          (message.dispatchId && message.dispatchId === task.dispatchId) ||
          (worker?.terminal && (message.from === worker.terminal || message.to === worker.terminal))
      )
      rows.push({
        key: `${run.host}:${run.runId}:${task.id}`,
        id: rowId,
        host: run.host,
        hostName: run.hostName,
        runId: run.runId,
        runName: run.name,
        kind: 'task',
        taskId: task.id,
        ...(task.dispatchId || worker?.dispatchId ? { dispatchId: task.dispatchId || worker?.dispatchId } : {}),
        title: task.title,
        status: task.status,
        ticketStatus,
        section,
        agent: loc.agent,
        workspace: loc.workspace,
        workspaceName: loc.workspaceName,
        project: loc.project,
        projectName: loc.projectName,
        summary: taskPreview(normalizedTask, ticketStatus, worker, lost),
        updatedAt: task.updatedAt || run.updatedAt,
        overdue,
        ...(lost ? { lost: true } : {}),
        dependencies: task.dependencies || [],
        ...(normalizedTask.blockedQuestion ? { blockedQuestion: normalizedTask.blockedQuestion } : {}),
        ...(normalizedTask.reviewDate ? { reviewDate: normalizedTask.reviewDate } : {}),
        canReassess: Boolean(run.canReassess ?? run.handle),
        unread: false,
        ...(confirmed ? { confirmed: true } : {}),
        spec: task.spec,
        result: task.result,
        run,
        task,
        ...(worker ? { worker } : {}),
        messages
      })
    }

    for (const message of run.messages) {
      const type = (message.type || '').toLowerCase()
      const runHandle = `run:${run.runId}`
      const addressedToRun = message.to === runHandle || (!!run.handle && message.to === run.handle.trim())
      if (!addressedToRun || (type !== 'question' && type !== 'escalation')) continue
      const rowId = runMessageCardId(run.host, run.runId, message.id)
      if (dismissedIds.has(rowId)) continue
      const confirmed = confirmedIds.has(rowId)
      const evaluation = evaluateMessage(message, { run })
      if (evaluation.actionable) actionableMessages += 1
      const task =
        run.tasks.find((candidate) => message.taskId && candidate.id === message.taskId) ||
        run.tasks.find((candidate) => message.dispatchId && candidate.dispatchId === message.dispatchId)
      const worker =
        run.workers.find((candidate) => message.dispatchId && candidate.dispatchId === message.dispatchId) ||
        run.workers.find((candidate) => candidate.terminal && candidate.terminal === message.from)
      const loc = locateRunContext(run, snapshot.workspaces, snapshot.projects, worker)
      const historical = !runHasLiveWorker && isStale(message.createdAt || run.updatedAt)
      rows.push({
        key: `${run.host}:${run.runId}:msg:${message.id}`,
        id: rowId,
        host: run.host,
        hostName: run.hostName,
        runId: run.runId,
        runName: run.name,
        kind: 'message',
        ...(task?.id ? { taskId: task.id } : {}),
        ...(message.dispatchId ? { dispatchId: message.dispatchId } : {}),
        messageId: message.id,
        title: message.subject || (evaluation.actionable ? '等待你回复' : '已处理消息'),
        status: message.type,
        ticketStatus: 'unanswered',
        section: !confirmed && evaluation.actionable && !historical ? 'attention' : 'history',
        agent: loc.agent,
        workspace: loc.workspace,
        workspaceName: loc.workspaceName,
        project: loc.project,
        projectName: loc.projectName,
        summary: compactPreview(
          `${message.unread ? '未读' : '已读'} · ${evaluation.actionable ? '待回复' : message.replied ? '已回复' : '已处理'} · ${message.body || message.subject}`
        ),
        updatedAt: message.createdAt || run.updatedAt,
        overdue: false,
        dependencies: task?.dependencies || [],
        canReassess: Boolean(run.canReassess ?? run.handle),
        unread: message.unread,
        ...(confirmed ? { confirmed: true } : {}),
        spec: task?.spec || run.objective || '',
        result: task?.result || '',
        run,
        ...(task ? { task } : {}),
        ...(worker ? { worker } : {}),
        messages: [message]
      })
    }

    const noRouter =
      !(run.canReassess ?? Boolean(run.handle)) &&
      (runHasUnfinished || actionableMessages > 0 || runHasLiveWorker)
    if (!noRouter) continue
    const rowId = runNoRouterCardId(run.host, run.runId)
    if (dismissedIds.has(rowId)) continue
    const confirmed = confirmedIds.has(rowId)
    const historical = !runHasLiveWorker && isStale(run.updatedAt)
    const loc = locateRunContext(run, snapshot.workspaces, snapshot.projects)
    const reasonParts = [
      runHasUnfinished ? '仍有未完成任务' : '',
      actionableMessages > 0 ? `${actionableMessages} 条待回复消息` : '',
      runHasLiveWorker ? '仍有执行中的 worker' : ''
    ].filter(Boolean)
    rows.push({
      key: `${run.host}:${run.runId}:run`,
      id: rowId,
      host: run.host,
      hostName: run.hostName,
      runId: run.runId,
      runName: run.name,
      kind: 'run',
      title: run.name,
      status: 'no-router',
      ticketStatus: 'no-router',
      section: confirmed || historical ? 'history' : 'attention',
      agent: loc.agent,
      workspace: loc.workspace,
      workspaceName: loc.workspaceName,
      project: loc.project,
      projectName: loc.projectName,
      summary: `Run 没有绑定 Router${reasonParts.length ? ` · ${reasonParts.join(' · ')}` : ''}`,
      updatedAt: run.updatedAt,
      overdue: false,
      dependencies: [],
      canReassess: false,
      unread: actionableMessages > 0,
      ...(confirmed ? { confirmed: true } : {}),
      spec: run.objective || '',
      result: '',
      run,
      messages: run.messages.filter((message) => {
        const type = (message.type || '').toLowerCase()
        const runHandle = `run:${run.runId}`
        const addressedToRun =
          message.to === runHandle || (!!run.handle && message.to === run.handle.trim())
        return addressedToRun && (type === 'question' || type === 'escalation')
      })
    })
  }
  return rows
}

export const URGENT_RUN_TICKET_STATUSES = new Set(['blocked', 'failed', 'overdue-pending'])

export function runRowIsPending(row: RunRow): boolean {
  return row.section === 'attention' && !row.confirmed && !row.lost
}

export function runRowIsWorking(row: RunRow): boolean {
  return row.section === 'working' && !row.confirmed && !row.lost
}

export function runRowIsVisible(row: RunRow): boolean {
  return runRowIsPending(row) || runRowIsWorking(row)
}

export function runRowIsUrgent(row: RunRow): boolean {
  return runRowIsPending(row) && URGENT_RUN_TICKET_STATUSES.has(row.ticketStatus)
}

export function runRowMatchesScope(
  row: RunRow,
  scope: { host?: string; workspace?: string }
): boolean {
  if (scope.host && scope.host !== '__all__' && row.host !== scope.host) return false
  if (scope.workspace && scope.workspace !== '__all__') {
    const candidates = [row.workspace, row.workspaceName].filter(Boolean)
    if (!candidates.includes(scope.workspace)) return false
  }
  return true
}

export interface RunVisibility {
  rows: RunRow[]
  visible: RunRow[]
  pending: RunRow[]
  urgent: RunRow[]
  working: RunRow[]
  active: RunRow[]
  blocked: RunRow[]
  failed: RunRow[]
  overdue: RunRow[]
  unanswered: RunRow[]
  noRouter: RunRow[]
  completed: RunRow[]
  history: RunRow[]
}

export function summarizeRunVisibility(rows: readonly RunRow[]): RunVisibility {
  const list = [...rows]
  const pending = list.filter(runRowIsPending)
  const working = list.filter(runRowIsWorking)
  return {
    rows: list,
    visible: list.filter(runRowIsVisible),
    pending,
    urgent: list.filter(runRowIsUrgent),
    working,
    active: working.filter((row) => ACTIVE_TASK_STATUSES.has(row.ticketStatus)),
    blocked: pending.filter((row) => row.ticketStatus === 'blocked'),
    failed: pending.filter((row) => row.ticketStatus === 'failed'),
    overdue: pending.filter((row) => row.ticketStatus === 'overdue-pending'),
    unanswered: pending.filter((row) => row.ticketStatus === 'unanswered'),
    noRouter: pending.filter((row) => row.ticketStatus === 'no-router'),
    completed: list.filter((row) => row.ticketStatus === 'completed' && !row.lost),
    history: list.filter((row) => row.section === 'history')
  }
}

export function buildRunVisibility(
  snapshot: RunBoardSnapshot,
  now: number | Date = Date.now(),
  historyMaxAgeMs: number = RUN_HISTORY_MAX_AGE_MS,
  lostGraceMs: number = RUN_LOST_GRACE_MS
): RunVisibility {
  return summarizeRunVisibility(buildRunRows(snapshot, now, historyMaxAgeMs, lostGraceMs))
}

export function isRunTicketCard(card: Pick<ReviewCard, 'source'>): boolean {
  return card.source === 'task' || card.source === 'message' || card.source === 'run'
}

export function isUrgentReviewCard(
  card: Pick<ReviewCard, 'source' | 'needsDecision' | 'ticketStatus' | 'overdue'>
): boolean {
  return (
    card.source === 'bot-item' ||
    card.needsDecision === true ||
    card.overdue === true ||
    URGENT_RUN_TICKET_STATUSES.has(card.ticketStatus || '')
  )
}

export interface RunFilter {
  host?: string
  workspace?: string
  project?: string
  agent?: string
  status?: string
  query?: string
  includeHistory?: boolean
}

export function runRowMatches(row: RunRow, filter: RunFilter): boolean {
  if (!runRowMatchesScope(row, { host: filter.host, workspace: filter.workspace })) return false
  if (filter.project && filter.project !== '__all__' && row.project !== filter.project) return false
  if (filter.agent && filter.agent !== '__all__' && row.agent !== filter.agent) return false
  if (filter.status && filter.status !== '__all__') {
    if (filter.status === 'attention') {
      if (!runRowIsPending(row)) return false
    } else if (filter.status === 'active') {
      if (!runRowIsWorking(row) || !ACTIVE_TASK_STATUSES.has(row.ticketStatus)) return false
    } else if (filter.status === 'urgent') {
      if (!runRowIsUrgent(row)) return false
    } else if (row.ticketStatus !== filter.status) {
      return false
    }
  }
  if (!filter.includeHistory && row.section === 'history') return false
  const needle = (filter.query || '').trim().toLocaleLowerCase()
  if (needle) {
    const haystack = [
      row.title,
      row.summary,
      row.spec,
      row.result,
      row.runName,
      row.run.objective,
      row.agent,
      row.workspaceName,
      row.projectName,
      row.status,
      ...row.messages.map((message) => `${message.subject} ${message.body}`)
    ]
      .join(' ')
      .toLocaleLowerCase()
    if (!haystack.includes(needle)) return false
  }
  return true
}

export type RunGroupMode = 'run' | 'project' | 'workspace' | 'agent'

export interface RunRowGroup {
  key: string
  name: string
  rows: RunRow[]
}

export function groupRunRows(rows: readonly RunRow[], mode: RunGroupMode): RunRowGroup[] {
  const groups = new Map<string, RunRowGroup>()
  for (const row of rows) {
    const key =
      mode === 'run'
        ? row.runId
        : mode === 'project'
          ? row.project || '__none__'
          : mode === 'workspace'
            ? row.workspace || '__none__'
            : row.agent || '__none__'
    const name =
      mode === 'run'
        ? row.runName || row.runId
        : mode === 'project'
          ? row.projectName || '未分配项目'
          : mode === 'workspace'
            ? row.workspaceName || '未分组工作区'
            : row.agent || '未指定 Agent'
    const existing = groups.get(key)
    if (existing) existing.rows.push(row)
    else groups.set(key, { key, name, rows: [row] })
  }
  return [...groups.values()].sort(
    (left, right) =>
      right.rows.length - left.rows.length || left.name.localeCompare(right.name, 'zh-Hans-CN')
  )
}

export function filterRunSnapshotForQuery(snapshot: RunBoardSnapshot, query: string): RunBoardSnapshot {
  const needle = (query || '').trim().toLocaleLowerCase()
  if (!needle) return snapshot
  const runs: RunView[] = []
  for (const run of snapshot.runs) {
    const noRouterTerms = !(run.canReassess ?? Boolean(run.handle))
      ? '无 router no-router 没有绑定 router'
      : ''
    const runMatches = [run.name, run.objective, run.projectName, run.project, run.runId]
      .join(' ')
      .toLocaleLowerCase()
      .includes(needle) || noRouterTerms.includes(needle)
    const taskMatches = run.tasks.filter((task) =>
      [task.title, task.spec, task.result, task.resultTitle, task.blockedQuestion || '', task.dependencies.join(' '), task.status]
        .join(' ')
        .toLocaleLowerCase()
        .includes(needle)
    )
    const messageMatches = run.messages.filter((message) =>
      [message.subject, message.body, message.from, message.to, message.type]
        .join(' ')
        .toLocaleLowerCase()
        .includes(needle)
    )
    if (!runMatches && taskMatches.length === 0 && messageMatches.length === 0) continue
    runs.push(
      runMatches
        ? run
        : {
            ...run,
            tasks: taskMatches,
            messages: messageMatches,
            completedTasks: []
          }
    )
  }
  const { stats } = buildRunDescriptors(runs, snapshot.workspaces, snapshot.projects, snapshot.refreshedAt || Date.now())
  return { ...snapshot, runs, stats }
}
