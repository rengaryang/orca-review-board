import type { OsaCli } from './osaCli'
import { hostEnvironment } from './osaCli'
import { mapWorkerRow, messageViews, normalizeTime, readRunFromRaw } from './osaCollect'
import type {
  MessageView,
  RunDetail,
  RunView,
  Selection,
  TaskView,
  WorkerView
} from './osaProtocol'
import type { BoardHost } from './protocol'

export interface ResolvedRunSelection {
  host: BoardHost
  run: RunView
  task?: TaskView
  worker?: WorkerView
  coordinatorHandle: string
  rawRun: Record<string, any>
}

export function belongsToTask(message: MessageView, task: TaskView, worker?: WorkerView): boolean {
  if (message.taskId) return message.taskId === task.id
  if (message.dispatchId) return message.dispatchId === (worker?.dispatchId || task.dispatchId)
  return Boolean(worker && worker.terminal) && (message.from === worker!.terminal || message.to === worker!.terminal)
}

async function workersForRun(
  cli: OsaCli,
  env: string | undefined,
  runId: string
): Promise<Record<string, any>[]> {
  const workers: Record<string, any>[] = []
  let cursor = ''
  const seen = new Set<string>()
  do {
    const page = await cli.workerList(env, runId, cursor, { force: true })
    workers.push(...page.workers)
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) break
    if (cursor) seen.add(cursor)
  } while (cursor)
  return workers
}

export async function resolveRunSelection(
  cli: OsaCli,
  host: BoardHost,
  selection: Selection
): Promise<ResolvedRunSelection> {
  if (!selection || !selection.runId || !/^run_[\w-]+$/.test(selection.runId)) {
    throw new Error('无效 Run')
  }
  const env = hostEnvironment(host)
  const [shown, inbox, tasksResponse, rawWorkers, worktrees, projects] = await Promise.all([
    cli.runShow(env, selection.runId, { force: true }),
    cli
      .inbox(env, { limit: 1000, force: true, runId: selection.runId })
      .catch(() => ({ messages: [] as Record<string, any>[] })),
    cli.taskList(env, selection.runId, { force: true }),
    workersForRun(cli, env, selection.runId),
    cli.worktreeList(env, { force: true }).catch(() => ({ worktrees: [] as Record<string, any>[] })),
    cli.projectList(env, { force: true }).catch(() => ({ projects: [] as Record<string, any>[] }))
  ])
  if (!shown.run) throw new Error('Run 已不存在，请刷新')
  const projectRows: { id: string; name: string; host: string }[] = (
    Array.isArray(projects.projects) ? projects.projects : []
  ).map((project: Record<string, any>) => ({
    id: String(project.id || ''),
    name: String(project.displayName || project.name || project.id || ''),
    host: host.key
  }))
  const workspaceRows = (Array.isArray(worktrees.worktrees) ? worktrees.worktrees : []).map(
    (worktree: Record<string, any>) => ({
      id: String(worktree.id || ''),
      name: String(worktree.displayName || worktree.path || worktree.id || ''),
      path: String(worktree.path || ''),
      project: String(worktree.projectId || worktree.repoId || ''),
      projectName: '',
      host: host.key
    })
  )
  const run = readRunFromRaw({
    host,
    rawRun: shown.run,
    rawTasks: tasksResponse.tasks,
    rawWorkers,
    rawMessages: inbox.messages || [],
    workspaces: workspaceRows,
    projects: projectRows
  })
  const task = selection.taskId
    ? run.tasks.find((candidate) => candidate.id === selection.taskId)
    : selection.messageId
      ? run.tasks.find((candidate) => {
          const message = run.messages.find((item) => item.id === selection.messageId)
          return Boolean(
            message &&
              ((message.taskId && message.taskId === candidate.id) ||
                (message.dispatchId && message.dispatchId === candidate.dispatchId))
          )
        })
      : undefined
  if (selection.taskId && !task) throw new Error('任务已不存在，请刷新')
  const message = selection.messageId
    ? run.messages.find((candidate) => candidate.id === selection.messageId)
    : undefined
  let worker = selection.dispatchId
    ? run.workers.find(
        (candidate) =>
          candidate.dispatchId === selection.dispatchId && (!task || candidate.taskId === task.id)
      )
    : run.workers.find((candidate) => candidate.dispatchId === task?.dispatchId) ||
      run.workers.find((candidate) => candidate.taskId === task?.id) ||
      run.workers.find(
        (candidate) =>
          (!!message?.dispatchId && candidate.dispatchId === message.dispatchId) ||
          (!!message?.from && candidate.terminal === message.from)
      ) ||
      (task ? undefined : run.workers[0])
  if (!worker) {
    const dispatchId = selection.dispatchId || task?.dispatchId
    if (dispatchId) {
      try {
        const shown = await cli.workerShow(env, dispatchId, { force: true })
        if (shown.worker || shown.dispatch) {
          worker = mapWorkerRow({
            ...(shown.worker || {}),
            ...(shown.dispatch || {}),
            dispatchId
          })
        }
      } catch {
        // worker-show is a best-effort fallback when worker-list has no matching row.
      }
    }
  }
  if (selection.dispatchId && !worker) throw new Error('执行记录不属于此任务，请刷新')
  if (worker?.terminal && (!worker.workspace || !worker.agent)) {
    const shownTerminal = (await cli
      .terminalShow(env, worker.terminal, { force: true })
      .catch(() => ({}))) as Record<string, any>
    const terminal = shownTerminal.terminal as Record<string, any> | undefined
    if (terminal) {
      worker.workspace ||= String(terminal.worktreeId || terminal.workspaceId || '')
      worker.agent ||= String(terminal.agentIdentity || '')
    }
  }
  return {
    host,
    run,
    ...(task ? { task } : {}),
    ...(worker ? { worker } : {}),
    coordinatorHandle: String(shown.run.coordinator_handle || '').trim(),
    rawRun: shown.run
  }
}

