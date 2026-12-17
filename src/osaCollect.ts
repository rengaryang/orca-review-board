import path from 'node:path'
import { hostEnvironment, type OsaCli } from './osaCli'
import {
  COMPLETED_TASK_STATUSES,
  blockedQuestion,
  isSystemReceipt,
  pendingReviewDate,
  type MessageView,
  type RunAgentOption,
  type RunProjectView,
  type RunView,
  type TaskView,
  type WorkerView,
  type WorkspaceView
} from './osaProtocol'
import { hostLabel, LOCAL_HOST, type BoardHost } from './protocol'

export interface CollectOptions {
  limit?: number
  force?: boolean
}

export interface HostRunCollection {
  host: BoardHost
  ok: boolean
  runs: RunView[]
  workspaces: WorkspaceView[]
  projects: RunProjectView[]
  agents: RunAgentOption[]
  warnings: string[]
  more: boolean
  error?: string
}

export interface RunReadInput {
  host: BoardHost
  rawRun: Record<string, any>
  rawTasks: Record<string, any>[]
  rawWorkers: Record<string, any>[]
  rawMessages: Record<string, any>[]
  workspaces?: WorkspaceView[]
  projects?: RunProjectView[]
}

export function parseJsonValue(value: unknown): any {
  if (typeof value !== 'string') return value || {}
  try {
    return JSON.parse(value)
  } catch {
    return {}
  }
}

// Orca's SQLite timestamps without offsets are UTC, not the desktop's local timezone.
export function normalizeTime(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    return Number.isFinite(date.getTime()) ? date.toISOString() : ''
  }
  if (typeof value !== 'string' || !value.trim()) return ''
  const clean = value.trim()
  if (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(clean)) return `${clean.replace(' ', 'T')}Z`
  return clean
}

export function mapWorkerRow(worker: Record<string, any>): WorkerView {
  const projection = worker.projection && typeof worker.projection === 'object' ? worker.projection : {}
  const resource = worker.resource && typeof worker.resource === 'object' ? worker.resource : {}
  const agent = projection.provider?.id || worker.agent || ''
  return {
    dispatchId: String(worker.dispatchId || worker.dispatch_id || '').trim(),
    taskId: String(worker.taskId || worker.task_id || '').trim(),
    state: String(projection.outcome || worker.workerState || worker.state || '').trim(),
    liveness: String(projection.liveness?.verdict || '').trim(),
    activity: String(projection.stage?.activity || '').trim(),
    agent,
    agentSource: projection.provider ? '派发记录' : '',
    terminal: String(worker.agentTerminalHandle || resource.terminalHandle || worker.terminal || '').trim(),
    terminalState: String(worker.terminalState || '').trim(),
    workspace: String(projection.workspace?.id || resource.worktreeId || '').trim(),
    hostId: String(projection.host?.id || worker.hostId || '').trim(),
    updatedAt: normalizeTime(
      resource.releaseCompletedAt || resource.releaseRequestedAt || projection.liveness?.observedAt || worker.updatedAt
    )
  }
}

function mapDependencies(rawTask: Record<string, any>, rawTasks: Record<string, any>[]): string[] {
  const parsed = parseJsonValue(rawTask.deps ?? rawTask.dependencies)
  const values: unknown[] = Array.isArray(parsed) ? parsed : []
  const names: string[] = []
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue
    const dependency = rawTasks.find((candidate) => candidate.id === value)
    if (!dependency) {
      names.push(value)
      continue
    }
    if (!COMPLETED_TASK_STATUSES.has(String(dependency.status || ''))) {
      names.push(String(dependency.task_title || dependency.title || dependency.display_name || value))
    }
  }
  return names
}

