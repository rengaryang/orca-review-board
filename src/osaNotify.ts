import { createHash } from 'node:crypto'
import type {
  RunBoardSettingsView,
  ScanItem,
  ScanSummary
} from './osaProtocol'

export type NotificationCategory = 'blocked' | 'unanswered' | 'overduePending' | 'failed' | 'noRouter'

const CATEGORIES: readonly NotificationCategory[] = [
  'blocked',
  'unanswered',
  'overduePending',
  'failed',
  'noRouter'
]

const CATEGORY_LABEL: Record<NotificationCategory, string> = {
  blocked: '有阻塞任务需要决定',
  unanswered: '有消息等待你回复',
  overduePending: '有 pending 任务到复查日期',
  failed: '有失败任务需要处理',
  noRouter: '有 Run 没有绑定 Router'
}

const CATEGORY_KIND: Record<NotificationCategory, ScanItem['kind']> = {
  blocked: 'blocked',
  unanswered: 'unanswered',
  overduePending: 'overdue-pending',
  failed: 'failed',
  noRouter: 'no-router'
}

function categoryEnabled(category: NotificationCategory, settings: RunBoardSettingsView): boolean {
  if (category === 'blocked' || category === 'unanswered') return settings.notifyOnBlocked
  if (category === 'overduePending' || category === 'noRouter') return settings.notifyOnOverdue
  return settings.notifyOnFailed
}

/** Stable per-category fingerprint of current item keys so unchanged queues never re-notify. */
export function fingerprintItems(items: readonly ScanItem[]): string {
  if (!items.length) return ''
  const keys = items.map((item) => item.key).sort()
  return createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 32)
}

export function notificationBody(items: readonly ScanItem[]): string {
  const lines = items.slice(0, 10).map((item) => {
    const detail = item.detail.replace(/\s+/g, ' ').trim()
    return `- ${item.title}${detail ? `：${detail.slice(0, 120)}` : ''}`
  })
  if (items.length > lines.length) lines.push(`另有 ${items.length - lines.length} 项。`)
  return lines.join('\n').slice(0, 1000)
}

export interface ScanNotificationInput {
  summary: ScanSummary
  items: readonly ScanItem[]
  /** `null` means this is the very first scan: record fingerprints silently without notifying. */
  previousNotified: Record<string, string> | null
  settings: RunBoardSettingsView
  notify: (title: string, body: string) => Promise<boolean>
}

export interface ScanNotificationResult {
  notified: Record<string, string>
  notificationCount: number
  warnings: string[]
}

export async function dispatchScanNotifications(input: ScanNotificationInput): Promise<ScanNotificationResult> {
  const notified: Record<string, string> = { ...(input.previousNotified || {}) }
  const warnings: string[] = []
  let notificationCount = 0
  const silentBaseline = input.previousNotified === null
  for (const category of CATEGORIES) {
    const kind = CATEGORY_KIND[category]
    const items = input.items.filter((item) => item.kind === kind)
    const fingerprint = fingerprintItems(items)
    if (!fingerprint) {
      notified[category] = ''
      continue
    }
    if (silentBaseline) {
      notified[category] = fingerprint
      continue
    }
    if (!categoryEnabled(category, input.settings)) continue
    if (notified[category] === fingerprint) continue
    let delivered = false
    try {
      delivered = await input.notify(`Run / 工单：${CATEGORY_LABEL[category]}`, notificationBody(items))
    } catch {
      delivered = false
    }
    if (delivered) {
      notified[category] = fingerprint
      notificationCount += 1
    } else {
      warnings.push(`桌面通知未送达：${CATEGORY_LABEL[category]}`)
    }
  }
  return { notified, notificationCount, warnings }
}

export interface StatusBarValue {
  text: string
  icon: 'bell' | 'activity' | 'check'
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
  visible: boolean
}

export function statusBarValue(input: {
  todo: number
  urgent: number
  working: number
  needsYou?: number
  scan?: ScanSummary | null
  scanError?: string
}): StatusBarValue {
  const scan = input.scan
  const details: string[] = []
  if (scan) {
    details.push(
      `阻塞 ${scan.blocked}`,
      `失败 ${scan.failed}`,
      `待回复 ${scan.unanswered}`,
      `到期 ${scan.overduePending}`,
      `无 Router ${scan.noRouter}`
    )
  }
  if (input.needsYou && input.needsYou > 0) details.unshift(`Bot 待确认 ${input.needsYou}`)
  if (input.scanError) {
    return {
      text: '审查看板 !',
      icon: 'bell',
      tone: 'warning',
      tooltip: `巡检失败：${input.scanError}`.slice(0, 256),
      visible: true
    }
  }
  if (input.urgent > 0) {
    return {
      text: `待办 ${input.todo} · 紧急 ${input.urgent}`,
      icon: 'bell',
      tone: 'danger',
      tooltip: `待办 ${input.todo} 项，紧急 ${input.urgent} 项${
        details.length ? `（${details.join(' · ')}）` : ''
      }，点击打开审查看板`.slice(0, 256),
      visible: true
    }
  }
  if (input.todo > 0) {
    return {
      text: `待审查 ${input.todo}${input.working > 0 ? ` / 进行中 ${input.working}` : ''}`,
      icon: 'bell',
      tone: 'warning',
      tooltip: `有 ${input.todo} 项等待你审查或处理${
        details.length ? `（${details.join(' · ')}）` : ''
      }，点击打开审查看板`.slice(0, 256),
      visible: true
    }
  }
  if (input.working > 0) {
    return {
      text: `进行中 ${input.working}`,
      icon: 'activity',
      tone: 'accent',
      tooltip: `有 ${input.working} 项正在运行，点击打开审查看板`.slice(0, 256),
      visible: true
    }
  }
  return {
    text: '审查看板',
    icon: 'check',
    tone: 'success',
    tooltip: '当前没有待审查或待处理项，点击打开审查看板',
    visible: true
  }
}