export interface FormattedWorkerRead {
  source: string
  text: string
  cursor: string
  limited: boolean
  warnings: string[]
}

export function formatWorkerRead(result: Record<string, any>, history: boolean): FormattedWorkerRead {
  const transcript = result.transcript
  const cursor = String(result.cursor || transcript?.nextCursor || '')
  const messages: any[] = Array.isArray(transcript?.messages) ? transcript.messages : []
  const warnings: string[] = Array.isArray(result.warnings) ? result.warnings.map(String) : []
  let text = ''
  let partial = false
  let clipped = false
  let source = `${result.source || '执行记录'} · ${history ? '历史记录' : transcript ? '最近一轮' : '终端尾部（无法识别完整轮次）'}`
  if (transcript && !history) {
    const conversation = messages
      .filter((message) => ['user', 'assistant'].includes(message.role))
      .map((message) => ({
        role: message.role,
        text: (Array.isArray(message.blocks) ? message.blocks : [])
          .filter((block: any) => block?.type === 'text')
          .map((block: any) => String(block.text || ''))
          .join('\n')
      }))
      .filter((message) => message.text.trim())
    const lastUser = conversation.map((message) => message.role).lastIndexOf('user')
    partial = lastUser < 0
    const user = lastUser >= 0 ? conversation[lastUser].text : ''
    const replies = (lastUser >= 0 ? conversation.slice(lastUser + 1) : conversation.slice(-1))
      .filter((message) => message.role === 'assistant')
      .map((message) => message.text)
      .join('\n\n')
    clipped = user.length > 4000 || replies.length > 7900
    text = `${user ? `user：${user.slice(0, 4000)}` : ''}${user && replies ? '\n\n' : ''}${
      replies ? `assistant：${replies.slice(-7900)}` : ''
    }`
    if (!text) text = '最近窗口没有可展示的用户输入或智能体回复。'
  } else if (transcript) {
    text = messages
      .filter((message) => message.role !== 'reasoning')
      .map((message) => {
        const body = (Array.isArray(message.blocks) ? message.blocks : [])
          .map((block: any) => {
            if (block?.type === 'text') return String(block.text || '')
            if (block?.type === 'tool-call') return `[工具 ${block.name || 'call'}]`
            if (block?.type === 'tool-result') return String(block.output || '')
            return ''
          })
          .filter(Boolean)
          .join('\n')
        return `${message.role}：${body}`
      })
      .join('\n\n')
    clipped = text.length > 60_000
    text = text.slice(0, 60_000)
  } else {
    text = (Array.isArray(result.terminal?.tail) ? result.terminal.tail : Array.isArray(result.tail) ? result.tail : [])
      .join('\n')
    partial = true
  }
  if (partial && transcript) warnings.push('尾部窗口未找到用户输入，仅展示最近回复；本轮不完整。')
  if (clipped) warnings.push('输出超过显示预算，已截断；可读取历史记录。')
  if (result.contentComplete === false) warnings.push('执行记录尚有更早内容，可继续读取历史记录。')
  return {
    source,
    text: text || '这页没有可展示的对话内容',
    cursor: history ? cursor : '',
    limited: partial || clipped || result.contentComplete === false,
    warnings
  }
}

