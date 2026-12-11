import { platformLabel } from '#shared/platforms'
import { DEFAULT_UA, parseLooseJson } from './upstreamChannels'

export type PlaylistSearchItem = {
  platform: string
  playlistId: string
  name: string
  creator?: string
  trackCount?: number
  playCount?: number
  cover?: string
}

export const PLAYLIST_SEARCH_PLATFORMS = ['wy', 'tx', 'kg', 'kw'] as const
export const PLAYLIST_SEARCH_PAGE_SIZE = 20

function positiveNumber(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 网易云 `cloudsearch/pc?type=1000` */
export function mapWyPlaylistSearch(data: any): PlaylistSearchItem[] {
  return (data?.result?.playlists || [])
    .map((p: any) => ({
      platform: 'wy',
      playlistId: String(p?.id ?? ''),
      name: text(p?.name),
      creator: text(p?.creator?.nickname) || undefined,
      trackCount: positiveNumber(p?.trackCount),
      playCount: positiveNumber(p?.playCount),
      cover: text(p?.coverImgUrl) || undefined,
    }))
    .filter((item: PlaylistSearchItem) => item.playlistId && item.name)
}

/** QQ 音乐 `client_music_search_songlist` */
export function mapTxPlaylistSearch(data: any): PlaylistSearchItem[] {
  return (data?.data?.list || [])
    .map((p: any) => ({
      platform: 'tx',
      playlistId: String(p?.dissid ?? ''),
      name: text(p?.dissname),
      creator: text(p?.creator?.name) || undefined,
      trackCount: positiveNumber(p?.songnum),
      playCount: positiveNumber(p?.listennum),
      cover: text(p?.imgurl) || undefined,
    }))
    .filter((item: PlaylistSearchItem) => item.playlistId && item.name)
}

/** 酷狗 `api/v3/search/special` */
export function mapKgPlaylistSearch(data: any): PlaylistSearchItem[] {
  return (data?.data?.info || [])
    .map((p: any) => ({
      platform: 'kg',
      playlistId: String(p?.specialid ?? ''),
      name: text(p?.specialname),
      creator: text(p?.nickname) || undefined,
      trackCount: positiveNumber(p?.songcount),
      playCount: positiveNumber(p?.playcount),
      cover: text(p?.imgurl) || text(p?.trans_param?.skin?.thumbnail) || undefined,
    }))
    .filter((item: PlaylistSearchItem) => item.playlistId && item.name)
}

/** 酷我 `r.s?ft=playlist`（单引号伪 JSON） */
export function mapKwPlaylistSearch(data: any): PlaylistSearchItem[] {
  return (data?.abslist || [])
    .map((p: any) => ({
      platform: 'kw',
      playlistId: String(p?.DC_TARGETID ?? ''),
      name: text(p?.name),
      creator: text(p?.nickname) || undefined,
      trackCount: positiveNumber(p?.songnum),
      playCount: positiveNumber(p?.playcnt),
      cover: text(p?.hts_pic) || text(p?.pic) || undefined,
    }))
    .filter((item: PlaylistSearchItem) => item.playlistId && item.name)
}

function assertBizCode(platform: string, data: any) {
  if (platform === 'wy' && data?.code !== undefined && Number(data.code) !== 200) {
    throw new Error(`wy code ${data.code}`)
  }
  if (platform === 'tx' && data?.code !== undefined && Number(data.code) !== 0) {
    throw new Error(`tx code ${data.code}`)
  }
  if (platform === 'kg' && data?.status !== undefined && Number(data.status) !== 1) {
    throw new Error(`kg status ${data.status}`)
  }
  if (platform === 'kw' && data?.success === false) {
    throw new Error(`kw ${data?.message || 'request rejected'}`)
  }
}

async function fetchJson(url: string, init: RequestInit, opts?: { signal?: AbortSignal }, ms = 12_000): Promise<any> {
  const controller = new AbortController()
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    const res = await fetch(url, { ...init, signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return parseLooseJson(await res.text())
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 单平台歌单关键词搜索。页码从 1 开始。
 * 上游业务码异常时抛错（不返回空结果掩盖失败）。
 */
export async function searchPlaylistsOnPlatform(
  platform: string,
  keyword: string,
  page = 1,
  opts?: { signal?: AbortSignal },
): Promise<PlaylistSearchItem[]> {
  const kw = keyword.trim()
  if (!kw) throw new Error('请输入关键词')
  const safePage = Math.max(1, Math.floor(page) || 1)
  const size = PLAYLIST_SEARCH_PAGE_SIZE

  let data: any
  if (platform === 'wy') {
    const offset = (safePage - 1) * size
    data = await fetchJson(
      `https://music.163.com/api/cloudsearch/pc?s=${encodeURIComponent(kw)}&type=1000&limit=${size}&offset=${offset}`,
      { headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://music.163.com/' }, signal: opts?.signal },
    )
    assertBizCode('wy', data)
    return mapWyPlaylistSearch(data)
  }

  if (platform === 'tx') {
    data = await fetchJson(
      `https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist?query=${encodeURIComponent(kw)}` +
        `&page_no=${safePage - 1}&num_per_page=${size}&format=json&remoteplace=txt.yqq.playlist&flag_qc=0`,
      { headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://y.qq.com/' }, signal: opts?.signal },
    )
    assertBizCode('tx', data)
    return mapTxPlaylistSearch(data)
  }

  if (platform === 'kg') {
    data = await fetchJson(
      `https://mobileservice.kugou.com/api/v3/search/special?format=json&keyword=${encodeURIComponent(kw)}` +
        `&page=${safePage}&pagesize=${size}&showtype=1`,
      { headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.kugou.com/' }, signal: opts?.signal },
    )
    assertBizCode('kg', data)
    return mapKgPlaylistSearch(data)
  }

  if (platform === 'kw') {
    data = await fetchJson(
      `https://search.kuwo.cn/r.s?all=${encodeURIComponent(kw)}&ft=playlist&pn=${safePage - 1}` +
        `&rn=${size}&rformat=json&encoding=utf8&client=kt`,
      { headers: { 'User-Agent': DEFAULT_UA }, signal: opts?.signal },
    )
    assertBizCode('kw', data)
    return mapKwPlaylistSearch(data)
  }

  throw new Error(`暂不支持平台: ${platformLabel(platform)}`)
}

export type PlaylistSearchResult = {
  items: PlaylistSearchItem[]
  failures: Array<{ platform: string; message: string }>
  hasMore: boolean
}

/**
 * 多平台并发搜索：单平台失败只记录在 `failures`，不丢弃其它平台结果。
 */
export async function searchPlaylists(
  keyword: string,
  platforms: readonly string[] = PLAYLIST_SEARCH_PLATFORMS,
  page = 1,
  opts?: { signal?: AbortSignal },
): Promise<PlaylistSearchResult> {
  const settled = await Promise.allSettled(
    platforms.map((platform) => searchPlaylistsOnPlatform(platform, keyword, page, opts)),
  )
  const items: PlaylistSearchItem[] = []
  const failures: Array<{ platform: string; message: string }> = []
  let hasMore = false

  settled.forEach((result, index) => {
    const platform = platforms[index]!
    if (result.status === 'fulfilled') {
      items.push(...result.value)
      if (result.value.length >= PLAYLIST_SEARCH_PAGE_SIZE) hasMore = true
    } else {
      const reason = result.reason as { message?: string } | undefined
      failures.push({ platform, message: reason?.message || String(result.reason) })
    }
  })

  return { items, failures, hasMore }
}