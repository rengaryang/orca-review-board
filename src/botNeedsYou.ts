// Ephemeral "Needs you" items raised by Orca Bots for their owner.
// Items are read fresh from `orca bot item list --status needs_you` on each refresh and are
// never persisted as history: once answered/closed they disappear from the list.
import { environmentArgs, runOrcaJson } from './orcaCli'
import { hostLabel, type BotDecisionView, type ReviewCard } from './protocol'
import { hashText } from './state'
import { getSharedCliLimiter, type CliLimiter } from './cliLimiter'

export interface BotNeedsYouRunnerResult {
  ok: boolean
  result?: unknown
  error?: string
}

export type BotNeedsYouRunner = (args: string[], timeoutMs?: number) => Promise<BotNeedsYouRunnerResult>

export interface BotNeedsYouBotRow {
  id: string
  name: string
  agent: string
  host: string
}

export interface BotNeedsYouItem {
  id: string
  host: string
  hostName: string
  botName: string
  botAgent: string
  number: number
  title: string
  description: string
  status: string
  chatId: string
  chatKind: string
  chatTitle: string
  question: {
    eventId: string
    text: string
    gist: string
    decisions: BotDecisionView[]
  }
  ownerName: string
  assigneeName: string
  lastActivityAt: number
  updatedAt: number
  createdAt: number
  links: { kind: string; ref: string; title: string }[]
}

export interface BotNeedsYouBotResult {
  host: string
  botName: string
  ok: boolean
  items: BotNeedsYouItem[]
  error?: string
}

export interface BotNeedsYouCollection {
  bots: BotNeedsYouBotResult[]
  items: BotNeedsYouItem[]
  warnings: string[]
  unreachable: string[]
  listFailed: boolean
}

