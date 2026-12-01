import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { closeDb, getDb } from '../server/utils/db'
import { addSourceFromScript, applySourcesFromFiles, checkSources, getSource, importSourcesText, listSources } from '../server/services/sourceRegistry'
import { loadLxSource, resetSourceRuntimeState, sourceRuntimeStats } from '../server/services/sourceRuntime'

let dir: string
let previous: string | undefined
let grace: string | undefined
beforeEach(async () => {
  await resetSourceRuntimeState(); closeDb()
  dir = mkdtempSync(join(tmpdir(), 'miyin-probe-control-'))
  previous = process.env.DATA_DIR; grace = process.env.MIYIN_SOURCE_UPDATE_GRACE_MS
  process.env.DATA_DIR = dir; process.env.MIYIN_SOURCE_UPDATE_GRACE_MS = '100'
})
afterEach(async () => {
  await resetSourceRuntimeState(); closeDb(); rmSync(dir, { recursive: true, force: true })
  if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous
  if (grace === undefined) delete process.env.MIYIN_SOURCE_UPDATE_GRACE_MS; else process.env.MIYIN_SOURCE_UPDATE_GRACE_MS = grace
})
function seed() {
  const path = join(dir, 'healthy.js')
  writeFileSync(path, "lx.on('request',({info})=>info.musicInfo.hang ? new Promise(()=>{}) : 'https://example.com/a');lx.send('inited',{sources:{wy:{qualitys:['128k']}}});")
  getDb().prepare("INSERT INTO sources (id,name,url,local_path,enabled,status,platforms,created_at,updated_at) VALUES ('healthy','健康源','local://healthy',?,1,'ok','[\"wy\"]',datetime('now'),datetime('now'))").run(path)
  return path
}

describe('探针控制错误不污染音源状态', () => {
  it('文件导入取消后不再后台新增音源', async () => {
    const controller = new AbortController()
    const result = await applySourcesFromFiles([{ name: '取消新增.js', script: "lx.on('request',()=> 'https://example.com/a');lx.send('inited',{sources:{wy:{qualitys:['128k']}}})" }], 'skip', {
      signal: controller.signal,
      onProgress: (event) => { if (event.status === 'checking') controller.abort() },
    })
    expect(result.cancelled).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(listSources()).toEqual([])
    expect(sourceRuntimeStats()).toMatchObject({ workers: 0, operations: 0 })
  })

  it('文件覆盖取消后不再后台写入失效状态', async () => {
    const row = await addSourceFromScript({ name: '取消覆盖', script: "lx.on('request',()=> 'https://example.com/a');lx.send('inited',{sources:{wy:{qualitys:['128k']}}})" })
    const controller = new AbortController()
    const result = await applySourcesFromFiles([{ name: '取消覆盖.js', script: "lx.on('request',()=>{throw new Error('失效脚本')});lx.send('inited',{sources:{wy:{qualitys:['128k']}}})" }], 'overwrite', {
      signal: controller.signal,
      onProgress: (event) => { if (event.status === 'checking') controller.abort() },
    })
    expect(result.cancelled).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(getSource(row.id)!.status).toBe('ok')
  })

  it.each(['导入', '缺文件重抓'])('远程%s取消后停止拉取，不再后台落库', async (mode) => {
    const server = createServer((_, res) => {
      setTimeout(() => res.end("lx.on('request',()=> 'https://example.com/a');lx.send('inited',{sources:{wy:{qualitys:['128k']}}})"), 180)
    })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/source.js`
      const id = createHash('sha1').update(url).digest('hex').slice(0, 16)
      if (mode === '缺文件重抓') getDb().prepare("INSERT INTO sources (id,name,url,enabled,status,created_at,updated_at) VALUES (?,'远程源',?,1,'ok',datetime('now'),datetime('now'))").run(id, url)
      const controller = new AbortController()
      const result = mode === '导入' ? importSourcesText(url, { signal: controller.signal }) : checkSources([id], { signal: controller.signal })
      setTimeout(() => controller.abort(), 40)
      expect((await result).cancelled).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 400))
      if (mode === '导入') expect(listSources()).toEqual([])
      else expect(getSource(id)!.local_path).toBeNull()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
  it('取消后不再有后台续写把健康源改成 dead', async () => {
    seed()
    const controller = new AbortController()
    const result = checkSources(['healthy'], { signal: controller.signal })
    setTimeout(() => controller.abort(), 60)
    expect((await result).cancelled).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(getSource('healthy')!.status).toBe('ok')
    expect(getSource('healthy')!.last_error).toBeNull()
  })

  it('运行容量耗尽只报告繁忙，不把健康源标记为失效', async () => {
    const handle = await loadLxSource(seed())
    const pending = Array.from({ length: 64 }, () => handle.getMusicUrl('wy', { hang: true }, '128k').catch(() => {}))
    try {
      const result = await checkSources(['healthy'])
      expect(getSource('healthy')!.status).toBe('ok')
      expect(result.items[0]?.error).toContain('繁忙')
    } finally {
      await resetSourceRuntimeState()
      await Promise.all(pending)
    }
  })
})