export function mapTaskRow(
  rawTask: Record<string, any>,
  rawTasks: Record<string, any>[],
  workers: WorkerView[] = [],
  runId = ''
): TaskView {
  const resultPayload = parseJsonValue(rawTask.result)
  const resultRecord = resultPayload && typeof resultPayload === 'object' && !Array.isArray(resultPayload)
    ? resultPayload
    : {}
  const resultText =
    typeof resultRecord.body === 'string' && resultRecord.body
      ? resultRecord.body
      : typeof resultRecord.subject === 'string' && resultRecord.subject
        ? resultRecord.subject
        : typeof rawTask.result === 'string' && !rawTask.result.trim().startsWith('{')
          ? rawTask.result
          : ''
  const status = String(rawTask.status || 'unknown')
  const dispatchId = String(rawTask.dispatch_id || rawTask.dispatchId || '').trim()
  const worker =
    workers.find((candidate) => dispatchId && candidate.dispatchId === dispatchId) ||
    workers.find((candidate) => candidate.taskId === rawTask.id)
  const view: TaskView = {
    id: String(rawTask.id || ''),
    runId: String(rawTask.run_id || rawTask.runId || runId || ''),
    title: String(rawTask.task_title || rawTask.title || rawTask.display_name || '待命名任务'),
    status,
    spec: String(rawTask.spec || ''),
    result: resultText,
    resultTitle: typeof resultRecord.subject === 'string' ? resultRecord.subject : '',
    resultSource: typeof resultRecord.provenance === 'string' ? resultRecord.provenance : '',
    dependencies: mapDependencies(rawTask, rawTasks),
    updatedAt: normalizeTime(rawTask.updated_at || rawTask.updatedAt || rawTask.completed_at || rawTask.created_at),
    dispatchId: dispatchId || worker?.dispatchId || '',
    assignee: String(rawTask.assignee_handle || rawTask.assignee || '').trim(),
    ...(worker ? { worker } : {})
  }
  if (status === 'pending') {
    const reviewDate = pendingReviewDate(resultText)
    if (reviewDate) view.reviewDate = reviewDate
  }
  if (status === 'blocked') view.blockedQuestion = blockedQuestion(view)
  return view
}

const REPLY_TYPES = new Set(['answer', 'status', 'worker_done', 'merge_ready', 'decision_gate'])
const REQUEST_TYPES = new Set(['question', 'escalation', 'handoff', 'dispatch'])

/**
 * Computes whether each message already has a reply by combining explicit thread links,
 * shared thread roots, sender/recipient direction and later timestamps — never by thread id alone.
 */
export function computeReplied(
  messages: MessageView[],
  runRaw: Record<string, any>
): Map<string, string> {
  const repliedBy = new Map<string, string>()
  const sorted = [...messages].sort(
    (left, right) => (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0)
  )
  const runId = String(runRaw.id || '')
  const coordinator = String(runRaw.coordinator_handle || '').trim()
  const runHandle = runId ? `run:${runId}` : ''
  for (const message of sorted) {
    if (!message.id) continue
    const messageTs = Date.parse(message.createdAt) || 0
    const recipients = new Set<string>()
    if (message.to) recipients.add(message.to)
    if (runHandle && message.to === runHandle && coordinator) recipients.add(coordinator)
    if (message.dispatchId) recipients.add(`dispatch:${message.dispatchId}`)

    const reply = sorted.find((candidate) => {
      if (!candidate.id || candidate.id === message.id) return false
      const replyTs = Date.parse(candidate.createdAt) || 0
      if (messageTs > 0 && replyTs > 0 && replyTs <= messageTs) return false
      if (candidate.from && candidate.from === message.from) return false
      const fromRecipient =
        recipients.has(candidate.from) ||
        (runHandle && message.to === runHandle && !!coordinator && candidate.from === coordinator)
      if (!fromRecipient) return false
      const directThread = Boolean(candidate.threadId) && candidate.threadId === message.id
      const toOriginalSender =
        !candidate.to ||
        candidate.to === message.from ||
        (message.dispatchId && candidate.to === `dispatch:${message.dispatchId}`) ||
        candidate.to === message.to
      const sameThread = Boolean(message.threadId) && candidate.threadId === message.threadId
      const looksLikeReply = REPLY_TYPES.has(candidate.type) || REQUEST_TYPES.has(message.type)
      return (directThread && toOriginalSender) || (sameThread && looksLikeReply && toOriginalSender)
    })
    if (reply?.id) repliedBy.set(message.id, reply.id)
  }
  return repliedBy
}

export function messageViews(rawMessages: Record<string, any>[], runRaw: Record<string, any>): MessageView[] {
  const mapped: MessageView[] = rawMessages.map((message) => {
    const payload = parseJsonValue(message.payload)
    const subject = String(message.subject || '')
    const body = String(message.body || '')
    const deliveredAt = normalizeTime(message.delivered_at || message.deliveredAt)
    const read = message.read
    const unread = read === 0 || read === false || read === '0'
    return {
      id: String(message.id || ''),
      from: String(message.from_handle || message.from || ''),
      to: String(message.to_handle || message.to || ''),
      subject,
      body,
      type: String(message.type || ''),
      createdAt: normalizeTime(message.created_at || message.createdAt),
      unread,
      deliveredAt,
      delivered: Boolean(deliveredAt),
      taskId: String(payload?.taskId || payload?.task_id || ''),
      dispatchId: String(payload?.dispatchId || payload?.dispatch_id || ''),
      threadId: String(message.thread_id || ''),
      replied: false,
      source: String(payload?.source || ''),
      systemReceipt: isSystemReceipt({ id: String(message.id || ''), subject, body })
    }
  })
  const repliedBy = computeReplied(mapped, runRaw)
  return mapped.map((message) => {
    const replyId = repliedBy.get(message.id)
    return replyId ? { ...message, replied: true, repliedBy: replyId } : message
  })
}