const READ_CACHE_TTL_MS = 60_000
const BOT_LIST_CACHE_TTL_MS = 60_000
const BOT_ITEM_LIMIT = 100
const CONCURRENCY = 2
const BOT_LIST_WARNING = 'Bot 列表读取失败'

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function compact(text: string, max = 180): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max).trimEnd()}...` : clean
}

function parseJsonString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return value
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

function normalizeStatus(status: unknown): string {
  return cleanString(status).toLowerCase().replace(/-/g, '_')
}

function toTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    if (/^\d+$/.test(value.trim())) return Number(value.trim())
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return 0
}

export function botItemCardId(item: Pick<BotNeedsYouItem, 'host' | 'botName' | 'number'>): string {
  return `botitem::${item.host}::${item.botName}::${item.number}`
}

export function botNeedsYouNotificationKey(item: Pick<BotNeedsYouItem, 'host' | 'botName' | 'number' | 'question'>): string {
  const questionKey =
    item.question.eventId || hashText(item.question.gist || item.question.text || 'no-event')
  return `${item.host}::${item.botName}::${item.number}::${questionKey}`
}

export function parseBotList(result: unknown): { bots: BotNeedsYouBotRow[]; unreachable: string[] } {
  const record = isRecord(result) ? result : {}
  const bots: BotNeedsYouBotRow[] = []
  if (Array.isArray(record.bots)) {
    for (const raw of record.bots) {
      if (!isRecord(raw)) continue
      const name = cleanString(raw.name)
      if (!name) continue
      const server = isRecord(raw.server) ? raw.server : {}
      const host = cleanString(server.on) || 'local'
      bots.push({
        id: cleanString(raw.id),
        name,
        agent: cleanString(raw.agent),
        host
      })
    }
  }
  const unreachable: string[] = []
  if (Array.isArray(record.unreachable)) {
    for (const entry of record.unreachable) {
      if (typeof entry === 'string' && entry.trim()) unreachable.push(entry.trim())
      else if (isRecord(entry)) {
        const name = cleanString(entry.name) || cleanString(entry.botName)
        const host = cleanString(entry.host) || cleanString(entry.server) || cleanString(entry.on)
        if (name || host) unreachable.push([name, host].filter(Boolean).join(' @ '))
      }
    }
  }
  return { bots, unreachable }
}

function parseReplies(raw: unknown): BotDecisionView['replies'] {
  const list = Array.isArray(raw) ? raw : []
  const replies: BotDecisionView['replies'] = []
  for (const entry of list) {
    if (typeof entry === 'string') {
      const label = entry.trim()
      if (label) replies.push({ label, recommended: false })
      continue
    }
    if (!isRecord(entry)) continue
    const label = cleanString(entry.label) || cleanString(entry.text) || cleanString(entry.title) || cleanString(entry.value)
    if (!label) continue
    const detail = cleanString(entry.detail) || cleanString(entry.hint) || cleanString(entry.description)
    replies.push({
      label,
      ...(detail ? { detail } : {}),
      recommended:
        entry.recommended === true ||
        entry.recommended === 1 ||
        entry.recommended === '1' ||
        entry.recommended === 'true' ||
        entry.isRecommended === true ||
        entry.default === true
    })
  }
  return replies
}

export function hasUsableQuestion(rawQuestion: unknown): boolean {
  if (rawQuestion === null || rawQuestion === undefined) return false
  const parsed = parseJsonString(rawQuestion)
  if (typeof parsed === 'string') return parsed.trim().length > 0
  if (!isRecord(parsed)) return false
  if (cleanString(parsed.text) || cleanString(parsed.gist) || cleanString(parsed.question) || cleanString(parsed.ask)) {
    return true
  }
  if (Array.isArray(parsed.decisions) && parsed.decisions.length > 0) return true
  if (Array.isArray(parsed.questions) && parsed.questions.length > 0) return true
  return parseReplies(parsed.replies || parsed.options).length > 0
}

export function parseQuestion(rawQuestion: unknown): BotNeedsYouItem['question'] {
  const parsed = parseJsonString(rawQuestion)
  if (typeof parsed === 'string') {
    const text = parsed.trim()
    return { eventId: '', text, gist: compact(text), decisions: [] }
  }
  if (!isRecord(parsed)) return { eventId: '', text: '', gist: '', decisions: [] }
  const decisionRows = Array.isArray(parsed.decisions)
    ? parsed.decisions
    : Array.isArray(parsed.questions)
      ? parsed.questions
      : Array.isArray(parsed.asks)
        ? parsed.asks
        : []
  let decisions: BotDecisionView[] = decisionRows
    .map((row): BotDecisionView | null => {
      if (typeof row === 'string') {
        const question = row.trim()
        return question ? { question, replies: [] } : null
      }
      if (!isRecord(row)) return null
      const question =
        cleanString(row.question) || cleanString(row.text) || cleanString(row.ask) || cleanString(row.title)
      const replies = parseReplies(row.replies || row.options || row.choices)
      if (!question && replies.length === 0) return null
      return {
        question,
        ...(row.multi === true ? { multi: true } : {}),
        replies
      }
    })
    .filter((decision): decision is BotDecisionView => decision !== null)
  if (decisions.length === 0) {
    const topReplies = parseReplies(parsed.replies || parsed.options)
    if (topReplies.length > 0) {
      decisions = [
        {
          question: cleanString(parsed.question) || cleanString(parsed.text) || cleanString(parsed.ask),
          ...(parsed.multi === true ? { multi: true } : {}),
          replies: topReplies
        }
      ]
    }
  }
  const text =
    cleanString(parsed.text) ||
    cleanString(parsed.question) ||
    cleanString(parsed.ask) ||
    cleanString(parsed.gist) ||
    decisions.map((decision) => decision.question).filter(Boolean).join(' / ')
  const gist = cleanString(parsed.gist) || compact(text)
  const eventId = cleanString(parsed.eventId) || cleanString(parsed.event_id) || cleanString(parsed.id)
  return { eventId, text, gist, decisions }
}

function parseChat(raw: unknown): { id: string; kind: string; title: string } {
  const parsed = parseJsonString(raw)
  if (!isRecord(parsed)) return { id: '', kind: '', title: '' }
  return {
    id: cleanString(parsed.id) || cleanString(parsed.chatId),
    kind: cleanString(parsed.kind),
    title: cleanString(parsed.title)
  }
}

function parseLinks(raw: unknown): BotNeedsYouItem['links'] {
  if (!Array.isArray(raw)) return []
  const links: BotNeedsYouItem['links'] = []
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) {
      links.push({ kind: '', ref: entry.trim(), title: '' })
      continue
    }
    if (!isRecord(entry)) continue
    const ref = cleanString(entry.ref) || cleanString(entry.url) || cleanString(entry.href)
    const kind = cleanString(entry.kind) || cleanString(entry.type)
    const title = cleanString(entry.title) || cleanString(entry.label)
    if (ref || title) links.push({ kind, ref, title })
  }
  return links
}

export function mapBotNeedsYouItem(
  rawItem: unknown,
  bot: Pick<BotNeedsYouBotRow, 'name' | 'agent' | 'host'>,
  hostName = hostLabel(bot.host)
): BotNeedsYouItem | null {
  if (!isRecord(rawItem)) return null
  if (normalizeStatus(rawItem.status) !== 'needs_you') return null
  if (!hasUsableQuestion(rawItem.question)) return null
  const number = Number(rawItem.number)
  if (!Number.isFinite(number) || number < 0) return null
  const chatRaw = parseJsonString(rawItem.chat)
  const chat = parseChat(chatRaw)
  const owner = isRecord(rawItem.owner) ? rawItem.owner : isRecord(rawItem.assignee) ? rawItem.assignee : {}
  const assignee = isRecord(rawItem.assignee) ? rawItem.assignee : {}
  const ownerName = cleanString(owner.name)
  const assigneeName = cleanString(assignee.name)
  const question = parseQuestion(rawItem.question)
  const lastActivityAt = toTimestamp(rawItem.lastActivityAt ?? rawItem.last_activity_at)
  const updatedAt = toTimestamp(rawItem.updatedAt ?? rawItem.updated_at)
  const createdAt = toTimestamp(rawItem.createdAt ?? rawItem.created_at)
  const item: BotNeedsYouItem = {
    id: '',
    host: bot.host,
    hostName,
    botName: bot.name,
    botAgent: bot.agent,
    number,
    title: cleanString(rawItem.title) || `Item #${number}`,
    description: cleanString(rawItem.description),
    status: 'needs_you',
    chatId: chat.id || cleanString(rawItem.chatId) || cleanString(rawItem.chat_id),
    chatKind: chat.kind,
    chatTitle: chat.title,
    question,
    ownerName,
    assigneeName,
    lastActivityAt: lastActivityAt || updatedAt || createdAt,
    updatedAt: updatedAt || lastActivityAt || createdAt,
    createdAt,
    links: parseLinks(rawItem.links)
  }
  item.id = botItemCardId(item)
  return item
}

