// Read-mostly Orca CLI transport for Runs, tasks, workers, messages, worktrees and agents.
// Every call routes to paired environments with `--environment <name>`; only two explicit
// user actions are allowed to write: reassess (question to a Run mailbox) and message reply.
import { environmentArgs, runOrcaJson, runOrcaText, type RunOrcaJson } from './orcaCli'
import { MIN_ORCA_VERSION, versionAtLeast, type RuntimeProbe } from './osaProtocol'
import type { BoardHost } from './protocol'
import { getSharedCliLimiter, type CliLimiter } from './cliLimiter'

const CLI_TIMEOUT_MS = 25_000
const READ_CLI_TIMEOUT_MS = 10_000
const READ_CACHE_TTL_MS = 30_000
const PROBE_CACHE_TTL_MS = 5 * 60_000
const DEFAULT_CONCURRENCY = 4

export type OsaCliErrorCode =
  | 'cli_not_found'
  | 'timeout'
  | 'invalid_json'
  | 'command_failed'
  | 'contract_mismatch'
  | 'version_unsupported'
  | 'aborted'

export class OsaCliError extends Error {
  readonly code: OsaCliErrorCode
  readonly command: string
  readonly retryable: boolean

  constructor(message: string, details: { code: OsaCliErrorCode; command: string; retryable?: boolean }) {
    super(message)
    this.name = 'OsaCliError'
    this.code = details.code
    this.command = details.command
    this.retryable = details.retryable ?? false
  }
}

const READ_ORCHESTRATION = new Set([
  'run-list',
  'run-show',
  'task-list',
  'worker-list',
  'worker-show',
  'worker-read',
  'inbox'
])

const FORBIDDEN_SUBCOMMANDS = new Set([
  'run-create',
  'run-use',
  'task-create',
  'task-update',
  'worker-start',
  'worker-stop',
  'worker-release',
  'worker-abandon',
  'worker-keep-open',
  'dispatch',
  'deny',
  'gate-create',
  'gate-resolve',
  'gate-list',
  'reset'
])

export interface CommandPolicy {
  allowSend?: boolean
  allowReply?: boolean
  allowNavigate?: boolean
}

function commandLabel(command: string, args: readonly string[]): string {
  return [command, ...args].join(' ')
}

function safeOptionValue(name: string, value: string): string {
  if (!value || value.startsWith('-') || /[\x00-\x1f\x7f]/.test(value)) {
    throw new OsaCliError(`无效的 ${name}`, { code: 'contract_mismatch', command: name })
  }
  return value
}

/** Read/navigation allow-list; rejects orchestration mutations so the board never creates/stops work. */
export function assertCommandAllowed(args: readonly string[], policy: CommandPolicy = {}): void {
  if (!args.length) throw new OsaCliError('缺少 Orca CLI 命令', { code: 'contract_mismatch', command: 'orca' })
  if (args[0] === '--version') {
    if (args.length !== 1) {
      throw new OsaCliError('--version 不接受其他参数', { code: 'contract_mismatch', command: 'orca --version' })
    }
    return
  }
  if (args[0] === 'status') return
  if (args[0] === 'orchestration') {
    const subcommand = args[1] || ''
    if (FORBIDDEN_SUBCOMMANDS.has(subcommand)) {
      throw new OsaCliError(`禁止调用 Orca 调度写命令：${subcommand}`, {
        code: 'contract_mismatch',
        command: commandLabel('orca', args.slice(0, 2))
      })
    }
    if (subcommand === 'send') {
      if (!policy.allowSend) {
        throw new OsaCliError('主动发送仅允许由 reassess 构造', {
          code: 'contract_mismatch',
          command: 'orca orchestration send'
        })
      }
      return
    }
    if (subcommand === 'reply') {
      if (!policy.allowReply) {
        throw new OsaCliError('回复仅允许由显式消息回复构造', {
          code: 'contract_mismatch',
          command: 'orca orchestration reply'
        })
      }
      return
    }
    if (READ_ORCHESTRATION.has(subcommand)) return
    throw new OsaCliError(`未允许的 orchestration 子命令：${subcommand || '缺失'}`, {
      code: 'contract_mismatch',
      command: commandLabel('orca', args.slice(0, 2))
    })
  }
  if (args[0] === 'worktree') {
    if (args[1] === 'list' || args[1] === 'show') return
    if (args[1] === 'activate' && policy.allowNavigate) return
    throw new OsaCliError('未允许的 worktree 子命令', {
      code: 'contract_mismatch',
      command: commandLabel('orca', args.slice(0, 2))
    })
  }
  if (args[0] === 'project' && args[1] === 'list') return
  if (args[0] === 'agent' && args[1] === 'installed') return
  if (args[0] === 'terminal' && ['list', 'show'].includes(args[1] || '')) return
  if (args[0] === 'terminal' && args[1] === 'switch' && policy.allowNavigate) return
  throw new OsaCliError('命令不在 Run / 工单只读白名单内', {
    code: 'contract_mismatch',
    command: commandLabel('orca', args.slice(0, 2))
  })
}

