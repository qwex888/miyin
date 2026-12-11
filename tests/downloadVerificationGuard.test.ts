import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, getDb } from '../server/utils/db'
import { buildDedupKey, buildSearchText } from '#shared/trackKey'
import { probeAudioContent } from '../server/utils/audioPreview'

const upstream = vi.hoisted(() => ({
  pool: [] as Array<{ sourceId: string; quality: string; url: string }>,
  hasMore: false,
}))

vi.mock('../server/services/musicUrlResolve', () => ({
  isHighestQuality: (pref?: string | null) => !pref || pref === 'highest',
  listMusicUrlCandidates: vi.fn(
    async (input: {
      exclude?: ReadonlySet<string>
      limit?: number
      onCandidate?: (c: {
        url: string
        quality: string
        sourceId: string
        sourceName: string
      }) => Promise<boolean | void> | boolean | void
    }) => {
      const limit = input.limit ?? 8
      const keyOf = (e: { sourceId: string; quality: string }) => `${e.sourceId}@${e.quality}`
      const available = [...upstream.pool].filter((e) => !input.exclude?.has(keyOf(e)))
      const out = available.slice(0, limit).map((e) => ({
        url: e.url,
        quality: e.quality,
        sourceId: e.sourceId,
        sourceName: e.sourceId,
      }))
      for (const candidate of out) {
        if (input.onCandidate && (await input.onCandidate(candidate)) === false) break
      }
      return {
        candidates: out,
        errors: [],
        loadedCount: out.length,
        excludedSkips: upstream.pool.length - available.length,
        truncated: upstream.hasMore && available.length > 0,
      }
    },
  ),
}))

vi.mock('../server/services/metadataService', () => ({
  writeAudioMetadata: vi.fn(async () => ({ ok: true })),
}))

vi.mock('../server/services/lyricService', () => ({
  fetchLyric: vi.fn(async () => null),
}))

vi.mock('../server/utils/audioPreview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/utils/audioPreview')>()
  return {
    ...actual,
    probeAudioContent: vi.fn(async () => ({
      kind: 'ok' as const,
      info: {
        durationSec: 60,
        codec: 'mp3',
        sampleRate: 44100,
        bitsPerRawSample: null,
        channels: 2,
      },
    })),
  }
})

import { getTask, tickWorker } from '../server/services/downloadQueue'

/** 生成带 MP3 帧同步头的伪音频；大小按码率 × 60 秒算 */
function fakeMp3(kbps: number): Buffer {
  const size = Math.floor(((kbps * 1000) / 8) * 60)
  const body = Buffer.alloc(size, 0x41)
  body[0] = 0xff
  body[1] = 0xfb
  return body
}

async function waitUntil(timeoutMs: number, fn: () => boolean) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return fn()
}

