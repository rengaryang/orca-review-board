import {
  COMPLETED_TASK_STATUSES,
  blockedQuestion,
  emptyRunStats,
  isSystemReceipt,
  type CacheInfo,
  type MessageView,
  type RunBoardSnapshot,
  type RunView,
  type TaskView,
  type WorkerView
} from './osaProtocol'
import { buildRunDescriptors, evaluateMessage } from './osaState'

export const CACHE_VERSION = 1
// Keep below Orca's 256 KiB (262144 UTF-8 bytes) per-value and panel-post limit.
export const CACHE_MAX_BYTES = 250_000

const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length
const newest = (a: string, b: string): number => (Date.parse(b) || 0) - (Date.parse(a) || 0)
const runScope = (run: Pick<RunView, 'host' | 'runId'>): string => `${run.host}::${run.runId}`
const taskKey = (run: Pick<RunView, 'host' | 'runId'>, taskId: string): string =>
  `${runScope(run)}::task::${taskId}`
const messageKey = (run: Pick<RunView, 'host' | 'runId'>, messageId: string): string =>
  `${runScope(run)}::msg::${messageId}`
const timeMs = (value: string): number => {
  const ms = Date.parse(value || '')
  return Number.isFinite(ms) ? ms : 0
}

const countField = (runs: readonly RunView[], field: 'tasks' | 'messages' | 'workers'): number =>
  runs.reduce((sum, run) => sum + (run[field]?.length || 0), 0)

function cacheInfo(
  original: RunBoardSnapshot,
  preview: RunBoardSnapshot
): CacheInfo {
  const prior = original.cache
  return {
    truncated: true,
    omittedRuns: (prior?.omittedRuns ?? 0) + original.runs.length - preview.runs.length,
    omittedTasks: (prior?.omittedTasks ?? 0) + countField(original.runs, 'tasks') - countField(preview.runs, 'tasks'),
    omittedMessages:
      (prior?.omittedMessages ?? 0) + countField(original.runs, 'messages') - countField(preview.runs, 'messages'),
    omittedWorkers:
      (prior?.omittedWorkers ?? 0) + countField(original.runs, 'workers') - countField(preview.runs, 'workers'),
    omittedWorkspaces:
      (prior?.omittedWorkspaces ?? 0) + original.workspaces.length - preview.workspaces.length,
    omittedProjects: (prior?.omittedProjects ?? 0) + original.projects.length - preview.projects.length,
    omittedWarnings: (prior?.omittedWarnings ?? 0) + original.warnings.length - preview.warnings.length
  }
}

function withInfo(original: RunBoardSnapshot, preview: Omit<RunBoardSnapshot, 'cache'>): RunBoardSnapshot {
  const result: RunBoardSnapshot = { ...preview, cache: cacheInfo(original, preview as RunBoardSnapshot) }
  return result
}

function trimTask(task: TaskView): TaskView {
  const blocked = task.status === 'blocked' ? task.blockedQuestion || blockedQuestion(task) : ''
  return {
    ...task,
    title: task.title.slice(0, 160),
    spec: '',
    result: '',
    resultTitle: (task.resultTitle || task.result).slice(0, 100),
    ...(blocked ? { blockedQuestion: blocked.slice(0, 180) } : {}),
    dependencies: task.dependencies.slice(0, 12),
    ...(task.searchMatch ? { searchMatch: task.searchMatch.slice(0, 80) } : {})
  }
}

function trimMessage(message: MessageView): MessageView {
  return {
    ...message,
    subject: message.subject.slice(0, 120),
    body: message.body.slice(0, 160),
    from: message.from.slice(0, 120),
    to: message.to.slice(0, 120),
    systemReceipt: isSystemReceipt(message)
  }
}

function trimWorker(worker: WorkerView): WorkerView {
  return {
    ...worker,
    agent: worker.agent.slice(0, 80),
    workspace: worker.workspace.slice(0, 200),
    terminal: worker.terminal.slice(0, 120)
  }
}

function trimRun(run: RunView): RunView {
  return {
    ...run,
    name: run.name.slice(0, 160),
    objective: run.objective.slice(0, 160),
    projectName: run.projectName.slice(0, 160),
    handle: run.handle.slice(0, 160),
    tasks: run.tasks.map(trimTask),
    messages: run.messages.map(trimMessage),
    workers: run.workers.slice(0, 40).map(trimWorker),
    completedTasks: []
  }
}

type PreviewBase = Omit<RunBoardSnapshot, 'cache'>