function runName(rawRun: Record<string, any>, tasks: TaskView[], runId: string): string {
  if (typeof rawRun.name === 'string' && rawRun.name.trim()) return rawRun.name.trim()
  const objective = typeof rawRun.objective === 'string' ? rawRun.objective.trim() : ''
  if (objective && !/^osa\s+[a-f0-9]{16}/i.test(objective)) return objective
  return tasks[0]?.title || runId
}

export function readRunFromRaw(input: RunReadInput): RunView {
  const { host, rawRun, rawTasks, rawWorkers, rawMessages } = input
  const runId = String(rawRun.id || '')
  const workers = rawWorkers.map(mapWorkerRow)
  const tasks = rawTasks.map((task) => mapTaskRow(task, rawTasks, workers, runId))
  const messages = messageViews(
    rawMessages.filter((message) => String(message.run_id || message.runId || '') === runId),
    rawRun
  )
  const project = String(rawRun.project || rawRun.projectId || rawRun.project_id || '')
  const projectName =
    (input.projects || []).find((candidate) => candidate.id === project)?.name || project
  const handle = String(rawRun.coordinator_handle || '').trim()
  const updatedAt =
    normalizeTime(rawRun.updated_at || rawRun.updatedAt) ||
    [...tasks.map((task) => task.updatedAt), ...messages.map((message) => message.createdAt)]
      .filter((value) => Number.isFinite(Date.parse(value)))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ||
    ''
  return {
    runId,
    name: runName(rawRun, tasks, runId),
    objective: String(rawRun.objective || ''),
    project,
    projectName,
    handle,
    canReassess: Boolean(handle),
    activeTaskCount: tasks.filter((task) => ['pending', 'ready', 'dispatched'].includes(task.status)).length,
    tasks,
    workers,
    messages,
    updatedAt,
    host: host.key,
    hostName: hostLabel(host.key)
  }
}

async function workersFor(cli: OsaCli, env: string | undefined, runId: string, force?: boolean): Promise<Record<string, any>[]> {
  const workers: Record<string, any>[] = []
  let cursor = ''
  const seenCursors = new Set<string>()
  do {
    const page = await cli.workerList(env, runId, cursor, { force })
    workers.push(...page.workers)
    cursor = page.nextCursor
    if (cursor && seenCursors.has(cursor)) break
    if (cursor) seenCursors.add(cursor)
  } while (cursor)
  return workers
}

