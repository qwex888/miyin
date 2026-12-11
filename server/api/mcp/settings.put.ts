import { saveMcpSettings } from '~~/server/services/mcpSettings'

export default defineEventHandler(async (event) => {
  const body = await readBody<{ enabled?: boolean; token?: string; regenerate?: boolean }>(event)
  return saveMcpSettings(body || {})
})