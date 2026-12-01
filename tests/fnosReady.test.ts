import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'

const require = createRequire(import.meta.resolve('nuxt/package.json'))
const h3 = require('h3')
const instance = '0123456789abcdef0123456789abcdef'
const challenge = 'abcdef0123456789abcdef0123456789'
const previous = process.env.MIYIN_INSTANCE_ID
const globals = ['defineEventHandler', 'getHeader', 'setResponseHeader'] as const
const original = globals.map((key) => (globalThis as any)[key])
let handler: any
const servers: ReturnType<typeof createServer>[] = []

beforeAll(async () => {
  for (const key of globals) (globalThis as any)[key] = h3[key]
  handler = (await import('../server/api/health.get')).default
})
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  if (previous === undefined) delete process.env.MIYIN_INSTANCE_ID
  else process.env.MIYIN_INSTANCE_ID = previous
})
afterAll(() => { globals.forEach((key, index) => { (globalThis as any)[key] = original[index] }) })

async function health(challenge?: string) {
  const app = h3.createApp()
  app.use(handler)
  const server = createServer(h3.toNodeListener(app))
  servers.push(server)
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/health`, { headers: challenge ? { 'x-miyin-ready-challenge': challenge } : {} })
}

describe('fnOS 本实例就绪证明', () => {
  it('只为合法挑战返回本实例的 HMAC，响应不泄漏实例标记', async () => {
    process.env.MIYIN_INSTANCE_ID = instance
    const response = await health(challenge)
    expect(response.headers.get('x-miyin-ready-proof')).toBe(createHmac('sha256', instance).update(challenge).digest('hex'))
    const body = await response.text()
    expect(body).not.toContain(instance)
    expect(JSON.parse(body)).toMatchObject({ ok: true, service: 'miyin' })
  })

  it('普通健康检查和非 supervisor 实例不返回证明', async () => {
    process.env.MIYIN_INSTANCE_ID = instance
    expect((await health()).headers.get('x-miyin-ready-proof')).toBeNull()
    delete process.env.MIYIN_INSTANCE_ID
    expect((await health(challenge)).headers.get('x-miyin-ready-proof')).toBeNull()
  })
})