function prepareMeta(data: RunBoardSnapshot): PreviewBase {
  return {
    ...data,
    runs: [],
    workspaces: data.workspaces.map((workspace) => ({
      ...workspace,
      name: workspace.name.slice(0, 160),
      path: workspace.path.slice(0, 200),
      projectName: workspace.projectName.slice(0, 160)
    })),
    projects: data.projects.map((project) => ({ ...project, name: project.name.slice(0, 160) })),
    agents: (data.agents || []).map((agent) => ({ ...agent, name: agent.name.slice(0, 120) })),
    warnings: data.warnings.map((warning) => warning.slice(0, 160)),
    stats: emptyRunStats()
  }
}

interface RunPlan {
  source: RunView
  trimmed: RunView
  priority: boolean
}

interface CacheRecord {
  kind: 'task' | 'message'
  key: string
  priority: number
  at: number
}

function taskPriority(task: TaskView): number {
  if (task.status === 'blocked' || task.status === 'failed' || task.status === 'pending') return 0
  if (COMPLETED_TASK_STATUSES.has(task.status)) return 2
  return 1
}

function messagePriority(run: RunView, message: MessageView): number {
  if (evaluateMessage(message, { run }).actionable) return 0
  const type = (message.type || '').toLowerCase()
  if (!message.systemReceipt && !message.replied && (type === 'question' || type === 'escalation')) return 1
  return 2
}

function preparePlans(
  data: RunBoardSnapshot,
  priority: ReadonlySet<string>,
  now: number
): { plans: RunPlan[]; essentialTaskKeys: Set<string>; essentialMessageKeys: Set<string> } {
  const { descriptors } = buildRunDescriptors(data.runs, data.workspaces, data.projects, now)
  const activeTaskKeys = new Set<string>()
  const activeMessageKeys = new Set<string>()
  for (const descriptor of descriptors) {
    if (descriptor.desiredBucket !== 'review' && descriptor.desiredBucket !== 'working') continue
    const scope = runScope({ host: descriptor.host, runId: descriptor.runId })
    if (descriptor.taskId) activeTaskKeys.add(`${scope}::task::${descriptor.taskId}`)
    if (descriptor.messageId) activeMessageKeys.add(`${scope}::msg::${descriptor.messageId}`)
  }

  const plans: RunPlan[] = data.runs
    .map((source) => ({
      source,
      trimmed: trimRun(source),
      priority: priority.has(source.runId)
    }))
    .sort(
      (left, right) =>
        Number(right.priority) - Number(left.priority) ||
        newest(left.source.updatedAt, right.source.updatedAt)
    )
  const essentialTaskKeys = new Set<string>()
  const essentialMessageKeys = new Set<string>()

  for (const plan of plans) {
    for (const task of plan.trimmed.tasks) {
      const key = taskKey(plan.source, task.id)
      const terminal =
        COMPLETED_TASK_STATUSES.has(task.status) ||
        task.status === 'cancelled' ||
        task.status === 'canceled'
      if (!terminal || activeTaskKeys.has(key)) essentialTaskKeys.add(key)
    }
    for (const message of plan.trimmed.messages) {
      const key = messageKey(plan.source, message.id)
      const type = (message.type || '').toLowerCase()
      const openQuestion =
        !message.systemReceipt &&
        !message.replied &&
        (type === 'question' || type === 'escalation')
      if (
        activeMessageKeys.has(key) ||
        openQuestion ||
        evaluateMessage(message, { run: plan.source }).actionable
      ) {
        essentialMessageKeys.add(key)
      }
    }
  }

  for (const plan of plans) {
    for (const message of plan.trimmed.messages) {
      if (!essentialMessageKeys.has(messageKey(plan.source, message.id))) continue
      const task =
        plan.trimmed.tasks.find(
          (candidate) => Boolean(message.taskId) && candidate.id === message.taskId
        ) ||
        plan.trimmed.tasks.find(
          (candidate) =>
            Boolean(message.dispatchId) && candidate.dispatchId === message.dispatchId
        )
      if (task) essentialTaskKeys.add(taskKey(plan.source, task.id))
    }
    for (const task of plan.trimmed.tasks) {
      if (!essentialTaskKeys.has(taskKey(plan.source, task.id))) continue
      const matchingWorkers = plan.trimmed.workers.filter(
        (worker) =>
          worker.taskId === task.id ||
          (Boolean(task.dispatchId) && worker.dispatchId === task.dispatchId)
      )
      const terminals = new Set(
        matchingWorkers.map((worker) => worker.terminal).filter(Boolean)
      )
      for (const message of plan.trimmed.messages) {
        if (
          (Boolean(message.taskId) && message.taskId === task.id) ||
          (Boolean(task.dispatchId) && message.dispatchId === task.dispatchId) ||
          (Boolean(message.from) && terminals.has(message.from)) ||
          (Boolean(message.to) && terminals.has(message.to))
        ) {
          essentialMessageKeys.add(messageKey(plan.source, message.id))
        }
      }
    }
  }

  return { plans, essentialTaskKeys, essentialMessageKeys }
}

