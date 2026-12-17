import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MIN_ORCA_VERSION,
  PLUGIN_ENGINES,
  PLUGIN_VERSION,
  SUPPORTED_SCHEMA_VERSION,
  versionAtLeast,
  type DoctorReport,
  type RuntimeProbe
} from './osaProtocol'

export interface DoctorHostInfo {
  api?: { major: number; minor: number }
  available: string[]
  missing: string[]
}

export const REQUIRED_HOST_METHODS = [
  'workspace.readContext',
  'workspace.open',
  'workspace.list',
  'notifications.show',
  'statusBar.update'
]

export const OPTIONAL_HOST_METHODS = [
  'terminal.focus',
  'terminal.list',
  'agents.list',
  'agent.launch',
  'project.list',
  'automation.list'
]

export const DOCTOR_HOST_METHODS = [
  ...REQUIRED_HOST_METHODS,
  ...OPTIONAL_HOST_METHODS
]

export interface HostCapabilitySource {
  api?: { major: number; minor: number }
  has?: (method: string) => boolean
}

export function hostCapabilities(source: HostCapabilitySource): DoctorHostInfo {
  const available: string[] = []
  const missing: string[] = []
  const has = typeof source.has === 'function' ? source.has.bind(source) : () => true
  for (const method of DOCTOR_HOST_METHODS) {
    if (has(method)) available.push(method)
    else missing.push(method)
  }
  return {
    ...(source.api ? { api: { major: source.api.major, minor: source.api.minor } } : {}),
    available,
    missing
  }
}

export interface BundleCheck {
  applicable: boolean
  version: string
  ok: boolean
  skills: { path: string; exists: boolean; hashOk?: boolean }[]
  errors: string[]
  warnings: string[]
}

export interface FileProbe {
  exists?: (path: string) => boolean
  readFile?: (path: string) => string
}

export const EXPECTED_BUNDLE_SKILLS = [
  'skills/osa-router/SKILL.md',
  'skills/executor-rules.md'
]

