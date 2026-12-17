import {
  blockedQuestion,
  emptyRunStats,
  isSystemReceipt,
  type CacheInfo,
  type RunBoardSnapshot,
  type RunView,
  type TaskView
} from './osaProtocol'

export const CACHE_VERSION = 1
// Keep below Orca's 256 KiB (262144 UTF-8 bytes) per-value and panel-post limit.
export const CACHE_MAX_BYTES = 250_000

const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length
const newest = (a: string, b: string): number => (Date.parse(b) || 0) - (Date.parse(a) || 0)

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

function trimRun(run: RunView): RunView {
  return {
    ...run,
    name: run.name.slice(0, 160),
    objective: run.objective.slice(0, 160),
    projectName: run.projectName.slice(0, 160),
    handle: run.handle.slice(0, 160),
    tasks: run.tasks.map(trimTask),
    messages: run.messages.map((message) => ({
      ...message,
      subject: message.subject.slice(0, 120),
      body: message.body.slice(0, 160),
      from: message.from.slice(0, 120),
      to: message.to.slice(0, 120),
      systemReceipt: isSystemReceipt(message)
    })),
    workers: run.workers.slice(0, 40).map((worker) => ({
      ...worker,
      agent: worker.agent.slice(0, 80),
      workspace: worker.workspace.slice(0, 200),
      terminal: worker.terminal.slice(0, 120)
    }))
  }
}

function prepareBase(data: RunBoardSnapshot, priorityRunIds: readonly string[]): RunBoardSnapshot {
  const priority = new Set(priorityRunIds)
  return {
    ...data,
    runs: data.runs
      .map(trimRun)
      .sort((left, right) => Number(priority.has(right.runId)) - Number(priority.has(left.runId)) || newest(left.updatedAt, right.updatedAt)),
    workspaces: data.workspaces.map((workspace) => ({
      ...workspace,
      name: workspace.name.slice(0, 160),
      path: workspace.path.slice(0, 200),
      projectName: workspace.projectName.slice(0, 160)
    })),
    projects: data.projects.map((project) => ({ ...project, name: project.name.slice(0, 160) })),
    agents: (data.agents || []).map((agent) => ({ ...agent, name: agent.name.slice(0, 120) })),
    warnings: data.warnings.map((warning) => warning.slice(0, 160)),
    cache: undefined
  }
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

export function cachePreview(data: RunBoardSnapshot, priorityRunIds: readonly string[] = []): RunBoardSnapshot {
  if (bytes(data) <= CACHE_MAX_BYTES) return data

  const base = prepareBase(data, priorityRunIds)
  if (bytes(base) <= CACHE_MAX_BYTES) return withInfo(data, base)

  // 1. Drop oldest / lowest-priority Runs while keeping stats, projects and workspaces.
  const runsPrefix = fittingPrefix(base.runs, (runs) => withInfo(data, { ...base, runs } as RunBoardSnapshot))
  if (runsPrefix && runsPrefix.runs.length > 0) return runsPrefix

  // 2. Even one Run is too large: keep only its newest records, then drop everything if still oversized.
  const firstRun = base.runs[0]
  if (firstRun) {
    const records = [
      ...firstRun.tasks.map((task) => ({ task, message: undefined, at: task.updatedAt })),
      ...firstRun.messages.map((message) => ({ task: undefined, message, at: message.createdAt }))
    ].sort((left, right) => newest(left.at, right.at))
    const recordsPrefix = fittingPrefix(records, (slice) => {
      const tasks = slice.flatMap((record) => (record.task ? [record.task] : []))
      const messages = slice.flatMap((record) => (record.message ? [record.message] : []))
      const taskIds = new Set(tasks.map((task) => task.id))
      const dispatchIds = new Set(
        [...tasks.map((task) => task.dispatchId), ...messages.map((message) => message.dispatchId)].filter(Boolean)
      )
      const terminals = new Set(messages.flatMap((message) => [message.from, message.to]).filter(Boolean))
      const workers = firstRun.workers.filter(
        (worker) =>
          taskIds.has(worker.taskId) ||
          dispatchIds.has(worker.dispatchId) ||
          terminals.has(worker.terminal)
      )
      const run: RunView = { ...firstRun, tasks, messages, workers, completedTasks: [] }
      return withInfo(data, { ...base, runs: [run] } as RunBoardSnapshot)
    })
    if (recordsPrefix) return recordsPrefix
  }

  // 3. Last resort: keep stats + trimmed workspaces/projects, drop runs entirely.
  const emptyRunsBase = { ...base, runs: [], warnings: [] }
  if (bytes(withInfo(data, emptyRunsBase as RunBoardSnapshot)) <= CACHE_MAX_BYTES) {
    return withInfo(data, emptyRunsBase as RunBoardSnapshot)
  }
  const workspacePrefix = fittingPrefix(base.workspaces, (workspaces) =>
    withInfo(data, { ...emptyRunsBase, workspaces } as RunBoardSnapshot)
  )
  if (workspacePrefix) return workspacePrefix
  return withInfo(data, {
    ...emptyRunsBase,
    workspaces: [],
    projects: [],
    agents: [],
    stats: emptyRunStats(),
    more: false
  } as RunBoardSnapshot)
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
