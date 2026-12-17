import { assert, describe, test } from 'orca/testing'
import {
  BotNeedsYouClient,
  botItemCardId,
  botItemToReviewCard,
  botNeedsYouNotificationKey,
  botNeedsYouNotificationKeys,
  mapBotNeedsYouItem,
  mergeBotNeedsYouBots,
  parseBotList,
  parseQuestion,
  type BotNeedsYouCollection,
  type BotNeedsYouItem,
  type BotNeedsYouRunner
} from './botNeedsYou'

const BOT_LOCAL = { name: 'mac-work', agent: 'codex', host: 'local' }
const BOT_REMOTE = { name: 'cndev-work', agent: 'omp', host: 'cndev' }

function rawItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uid: 'uid-1',
    number: 50,
    title: '确认是否合并 PR',
    description: 'PR #2 已通过测试，等待你确认。',
    status: 'needs_you',
    chat: { id: 'chat-home-1', kind: 'home', title: 'Home' },
    question: {
      eventId: 'e900',
      text: '是否现在合并 PR #2？',
      gist: '合并 PR #2？',
      decisions: [
        {
          question: '是否现在合并 PR #2？',
          replies: [
            { label: '立即合并', recommended: true },
            { label: '等评审', detail: '等待 reviewer 通过' }
          ]
        }
      ]
    },
    owner: { kind: 'bot', name: 'mac-work' },
    assignee: { kind: 'bot', name: 'mac-work' },
    lastActivityAt: 1797481235316,
    updatedAt: 1797481235316,
    createdAt: 1797479667441,
    links: [{ kind: 'pr', ref: 'rengaryang/orca-review-board#2', title: 'Keep board responsive' }],
    ...overrides
  }
}