function safeReadJson(path: string, probe: Required<FileProbe>): Record<string, any> | null {
  try {
    if (!probe.exists(path)) return null
    const parsed = JSON.parse(probe.readFile(path))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

/**
 * Verifies bundle/skills when a plugin ships `bundle/manifest.json`.
 * This board has no bundle, so absence is reported as not applicable and passes.
 */
export function checkBundle(root: string, probe: FileProbe = {}): BundleCheck {
  const files: Required<FileProbe> = {
    exists: probe.exists ?? existsSync,
    readFile: probe.readFile ?? ((filePath) => readFileSync(filePath, 'utf8'))
  }
  const manifestPath = path.resolve(root, 'bundle/manifest.json')
  if (!files.exists(manifestPath)) {
    return { applicable: false, version: '', ok: true, skills: [], errors: [], warnings: [] }
  }
  const errors: string[] = []
  const warnings: string[] = []
  const manifest = safeReadJson(manifestPath, files)
  if (!manifest) {
    return {
      applicable: true,
      version: '',
      ok: false,
      skills: [],
      errors: ['bundle/manifest.json 存在但不是有效 JSON'],
      warnings: []
    }
  }
  const version = typeof manifest.bundleVersion === 'string' ? manifest.bundleVersion : ''
  if (!version) warnings.push('bundle manifest 未记录 bundleVersion')
  const declared =
    manifest.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files)
      ? (manifest.files as Record<string, unknown>)
      : {}
  const declaredKeys = Object.keys(declared).filter((key) => key.startsWith('skills/'))
  const relativePaths = declaredKeys.length > 0 ? declaredKeys : [...EXPECTED_BUNDLE_SKILLS]
  if (declaredKeys.length === 0) warnings.push('bundle manifest 未列出 skills 文件')
  const skills: BundleCheck['skills'] = []
  for (const relative of relativePaths) {
    const fullPath = path.resolve(root, 'bundle', relative)
    const exists = files.exists(fullPath)
    const expected = typeof declared[relative] === 'string' ? (declared[relative] as string) : undefined
    const actual = exists ? sha256(files.readFile(fullPath)) : ''
    const hashOk = expected === undefined ? undefined : Boolean(actual) && actual === expected
    skills.push({ path: `bundle/${relative}`, exists, ...(hashOk !== undefined ? { hashOk } : {}) })
    if (!exists) errors.push(`bundle 技能文件缺失：bundle/${relative}`)
    else if (hashOk === false) errors.push(`bundle 技能哈希不匹配：bundle/${relative}`)
    else if (expected === undefined) warnings.push(`bundle manifest 未记录 ${relative} 的哈希`)
  }
  return {
    applicable: true,
    version,
    ok: errors.length === 0,
    skills,
    errors,
    warnings
  }
}

export function manifestRequiredVersion(engines: string): string {
  const match = (engines || '').match(/^>=\s*(\d+\.\d+\.\d+)/)
  return match?.[1] || MIN_ORCA_VERSION
}

export interface DoctorInput {
  probe: RuntimeProbe
  host: DoctorHostInfo
  storage: {
    schemaVersion: number
    supported: number
    readOnly: boolean
    warnings?: string[]
  }
  pluginRoot?: string
  now?: Date
  fileProbe?: FileProbe
}

export function defaultPluginRoot(): string {
  try {
    return fileURLToPath(new URL('..', import.meta.url))
  } catch {
    return process.cwd?.() || '.'
  }
}

export function runDoctor(input: DoctorInput): DoctorReport {
  const root = input.pluginRoot || defaultPluginRoot()
  const now = input.now || new Date()
  const warnings: string[] = []
  const errors: string[] = []
  const files: Required<FileProbe> = {
    exists: input.fileProbe?.exists ?? existsSync,
    readFile: input.fileProbe?.readFile ?? ((filePath) => readFileSync(filePath, 'utf8'))
  }
  const manifestPath = path.resolve(root, 'orca-plugin.json')
  const manifest = safeReadJson(manifestPath, files)
  const manifestVersion =
    typeof manifest?.version === 'string' && manifest.version ? manifest.version : PLUGIN_VERSION
  const engines =
    typeof manifest?.engines?.orca === 'string' && manifest.engines.orca ? manifest.engines.orca : PLUGIN_ENGINES
  const requiredVersion = manifestRequiredVersion(engines)
  if (!manifest) errors.push('orca-plugin.json 缺失或不是有效 JSON')

  const probe = input.probe
  warnings.push(...(probe.warnings || []))
  const cliCompatible = Boolean(probe.cliVersion) && versionAtLeast(probe.cliVersion, requiredVersion)
  const runtimeCompatible = Boolean(probe.runtimeVersion) && versionAtLeast(probe.runtimeVersion, requiredVersion)
  if (!probe.cliVersion) errors.push('无法读取 Orca CLI 版本')
  else if (!cliCompatible) errors.push(`Orca CLI ${probe.cliVersion} 不满足 manifest engines ${engines}`)
  if (!probe.runtimeVersion) errors.push('无法读取 Orca runtime 版本')
  else if (!runtimeCompatible) {
    errors.push(`Orca runtime ${probe.runtimeVersion} 不满足 manifest engines ${engines}`)
  }
  if (!probe.contractOk) errors.push('Orca CLI 契约检查失败')

  const bundle = checkBundle(root, files)
  errors.push(...bundle.errors)
  warnings.push(...bundle.warnings)

  if (input.storage.readOnly) {
    errors.push(
      `插件存储 schemaVersion=${input.storage.schemaVersion} 高于支持的 ${input.storage.supported}，当前只读`
    )
  }
  if (input.storage.schemaVersion > input.storage.supported) {
    errors.push(`插件存储版本 ${input.storage.schemaVersion} 高于支持的 ${input.storage.supported}`)
  }
  for (const warning of input.storage.warnings || []) {
    if (!warnings.includes(warning)) warnings.push(warning)
  }

  for (const method of input.host.missing) {
    if (REQUIRED_HOST_METHODS.includes(method)) errors.push(`当前 Orca 缺少必需 host 能力：${method}`)
    else warnings.push(`当前 Orca 缺少可选 host 能力：${method}（对应功能将降级）`)
  }
  if (!input.host.api) warnings.push('未取得 Host API 版本；host 能力检测依赖 host.has')

  return {
    ok: errors.length === 0,
    checkedAt: now.toISOString(),
    cliVersion: probe.cliVersion,
    runtimeVersion: probe.runtimeVersion,
    contractOk: probe.contractOk,
    manifest: {
      version: manifestVersion,
      engines,
      requiredVersion,
      compatible: cliCompatible && runtimeCompatible
    },
    bundle: {
      applicable: bundle.applicable,
      version: bundle.version,
      ok: bundle.ok,
      skills: bundle.skills
    },
    storage: {
      schemaVersion: input.storage.schemaVersion,
      supported: input.storage.supported || SUPPORTED_SCHEMA_VERSION,
      readOnly: input.storage.readOnly
    },
    host: input.host,
    warnings,
    errors
  }
}