describe('下载音质/时长硬校验', () => {
  let prevDataDir: string | undefined
  let prevDownloadDir: string | undefined
  let downloadDir: string
  let server: Server
  let baseUrl: string

  beforeEach(async () => {
    closeDb()
    prevDataDir = process.env.DATA_DIR
    prevDownloadDir = process.env.DOWNLOAD_DIR
    process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'miyin-verify-data-'))
    downloadDir = mkdtempSync(join(tmpdir(), 'miyin-verify-dl-'))
    process.env.DOWNLOAD_DIR = downloadDir
    upstream.pool = []
    upstream.hasMore = false
    vi.mocked(probeAudioContent).mockReset()
    vi.mocked(probeAudioContent).mockResolvedValue({
      kind: 'ok' as never,
      info: {
        durationSec: 60,
        codec: 'mp3',
        sampleRate: 44100,
        bitsPerRawSample: null,
        channels: 2,
      },
    } as never)

    const db = getDb()
    for (const id of ['src-a', 'src-b']) {
      db.prepare(
        `INSERT INTO sources (id, name, url, local_path, enabled, status, platforms, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 'ok', ?, datetime('now'), datetime('now'))`,
      ).run(id, id, `http://example.com/${id}.js`, `/tmp/${id}.js`, JSON.stringify(['tx']))
    }

    server = createServer((req, res) => {
      const path = req.url || ''
      if (path.includes('/low')) {
        const body = fakeMp3(128)
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(body.length) })
        res.end(body)
        return
      }
      if (path.includes('/chunked-low')) {
        const body = fakeMp3(40)
        res.writeHead(200, { 'content-type': 'audio/mpeg' })
        res.end(body)
        return
      }
      if (path.includes('/long-chunked')) {
        const body = fakeMp3(40)
        res.writeHead(200, { 'content-type': 'audio/mpeg' })
        res.end(body)
        return
      }
      if (path.includes('/ok320')) {
        const body = fakeMp3(320)
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(body.length) })
        res.end(body)
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterEach(async () => {
    closeDb()
    await new Promise<void>((r) => server.close(() => r()))
    if (prevDataDir) process.env.DATA_DIR = prevDataDir
    else delete process.env.DATA_DIR
    if (prevDownloadDir) process.env.DOWNLOAD_DIR = prevDownloadDir
    else delete process.env.DOWNLOAD_DIR
    vi.restoreAllMocks()
  })

  function seedQueuedTask(quality: string) {
    const id = `verify-${Math.random().toString(36).slice(2)}`
    getDb()
      .prepare(
        `INSERT INTO download_tasks (
           id, title, artist, platform, source_id, quality, status, progress,
           music_info_json, dedup_key, search_text, created_at, updated_at
         ) VALUES (?, '晴天', '周杰伦', 'tx', 'src-a', ?, 'queued', 0, ?, ?, ?, datetime('now'), datetime('now'))`,
      )
      .run(
        id,
        quality,
        JSON.stringify({ songmid: 'x', interval: '1:00' }),
        buildDedupKey('周杰伦', '晴天'),
        buildSearchText({ title: '晴天', artist: '周杰伦' }),
      )
    return id
  }

  function blockedOf(id: string): string[] {
    const info = JSON.parse(getTask(id)?.music_info_json || '{}')
    return Array.isArray(info.__previewBlocked) ? info.__previewBlocked : []
  }

  it('请求 320k：128k 候选被排除，换到 320k 后完成并记录校验结果', async () => {
    upstream.pool = [
      { sourceId: 'src-a', quality: '320k', url: `${baseUrl}/low` },
      { sourceId: 'src-b', quality: '320k', url: `${baseUrl}/ok320` },
    ]
    vi.mocked(probeAudioContent).mockResolvedValue({
      kind: 'ok' as never,
      info: {
        durationSec: 60,
        codec: 'mp3',
        sampleRate: 44100,
        bitsPerRawSample: null,
        channels: 2,
      },
    } as never)

    const id = seedQueuedTask('320k')
    void tickWorker()
    const done = await waitUntil(20000, () => getTask(id)?.status === 'completed')
    expect(done).toBe(true)

    const task = getTask(id)!
    expect(task.source_id).toBe('src-b')
    expect(blockedOf(id)).toContain('src-a@320k')

    const verify = JSON.parse(task.verify_json || '{}')
    expect(verify.requested).toBe('320k')
    expect(verify.actual).toBe('320k')
    expect(verify.durationSec).toBe(60)
    expect(verify.bitrateKbps).toBeGreaterThanOrEqual(256)

    const files = readdirSync(downloadDir, { recursive: true }).map(String)
    expect(files.some((f) => f.endsWith('.mp3'))).toBe(true)
    expect(files.some((f) => f.includes('.part'))).toBe(false)
  })

  it('全部候选音质不达标：失败并说明「低于请求档位」', async () => {
    upstream.pool = [{ sourceId: 'src-a', quality: '320k', url: `${baseUrl}/low` }]

    const id = seedQueuedTask('320k')
    void tickWorker()
    const failed = await waitUntil(20000, () => getTask(id)?.status === 'failed')
    expect(failed).toBe(true)

    const task = getTask(id)!
    expect(task.error).toContain('低于请求档位')
    const files = readdirSync(downloadDir, { recursive: true }).map(String)
    expect(files.filter((f) => f.endsWith('.mp3'))).toEqual([])
  })

  it('估算码率不可得时，下载后用实测体积判定音质不足', async () => {
    upstream.pool = [{ sourceId: 'src-a', quality: '320k', url: `${baseUrl}/chunked-low` }]
    vi.mocked(probeAudioContent).mockResolvedValue({
      kind: 'ok' as never,
      info: {
        durationSec: 60,
        codec: 'mp3',
        sampleRate: 44100,
        bitsPerRawSample: null,
        channels: 2,
      },
    } as never)

    const id = seedQueuedTask('320k')
    void tickWorker()
    const failed = await waitUntil(20000, () => getTask(id)?.status === 'failed')
    expect(failed).toBe(true)
    expect(getTask(id)?.error).toContain('低于请求档位')
  })

  it('时长明显超出预期：拒绝并换源，不落盘', async () => {
    upstream.pool = [{ sourceId: 'src-a', quality: 'highest', url: `${baseUrl}/long-chunked` }]
    vi.mocked(probeAudioContent).mockResolvedValue({
      kind: 'ok' as never,
      info: {
        durationSec: 400,
        codec: 'mp3',
        sampleRate: 44100,
        bitsPerRawSample: null,
        channels: 2,
      },
    } as never)

    const id = seedQueuedTask('highest')
    void tickWorker()
    const failed = await waitUntil(20000, () => getTask(id)?.status === 'failed')
    expect(failed).toBe(true)

    const task = getTask(id)!
    expect(task.error).toContain('与预期不符')
    expect(task.error).toContain('Live/拼接版')
    const files = readdirSync(downloadDir, { recursive: true }).map(String)
    expect(files.filter((f) => f.endsWith('.mp3'))).toEqual([])
  })
})