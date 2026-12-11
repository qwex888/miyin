import { getMcpStatus } from '~~/server/services/mcpSettings'

export default defineEventHandler(() => getMcpStatus())