function buildCandidateRuns(
  plans: readonly RunPlan[],
  selectedTaskKeys: ReadonlySet<string>,
  selectedMessageKeys: ReadonlySet<string>
): RunView[] {
  const runs: RunView[] = []
  for (const plan of plans) {
    const tasks = plan.trimmed.tasks.filter((task) =>
      selectedTaskKeys.has(taskKey(plan.source, task.id))
    )
    const messages = plan.trimmed.messages.filter((message) =>
      selectedMessageKeys.has(messageKey(plan.source, message.id))
    )
    if (tasks.length === 0 && messages.length === 0) continue

    const taskIds = new Set(tasks.map((task) => task.id))
    const dispatchIds = new Set<string>()
    for (const task of tasks) if (task.dispatchId) dispatchIds.add(task.dispatchId)
    for (const message of messages) if (message.dispatchId) dispatchIds.add(message.dispatchId)
    const terminals = new Set<string>()
    for (const message of messages) {
      if (message.from) terminals.add(message.from)
      if (message.to) terminals.add(message.to)
    }
    const workers = plan.trimmed.workers.filter(
      (worker) =>
        taskIds.has(worker.taskId) ||
        (Boolean(worker.dispatchId) && dispatchIds.has(worker.dispatchId)) ||
        (Boolean(worker.terminal) && terminals.has(worker.terminal))
    )
    runs.push({ ...plan.trimmed, tasks, messages, workers, completedTasks: [] })
  }
  return runs
}

function buildPreviewSnapshot(
  original: RunBoardSnapshot,
  meta: PreviewBase,
  plans: readonly RunPlan[],
  selectedTaskKeys: ReadonlySet<string>,
  selectedMessageKeys: ReadonlySet<string>,
  now: number
): RunBoardSnapshot {
  const runs = buildCandidateRuns(plans, selectedTaskKeys, selectedMessageKeys)
  const { stats } = buildRunDescriptors(runs, meta.workspaces, meta.projects, now)
  return withInfo(original, { ...meta, runs, stats })
}

function orderedRecords(
  plans: readonly RunPlan[],
  selectedTaskKeys: ReadonlySet<string>,
  selectedMessageKeys: ReadonlySet<string>,
  preservePriority: boolean
): CacheRecord[] {
  const orderedPlans = [...plans].sort(
    (left, right) =>
      Number(right.priority) - Number(left.priority) ||
      newest(left.source.updatedAt, right.source.updatedAt)
  )
  const queues = orderedPlans.map((plan) => {
    const records: CacheRecord[] = []
    for (const task of plan.trimmed.tasks) {
      const key = taskKey(plan.source, task.id)
      if (!selectedTaskKeys.has(key)) continue
      records.push({
        kind: 'task',
        key,
        priority: preservePriority ? taskPriority(task) : 0,
        at: timeMs(task.updatedAt || plan.source.updatedAt)
      })
    }
    for (const message of plan.trimmed.messages) {
      const key = messageKey(plan.source, message.id)
      if (!selectedMessageKeys.has(key)) continue
      records.push({
        kind: 'message',
        key,
        priority: preservePriority ? messagePriority(plan.source, message) : 0,
        at: timeMs(message.createdAt || plan.source.updatedAt)
      })
    }
    records.sort((left, right) => left.priority - right.priority || right.at - left.at)
    return records
  })

  const result: CacheRecord[] = []
  const indexes = queues.map(() => 0)
  let advanced = true
  while (advanced) {
    advanced = false
    for (let index = 0; index < queues.length; index += 1) {
      const queue = queues[index]
      const cursor = indexes[index]
      if (cursor < queue.length) {
        result.push(queue[cursor])
        indexes[index] = cursor + 1
        advanced = true
      }
    }
  }
  return result
}

