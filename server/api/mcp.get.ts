export default defineEventHandler((event) => {
  // 首版只支持无会话 JSON 响应，不提供服务端 SSE 流
  setResponseStatus(event, 405)
  return {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32001, message: 'SSE is not supported; send JSON-RPC messages with POST' },
  }
})