import { createHmac } from 'node:crypto'

export default defineEventHandler((event) => {
  // 只对 supervisor 的随机挑战生成证明，不向健康接口暴露实例标记。
  const challenge = getHeader(event, 'x-miyin-ready-challenge')
  const instanceId = process.env.MIYIN_INSTANCE_ID
  if (instanceId && challenge && /^[a-f0-9]{32}$/.test(challenge)) {
    setResponseHeader(event, 'x-miyin-ready-proof', createHmac('sha256', instanceId).update(challenge).digest('hex'))
  }
  const mem = process.memoryUsage()
  return {
    ok: true,
    service: 'miyin',
    ts: Date.now(),
    uptimeSec: Math.floor(process.uptime()),
    memory: {
      rssMb: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
      heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
      heapTotalMb: Math.round((mem.heapTotal / (1024 * 1024)) * 100) / 100,
      externalMb: Math.round((mem.external / (1024 * 1024)) * 100) / 100,
      arrayBuffersMb: Math.round(((mem.arrayBuffers || 0) / (1024 * 1024)) * 100) / 100,
    },
  }
})
