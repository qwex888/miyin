import { authorizeMcpRequest } from '~~/server/utils/mcpAuth'
import { handleMcpMessage } from '~~/server/services/mcpServer'

export default defineEventHandler(async (event) => {
  const auth = authorizeMcpRequest({
    authorization: getHeader(event, 'authorization'),
    origin: getHeader(event, 'origin'),
    host: getHeader(event, 'host'),
  })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { error: auth.message }
  }

  let body: unknown
  try {
    body = await readBody(event)
  } catch {
    setResponseStatus(event, 400)
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }
  }

  const result = await handleMcpMessage(body)
  setResponseStatus(event, result.status)
  return result.status === 202 ? '' : result.body
})