export async function buildRunDetail(
  cli: OsaCli,
  host: BoardHost,
  input: Selection & { cursor?: string; history?: boolean }
): Promise<RunDetail> {
  const resolved = await resolveRunSelection(cli, host, input)
  const { run, task, worker } = resolved
  const env = hostEnvironment(host)
  let messages = task ? run.messages.filter((message) => belongsToTask(message, task, worker)) : run.messages
  if (input.messageId) {
    const selected = run.messages.find((message) => message.id === input.messageId)
    if (selected) {
      const related = new Set(
        run.messages
          .filter(
            (message) =>
              message.id === selected.id ||
              (selected.threadId && message.threadId === selected.threadId) ||
              message.repliedBy === selected.id ||
              message.id === selected.repliedBy
          )
          .map((message) => message.id)
      )
      messages = run.messages.filter((message) => related.has(message.id))
    }
  }
  const warnings: string[] = []
  if (messages.length > 200) {
    warnings.push(`往来消息共 ${messages.length} 条，此处仅展示最近 200 条。`)
    messages = messages.slice(-200)
  }
  const fields = {
    host: host.key,
    runId: run.runId,
    ...(task ? { taskId: task.id } : {}),
    ...(worker ? { dispatchId: worker.dispatchId } : {}),
    run: {
      runId: run.runId,
      name: run.name,
      objective: run.objective,
      project: run.project,
      projectName: run.projectName,
      handle: run.handle,
      canReassess: Boolean(resolved.coordinatorHandle),
      updatedAt: run.updatedAt,
      host: run.host,
      hostName: run.hostName
    },
    ...(task ? { task } : {}),
    workers: run.workers,
    spec: task?.spec || run.objective,
    result: task?.result || '',
    messages
  }
  if (!worker) {
    return {
      ...fields,
      source: '尚无会话',
      text: '尚无执行者会话；可展开任务与消息记录。',
      cursor: '',
      limited: false,
      warnings
    }
  }
  let result: Record<string, any>
  try {
    result = await cli.workerRead(
      env,
      worker.dispatchId,
      { limit: input.history ? 50 : 32, ...(input.cursor ? { cursor: input.cursor } : {}) },
      { force: true }
    )
  } catch (error) {
    return {
      ...fields,
      source: '任务与消息记录',
      text: '',
      cursor: '',
      limited: true,
      warnings: [...warnings, `执行者会话记录不可用：${error instanceof Error ? error.message : String(error)}`]
    }
  }
  const formatted = formatWorkerRead(result, Boolean(input.history))
  return {
    ...fields,
    history: Boolean(input.history),
    source: formatted.source,
    text: formatted.text,
    cursor: formatted.cursor,
    limited: formatted.limited,
    warnings: [...warnings, ...formatted.warnings]
  }
}

export function normalizeDetailCursor(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

export { normalizeTime, messageViews }
