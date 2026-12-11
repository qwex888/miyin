import { safeEqualString } from './crypto'
import { getMcpSettings } from '../services/mcpSettings'

export type McpAuthInput = {
  authorization?: string
  origin?: string
  host?: string
}

export type McpAuthResult =
  | { ok: true }
  | { ok: false; statusCode: 401 | 403; message: string }

/**
 * MCP 入口的独立鉴权：与网页会话完全隔离。
 *
 * - 未启用 / 无令牌 → 401（即便网页处于开放模式）
 * - Bearer 不匹配 → 401
 * - 浏览器跨站请求（Origin 与 Host 不一致）→ 403，防 DNS rebinding
 */
export function authorizeMcpRequest(input: McpAuthInput): McpAuthResult {
  const settings = getMcpSettings()
  if (!settings.enabled || !settings.token) {
    return { ok: false, statusCode: 401, message: 'MCP 未启用' }
  }

  const header = input.authorization || ''
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!bearer || !safeEqualString(bearer, settings.token)) {
    return { ok: false, statusCode: 401, message: 'MCP 令牌无效' }
  }

  const origin = (input.origin || '').trim()
  if (origin) {
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      return { ok: false, statusCode: 403, message: 'MCP 拒绝跨站请求' }
    }
    const expected = (input.host || '').trim().toLowerCase()
    if (!expected || parsed.host.toLowerCase() !== expected) {
      return { ok: false, statusCode: 403, message: 'MCP 拒绝跨站请求' }
    }
  }

  return { ok: true }
}