function fittingPrefix<T>(
  items: readonly T[],
  build: (slice: T[]) => RunBoardSnapshot
): RunBoardSnapshot | null {
  let low = 0
  let high = items.length
  let best: RunBoardSnapshot | null = null
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = build(items.slice(0, mid))
    if (bytes(candidate) <= CACHE_MAX_BYTES) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

function lastResortSnapshot(original: RunBoardSnapshot, meta: PreviewBase): RunBoardSnapshot {
  const empty: PreviewBase = {
    ...meta,
    runs: [],
    warnings: [],
    stats: emptyRunStats()
  }
  if (bytes(withInfo(original, empty)) <= CACHE_MAX_BYTES) return withInfo(original, empty)
  const workspacesPrefix = fittingPrefix(meta.workspaces, (workspaces) =>
    withInfo(original, { ...empty, workspaces })
  )
  if (workspacesPrefix) return workspacesPrefix
  return withInfo(original, {
    ...empty,
    workspaces: [],
    projects: [],
    agents: [],
    stats: emptyRunStats(),
    more: false
  })
}

export function cachePreview(data: RunBoardSnapshot, priorityRunIds: readonly string[] = []): RunBoardSnapshot {
  if (bytes(data) <= CACHE_MAX_BYTES) return data

  const now = data.refreshedAt || Date.now()
  const meta = prepareMeta(data)
  const { plans, essentialTaskKeys, essentialMessageKeys } = preparePlans(
    data,
    new Set(priorityRunIds),
    now
  )

  // 1. Keep every owner-actionable / review / working record across all Runs first.
  let selectedTaskKeys = new Set(essentialTaskKeys)
  let selectedMessageKeys = new Set(essentialMessageKeys)
  let current = buildPreviewSnapshot(
    data,
    meta,
    plans,
    selectedTaskKeys,
    selectedMessageKeys,
    now
  )
  if (bytes(current) > CACHE_MAX_BYTES) {
    const essentials = orderedRecords(plans, essentialTaskKeys, essentialMessageKeys, true)
    const packed = fittingPrefix(essentials, (slice) => {
      const taskSet = new Set<string>()
      const messageSet = new Set<string>()
      for (const record of slice) {
        if (record.kind === 'task') taskSet.add(record.key)
        else messageSet.add(record.key)
      }
      return buildPreviewSnapshot(data, meta, plans, taskSet, messageSet, now)
    })
    if (!packed || packed.runs.length === 0) return lastResortSnapshot(data, meta)
    current = packed
    selectedTaskKeys = new Set()
    selectedMessageKeys = new Set()
    for (const run of packed.runs) {
      for (const task of run.tasks) selectedTaskKeys.add(taskKey(run, task.id))
      for (const message of run.messages) selectedMessageKeys.add(messageKey(run, message.id))
    }
  }

  // 2. Spend whatever budget remains on recent non-essential history across Runs.
  if (bytes(current) < CACHE_MAX_BYTES) {
    const remainingTaskKeys = new Set<string>()
    const remainingMessageKeys = new Set<string>()
    for (const plan of plans) {
      for (const task of plan.trimmed.tasks) {
        const key = taskKey(plan.source, task.id)
        if (!selectedTaskKeys.has(key)) remainingTaskKeys.add(key)
      }
      for (const message of plan.trimmed.messages) {
        const key = messageKey(plan.source, message.id)
        if (!selectedMessageKeys.has(key)) remainingMessageKeys.add(key)
      }
    }
    const optional = orderedRecords(plans, remainingTaskKeys, remainingMessageKeys, false)
    if (optional.length > 0) {
      const baseTaskKeys = selectedTaskKeys
      const baseMessageKeys = selectedMessageKeys
      const expanded = fittingPrefix(optional, (slice) => {
        const taskSet = new Set(baseTaskKeys)
        const messageSet = new Set(baseMessageKeys)
        for (const record of slice) {
          if (record.kind === 'task') taskSet.add(record.key)
          else messageSet.add(record.key)
        }
        return buildPreviewSnapshot(data, meta, plans, taskSet, messageSet, now)
      })
      if (expanded) current = expanded
    }
  }
  return current
}

export function migrateCache(value: unknown): RunBoardSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const data = value as RunBoardSnapshot
  if (
    !Array.isArray(data.runs) ||
    !Array.isArray(data.workspaces) ||
    !Array.isArray(data.projects) ||
    !Array.isArray(data.warnings) ||
    !data.stats ||
    typeof data.stats !== 'object'
  ) {
    return null
  }
  if (!data.runs.every((run) => Array.isArray(run?.tasks) && Array.isArray(run?.messages) && Array.isArray(run?.workers))) {
    return null
  }
  return cachePreview(data)
}
