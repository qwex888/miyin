import { randomBytes } from 'node:crypto'
import { getDb } from '../utils/db'
import { appError } from '../utils/appError'

const SETTINGS_KEY = 'mcp'

export const MCP_ENDPOINT = '/api/mcp'
export const MCP_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

type StoredMcpSettings = {
  enabled: boolean
  token: string
}

export type McpSettings = StoredMcpSettings & {
  source: 'settings' | 'env' | 'none'
}

/** 自动生成：`mcp_` + 24 字节随机值（48 位十六进制，满足 16–128 位限制） */
export function generateMcpToken(): string {
  return `mcp_${randomBytes(24).toString('hex')}`
}

export function isValidMcpToken(token: string): boolean {
  return MCP_TOKEN_PATTERN.test(token)
}

function readStored(): StoredMcpSettings | undefined {
  try {
    const row = getDb()
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(SETTINGS_KEY) as { value: string } | undefined
    if (!row?.value) return undefined
    const parsed = JSON.parse(row.value) as Partial<StoredMcpSettings>
    if (typeof parsed?.enabled !== 'boolean' || typeof parsed?.token !== 'string') return undefined
    return { enabled: parsed.enabled, token: parsed.token }
  } catch {
    return undefined
  }
}

function envToken(): string {
  const raw = process.env.MCP_TOKEN
  return typeof raw === 'string' ? raw.trim() : ''
}

/**
 * 生效配置：
 * - 设置页保存过 → 完全以记录为准（显式关闭后环境变量也不再生效）
 * - 未保存过 → 有 `MCP_TOKEN` 即视为启用
 */
export function getMcpSettings(): McpSettings {
  const stored = readStored()
  if (stored) return { ...stored, source: 'settings' }
  const fromEnv = envToken()
  if (fromEnv) return { enabled: true, token: fromEnv, source: 'env' }
  return { enabled: false, token: '', source: 'none' }
}

export function saveMcpSettings(input: {
  enabled?: boolean
  token?: string
  /** 忽略 token 字段，直接生成新令牌 */
  regenerate?: boolean
}): McpSettings {
  const current = getMcpSettings()
  const baseEnabled = current.source === 'settings' ? current.enabled : false
  const baseToken = current.token

  let token = baseToken
  if (input.regenerate) {
    token = generateMcpToken()
  } else if (input.token !== undefined) {
    token = String(input.token).trim()
    if (token && !isValidMcpToken(token)) {
      throw appError({
        statusCode: 400,
        message: 'MCP 令牌需为 16–128 位字母、数字、下划线或短横线',
      })
    }
  }

  const enabled = input.enabled ?? baseEnabled
  // 开启时没有令牌 → 自动生成，避免出现「已启用但无法连接」
  if (enabled && !token) {
    token = generateMcpToken()
  }

  const next: StoredMcpSettings = { enabled, token }
  getDb()
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(SETTINGS_KEY, JSON.stringify(next))

  return { ...next, source: 'settings' }
}

export function getMcpStatus() {
  const settings = getMcpSettings()
  return {
    enabled: settings.enabled,
    token: settings.token,
    source: settings.source,
    endpoint: MCP_ENDPOINT,
  }
}

/** 仅供测试：清除设置页保存的记录 */
export function resetMcpSettingsForTest() {
  try {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(SETTINGS_KEY)
  } catch {
    /* ignore */
  }
}