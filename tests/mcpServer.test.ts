declare global {
  var createError: (input: {
    statusCode?: number
    statusMessage?: string
    message?: string
    data?: unknown
  }) => Error
}

if (!globalThis.createError) {
  globalThis.createError = (input) => {
    const err = new Error(input.message || input.statusMessage || 'Error') as Error & {
      statusCode?: number
      statusMessage?: string
      data?: unknown
    }
    err.statusCode = input.statusCode
    err.statusMessage = input.statusMessage
    err.data = input.data
    return err
  }
}

import { describe, it, expect } from 'vitest'
import { handleMcpMessage, MCP_DEFAULT_PROTOCOL_VERSION, MCP_INSTRUCTIONS } from '../server/services/mcpServer'

describe('mcpServer', () => {
  it('answers initialize and echoes a supported protocol version', async () => {
    const res = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } },
    })
    expect(res.status).toBe(200)
    const body = res.body as any
    expect(body.result.protocolVersion).toBe('2025-06-18')
    expect(body.result.capabilities.tools).toBeTruthy()
    expect(body.result.serverInfo.name).toBe('miyin')
    expect(typeof body.result.serverInfo.version).toBe('string')
    expect(body.result.serverInfo.version.length).toBeGreaterThan(0)
    expect(body.result.instructions).toBe(MCP_INSTRUCTIONS)
    expect(MCP_INSTRUCTIONS.length).toBeGreaterThan(0)
  })

  it('falls back to the default protocol version for unknown requests', async () => {
    const res = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    })
    expect((res.body as any).result.protocolVersion).toBe(MCP_DEFAULT_PROTOCOL_VERSION)
  })

  it('lists six tools with executable input schemas', async () => {
    const res = await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const tools = (res.body as any).result.tools as any[]
    expect(tools.map((t) => t.name)).toEqual([
      'search_tracks',
      'search_playlists',
      'get_playlist',
      'enqueue_tracks',
      'enqueue_playlist',
      'get_download_status',
    ])
    const search = tools.find((t) => t.name === 'search_tracks')
    expect(search.inputSchema.type).toBe('object')
    expect(search.inputSchema.required).toEqual(['keyword'])
    expect(search.inputSchema.properties.page.minimum).toBe(1)
    expect(search.annotations.readOnlyHint).toBe(true)
    const enqueue = tools.find((t) => t.name === 'enqueue_tracks')
    expect(enqueue.annotations.readOnlyHint).toBe(false)
  })

  it('accepts notifications with 202', async () => {
    const res = await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(res.status).toBe(202)
    expect(res.body).toBeNull()
  })

  it('answers ping', async () => {
    const res = await handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'ping' })
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 4, result: {} })
  })

  it('rejects unknown methods with -32601', async () => {
    const res = await handleMcpMessage({ jsonrpc: '2.0', id: 5, method: 'resources/list' })
    expect((res.body as any).error.code).toBe(-32601)
  })

  it('rejects malformed requests with -32600', async () => {
    const notObject = await handleMcpMessage('hi')
    const wrongVersion = await handleMcpMessage({ jsonrpc: '1.0', id: 6, method: 'ping' })
    expect(notObject.status).toBe(400)
    expect((notObject.body as any).error.code).toBe(-32600)
    expect(wrongVersion.status).toBe(400)
  })

  it('returns a tool error for unknown tool names', async () => {
    const res = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} },
    })
    expect((res.body as any).error.code).toBe(-32602)
  })

  it('maps validation failures to isError results instead of protocol errors', async () => {
    const res = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'search_tracks', arguments: { keyword: '' } },
    })
    const result = (res.body as any).result
    expect(result.isError).toBe(true)
    expect(result.content[0].type).toBe('text')
    expect(result.content[0].text).toContain('参数不合法')
  })
})