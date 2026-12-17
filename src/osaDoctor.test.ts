import { createHash } from 'node:crypto'
import { assert, describe, test } from 'orca/testing'
import {
  checkBundle,
  hostCapabilities,
  manifestRequiredVersion,
  runDoctor,
  type DoctorHostInfo,
  type FileProbe
} from './osaDoctor'
import type { RuntimeProbe } from './osaProtocol'

const okProbe: RuntimeProbe = {
  cliVersion: '1.4.312',
  runtimeVersion: '1.4.312',
  contractOk: true,
  warnings: [],
  lastProbeAt: '2026-12-17T04:00:00.000Z'
}

const allMethods: DoctorHostInfo = {
  api: { major: 1, minor: 10 },
  available: [
    'workspace.readContext',
    'workspace.open',
    'workspace.list',
    'notifications.show',
    'statusBar.update',
    'terminal.focus',
    'terminal.list',
    'agents.list',
    'agent.launch',
    'project.list',
    'automation.list'
  ],
  missing: []
}

function fileProbe(files: Record<string, string>): FileProbe {
  return {
    exists: (path) => Object.prototype.hasOwnProperty.call(files, path),
    readFile: (path) => {
      if (!Object.prototype.hasOwnProperty.call(files, path)) throw new Error('missing')
      return files[path]
    }
  }
}

const ROOT = '/plugin'

function manifestFiles(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    [`${ROOT}/orca-plugin.json`]: JSON.stringify({
      version: '0.2.1',
      engines: { orca: '>=1.4.248' }
    }),
    [`${ROOT}/bundle/manifest.json`]: JSON.stringify({
      bundleVersion: '0.2.1',
      files: {
        'skills/osa-router/SKILL.md': `sha256:${createHash('sha256').update('router skill').digest('hex')}`
      }
    }),
    [`${ROOT}/bundle/skills/osa-router/SKILL.md`]: 'router skill',
    ...overrides
  }
}

describe('Doctor host capability probe', () => {
  test('reports available and missing host methods and preserves API version', () => {
    const report = hostCapabilities({
      api: { major: 1, minor: 9 },
      has: (method) => method !== 'automation.list' && method !== 'agent.launch'
    })
    assert.deepEqual(report.api, { major: 1, minor: 9 })
    assert.equal(report.missing.includes('automation.list'), true)
    assert.equal(report.missing.includes('agent.launch'), true)
    assert.equal(report.available.includes('workspace.open'), true)
  })

  test('manifestRequiredVersion reads >= engines and falls back to the minimum', () => {
    assert.equal(manifestRequiredVersion('>=1.4.259'), '1.4.259')
    assert.equal(manifestRequiredVersion('not-a-range'), '1.4.248')
  })
})

describe('Bundle / skills integrity', () => {
  test('is not applicable when the plugin ships no bundle', () => {
    const check = checkBundle(ROOT, fileProbe({ [`${ROOT}/orca-plugin.json`]: '{}' }))
    assert.equal(check.applicable, false)
    assert.equal(check.ok, true)
    assert.deepEqual(check.skills, [])
    assert.deepEqual(check.errors, [])
  })

  test('verifies manifest hashes, missing files and mismatches', () => {
    const good = checkBundle(ROOT, fileProbe(manifestFiles()))
    assert.equal(good.applicable, true)
    assert.equal(good.ok, true)
    assert.equal(good.version, '0.2.1')
    assert.equal(good.skills.length, 1)
    assert.equal(good.skills[0].exists, true)
    assert.equal(good.skills[0].hashOk, true)

    const files = manifestFiles()
    delete files[`${ROOT}/bundle/skills/osa-router/SKILL.md`]
    const missingReal = checkBundle(ROOT, fileProbe(files))
    assert.equal(missingReal.ok, false)
    assert.ok(missingReal.errors.some((error) => error.includes('技能文件缺失')))

    const mismatchFiles = manifestFiles({ [`${ROOT}/bundle/skills/osa-router/SKILL.md`]: 'tampered' })
    const mismatch = checkBundle(ROOT, fileProbe(mismatchFiles))
    assert.equal(mismatch.ok, false)
    assert.ok(mismatch.errors.some((error) => error.includes('哈希不匹配')))
    assert.equal(mismatch.skills[0].hashOk, false)
  })
})

