import { downloadEvents, listTasks } from '~~/server/services/downloadQueue'
import { createSseWriter } from '~~/server/utils/sseWriter'
import { elapsedMs, perfLog } from '~~/server/utils/perfLog'

export default defineEventHandler(async (event) => {
  setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
  setHeader(event, 'Cache-Control', 'no-cache, no-transform')
  setHeader(event, 'Connection', 'keep-alive')

  const res = event.node.res
  let heartbeat: ReturnType<typeof setInterval> | null = null
  let cleaned = false

  // 背压处理在 utils/sseWriter 里（积压超 1MB 丢帧，连续丢 500 帧断开），
  // 这里只负责连接生命周期
  const sse = createSseWriter(res, {
    onOverflow: () => {
      cleanup()
      // destroy 而非 end：对端已经不读了，等它收 FIN 没有意义
      res.destroy()
    },
  })

  // B5 打点：SSE 快照体积与逐帧发送耗时（慢帧或每 50 帧记一条，避免刷日志）
  let sentFrames = 0
  const onTask = (task: unknown) => {
    const frameStartedAt = Date.now()
    sse.send('task', task)
    sentFrames++
    const ms = elapsedMs(frameStartedAt)
    if (ms > 200 || sentFrames % 50 === 0) perfLog('sse.frame', { frames: sentFrames, ms, slow: ms > 200 ? 1 : 0 })
  }

  function cleanup() {
    if (cleaned) return
    cleaned = true
    sse.close()
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = null
    downloadEvents.off('task', onTask)
  }

  const snapshotStartedAt = Date.now()
  const snapshot = { items: listTasks() }
  sse.send('snapshot', snapshot)
  perfLog('sse.snapshot', {
    rows: snapshot.items.length,
    bytes: Buffer.byteLength(JSON.stringify(snapshot), 'utf8'),
    ms: elapsedMs(snapshotStartedAt),
  })
  downloadEvents.on('task', onTask)

  heartbeat = setInterval(() => {
    sse.write(`: ping ${Date.now()}\n\n`)
  }, 15000)
  // 心跳定时器不应阻止进程退出
  heartbeat.unref?.()

  // close 与 error 都要收尾：只挂 close 时写失败（EPIPE）不会移除监听器，
  // 事件总线上会一直挂着一个指向已死响应的回调
  event.node.req.on('close', cleanup)
  res.on('close', cleanup)
  res.on('error', cleanup)

  // 保持连接
  await new Promise<void>((resolve) => {
    event.node.req.on('close', () => resolve())
    res.on('close', () => resolve())
  })
})