export async function collectHostRuns(
  cli: OsaCli,
  host: BoardHost,
  options: CollectOptions = {}
): Promise<HostRunCollection> {
  const empty: HostRunCollection = {
    host,
    ok: false,
    runs: [],
    workspaces: [],
    projects: [],
    agents: [],
    warnings: [],
    more: false
  }
  if (host.kind === 'remote' && host.sshConnected === false) {
    return { ...empty, error: `SSH 隧道未连接（${host.sshTarget || host.name}）` }
  }
  const env = hostEnvironment(host)
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 40)))
  const readOptions = { force: options.force }
  const warnings: string[] = []

  let rawRuns: Record<string, any>[] = []
  let more = false
  try {
    let cursor = ''
    const seen = new Set<string>()
    while (rawRuns.length < limit) {
      const page = await cli.runList(env, Math.min(100, limit - rawRuns.length), cursor, readOptions)
      rawRuns.push(...page.runs)
      cursor = page.nextCursor
      if (!cursor) break
      if (seen.has(cursor)) break
      seen.add(cursor)
      more = true
    }
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) }
  }

  const [inboxResult, worktreesResult, projectsResult, terminalsResult, agentsResult] = await Promise.all([
    cli.inbox(env, { ...readOptions, limit: 1000 }).catch((error) => {
      warnings.push(`消息读取失败：${error instanceof Error ? error.message : String(error)}`)
      return { messages: [] as Record<string, any>[] }
    }),
    cli.worktreeList(env, readOptions).catch((error) => {
      warnings.push(`工作区列表读取失败：${error instanceof Error ? error.message : String(error)}`)
      return { worktrees: [] as Record<string, any>[] }
    }),
    cli.projectList(env, readOptions).catch((error) => {
      warnings.push(`项目列表读取失败：${error instanceof Error ? error.message : String(error)}`)
      return { projects: [] as Record<string, any>[] }
    }),
    cli.terminalList(env, readOptions).catch(() => ({ terminals: [] as Record<string, any>[] })),
    cli.agentInstalled(env, '', readOptions).catch(() => ({ agents: [] as Record<string, any>[] }))
  ])

  const projects: RunProjectView[] = (Array.isArray(projectsResult.projects) ? projectsResult.projects : []).map(
    (project: Record<string, any>) => ({
      id: String(project.id || ''),
      name: String(project.displayName || project.name || project.id || ''),
      host: host.key
    })
  )
  const workspaces: WorkspaceView[] = (Array.isArray(worktreesResult.worktrees) ? worktreesResult.worktrees : []).map(
    (worktree: Record<string, any>) => {
      const project = String(worktree.projectId || worktree.repoId || '')
      return {
        id: String(worktree.id || ''),
        name: String(worktree.displayName || path.basename(worktree.path || worktree.id || '') || worktree.id || ''),
        path: String(worktree.path || ''),
        project,
        projectName: projects.find((candidate) => candidate.id === project)?.name || project,
        host: host.key
      }
    }
  )
  const terminals: Record<string, any>[] = Array.isArray(terminalsResult.terminals) ? terminalsResult.terminals : []
  const agents: RunAgentOption[] = (Array.isArray(agentsResult.agents) ? agentsResult.agents : [])
    .filter((agent: Record<string, any>) => typeof agent?.id === 'string' && agent.id.trim())
    .map((agent: Record<string, any>) => ({
      id: String(agent.id).trim(),
      name: String(agent.name || agent.id).trim(),
      host: host.key
    }))
  const inboxMessages: Record<string, any>[] = Array.isArray(inboxResult.messages) ? inboxResult.messages : []
  const runs: RunView[] = []

  for (let index = 0; index < rawRuns.length; index += 4) {
    const batch = await Promise.all(
      rawRuns.slice(index, index + 4).map(async (rawRun) => {
        try {
          const [tasksResponse, rawWorkers] = await Promise.all([
            cli.taskList(env, rawRun.id, readOptions),
            workersFor(cli, env, rawRun.id, options.force)
          ])
          const view = readRunFromRaw({
            host,
            rawRun,
            rawTasks: tasksResponse.tasks,
            rawWorkers,
            rawMessages: inboxMessages,
            workspaces,
            projects
          })
          for (const worker of view.workers) {
            if (!worker.terminal) continue
            const terminal = terminals.find(
              (candidate) =>
                candidate.handle === worker.terminal ||
                candidate.id === worker.terminal ||
                candidate.terminalId === worker.terminal
            )
            if (terminal) {
              if (!worker.agent && terminal.agentIdentity) {
                worker.agent = String(terminal.agentIdentity)
                worker.agentSource = '当前关联窗口'
              }
              if (!worker.workspace) {
                worker.workspace = String(terminal.worktreeId || terminal.workspaceId || '')
              }
            }
          }
          return view
        } catch (error) {
          warnings.push(`${rawRun.id} 读取失败：${error instanceof Error ? error.message : String(error)}`)
          return null
        }
      })
    )
    runs.push(...batch.filter((run): run is RunView => run !== null))
  }

  return {
    host,
    ok: true,
    runs,
    workspaces,
    projects,
    agents,
    warnings,
    more
  }
}

export interface AllHostsRunCollection {
  hosts: HostRunCollection[]
  warnings: string[]
}

export async function collectRunsAcrossHosts(
  cli: OsaCli,
  hosts: BoardHost[],
  options: CollectOptions = {}
): Promise<AllHostsRunCollection> {
  const outcomes = await Promise.all(
    hosts.map(async (host): Promise<HostRunCollection> => {
      try {
        return await collectHostRuns(cli, host, options)
      } catch (error) {
        return {
          host,
          ok: false,
          runs: [],
          workspaces: [],
          projects: [],
          agents: [],
          warnings: [],
          more: false,
          error: error instanceof Error ? error.message : String(error)
        }
      }
    })
  )
  const warnings: string[] = []
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      warnings.push(
        `${outcome.host.key === LOCAL_HOST ? '本机' : `主机「${outcome.host.name}」`} Run / 工单读取失败：${outcome.error || '未知错误'}`
      )
    }
    for (const warning of outcome.warnings) {
      warnings.push(`${outcome.host.key === LOCAL_HOST ? '本机' : outcome.host.name}：${warning}`)
    }
  }
  return { hosts: outcomes, warnings }
}