function argValue(args: string[], flag: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${flag}=`))
  if (inline) return inline.slice(flag.length + 1)
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

function makeClient(handler: (args: string[]) => { ok: boolean; result?: unknown; error?: string }) {
  const calls: string[][] = []
  const run: BotNeedsYouRunner = async (args) => {
    calls.push([...args])
    return handler(args)
  }
  return {
    client: new BotNeedsYouClient({ run, cacheTtlMs: 0 }),
    calls
  }
}

describe('Bot Needs you parsing', () => {
  test('parseBotList identifies local and remote bots via server.on', () => {
    const parsed = parseBotList({
      bots: [
        { id: 'b1', name: 'mac-work', agent: 'codex' },
        { id: 'b2', name: 'cndev-work', agent: 'omp', server: { name: 'cndev', on: 'cndev' } },
        { id: 'b3', name: 'homelab', agent: 'omp', server: { on: 'homelab-studio' } },
        { id: 'b4' }
      ],
      unreachable: ['cndev', { name: 'offline-bot', server: 'homelab' }]
    })
    assert.equal(parsed.bots.length, 3)
    assert.equal(parsed.bots[0].host, 'local')
    assert.equal(parsed.bots[1].host, 'cndev')
    assert.equal(parsed.bots[2].host, 'homelab-studio')
    assert.deepEqual(parsed.unreachable, ['cndev', 'offline-bot @ homelab'])
  })

  test('parseQuestion supports object, JSON string and plain string questions with recommendations', () => {
    const parsed = parseQuestion({
      eventId: 'e1',
      text: '是否继续？',
      gist: '继续？',
      decisions: [
        {
          question: '是否继续？',
          replies: [
            { label: '继续', recommended: true },
            { label: '暂停', detail: '稍后处理' }
          ]
        }
      ]
    })
    assert.equal(parsed.eventId, 'e1')
    assert.equal(parsed.text, '是否继续？')
    assert.equal(parsed.gist, '继续？')
    assert.equal(parsed.decisions.length, 1)
    assert.equal(parsed.decisions[0].replies[0].recommended, true)
    assert.equal(parsed.decisions[0].replies[1].detail, '稍后处理')

    const jsonString = parseQuestion(JSON.stringify({ eventId: 'e2', text: 'JSON 问题' }))
    assert.equal(jsonString.eventId, 'e2')
    assert.equal(jsonString.text, 'JSON 问题')

    const plain = parseQuestion('直接问一句是否继续？')
    assert.equal(plain.text, '直接问一句是否继续？')
    assert.equal(plain.gist, '直接问一句是否继续？')
    assert.deepEqual(plain.decisions, [])
  })

  test('mapBotNeedsYouItem filters status/question and maps fields', () => {
    const item = mapBotNeedsYouItem(rawItem(), BOT_LOCAL, '本机')!
    assert.ok(item)
    assert.equal(item.id, 'botitem::local::mac-work::50')
    assert.equal(item.title, '确认是否合并 PR')
    assert.equal(item.description, 'PR #2 已通过测试，等待你确认。')
    assert.equal(item.chatId, 'chat-home-1')
    assert.equal(item.chatKind, 'home')
    assert.equal(item.chatTitle, 'Home')
    assert.equal(item.question.eventId, 'e900')
    assert.equal(item.question.decisions[0].replies[0].label, '立即合并')
    assert.equal(item.question.decisions[0].replies[0].recommended, true)
    assert.equal(item.ownerName, 'mac-work')
    assert.equal(item.assigneeName, 'mac-work')
    assert.equal(item.links[0].kind, 'pr')
    assert.equal(item.lastActivityAt, 1797481235316)

    // Status may arrive hyphenated; both forms represent needs-you.
    assert.ok(mapBotNeedsYouItem(rawItem({ status: 'needs-you' }), BOT_LOCAL))
    assert.equal(mapBotNeedsYouItem(rawItem({ status: 'in_progress' }), BOT_LOCAL), null)
    assert.equal(mapBotNeedsYouItem(rawItem({ question: null }), BOT_LOCAL), null)
    assert.equal(mapBotNeedsYouItem(rawItem({ question: { text: '' } }), BOT_LOCAL), null)
    assert.equal(mapBotNeedsYouItem(rawItem({ number: 'abc' }), BOT_LOCAL), null)

    // Normal chat and remote host attribution.
    const remote = mapBotNeedsYouItem(
      rawItem({
        number: 7,
        chat: JSON.stringify({ id: 'chat-uuid-7', kind: 'task', title: '迁移检查' }),
        question: '需要确认窗口'
      }),
      BOT_REMOTE
    )!
    assert.equal(remote.id, 'botitem::cndev::cndev-work::7')
    assert.equal(remote.hostName, 'cndev')
    assert.equal(remote.chatId, 'chat-uuid-7')
    assert.equal(remote.chatKind, 'task')
    assert.equal(remote.question.text, '需要确认窗口')
  })

  test('botItemToReviewCard exposes ephemeral review fields', () => {
    const item = mapBotNeedsYouItem(rawItem(), BOT_LOCAL, '本机')!
    const card = botItemToReviewCard(item)
    assert.equal(card.id, 'botitem::local::mac-work::50')
    assert.equal(card.source, 'bot-item')
    assert.equal(card.bucket, 'review')
    assert.equal(card.needsDecision, true)
    assert.equal(card.env, 'local')
    assert.equal(card.botName, 'mac-work')
    assert.equal(card.itemNumber, 50)
    assert.equal(card.questionEventId, 'e900')
    assert.equal(card.questionDecisions?.[0].replies[0].recommended, true)
    assert.equal(card.itemChatId, 'chat-home-1')
    assert.equal(card.title, '确认是否合并 PR')
  })
})

describe('Bot Needs you CLI client', () => {
  test('routes remote bots via --environment and tolerates per-bot errors', async () => {
    const { client, calls } = makeClient((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            bots: [
              { name: 'mac-work', agent: 'codex' },
              { name: 'cndev-work', agent: 'omp', server: { on: 'cndev' } },
              { name: 'broken-bot', agent: 'omp', server: { on: 'homelab' } }
            ]
          }
        }
      }
      const bot = argValue(args, '--bot')
      if (bot === 'mac-work') {
        return {
          ok: true,
          result: {
            items: [
              rawItem({ number: 50 }),
              rawItem({ number: 50, title: '重复项应去重' }),
              rawItem({ number: 51, status: 'in_progress' }),
              rawItem({ number: 52, question: null })
            ]
          }
        }
      }
      if (bot === 'cndev-work') {
        return { ok: true, result: { items: [rawItem({ number: 8, chat: { id: 'chat-r', kind: 'home', title: 'Home' } })] } }
      }
      return { ok: false, error: 'No bot named broken-bot' }
    })

    const result = await client.listNeedsYou({ force: true })
    assert.equal(result.listFailed, false)
    assert.equal(result.bots.length, 3)
    assert.equal(result.bots.find((bot) => bot.botName === 'broken-bot')?.ok, false)
    assert.ok(result.warnings.some((warning) => warning.includes('broken-bot') && warning.includes('No bot named')))
    assert.equal(result.items.length, 2)
    assert.deepEqual(result.items.map((item) => item.id).sort(), [
      'botitem::cndev::cndev-work::8',
      'botitem::local::mac-work::50'
    ])

    const localCall = calls.find((args) => args[0] === 'bot' && args[1] === 'item' && argValue(args, '--bot') === 'mac-work')!
    assert.equal(localCall.includes('--environment'), false)
    assert.equal(argValue(localCall, '--status'), 'needs_you')
    assert.equal(argValue(localCall, '--limit'), '100')
    const remoteCall = calls.find((args) => args[0] === 'bot' && args[1] === 'item' && argValue(args, '--bot') === 'cndev-work')!
    assert.equal(argValue(remoteCall, '--environment'), 'cndev')
  })

  test('includeBots/includeRemote settings skip reading and failures surface as warnings', async () => {
    const skippedCalls: string[][] = []
    const skipped = new BotNeedsYouClient({
      run: async (args) => {
        skippedCalls.push(args)
        return { ok: true, result: { bots: [] } }
      }
    })
    const disabled = await skipped.listNeedsYou({ includeBots: false })
    assert.equal(disabled.items.length, 0)
    assert.equal(skippedCalls.length, 0)

    const { client, calls } = makeClient((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            bots: [
              { name: 'mac-work', agent: 'codex' },
              { name: 'cndev-work', agent: 'omp', server: { on: 'cndev' } }
            ]
          }
        }
      }
      return { ok: true, result: { items: [] } }
    })
    await client.listNeedsYou({ includeRemote: false })
    assert.equal(
      calls.some((args) => args[1] === 'item' && argValue(args, '--environment') === 'cndev'),
      false
    )
    assert.equal(calls.some((args) => args[1] === 'item' && argValue(args, '--bot') === 'mac-work'), true)

    const failing = new BotNeedsYouClient({
      run: async () => ({ ok: false, error: 'runtime unavailable' })
    })
    const failed = await failing.listNeedsYou({ force: true })
    assert.equal(failed.listFailed, true)
    assert.ok(failed.warnings.some((warning) => warning.includes('Bot 列表读取失败')))
  })

  test('caches results briefly unless forced', async () => {
    let now = 1_000
    let calls = 0
    const client = new BotNeedsYouClient({
      now: () => now,
      cacheTtlMs: 10_000,
      run: async (args) => {
        calls += 1
        if (args[0] === 'bot' && args[1] === 'list') {
          return { ok: true, result: { bots: [{ name: 'mac-work', agent: 'codex' }] } }
        }
        return { ok: true, result: { items: [rawItem()] } }
      }
    })
    await client.listNeedsYou()
    const afterFirst = calls
    now += 5_000
    await client.listNeedsYou()
    assert.equal(calls, afterFirst)
    await client.listNeedsYou({ force: true })
    assert.equal(calls, afterFirst + 2)
  })

  test('caches Needs you per bot so only new or stale bots are probed', async () => {
    let now = 1_000
    let bots = ['a', 'b']
    const itemCalls: string[] = []
    const timeouts: (number | undefined)[] = []
    const client = new BotNeedsYouClient({
      now: () => now,
      cacheTtlMs: 60_000,
      botListTtlMs: 0,
      run: async (args, timeoutMs) => {
        timeouts.push(timeoutMs)
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            ok: true,
            result: { bots: bots.map((name) => ({ name, agent: 'codex' })) }
          }
        }
        const bot = argValue(args, '--bot') || ''
        itemCalls.push(bot)
        return { ok: true, result: { items: [rawItem({ number: bot.charCodeAt(0) })] } }
      }
    })
    await client.listNeedsYou({ deadlineAt: now + 5_000 })
    assert.deepEqual(itemCalls, ['a', 'b'])
    assert.ok(timeouts.every((timeout) => typeof timeout === 'number' && timeout <= 5_000))

    now += 10_000
    await client.listNeedsYou()
    assert.deepEqual(itemCalls, ['a', 'b'], 'fresh bot caches skip item-list probes')

    bots = ['a', 'b', 'c']
    now += 10_000
    await client.listNeedsYou()
    assert.deepEqual(itemCalls, ['a', 'b', 'c'], 'only the newly discovered bot is probed')

    now += 61_000
    await client.listNeedsYou()
    assert.deepEqual(itemCalls, ['a', 'b', 'c', 'a', 'b', 'c'], 'stale bot entries refresh')
  })

  test('skips CLI work when its deadline is already spent', async () => {
    let calls = 0
    const client = new BotNeedsYouClient({
      now: () => 1_000,
      run: async () => {
        calls += 1
        return { ok: true, result: { bots: [] } }
      }
    })
    const result = await client.listNeedsYou({ deadlineAt: 999 })
    assert.equal(calls, 0)
    assert.equal(result.listFailed, true)
    assert.ok(result.warnings.some((warning) => warning.includes('预算已用尽')))
  })
})

describe('Bot Needs you merge and notification dedupe', () => {
  const item = (number: number, eventId = 'e1'): BotNeedsYouItem =>
    mapBotNeedsYouItem(
      rawItem({
        number,
        question: { eventId, text: `问题 ${number}`, gist: `问题 ${number}`, decisions: [] }
      }),
      BOT_LOCAL,
      '本机'
    )!

  test('successful bot refresh removes handled items; failed bot keeps previous items', () => {
    const first: BotNeedsYouCollection = {
      bots: [{ host: 'local', botName: 'mac-work', ok: true, items: [item(50), item(51)] }],
      items: [item(50), item(51)],
      warnings: [],
      unreachable: [],
      listFailed: false
    }
    const merged1 = mergeBotNeedsYouBots(new Map(), first)
    assert.equal(merged1.items.length, 2)

    const handled: BotNeedsYouCollection = {
      bots: [{ host: 'local', botName: 'mac-work', ok: true, items: [item(51)] }],
      items: [item(51)],
      warnings: [],
      unreachable: [],
      listFailed: false
    }
    const merged2 = mergeBotNeedsYouBots(merged1.map, handled)
    assert.deepEqual(merged2.items.map((entry) => entry.number), [51])

    const failed: BotNeedsYouCollection = {
      bots: [{ host: 'local', botName: 'mac-work', ok: false, items: [], error: 'timeout' }],
      items: [],
      warnings: ['mac-work timeout'],
      unreachable: [],
      listFailed: false
    }
    const merged3 = mergeBotNeedsYouBots(merged2.map, failed)
    assert.deepEqual(merged3.items.map((entry) => entry.number), [51])
    assert.deepEqual(merged3.warnings, ['mac-work timeout'])
  })

  test('notification keys dedupe by item number plus question eventId and expire old keys', () => {
    const now = 10_000_000
    const first = botNeedsYouNotificationKeys([item(50, 'e1')], {}, now)
    assert.equal(first.fresh.length, 1)
    assert.equal(botNeedsYouNotificationKey(item(50, 'e1')), 'local::mac-work::50::e1')
    const second = botNeedsYouNotificationKeys([item(50, 'e1')], first.next, now + 1000)
    assert.equal(second.fresh.length, 0)
    // Same item number with a new question event notifies again.
    const changed = botNeedsYouNotificationKeys([item(50, 'e2')], second.next, now + 2000)
    assert.equal(changed.fresh.length, 1)
    assert.equal(changed.fresh[0].question.eventId, 'e2')
    // Keys older than 30 days are pruned.
    const oldKey = 'local::mac-work::1::old'
    const pruned = botNeedsYouNotificationKeys([], { [oldKey]: now - 31 * 24 * 60 * 60 * 1000 }, now)
    assert.equal(pruned.next[oldKey], undefined)
    assert.equal(botItemCardId(item(50)), 'botitem::local::mac-work::50')
  })
})