export function botItemToReviewCard(item: BotNeedsYouItem): ReviewCard {
  const updatedAt = item.lastActivityAt || item.updatedAt || item.createdAt
  return {
    id: item.id,
    kind: 'bot-item',
    source: 'bot-item',
    agent: item.botAgent || 'agent',
    rawState: 'blocked',
    bucket: 'review',
    needsDecision: true,
    activeChildCount: 0,
    waitingForChildren: false,
    env: item.host,
    hostName: item.hostName,
    isBotChat: true,
    worktreeId: '',
    workspace: item.botName,
    repo: 'Bots',
    paneKey: '',
    title: item.title,
    replyPreview: item.question.gist || item.question.text || item.description,
    updatedAt,
    reviewSinceAt: updatedAt || null,
    completedAt: null,
    botName: item.botName,
    itemNumber: item.number,
    questionText: item.question.text,
    questionGist: item.question.gist,
    questionEventId: item.question.eventId,
    questionDecisions: item.question.decisions,
    itemDescription: item.description,
    itemStatus: item.status,
    itemChatId: item.chatId,
    itemChatKind: item.chatKind,
    itemChatTitle: item.chatTitle,
    itemOwner: item.ownerName || item.assigneeName,
    itemLinks: item.links
  }
}

export interface BotNeedsYouListOptions {
  includeBots?: boolean
  includeRemote?: boolean
  force?: boolean
  /** Epoch ms by which this read should finish; per-command timeouts are clamped to the remaining budget. */
  deadlineAt?: number
}

export class BotNeedsYouClient {
  private readonly run: BotNeedsYouRunner
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private readonly botListTtlMs: number
  private readonly concurrency: number
  private readonly inFlight = new Map<string, Promise<BotNeedsYouCollection>>()
  private botListCache?: { at: number; value: { bots: BotNeedsYouBotRow[]; unreachable: string[] } }
  private readonly botCache = new Map<string, { at: number; value: BotNeedsYouBotResult }>()

  constructor(
    options: {
      run?: BotNeedsYouRunner
      now?: () => number
      cacheTtlMs?: number
      botListTtlMs?: number
      concurrency?: number
      limiter?: CliLimiter
    } = {}
  ) {
    const rawRun = options.run ?? runOrcaJson
    const limiter = options.limiter ?? getSharedCliLimiter()
    this.run = (args, timeoutMs) =>
      Promise.resolve()
        .then(() => limiter.run(() => rawRun(args, timeoutMs ?? 15_000)))
        .catch((error: unknown) => ({
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        }))
    this.now = options.now ?? Date.now
    this.cacheTtlMs = options.cacheTtlMs ?? READ_CACHE_TTL_MS
    this.botListTtlMs = options.botListTtlMs ?? BOT_LIST_CACHE_TTL_MS
    this.concurrency = Math.max(1, Math.trunc(options.concurrency ?? CONCURRENCY))
  }

