import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const selected = process.env.MIYIN_ISOLATION_CASE

describe.skipIf(!selected)('独立进程中的故障场景', () => {
  it('终止坏音源，保留主线程与正常音源', async () => {
    process.env.MIYIN_SOURCE_SYNC_TIMEOUT_MS = '80'
    process.env.MIYIN_SOURCE_WORKER_STALL_MS = '650'
    process.env.MIYIN_SOURCE_LOAD_TIMEOUT_MS = '100'
    process.env.MIYIN_SOURCE_CALL_TIMEOUT_MS = '2000'
    process.env.MIYIN_SOURCE_INIT_WAIT_MS = '500'
    process.env.MIYIN_SOURCE_MAX_WORKERS = '2'
    const { loadLxSource, resetSourceRuntimeState, sourceRuntimeStats } = await import('../../server/services/sourceRuntime')
    const dir = mkdtempSync(join(tmpdir(), 'miyin-isolation-'))
    const server = createServer((_, res) => res.end('{}'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const callbacks: Record<string, string> = {
      '直接同步': '()=>{while(true){}}',
      'await续体': 'async()=>{await Promise.resolve();while(true){}}',
      'Promise回调': '()=>Promise.resolve().then(()=>{while(true){}})',
      '定时器': '()=>new Promise(()=>setTimeout(()=>{while(true){}},10))',
      '请求回调': `()=>new Promise(()=>lx.request('http://127.0.0.1:${address.port}',()=>{while(true){}}))`,
      'then访问器': '()=>({get then(){while(true){}}})',
      'url访问器': '()=>({get url(){while(true){}}})',
      '空闲后台': "()=>{setTimeout(()=>{while(true){}},30);return 'https://example.com/ok.mp3'}",
      '宿主停顿': "async()=> 'https://example.com/ok.mp3'",
      '取链后立即释放': "async()=> 'https://example.com/ok.mp3'",
      '取链期间加载其他源': "async()=>{await new Promise(r=>setTimeout(r,100));return 'https://example.com/ok.mp3'}",
    }
    const write = (name: string, handler: string) => {
      const path = join(dir, name + '.js')
      writeFileSync(path, `lx.on('request',${handler});lx.send('inited',{sources:{wy:{qualitys:['128k']}}});`)
      return path
    }
    let ticks = 0
    const heartbeat = setInterval(() => { ticks++ }, 20)
    try {
      const badPath = write('bad', callbacks[selected!]!)
      const bad = await loadLxSource(badPath)
      if (selected === '取链后立即释放') {
        const pending = bad.getMusicUrl('wy', {}, '128k').catch((error) => error)
        bad.dispose()
        const result = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('请求未结束'), 300))])
        expect(result).toHaveProperty('code', 'SOURCE_DISPOSED')
        await resetSourceRuntimeState()
        expect(sourceRuntimeStats()).toMatchObject({ workers: 0, slots: 0, operations: 0 })
        return
      }
      if (selected === '取链期间加载其他源') {
        process.env.MIYIN_SOURCE_MAX_WORKERS = '1'
        const pending = bad.getMusicUrl('wy', {}, '128k')
        const other = loadLxSource(write('other', "async()=> 'https://example.com/other.mp3'"))
        await expect(pending).resolves.toContain('ok.mp3')
        await expect(other).resolves.toHaveProperty('sourceKey')
        return
      }
      if (selected === '宿主停顿') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100)
        await new Promise((resolve) => setTimeout(resolve, 50))
        await expect(bad.getMusicUrl('wy', {}, '128k')).resolves.toContain('https://')
        return
      }
      if (selected === '空闲后台') {
        await expect(bad.getMusicUrl('wy', {}, '128k')).resolves.toContain('https://')
        await new Promise((resolve) => setTimeout(resolve, 1300))
      } else {
        await expect(bad.getMusicUrl('wy', {}, '128k')).rejects.toThrow(/同步执行超时|运行时停滞/)
      }
      expect(ticks).toBeGreaterThan(0)
      await expect(loadLxSource(badPath, { bypassCache: true })).rejects.toThrow(/临时隔离/)
      const good = await loadLxSource(write('good', "async()=> 'https://example.com/ok.mp3'"))
      await expect(good.getMusicUrl('wy', {}, '128k')).resolves.toBe('https://example.com/ok.mp3')
    } finally {
      clearInterval(heartbeat)
      await resetSourceRuntimeState()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  }, 5500)
})
