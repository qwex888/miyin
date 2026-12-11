import { z } from 'zod'
import { MCP_TOOLS } from './mcpTools'

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
export const MCP_DEFAULT_PROTOCOL_VERSION = '2025-11-25'

export const MCP_INSTRUCTIONS = [
  '觅音 MCP：搜索歌曲/歌单并提交下载。仅当用户明确要求下载时才调用 enqueue_tracks 或 enqueue_playlist；仅搜索时不要入队。',
  '先 search_tracks 拿曲目 ref；歌单先 search_playlists，再用 get_playlist 读取曲目。',
  '遇到同名版本、低置信度匹配或 needsSelection 时必须让用户选择，不要自行挑选。',
  '所有写入调用必须带唯一的 idempotencyKey（同一请求重试时复用）。',
  '只有 get_download_status 返回 completed 才能说下载完成；queued/running 只能报告进度。',
  '文件保存在觅音设置页配置的下载目录，不要向用户询问保存路径。重复项会被跳过。',
].join('\n')

type JsonRpcId = string | number | null

export type McpHttpResult = {
  status: number
  body: unknown
}

function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  }
}

function toolInputSchema(schema: z.ZodType) {
  const json = z.toJSONSchema(schema) as Record<string, unknown>
  delete json.$schema
  const properties = json.properties as Record<string, Record<string, unknown>> | undefined
  if (Array.isArray(json.required) && properties) {
    json.required = (json.required as string[]).filter(
      (key) => !(properties[key] && Object.prototype.hasOwnProperty.call(properties[key], 'default')),
    )
    if (!(json.required as string[]).length) delete json.required
  }
  return json
}

const READ_ONLY_TOOLS = new Set(['search_tracks', 'search_playlists', 'get_playlist', 'get_download_status'])

/** MCP 要求 serverInfo.version；运行期取 Nuxt public 配置，测试环境回退 0.0.0 */
function serverVersion(): string {
  const fromEnv = process.env.NUXT_PUBLIC_APP_VERSION || process.env.APP_VERSION
  if (fromEnv) return fromEnv
  try {
    const config = useRuntimeConfig() as { public?: { appVersion?: string } }
    return String(config?.public?.appVersion || '0.0.0')
  } catch {
    return '0.0.0'
  }
}

export function listMcpTools() {
  return MCP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: toolInputSchema(tool.schema as unknown as z.ZodType),
    annotations: {
      readOnlyHint: READ_ONLY_TOOLS.has(tool.name),
      openWorldHint: true,
    },
  }))
}

function toolErrorResult(err: unknown) {
  const e = err as { message?: string; statusMessage?: string }
  return {
    content: [{ type: 'text', text: e?.message || e?.statusMessage || String(err) }],
    isError: true,
  }
}

async function callTool(params: Record<string, unknown>) {
  const name = typeof params.name === 'string' ? params.name : ''
  const tool = MCP_TOOLS.find((entry) => entry.name === name)
  if (!tool) {
    return { protocolError: jsonRpcError(null, -32602, `未知工具: ${name || '(empty)'}`) }
  }
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
  try {
    const result = (await (tool.handler as unknown as (input: unknown) => Promise<unknown>)(args)) as Record<
      string,
      unknown
    >
    return {
      result: {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      },
    }
  } catch (err) {
    return { result: toolErrorResult(err) }
  }
}

/**
 * 无会话 Streamable HTTP：一条 POST 只处理一条 JSON-RPC 消息。
 * 请求 → JSON 响应；通知 → 202 空响应。
 */
export async function handleMcpMessage(message: unknown): Promise<McpHttpResult> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { status: 400, body: jsonRpcError(null, -32600, 'Invalid Request') }
  }

  const payload = message as Record<string, unknown>
  if (payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return { status: 400, body: jsonRpcError(null, -32600, 'Invalid Request') }
  }

  const method = payload.method
  const id = (payload.id as JsonRpcId | undefined) ?? null
  const isNotification = payload.id === undefined || payload.id === null

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return { status: 202, body: null }
  }
  if (method.startsWith('notifications/')) {
    return { status: 202, body: null }
  }

  if (method === 'initialize') {
    const params = (payload.params || {}) as Record<string, unknown>
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
    const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : MCP_DEFAULT_PROTOCOL_VERSION
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'miyin', title: '觅音 Miyin', version: serverVersion() },
          instructions: MCP_INSTRUCTIONS,
        },
      },
    }
  }

  if (method === 'ping') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: {} } }
  }

  if (isNotification) {
    return { status: 202, body: null }
  }

  if (method === 'tools/list') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: { tools: listMcpTools() } } }
  }

  if (method === 'tools/call') {
    const params = (payload.params || {}) as Record<string, unknown>
    const outcome = await callTool(params)
    if ('protocolError' in outcome) {
      return { status: 200, body: { ...outcome.protocolError, id } }
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result: outcome.result } }
  }

  return { status: 200, body: jsonRpcError(id, -32601, `Method not found: ${method}`) }
}