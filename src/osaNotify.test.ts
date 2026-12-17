import { assert, describe, test } from 'orca/testing'
import {
  dispatchScanNotifications,
  fingerprintItems,
  statusBarValue
} from './osaNotify'
import { emptyScanSummary, type ScanItem, type RunBoardSettingsView } from './osaProtocol'

const settings: RunBoardSettingsView = {
  queueScanEvery: '1h',
  notifyOnBlocked: true,
  notifyOnOverdue: true,
  notifyOnFailed: true
}

const blocked: ScanItem = {
  kind: 'blocked',
  key: 'runcard::local::run_1::task::task_1',
  host: 'local',
  runId: 'run_1',
  taskId: 'task_1',
  title: '阻塞任务',
  detail: '问题：是否合并？'
}
const unanswered: ScanItem = {
  kind: 'unanswered',
  key: 'runcard::local::run_1::msg::msg_1',
  host: 'local',
  runId: 'run_1',
  messageId: 'msg_1',
  title: '等待回复',
  detail: '是否继续？'
}
const failed: ScanItem = {
  kind: 'failed',
  key: 'runcard::local::run_2::task::task_f',
  host: 'local',
  runId: 'run_2',
  taskId: 'task_f',
  title: '失败任务',
  detail: '编译失败'
}

describe('scan notification fingerprints', () => {
  test('fingerprint is order-independent, deterministic and empty for no items', () => {
    assert.equal(fingerprintItems([]), '')
    const left = fingerprintItems([blocked, failed, unanswered])
    const right = fingerprintItems([failed, unanswered, blocked])
    assert.equal(left, right)
    assert.notEqual(left, fingerprintItems([blocked, failed]))
  })

  test('first scan records a silent baseline and identical later scans do not re-notify', async () => {
    const items = [blocked, unanswered, failed]
    const first = await dispatchScanNotifications({
      summary: emptyScanSummary(),
      items,
      previousNotified: null,
      settings,
      notify: async () => {
        throw new Error('must not notify on baseline')
      }
    })
    assert.equal(first.notificationCount, 0)
    assert.equal(Object.keys(first.notified).filter((key) => first.notified[key]).length, 3)

    const second = await dispatchScanNotifications({
      summary: emptyScanSummary(),
      items,
      previousNotified: first.notified,
      settings,
      notify: async () => {
        throw new Error('must not notify again')
      }
    })
    assert.equal(second.notificationCount, 0)
    assert.deepEqual(second.notified, first.notified)
  })

  test('changed items notify only the affected category with deduped fingerprint', async () => {
    const items = [blocked, failed]
    const first = await dispatchScanNotifications({
      summary: emptyScanSummary(),
      items,
      previousNotified: null,
      settings,
      notify: async () => true
    })
    const titles: string[] = []
    const bodies: string[] = []
    const next = await dispatchScanNotifications({
      summary: emptyScanSummary(),
      items: [blocked, failed, unanswered],
      previousNotified: first.notified,
      settings,
      notify: async (title, body) => {
        titles.push(title)
        bodies.push(body)
        return true
      }
    })
    assert.equal(next.notificationCount, 1)
    assert.deepEqual(titles, ['Run / 工单：有消息等待你回复'])
    assert.match(bodies[0], /等待回复/)
    assert.equal(next.notified.unanswered, fingerprintItems([unanswered]))
    assert.equal(next.notified.blocked, first.notified.blocked)
  })

  test('category settings suppress delivery and failed delivery is reported as a warning', async () => {
    const first = await dispatchScanNotifications({
      summary: emptyScanSummary(),
      items: [],
      previousNotified: null,
      settings,
      notify: async () => true
    })
    const suppressed = await dispatchScanNotifications({
      summary: emptyScanSummary(),
      items: [blocked, unanswered, failed],
      previousNotified: first.notified,
      settings: { ...settings, notifyOnBlocked: false, notifyOnFailed: false },
      notify: async () => {
        throw new Error('must not notify disabled categories')
      }
    })
    assert.equal(suppressed.notificationCount, 0)

    const failedDelivery = await dispatchScanNotifications({
      summary: emptyScanSummary(),
      items: [blocked],
      previousNotified: first.notified,
      settings,
      notify: async () => false
    })
    assert.equal(failedDelivery.notificationCount, 0)
    assert.ok(failedDelivery.warnings.some((warning) => warning.includes('桌面通知未送达')))
    assert.equal(failedDelivery.notified.blocked, first.notified.blocked)
  })
})

describe('status bar value', () => {
  test('shows urgent/todo counts with detailed tooltip', () => {
    const value = statusBarValue({
      todo: 3,
      urgent: 2,
      working: 4,
      scan: { ...emptyScanSummary(), blocked: 1, failed: 1, unanswered: 2, overduePending: 1, noRouter: 1, total: 6 }
    })
    assert.equal(value.text, '待办 3 · 紧急 2')
    assert.equal(value.tone, 'danger')
    assert.match(value.tooltip, /阻塞 1/)
    assert.match(value.tooltip, /失败 1/)
    assert.ok(value.tooltip.length <= 256)
  })

  test('falls back to review, working and healthy states', () => {
    assert.equal(statusBarValue({ todo: 2, urgent: 0, working: 1 }).tone, 'warning')
    assert.equal(statusBarValue({ todo: 2, urgent: 0, working: 1 }).text, '待审查 2 / 进行中 1')
    assert.equal(statusBarValue({ todo: 0, urgent: 0, working: 2 }).tone, 'accent')
    assert.equal(statusBarValue({ todo: 0, urgent: 0, working: 0 }).tone, 'success')
    const error = statusBarValue({ todo: 0, urgent: 0, working: 0, scanError: 'SSH 断开' })
    assert.equal(error.tone, 'warning')
    assert.match(error.tooltip, /SSH 断开/)
  })
})