export interface ExecResult {
  ok: boolean
  result?: unknown
  error?: string
}

export type OsaRunJson = (args: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<ExecResult>
export type OsaRunText = (args: string[], timeoutMs?: number) => Promise<{ ok: boolean; stdout?: string; error?: string }>

export interface OsaCliOptions {
  run?: OsaRunJson
  runText?: OsaRunText
  now?: () => number
  cacheTtlMs?: number
  probeTtlMs?: number
  concurrency?: number
  limiter?: CliLimiter
  minimumVersion?: string
}

export interface ReadOptions {
  force?: boolean
  /** Epoch ms by which this read should finish; every CLI call is clamped to the remaining budget. */
  deadlineAt?: number
  /** Optional cancellation signal shared by the calls of one refresh/scan. */
  signal?: AbortSignal
}

interface CacheEntry {
  at: number
  value: unknown
}

interface ProbeEntry {
  at: number
  value: RuntimeProbe
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null
}

/**
 * Reads Orca `status --json` to decide whether a remote target has a desktop window
 * that can actually show a terminal/worktree. Headless paired servers keep runtime
 * healthy while reporting `app.running: false` / `desktopWindowStatus: "blocked"`.
 * Returns null when the status payload is too old or incomplete to tell.
 */
export function statusDesktopWindowAvailability(status: unknown): boolean | null {
  const record = asRecord(status)
  if (!record) return null
  const app = asRecord(record.app)
  const runtime = asRecord(record.runtime)
  const remoteUpdate = asRecord(runtime?.remoteUpdateSupport)
  const desktopWindowStatus =
    typeof app?.desktopWindowStatus === 'string'
      ? app.desktopWindowStatus.trim().toLowerCase()
      : ''
  const installMode =
    typeof remoteUpdate?.installMode === 'string'
      ? remoteUpdate.installMode.trim().toLowerCase()
      : ''
  if (app?.running === true || desktopWindowStatus === 'available') return true
  if (
    app?.running === false ||
    installMode === 'unsupported-headless-serve' ||
    desktopWindowStatus === 'blocked' ||
    desktopWindowStatus === 'unavailable' ||
    desktopWindowStatus === 'none'
  ) {
    return false
  }
  return null
}

export interface RunListRecord {
  runs: Record<string, any>[]
  nextCursor: string
}

export interface TaskListRecord {
  tasks: Record<string, any>[]
}

export interface WorkerListRecord {
  workers: Record<string, any>[]
  nextCursor: string
}

export interface InboxRecord {
  messages: Record<string, any>[]
}

export class OsaCli {
  private readonly runJson: OsaRunJson
  private readonly runText: OsaRunText
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private readonly probeTtlMs: number
  private readonly concurrency: number
  private readonly limiter: CliLimiter
  private readonly minimumVersion: string
  private readonly readCache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<unknown>>()
  private readonly waiting: (() => void)[] = []
  private active = 0
  private probeCache?: ProbeEntry

  constructor(options: OsaCliOptions = {}) {
    this.runJson = options.run ?? ((args, timeoutMs, signal) => runOrcaJson(args, timeoutMs, undefined, signal))
    this.runText = options.runText ?? runOrcaText
    this.now = options.now ?? Date.now
    this.cacheTtlMs = options.cacheTtlMs ?? READ_CACHE_TTL_MS
    this.probeTtlMs = options.probeTtlMs ?? PROBE_CACHE_TTL_MS
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
    this.limiter = options.limiter ?? getSharedCliLimiter()
    this.minimumVersion = options.minimumVersion ?? MIN_ORCA_VERSION
  }

  async queryRaw<T = unknown>(args: readonly string[], options: ReadOptions = {}): Promise<T> {
    assertCommandAllowed(args)
    const key = JSON.stringify(args)
    if (!options.force) {
      const cached = this.readCache.get(key)
      if (cached && this.now() - cached.at < this.cacheTtlMs) return cached.value as T
    }
    this.assertBudget(options)
    const existing = this.inFlight.get(key)
    if (existing) return existing as Promise<T>
    const pending = this.executeStructured<T>(args, {}, options)
      .then((value) => {
        this.readCache.set(key, { at: this.now(), value })
        return value
      })
      .finally(() => {
        if (this.inFlight.get(key) === pending) this.inFlight.delete(key)
      })
    this.inFlight.set(key, pending)
    return pending
  }

  async version(): Promise<string> {
    const raw = await this.runText(['--version'], 15_000)
    if (!raw.ok) {
      const message = raw.error || 'Orca CLI 版本读取失败'
      throw new OsaCliError(message, {
        code: /ENOENT|not found/i.test(message) ? 'cli_not_found' : 'command_failed',
        command: 'orca --version'
      })
    }
    const match = (raw.stdout || '').trim().match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/)
    if (!match) {
      throw new OsaCliError('无法从 orca --version 识别版本号', {
        code: 'contract_mismatch',
        command: 'orca --version'
      })
    }
    return match[1]
  }

  async status(env: string | undefined, options: ReadOptions = {}): Promise<Record<string, any>> {
    return this.contract(
      await this.queryRaw(['status', '--json', ...environmentArgs(env)], options),
      (value) => !!asRecord(value),
      'orca status --json'
    )
  }

  async runList(
    env: string | undefined,
    limit = 40,
    cursor = '',
    options: ReadOptions = {}
  ): Promise<RunListRecord> {
    const pageSize = Math.max(1, Math.min(100, Math.trunc(limit)))
    const args = ['orchestration', 'run-list', '--limit', String(pageSize), '--full', ...environmentArgs(env)]
    if (cursor) args.push('--cursor', safeOptionValue('cursor', cursor))
    args.push('--json')
    const value = await this.queryRaw<Record<string, any>>(args, options)
    const record = asRecord(value)
    if (!record || !Array.isArray(record.runs)) {
      throw new OsaCliError('Orca CLI 返回结构不符合预期', {
        code: 'contract_mismatch',
        command: `orca ${args.join(' ')}`
      })
    }
    return {
      runs: record.runs.map((row: unknown) => asRecord(row) ?? {}),
      nextCursor: typeof record.nextCursor === 'string' ? record.nextCursor : ''
    }
  }

  async runShow(env: string | undefined, runId: string, options: ReadOptions = {}): Promise<Record<string, any>> {
    const id = safeOptionValue('runId', runId)
    const args = ['orchestration', 'run-show', '--id', id, '--full', ...environmentArgs(env), '--json']
    return this.contract(
      await this.queryRaw(args, options),
      (value) => !!asRecord(asRecord(value)?.run),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async taskList(env: string | undefined, runId: string, options: ReadOptions = {}): Promise<TaskListRecord> {
    const id = safeOptionValue('runId', runId)
    const args = ['orchestration', 'task-list', '--run', id, '--full', ...environmentArgs(env), '--json']
    const record = asRecord(await this.queryRaw(args, options))
    if (!record || !Array.isArray(record.tasks)) {
      throw new OsaCliError('Orca CLI 返回结构不符合预期', {
        code: 'contract_mismatch',
        command: `orca ${args.join(' ')}`
      })
    }
    return { tasks: record.tasks.map((row: unknown) => asRecord(row) ?? {}) }
  }

  async workerList(
    env: string | undefined,
    runId: string,
    cursor = '',
    options: ReadOptions = {}
  ): Promise<WorkerListRecord> {
    const id = safeOptionValue('runId', runId)
    const args = [
      'orchestration',
      'worker-list',
      '--run',
      id,
      '--limit',
      '100',
      '--full',
      ...environmentArgs(env)
    ]
    if (cursor) args.push('--cursor', safeOptionValue('cursor', cursor))
    args.push('--json')
    const record = asRecord(await this.queryRaw(args, options))
    if (!record || !Array.isArray(record.workers)) {
      throw new OsaCliError('Orca CLI 返回结构不符合预期', {
        code: 'contract_mismatch',
        command: `orca ${args.join(' ')}`
      })
    }
    const nextCursor = typeof record.nextCursor === 'string'
      ? record.nextCursor
      : typeof record.page?.nextCursor === 'string'
        ? record.page.nextCursor
        : ''
    return {
      workers: record.workers.map((row: unknown) => asRecord(row) ?? {}),
      nextCursor
    }
  }

  async workerShow(
    env: string | undefined,
    dispatchId: string,
    options: ReadOptions = {}
  ): Promise<Record<string, any>> {
    const id = safeOptionValue('dispatchId', dispatchId)
    const args = ['orchestration', 'worker-show', '--dispatch', id, '--full', ...environmentArgs(env), '--json']
    return this.contract(
      await this.queryRaw(args, options),
      (value) => !!asRecord(value),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async workerRead(
    env: string | undefined,
    dispatchId: string,
    input: { limit?: number; cursor?: string } = {},
    options: ReadOptions = {}
  ): Promise<Record<string, any>> {
    const id = safeOptionValue('dispatchId', dispatchId)
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 32)))
    const args = ['orchestration', 'worker-read', '--dispatch', id, '--limit', String(limit), '--full', ...environmentArgs(env)]
    if (input.cursor) args.push('--cursor', safeOptionValue('cursor', input.cursor))
    args.push('--json')
    return this.contract(
      await this.queryRaw(args, options),
      (value) => !!asRecord(value),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async inbox(
    env: string | undefined,
    options: ReadOptions & { limit?: number; runId?: string } = {}
  ): Promise<InboxRecord> {
    const limit = Math.max(1, Math.min(1000, Math.trunc(options.limit ?? 1000)))
    const args = ['orchestration', 'inbox', '--limit', String(limit), '--full', ...environmentArgs(env)]
    if (options.runId) args.push('--run', safeOptionValue('runId', options.runId))
    args.push('--json')
    const record = asRecord(await this.queryRaw(args, options))
    if (!record || !Array.isArray(record.messages)) {
      throw new OsaCliError('Orca CLI 返回结构不符合预期', {
        code: 'contract_mismatch',
        command: `orca ${args.join(' ')}`
      })
    }
    return { messages: record.messages.map((row: unknown) => asRecord(row) ?? {}) }
  }

  async worktreeList(env: string | undefined, options: ReadOptions = {}): Promise<Record<string, any>> {
    const args = ['worktree', 'list', '--limit', '10000', ...environmentArgs(env), '--json']
    return this.contract(
      await this.queryRaw(args, options),
      (value) => !!asRecord(value),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async worktreeShowActive(env: string | undefined, options: ReadOptions = {}): Promise<Record<string, any>> {
    const args = ['worktree', 'show', '--worktree', 'active', ...environmentArgs(env), '--json']
    return this.contract(
      await this.queryRaw(args, options),
      (value) => !!asRecord(value),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async projectList(env: string | undefined, options: ReadOptions = {}): Promise<Record<string, any>> {
    const args = ['project', 'list', ...environmentArgs(env), '--json']
    return this.contract(
      await this.queryRaw(args, options),
      (value) => !!asRecord(value),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async agentInstalled(
    env: string | undefined,
    workspaceId = '',
    options: ReadOptions = {}
  ): Promise<Record<string, any>> {
    const args = ['agent', 'installed', ...environmentArgs(env)]
    if (workspaceId) args.push('--worktree', safeOptionValue('workspaceId', workspaceId))
    args.push('--json')
    return this.contract(
      await this.queryRaw(args, options),
      (value) => Array.isArray(asRecord(value)?.agents),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async terminalList(env: string | undefined, options: ReadOptions = {}): Promise<Record<string, any>> {
    const args = ['terminal', 'list', '--limit', '10000', ...environmentArgs(env), '--json']
    return this.contract(
      await this.queryRaw(args, options),
      (value) => Array.isArray(asRecord(value)?.terminals),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async terminalShow(
    env: string | undefined,
    handle: string,
    options: ReadOptions = {}
  ): Promise<Record<string, any>> {
    const id = safeOptionValue('terminal', handle)
    const args = ['terminal', 'show', '--terminal', id, ...environmentArgs(env), '--json']
    return this.contract(
      await this.queryRaw(args, options),
      (value) => !!asRecord(value),
      `orca ${args.join(' ')}`
    ) as Promise<Record<string, any>>
  }

  async activateWorktree(env: string | undefined, worktreeId: string): Promise<Record<string, unknown>> {
    const selector = /^(?:folder:|id:|identity:|name:|path:)/.test(worktreeId) ? worktreeId : `id:${worktreeId}`
    const args = ['worktree', 'activate', '--worktree', safeOptionValue('worktree', selector), ...environmentArgs(env), '--json']
    assertCommandAllowed(args, { allowNavigate: true })
    return this.executeStructured<Record<string, unknown>>(args, { allowNavigate: true })
  }

  async switchTerminal(env: string | undefined, handle: string): Promise<Record<string, unknown>> {
    const args = [
      'terminal',
      'switch',
      '--terminal',
      safeOptionValue('terminal', handle),
      ...environmentArgs(env),
      '--json'
    ]
    assertCommandAllowed(args, { allowNavigate: true })
    return this.executeStructured<Record<string, unknown>>(args, { allowNavigate: true })
  }

  async sendReassess(
    env: string | undefined,
    input: { runId: string; taskId?: string; dispatchId?: string }
  ): Promise<Record<string, unknown>> {
    const runId = safeOptionValue('runId', input.runId)
    const shown = await this.runShow(env, runId, { force: true })
    const coordinatorHandle =
      typeof shown.run?.coordinator_handle === 'string' ? shown.run.coordinator_handle.trim() : ''
    if (!coordinatorHandle) {
      throw new OsaCliError('此 Run 没有绑定的 Router，无法请求重新判断', {
        code: 'contract_mismatch',
        command: `orca orchestration run-show --id ${runId}`
      })
    }
    const phrase = '条件可能具备，请重新判断'
    const payload = JSON.stringify({
      source: 'review-board',
      runId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.dispatchId ? { dispatchId: input.dispatchId } : {})
    })
    const args = [
      'orchestration',
      'send',
      '--run',
      runId,
      '--to',
      `run:${runId}`,
      '--from',
      `run:${runId}`,
      '--type',
      'question',
      '--subject',
      phrase,
      '--body',
      phrase,
      '--payload',
      payload,
      '--full',
      ...environmentArgs(env),
      '--json'
    ]
    assertCommandAllowed(args, { allowSend: true })
    return this.executeStructured<Record<string, unknown>>(args, { allowSend: true })
  }

  async replyMessage(
    env: string | undefined,
    input: { messageId: string; body: string; runId?: string }
  ): Promise<Record<string, unknown>> {
    const messageId = safeOptionValue('messageId', input.messageId)
    const body = (input.body || '').trim()
    if (!body) throw new OsaCliError('回复内容为空', { code: 'contract_mismatch', command: 'orca orchestration reply' })
    const args = ['orchestration', 'reply', '--id', messageId, '--body', body, '--full']
    if (input.runId) args.push('--run', safeOptionValue('runId', input.runId))
    args.push(...environmentArgs(env), '--json')
    assertCommandAllowed(args, { allowReply: true })
    return this.executeStructured<Record<string, unknown>>(args, { allowReply: true })
  }

  async probe(options: ReadOptions = {}): Promise<RuntimeProbe> {
    if (!options.force && this.probeCache && this.now() - this.probeCache.at < this.probeTtlMs) {
      return this.probeCache.value
    }
    const warnings: string[] = []
    let cliVersion = ''
    let runtimeVersion = ''
    let contractOk = true
    try {
      cliVersion = await this.version()
      if (!versionAtLeast(cliVersion, this.minimumVersion)) {
        warnings.push(`Orca CLI ${cliVersion} 低于插件要求的 ${this.minimumVersion}`)
        contractOk = false
      }
    } catch (error) {
      contractOk = false
      warnings.push(`CLI 版本读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const status = await this.status(undefined, { force: true })
      const runtime = asRecord(status.runtime) || {}
      runtimeVersion = typeof runtime.appVersion === 'string' ? runtime.appVersion : ''
      if (!runtime.reachable) warnings.push('Orca runtime 当前不可达')
      if (!runtimeVersion) {
        contractOk = false
        warnings.push('orca status 未返回 runtime.appVersion')
      } else if (!versionAtLeast(runtimeVersion, this.minimumVersion)) {
        warnings.push(`Orca runtime ${runtimeVersion} 低于插件要求的 ${this.minimumVersion}`)
        contractOk = false
      }
    } catch (error) {
      contractOk = false
      warnings.push(`Orca runtime 状态读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await this.runList(undefined, 1, '', { force: true })
    } catch (error) {
      contractOk = false
      warnings.push(`轻量 run-list 契约检查失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const value: RuntimeProbe = {
      cliVersion,
      runtimeVersion,
      contractOk,
      warnings,
      lastProbeAt: new Date(this.now()).toISOString()
    }
    this.probeCache = { at: this.now(), value }
    return value
  }

  private contract<T>(value: unknown, valid: (value: unknown) => boolean, command: string): T {
    if (!valid(value)) {
      throw new OsaCliError('Orca CLI 返回结构不符合预期', {
        code: 'contract_mismatch',
        command
      })
    }
    return value as T
  }

  private assertBudget(options: ReadOptions): void {
    if (options.signal?.aborted) {
      throw new OsaCliError('Orca 命令已取消', { code: 'aborted', command: 'orca' })
    }
    if (options.deadlineAt !== undefined && options.deadlineAt - this.now() <= 0) {
      throw new OsaCliError('刷新时间预算已用尽', { code: 'timeout', command: 'orca', retryable: true })
    }
  }

  private effectiveTimeout(options: ReadOptions): number {
    if (options.deadlineAt === undefined) return CLI_TIMEOUT_MS
    const remaining = options.deadlineAt - this.now()
    if (remaining <= 0) {
      throw new OsaCliError('刷新时间预算已用尽', { code: 'timeout', command: 'orca', retryable: true })
    }
    return Math.max(1, Math.min(READ_CLI_TIMEOUT_MS, remaining))
  }

  private async executeStructured<T>(
    args: readonly string[],
    policy: CommandPolicy = {},
    options: ReadOptions = {}
  ): Promise<T> {
    assertCommandAllowed(args, policy)
    const finalArgs = args.includes('--json') ? [...args] : [...args, '--json']
    const response = await this.withSlot(async () => {
      this.assertBudget(options)
      const timeoutMs = this.effectiveTimeout(options)
      const result = await this.limiter.run(() => this.runJson(finalArgs, timeoutMs, options.signal))
      if (!result.ok) {
        const message = result.error || 'Orca CLI 执行失败'
        const lower = message.toLowerCase()
        throw new OsaCliError(message, {
          code: /timeout|timed out|timeout|预算已用尽|已取消|aborted/i.test(lower)
            ? 'timeout'
            : /enoent|not found/i.test(lower)
              ? 'cli_not_found'
              : 'command_failed',
          command: commandLabel('orca', finalArgs),
          retryable: /timeout|econnreset|busy/i.test(lower)
        })
      }
      return result.result
    })
    return response as T
  }

  private async withSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
    this.active += 1
    try {
      return await task()
    } finally {
      this.active -= 1
      const next = this.waiting.shift()
      if (next) next()
    }
  }
}

/** Convenience wrapper for one paired host; local never receives `--environment`. */
export function hostEnvironment(host: BoardHost | { key: string } | string | undefined): string | undefined {
  if (!host) return undefined
  const key = typeof host === 'string' ? host : host.key
  return key === 'local' ? undefined : key
}