  async listNeedsYou(options: BotNeedsYouListOptions = {}): Promise<BotNeedsYouCollection> {
    const includeBots = options.includeBots !== false
    const includeRemote = options.includeRemote !== false
    if (!includeBots) {
      return { bots: [], items: [], warnings: [], unreachable: [], listFailed: false }
    }
    const cacheKey = `b1|${includeRemote ? 'remote' : 'local'}`
    const existing = this.inFlight.get(cacheKey)
    if (existing) {
      if (options.force !== true) return existing
      return existing.then(() => this.listNeedsYou(options))
    }
    const pending = this.loadNeedsYou(includeRemote, options.force === true, options.deadlineAt).finally(() => {
      if (this.inFlight.get(cacheKey) === pending) this.inFlight.delete(cacheKey)
    })
    this.inFlight.set(cacheKey, pending)
    return pending
  }

  private timeoutFor(defaultMs: number, deadlineAt: number | undefined): number | null {
    if (deadlineAt === undefined) return defaultMs
    const remaining = deadlineAt - this.now()
    if (remaining <= 0) return null
    return Math.max(1, Math.min(defaultMs, remaining))
  }

  private async loadNeedsYou(
    includeRemote: boolean,
    force: boolean,
    deadlineAt: number | undefined
  ): Promise<BotNeedsYouCollection> {
    const now = this.now()
    let parsedList: { bots: BotNeedsYouBotRow[]; unreachable: string[] }
    if (!force && this.botListCache && now - this.botListCache.at < this.botListTtlMs) {
      parsedList = this.botListCache.value
    } else {
      const listTimeout = this.timeoutFor(15_000, deadlineAt)
      if (listTimeout === null) {
        return {
          bots: [],
          items: [],
          warnings: [`${BOT_LIST_WARNING}：刷新时间预算已用尽`],
          unreachable: [],
          listFailed: true
        }
      }
      const listResult = await this.run(['bot', 'list', '--json'], listTimeout)
      if (!listResult.ok) {
        const message = listResult.error || '未知错误'
        return {
          bots: [],
          items: [],
          warnings: [`${BOT_LIST_WARNING}：${message}`],
          unreachable: [],
          listFailed: true
        }
      }
      parsedList = parseBotList(listResult.result)
      this.botListCache = { at: this.now(), value: parsedList }
    }
    const warnings: string[] = []
    if (parsedList.unreachable.length > 0) {
      warnings.push(`部分 Bot 环境不可达：${parsedList.unreachable.join('、')}`)
    }
    const bots = parsedList.bots.filter((bot) => includeRemote || bot.host === 'local')
    const results: BotNeedsYouBotResult[] = new Array(bots.length)
    const pending: number[] = []
    const scope = includeRemote ? 'remote' : 'local'
    const currentKeys = new Set(bots.map((bot) => `${scope}::${bot.host}::${bot.name}`))
    for (const key of this.botCache.keys()) {
      if (key.startsWith(`${scope}::`) && !currentKeys.has(key)) this.botCache.delete(key)
    }
    for (let index = 0; index < bots.length; index += 1) {
      const bot = bots[index]
      const cacheKey = `${scope}::${bot.host}::${bot.name}`
      const cached = this.botCache.get(cacheKey)
      if (!force && cached && this.now() - cached.at < this.cacheTtlMs) {
        results[index] = cached.value
      } else {
        pending.push(index)
      }
    }
    let nextIndex = 0
    const worker = async (): Promise<void> => {
      while (nextIndex < pending.length) {
        const index = pending[nextIndex]
        nextIndex += 1
        const bot = bots[index]
        const cacheKey = `${scope}::${bot.host}::${bot.name}`
        const timeout = this.timeoutFor(20_000, deadlineAt)
        if (timeout === null) {
          const error = '刷新时间预算已用尽'
          warnings.push(`Bot「${bot.name}」（${hostLabel(bot.host)}）Needs you 读取跳过：${error}`)
          results[index] = { host: bot.host, botName: bot.name, ok: false, items: [], error }
          continue
        }
        const args = [
          'bot',
          'item',
          'list',
          '--bot',
          bot.name,
          '--status',
          'needs_you',
          '--limit',
          String(BOT_ITEM_LIMIT),
          ...environmentArgs(bot.host),
          '--json'
        ]
        const response = await this.run(args, timeout)
        if (!response.ok) {
          const error = response.error || '读取失败'
          warnings.push(`Bot「${bot.name}」（${hostLabel(bot.host)}）Needs you 读取失败：${error}`)
          this.botCache.delete(cacheKey)
          results[index] = { host: bot.host, botName: bot.name, ok: false, items: [], error }
          continue
        }
        const record = isRecord(response.result) ? response.result : {}
        const rawItems = Array.isArray(record.items) ? record.items : []
        const seenNumbers = new Set<number>()
        const items: BotNeedsYouItem[] = []
        for (const rawItem of rawItems) {
          const item = mapBotNeedsYouItem(rawItem, bot)
          if (!item || seenNumbers.has(item.number)) continue
          seenNumbers.add(item.number)
          items.push(item)
        }
        items.sort(
          (left, right) =>
            right.lastActivityAt - left.lastActivityAt || right.number - left.number
        )
        const value: BotNeedsYouBotResult = { host: bot.host, botName: bot.name, ok: true, items }
        this.botCache.set(cacheKey, { at: this.now(), value })
        results[index] = value
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(this.concurrency, Math.max(1, pending.length)) }, () => worker())
    )
    const items: BotNeedsYouItem[] = []
    const seenIds = new Set<string>()
    for (const result of results) {
      for (const item of result?.items || []) {
        if (seenIds.has(item.id)) continue
        seenIds.add(item.id)
        items.push(item)
      }
    }
    items.sort((left, right) => right.lastActivityAt - left.lastActivityAt || right.number - left.number)
    const value: BotNeedsYouCollection = {
      bots: results.filter(Boolean),
      items,
      warnings,
      unreachable: parsedList.unreachable,
      listFailed: false
    }
    return value
  }
}