describe('Doctor report', () => {
  test('passes when CLI/runtime, manifest engines, storage and host API are healthy', () => {
    const report = runDoctor({
      probe: okProbe,
      host: allMethods,
      storage: { schemaVersion: 1, supported: 1, readOnly: false },
      pluginRoot: ROOT,
      fileProbe: fileProbe(manifestFiles()),
      now: new Date('2026-12-17T04:00:00.000Z')
    })
    assert.equal(report.ok, true)
    assert.equal(report.manifest.compatible, true)
    assert.equal(report.manifest.version, '0.2.1')
    assert.equal(report.manifest.requiredVersion, '1.4.248')
    assert.equal(report.bundle.applicable, true)
    assert.equal(report.bundle.ok, true)
    assert.equal(report.contractOk, true)
    assert.deepEqual(report.errors, [])
  })

  test('fails when CLI or runtime is below manifest engines', () => {
    const report = runDoctor({
      probe: {
        ...okProbe,
        cliVersion: '1.4.240',
        runtimeVersion: '1.4.300',
        warnings: ['Orca CLI 1.4.240 低于插件要求的 1.4.248']
      },
      host: allMethods,
      storage: { schemaVersion: 1, supported: 1, readOnly: false },
      pluginRoot: ROOT,
      fileProbe: fileProbe(manifestFiles())
    })
    assert.equal(report.ok, false)
    assert.equal(report.manifest.compatible, false)
    assert.ok(report.errors.some((error) => error.includes('Orca CLI 1.4.240 不满足 manifest engines')))
    assert.ok(report.warnings.some((warning) => warning.includes('低于插件要求')))
  })

  test('fails on unreadable/contract-broken CLI, storage read-only and missing required host APIs', () => {
    const report = runDoctor({
      probe: {
        cliVersion: '',
        runtimeVersion: '',
        contractOk: false,
        warnings: ['runtime 状态读取失败'],
        lastProbeAt: okProbe.lastProbeAt
      },
      host: {
        available: ['workspace.readContext'],
        missing: [
          'workspace.open',
          'workspace.list',
          'notifications.show',
          'statusBar.update',
          'terminal.focus'
        ]
      },
      storage: { schemaVersion: 2, supported: 1, readOnly: true, warnings: ['存储为新版本'] },
      pluginRoot: ROOT,
      fileProbe: fileProbe(manifestFiles())
    })
    assert.equal(report.ok, false)
    assert.ok(report.errors.some((error) => error.includes('无法读取 Orca CLI 版本')))
    assert.ok(report.errors.some((error) => error.includes('契约检查失败')))
    assert.ok(report.errors.some((error) => error.includes('当前只读')))
    assert.ok(report.errors.some((error) => error.includes('缺少必需 host 能力：workspace.open')))
    assert.ok(report.warnings.some((warning) => warning.includes('缺少可选 host 能力：terminal.focus')))
    assert.ok(report.warnings.some((warning) => warning.includes('存储为新版本')))
    assert.equal(report.storage.schemaVersion, 2)
    assert.equal(report.storage.readOnly, true)
  })

  test('missing manifest is an error and optional host gaps only warn', () => {
    const report = runDoctor({
      probe: okProbe,
      host: {
        api: { major: 1, minor: 8 },
        available: allMethods.available.filter((method) => method !== 'automation.list'),
        missing: ['automation.list']
      },
      storage: { schemaVersion: 1, supported: 1, readOnly: false },
      pluginRoot: '/missing-plugin',
      fileProbe: fileProbe({})
    })
    assert.equal(report.ok, false)
    assert.ok(report.errors.some((error) => error.includes('orca-plugin.json 缺失')))
    assert.ok(report.warnings.some((warning) => warning.includes('可选 host 能力：automation.list')))
    assert.equal(report.manifest.version, '0.2.4')
    assert.equal(report.manifest.engines, '>=1.4.248')
  })
})
