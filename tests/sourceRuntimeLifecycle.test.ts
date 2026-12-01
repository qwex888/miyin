import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadLxSource, resetSourceRuntimeState, sourceRuntimeStats, runWithSourceLogSink, acquireSourceRejectionGuard, settleSourceNetworkErrors } from '../server/services/sourceRuntime'

let dir: string
const script = (body = "async()=> 'https://example.com/ok.mp3'", extra = '') => `lx.on('request',${body});lx.send('inited',{sources:{wy:{qualitys:['128k','320k']}}});${extra}`
function write(name: string, body?: string, extra?: string) {
  const path = join(dir, name + '.js')
  writeFileSync(path, script(body, extra))
  return path
}
beforeEach(async () => { await resetSourceRuntimeState(); dir = mkdtempSync(join(tmpdir(), 'miyin-lifecycle-')) })
afterEach(async () => { await resetSourceRuntimeState(); rmSync(dir, { recursive: true, force: true }) })

describe('音源线程生命周期', () => {
  it('合并并发加载，保留并发取链与每次参数', async () => {
    const path = write('concurrent', "async({info})=>{await new Promise(r=>setTimeout(r,20));return 'https://example.com/'+info.musicInfo.id}")
    const before = sourceRuntimeStats().boots
    const [a, b] = await Promise.all([loadLxSource(path), loadLxSource(path)])
    expect(a).toBe(b)
    expect(await Promise.all([a.getMusicUrl('wy', { id: 'a' }, '128k'), b.getMusicUrl('wy', { id: 'b' }, '320k')])).toEqual(['https://example.com/a', 'https://example.com/b'])
    expect(sourceRuntimeStats().boots - before).toBe(1)
  })

  it('超过线程上限时淘汰闲置线程，旧逻辑句柄仍可使用', async () => {
    const loaded = []
    for (let i = 0; i < 8; i++) {
      loaded.push(await loadLxSource(write('source-' + i)))
      expect(sourceRuntimeStats().slots).toBeLessThanOrEqual(4)
    }
    await expect(loaded[0]!.getMusicUrl('wy', {}, '128k')).resolves.toContain('https://')
  })

  it('二十个源的元数据预热不会再次启动二十个线程', async () => {
    const paths = Array.from({ length: 20 }, (_, i) => write('warm-' + i))
    const start = performance.now()
    const rss = [process.memoryUsage().rss]
    const before = sourceRuntimeStats().boots
    for (const path of paths) {
      await loadLxSource(path)
      expect(sourceRuntimeStats().slots).toBeLessThanOrEqual(4)
      rss.push(process.memoryUsage().rss)
    }
    const coldMs = performance.now() - start
    const coldBoots = sourceRuntimeStats().boots - before
    for (const path of paths) await loadLxSource(path)
    const warmBoots = sourceRuntimeStats().boots - before - coldBoots
    console.log('二十源资源测量', JSON.stringify({ coldMs: Math.round(coldMs), coldBoots, warmBoots, peakRssMb: Math.round(Math.max(...rss) / 1024 / 1024) }))
    expect(coldBoots).toBe(20)
    expect(warmBoots).toBe(0)
  })

  it('反复加载和失败探针不会绕过元数据缓存上限保留强引用', async () => {
    for (let i = 0; i < 140; i++) await loadLxSource(write('bounded-' + i))
    for (let i = 0; i < 10; i++) {
      const path = join(dir, 'failed-' + i + '.js')
      writeFileSync(path, "throw new Error('初始化失败')")
      await expect(loadLxSource(path, { bypassCache: true })).rejects.toThrow('初始化失败')
    }
    expect(sourceRuntimeStats().cached).toBeLessThanOrEqual(128)
    expect(sourceRuntimeStats().retained).toBeLessThanOrEqual(132)
  }, 20000)

  it('临时探针释放不能删除或终止缓存运行时', async () => {
    const path = write('private')
    const cached = await loadLxSource(path)
    const probe = await loadLxSource(path, { bypassCache: true })
    expect(probe).not.toBe(cached)
    probe.dispose()
    expect(await loadLxSource(path)).toBe(cached)
    await expect(cached.getMusicUrl('wy', {}, '128k')).resolves.toContain('https://')
  })

  it('普通等待超时不被判为死循环，旧实例清理后可以重新取链', async () => {
    const path = write('timeout', "({info})=>info.musicInfo.hang ? new Promise(()=>{}) : 'https://example.com/ok.mp3'")
    const handle = await loadLxSource(path)
    await expect(handle.getMusicUrl('wy', { hang: true }, '128k', { timeoutMs: 60 })).rejects.toMatchObject({ code: 'SOURCE_CALL_TIMEOUT' })
    await expect(handle.getMusicUrl('wy', {}, '128k')).resolves.toContain('https://')
  })

  it('取消只重置所属实例，不计入连续失败熔断', async () => {
    const path = write('abort', '()=>new Promise(()=>{})')
    const handle = await loadLxSource(path)
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController()
      const result = handle.getMusicUrl('wy', {}, '128k', { signal: controller.signal })
      setTimeout(() => controller.abort(), 40)
      await expect(result).rejects.toMatchObject({ code: 'SOURCE_ABORTED' })
    }
    await expect(loadLxSource(path)).resolves.toBe(handle)
  })

  it('三个普通失败触发短熔断，文件更新后使用新版本', async () => {
    const path = write('fails', "()=>{throw new Error('业务失败')}")
    const handle = await loadLxSource(path)
    for (let i = 0; i < 3; i++) await expect(handle.getMusicUrl('wy', {}, '128k')).rejects.toThrow('业务失败')
    await expect(loadLxSource(path)).rejects.toMatchObject({ code: 'SOURCE_CIRCUIT_OPEN' })
    writeFileSync(path, script())
    utimesSync(path, new Date(), new Date(Date.now() + 1000))
    const updated = await loadLxSource(path)
    handle.dispose()
    await expect(updated.getMusicUrl('wy', {}, '128k')).resolves.toContain('https://')
  })

  it('探针错误按来源收集，不改变主线程未处理拒绝监听器', async () => {
    const before = process.listeners('unhandledRejection')
    const results = await Promise.all(['bad', 'good'].map((name) => runWithSourceLogSink(() => {}, async () => {
      const guard = acquireSourceRejectionGuard()
      try {
        await loadLxSource(write(name, undefined, name === 'bad' ? "void lx.request('http://127.0.0.1:1');" : ''), { bypassCache: true })
        return await settleSourceNetworkErrors(guard, 150)
      } finally { guard.release() }
    })))
    expect(results[0]!.length).toBeGreaterThan(0)
    expect(results[1]).toEqual([])
    expect(process.listeners('unhandledRejection')).toEqual(before)
  })

  it('callback 派生拒绝可定位且不影响主线程', async () => {
    const messages: string[] = []
    await runWithSourceLogSink((entry) => messages.push(entry.message), async () => {
      await loadLxSource(write('callback', undefined, "lx.request('not-a-url',()=>{throw new Error('回调派生错误')});"))
      await new Promise((resolve) => setTimeout(resolve, 200))
    })
    expect(messages.join('\n')).toContain('回调派生错误')
  })

  it('后台拒绝洪泛也遵守同一条有界日志通道', async () => {
    let count = 0
    await runWithSourceLogSink(() => { count++ }, async () => {
      const handle = await loadLxSource(write('diagnostic-flood', undefined, "setTimeout(()=>{for(let i=0;i<5000;i++)Promise.reject(new Error('request timeout'))},20)"))
      await new Promise((resolve) => setTimeout(resolve, 300))
      await expect(handle.getMusicUrl('wy', {}, '128k')).resolves.toContain('https://')
    })
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThanOrEqual(100)
  })

  it('日志缓冲满时仍保留影响探针结论的失败诊断', async () => {
    const errors = await runWithSourceLogSink(() => {}, async () => {
      const guard = acquireSourceRejectionGuard()
      try {
        await loadLxSource(write('diagnostic-after-logs', undefined, "setTimeout(()=>{for(let i=0;i<50;i++)console.log('普通日志');throw new Error('request timeout')},20)"), { bypassCache: true })
        return await settleSourceNetworkErrors(guard, 250)
      } finally { guard.release() }
    })
    expect(errors.map((error) => error.message)).toContain('request timeout')
  })

  it('脚本反复更新失败时回收过期版本的熔断记录', async () => {
    const path = join(dir, 'failed-versions.js')
    for (let i = 0; i < 8; i++) {
      writeFileSync(path, "throw new Error('初始化失败')")
      utimesSync(path, new Date(), new Date(Date.now() + i * 1000))
      await expect(loadLxSource(path)).rejects.toThrow('初始化失败')
    }
    expect(sourceRuntimeStats()).toHaveProperty('circuits', 1)
  })

  it('重置等待所有线程退出，不能遗留容量或请求', async () => {
    await loadLxSource(write('reset'))
    await resetSourceRuntimeState()
    expect(sourceRuntimeStats()).toMatchObject({ workers: 0, slots: 0, operations: 0, queued: 0, cached: 0 })
  })

  it('重置不能让正在申请容量的旧加载在清理后创建线程', async () => {
    const loading = loadLxSource(write('reset-race')).catch((error) => error)
    await resetSourceRuntimeState()
    expect(await loading).toMatchObject({ code: 'SOURCE_DISPOSED' })
    expect(sourceRuntimeStats()).toMatchObject({ workers: 0, slots: 0, operations: 0 })
  })

  it('合并初始化时后来的等待者仍遵守自己的短期限', async () => {
    const path = join(dir, 'slow-shared.js')
    writeFileSync(path, "lx.on('request',()=> 'https://example.com/a');setTimeout(()=>lx.send('inited',{sources:{wy:{qualitys:['128k']}}}),250)")
    const original = loadLxSource(path)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(loadLxSource(path, { timeoutMs: 20 })).rejects.toMatchObject({ code: 'SOURCE_CALL_TIMEOUT' })
    await expect(original).resolves.toHaveProperty('sourceKey')
  })

  it('多个短等待者超时不能熔断仍在正常初始化的音源', async () => {
    const path = join(dir, 'short-waiters.js')
    writeFileSync(path, "lx.on('request',()=> 'https://example.com/a');setTimeout(()=>lx.send('inited',{sources:{wy:{qualitys:['128k']}}}),250)")
    const original = loadLxSource(path)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const short = await Promise.all(Array.from({ length: 3 }, () => loadLxSource(path, { timeoutMs: 20 }).catch((error) => error)))
    expect(short.every((error) => error.code === 'SOURCE_CALL_TIMEOUT')).toBe(true)
    await expect(original).resolves.toHaveProperty('sourceKey')
  })

  it('共享初始化的一次失败只计一次，不按等待人数触发熔断', async () => {
    const path = join(dir, 'shared-failure.js')
    writeFileSync(path, "throw new Error('一次初始化失败')")
    await Promise.all(Array.from({ length: 3 }, () => loadLxSource(path).catch((error) => error)))
    await expect(loadLxSource(path)).rejects.toThrow('一次初始化失败')
  })

  it('容量已满时拒绝新加载，不保留失败句柄突破缓存上限', async () => {
    const paths = Array.from({ length: 150 }, (_, index) => write('busy-new-' + index))
    const handle = await loadLxSource(write('busy', '()=>new Promise(()=>{})'))
    const pending = Array.from({ length: 64 }, () => handle.getMusicUrl('wy', {}, '128k').catch(() => {}))
    try {
      for (const path of paths) await expect(loadLxSource(path)).rejects.toMatchObject({ code: 'SOURCE_BUSY' })
      expect(sourceRuntimeStats().cached).toBeLessThanOrEqual(128)
      expect(sourceRuntimeStats().retained).toBeLessThanOrEqual(132)
    } finally {
      await resetSourceRuntimeState()
      await Promise.all(pending)
    }
  })

  it('合并初始化时后来的等待者可以取消且不破坏原等待者', async () => {
    const path = join(dir, 'abort-shared.js')
    writeFileSync(path, "lx.on('request',()=> 'https://example.com/a');setTimeout(()=>lx.send('inited',{sources:{wy:{qualitys:['128k']}}}),200)")
    const original = loadLxSource(path)
    const controller = new AbortController()
    controller.abort()
    await expect(loadLxSource(path, { signal: controller.signal })).rejects.toMatchObject({ code: 'SOURCE_ABORTED' })
    await expect(original).resolves.toHaveProperty('sourceKey')
  })

  it('握手后超过五秒的正常异步初始化仍可完成', async () => {
    const path = join(dir, 'long-init.js')
    writeFileSync(path, "lx.on('request',()=> 'https://example.com/a');setTimeout(()=>lx.send('inited',{sources:{wy:{qualitys:['128k']}}}),5200)")
    const handle = await loadLxSource(path, { timeoutMs: 7000 })
    await expect(handle.getMusicUrl('wy', {}, '128k')).resolves.toContain('https://')
  })

  it('异常线程退出每个实例记一次，三次后短熔断', async () => {
    // VM 不作为安全边界：借宿主函数的构造器模拟线程自身退出，不退出测试主进程。
    const path = write('exit', "()=>lx.on.constructor('return process')().exit(23)")
    const handle = await loadLxSource(path)
    for (let i = 0; i < 3; i++) await expect(handle.getMusicUrl('wy', {}, '128k')).rejects.toThrow()
    await expect(loadLxSource(path)).rejects.toMatchObject({ code: 'SOURCE_CIRCUIT_OPEN' })
  })
})