export function createBotNeedsYouClient(): BotNeedsYouClient {
  return new BotNeedsYouClient()
}

/** Merge per-bot results: a successful bot list replaces that bot's items; a failed bot keeps previous items. */
export function mergeBotNeedsYouBots(
  previous: ReadonlyMap<string, BotNeedsYouItem[]>,
  collection: BotNeedsYouCollection
): { map: Map<string, BotNeedsYouItem[]>; items: BotNeedsYouItem[]; warnings: string[] } {
  const map = new Map<string, BotNeedsYouItem[]>(previous)
  if (collection.listFailed) {
    return {
      map,
      items: flattenBotItems(map),
      warnings: [...collection.warnings]
    }
  }
  const presentKeys = new Set<string>()
  for (const bot of collection.bots) {
    const key = `${bot.host}::${bot.botName}`
    presentKeys.add(key)
    if (bot.ok) map.set(key, [...bot.items])
    // When ok is false, keep the previous items for this bot so one broken host does not flicker the rest.
  }
  // A bot missing from a successful list has been removed: drop its old items.
  for (const key of [...map.keys()]) {
    if (!presentKeys.has(key)) map.delete(key)
  }
  return {
    map,
    items: flattenBotItems(map),
    warnings: [...collection.warnings]
  }
}

function flattenBotItems(map: ReadonlyMap<string, BotNeedsYouItem[]>): BotNeedsYouItem[] {
  const items: BotNeedsYouItem[] = []
  const seen = new Set<string>()
  for (const list of map.values()) {
    for (const item of list) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      items.push(item)
    }
  }
  return items.sort((left, right) => right.lastActivityAt - left.lastActivityAt || right.number - left.number)
}

export function botNeedsYouNotificationKeys(
  items: readonly BotNeedsYouItem[],
  previous: Readonly<Record<string, number>>,
  now: number
): { fresh: BotNeedsYouItem[]; next: Record<string, number> } {
  const next: Record<string, number> = {}
  const retention = 30 * 24 * 60 * 60 * 1000
  for (const [key, seenAt] of Object.entries(previous)) {
    if (now - seenAt <= retention) next[key] = seenAt
  }
  const fresh: BotNeedsYouItem[] = []
  const ordered = [...items].sort((left, right) => right.lastActivityAt - left.lastActivityAt)
  for (const item of ordered) {
    const key = botNeedsYouNotificationKey(item)
    if (next[key]) continue
    next[key] = now
    fresh.push(item)
  }
  const entries = Object.entries(next).sort((left, right) => right[1] - left[1])
  return {
    fresh,
    next: Object.fromEntries(entries.slice(0, 500))
  }
}
