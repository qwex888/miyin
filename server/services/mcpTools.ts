import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { SEARCH_PLATFORM_ORDER, platformLabel } from '#shared/platforms'
import { searchPlatform, type SearchTrack } from './platformSearch'
import { PLAYLIST_SEARCH_PLATFORMS, searchPlaylists } from './playlistSearch'
import {
  matchPlaylistTracks,
  parsePlaylist,
  parsePlaylistById,
  type PlaylistDraft,
  type PlaylistMatchRow,
  type PlaylistTrackDraft,
} from './playlistService'
import {
  batchEnqueueDownload,
  getTask,
  getTaskStats,
  listTasks,
  type DownloadTaskRow,
  type EnqueueDownloadInput,
} from './downloadQueue'
import {
  isPlaylistRef,
  makePlaylistLocator,
  parsePlaylistLocator,
  putPlaylistSnapshot,
  putSearchSnapshot,
  resolvePlaylistRef,
  resolveTrackRef,
} from './mcpRefStore'
import { saveBatchSummary, getBatchSummary, withIdempotentWrite } from './mcpIdempotency'
import { appError } from '../utils/appError'

const QUALITY = z.enum(['highest', 'flac24bit', 'flac', '320k', '128k'])

export const searchTracksInput = z.object({
  keyword: z.string().trim().min(1).max(200),
  platform: z.enum(['wy', 'kw', 'kg', 'tx']).optional(),
  page: z.number().int().min(1).max(50).default(1),
  limit: z.number().int().min(1).max(50).default(20),
})

export const searchPlaylistsInput = z.object({
  keyword: z.string().trim().min(1).max(200),
  platform: z.enum(['wy', 'tx', 'kg', 'kw']).optional(),
  page: z.number().int().min(1).max(50).default(1),
  limit: z.number().int().min(1).max(20).default(10),
})

export const getPlaylistInput = z.object({
  ref: z.string().trim().min(3).optional(),
  url: z.string().trim().min(8).optional(),
  page: z.number().int().min(1).max(200).default(1),
  limit: z.number().int().min(1).max(100).default(50),
})

export const enqueueTracksInput = z.object({
  refs: z.array(z.string().trim().min(3)).min(1).max(100),
  quality: QUALITY.optional(),
  idempotencyKey: z.string().trim().min(8).max(128),
})

export const enqueuePlaylistInput = z.object({
  playlistRef: z.string().trim().min(3),
  mode: z.enum(['all', 'selected']).default('all'),
  trackRefs: z.array(z.string().trim().min(3)).max(2000).optional(),
  quality: QUALITY.optional(),
  idempotencyKey: z.string().trim().min(8).max(128),
})

export const getDownloadStatusInput = z
  .object({
    taskId: z.string().trim().min(3).optional(),
    batchId: z.string().trim().min(3).optional(),
    page: z.number().int().min(1).max(200).default(1),
    limit: z.number().int().min(1).max(100).default(20),
  })
  .refine((value) => Boolean(value.taskId) !== Boolean(value.batchId), {
    message: 'taskId 与 batchId 必须二选一',
  })

function parseArgs<T extends z.ZodType>(schema: T, args: unknown): z.infer<T> {
  const parsed = schema.safeParse(args ?? {})
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'args'}: ${issue.message}`)
      .join('; ')
    throw appError({ statusCode: 400, message: `参数不合法：${detail}` })
  }
  return parsed.data
}

function compactTrack(track: SearchTrack, ref: string) {
  return {
    ref,
    platform: track.platform,
    title: track.title,
    artist: track.artist,
    album: track.album || undefined,
    duration: track.duration || undefined,
    cover: track.cover || undefined,
  }
}

function inputFromSearchTrack(track: SearchTrack, quality?: string): EnqueueDownloadInput {
  return {
    title: track.title,
    artist: track.artist,
    album: track.album || undefined,
    platform: track.platform,
    externalId: track.externalId || undefined,
    quality,
    musicInfo:
      track.musicInfo && typeof track.musicInfo === 'object'
        ? track.musicInfo
        : {
            name: track.title,
            singer: track.artist,
            albumName: track.album,
            songmid: track.externalId,
            hash: track.externalId,
            source: track.platform,
          },
    matchMethod: 'manual',
    duplicateAction: 'skip',
  }
}

function inputFromPlaylistTrack(track: PlaylistTrackDraft, quality?: string): EnqueueDownloadInput {
  return {
    title: track.title,
    artist: track.artist,
    album: track.album,
    platform: track.platform,
    externalId: track.externalId,
    quality,
    musicInfo:
      track.musicInfo && typeof track.musicInfo === 'object'
        ? track.musicInfo
        : {
            name: track.title,
            singer: track.artist,
            albumName: track.album || '',
            songmid: track.externalId,
            hash: track.externalId,
            source: track.platform,
          },
    matchMethod: track.matchMethod || 'manual',
    duplicateAction: 'skip',
  }
}

async function searchTracks(rawArgs: unknown) {
  const args = parseArgs(searchTracksInput, rawArgs)
  const platforms = args.platform ? [args.platform] : SEARCH_PLATFORM_ORDER

  const settled = await Promise.allSettled(
    platforms.map((platform) => searchPlatform(platform, args.keyword, args.page)),
  )

  const tracks: SearchTrack[] = []
  const failures: Array<{ platform: string; message: string }> = []

  settled.forEach((result, index) => {
    const platform = platforms[index]!
    if (result.status === 'fulfilled') {
      tracks.push(...result.value.slice(0, args.limit))
    } else {
      const reason = result.reason as { message?: string; statusMessage?: string } | undefined
      failures.push({
        platform,
        message: reason?.message || reason?.statusMessage || String(result.reason),
      })
    }
  })

  const capped = tracks.slice(0, 60)
  const { trackRefs } = putSearchSnapshot(capped)
  return {
    keyword: args.keyword,
    page: args.page,
    items: capped.map((track, index) => compactTrack(track, trackRefs[index]!)),
    failures,
    hint: '下载请把 items[].ref 传给 enqueue_tracks；仅当用户明确要求下载时调用。',
  }
}

async function searchPlaylistsTool(rawArgs: unknown) {
  const args = parseArgs(searchPlaylistsInput, rawArgs)
  const platforms = args.platform ? [args.platform] : PLAYLIST_SEARCH_PLATFORMS
  const res = await searchPlaylists(args.keyword, platforms, args.page)

  const items = res.items.slice(0, args.limit).map((item) => ({
    ref: makePlaylistLocator(item.platform, item.playlistId),
    platform: item.platform,
    platformLabel: platformLabel(item.platform),
    name: item.name,
    creator: item.creator,
    trackCount: item.trackCount,
    playCount: item.playCount,
    cover: item.cover,
  }))

  return {
    keyword: args.keyword,
    page: args.page,
    items,
    failures: res.failures,
    hasMore: res.hasMore,
    hint: '用 get_playlist 读取 items[].ref 的曲目，再决定整单或选曲下载。',
  }
}

async function getPlaylistTool(rawArgs: unknown) {
  const args = parseArgs(getPlaylistInput, rawArgs)
  if (Boolean(args.ref) === Boolean(args.url)) {
    throw appError({ statusCode: 400, message: 'ref 与 url 必须二选一' })
  }

  let draft: PlaylistDraft
  if (args.url) {
    draft = await parsePlaylist(args.url)
  } else if (args.ref) {
    const locator = parsePlaylistLocator(args.ref)
    if (locator) {
      draft = await parsePlaylistById(locator.platform, locator.playlistId)
    } else if (isPlaylistRef(args.ref) && args.ref.startsWith('pl_')) {
      draft = resolvePlaylistRef(args.ref).draft
    } else {
      throw appError({ statusCode: 400, message: '歌单引用无效，请重新搜索歌单' })
    }
  } else {
    throw appError({ statusCode: 400, message: '请提供歌单引用或分享链接' })
  }

  const { playlistRef, trackRefs } = putPlaylistSnapshot(draft)
  const start = (args.page - 1) * args.limit
  const pageTracks = draft.tracks.slice(start, start + args.limit).map((track, offset) => ({
    ref: trackRefs[start + offset]!,
    title: track.title,
    artist: track.artist,
    album: track.album || undefined,
    duration: track.duration || undefined,
  }))

  return {
    playlistRef,
    platform: draft.platform,
    title: draft.title,
    total: draft.tracks.length,
    page: args.page,
    limit: args.limit,
    hasMore: start + pageTracks.length < draft.tracks.length,
    items: pageTracks,
    hint: '整单下载用 enqueue_playlist(mode="all")；只下载部分曲目用 mode="selected" 并传入选中的 ref。',
  }
}

async function enqueueTracksTool(rawArgs: unknown) {
  const args = parseArgs(enqueueTracksInput, rawArgs)
  const params = { tool: 'enqueue_tracks', refs: args.refs, quality: args.quality ?? null }

  return withIdempotentWrite(
    args.idempotencyKey,
    params,
    async () => args.refs.map((ref) => resolveTrackRef(ref)),
    (prepared) => {
      const resolved = prepared as ReturnType<typeof resolveTrackRef>[]
      const inputs = resolved.map((item, index) => ({
        ref: args.refs[index]!,
        input:
          item.source === 'search'
            ? inputFromSearchTrack(item.track, args.quality)
            : inputFromPlaylistTrack(item.track, args.quality),
      }))

      const batch = inputs.length
        ? batchEnqueueDownload(
            inputs.map((entry) => entry.input),
            { silent: true },
          )
        : { results: [], enqueued: 0, skipped: 0 }

      const results = inputs.map((entry, index) => {
        const item = batch.results[index] as
          | { ok: boolean; id?: string; error?: string; skipped?: boolean; duplicate?: { reason?: string; existing?: { id?: string } | null; qualityInverted?: boolean } }
          | undefined
        if (item?.skipped) {
          return {
            ref: entry.ref,
            title: entry.input.title,
            artist: entry.input.artist,
            status: 'skipped' as const,
            duplicate: {
              reason: item.duplicate?.reason,
              existingTaskId: item.duplicate?.existing?.id,
              qualityInverted: item.duplicate?.qualityInverted,
            },
          }
        }
        if (!item?.ok || !item.id) {
          return {
            ref: entry.ref,
            title: entry.input.title,
            artist: entry.input.artist,
            status: 'failed' as const,
            error: item?.error || '入队失败',
          }
        }
        return {
          ref: entry.ref,
          title: entry.input.title,
          artist: entry.input.artist,
          status: 'enqueued' as const,
          taskId: item.id,
        }
      })

      return {
        total: results.length,
        enqueued: results.filter((item) => item.status === 'enqueued').length,
        skipped: results.filter((item) => item.status === 'skipped').length,
        failed: results.filter((item) => item.status === 'failed').length,
        results,
        hint: '用 get_download_status(taskId) 查询进度；任务 completed 才能报告下载完成。',
      }
    },
  )
}

function candidateToTrack(candidate: NonNullable<PlaylistMatchRow['selected']> | PlaylistMatchRow['candidates'][number], platform: string): SearchTrack {
  return {
    id: `${platform}:${candidate.externalId || candidate.title}`,
    externalId: candidate.externalId || '',
    title: candidate.title,
    artist: candidate.artist,
    album: candidate.album || '',
    duration: candidate.duration || 0,
    platform,
    qualitys: [],
    musicInfo: candidate.musicInfo || {},
  }
}

async function enqueuePlaylistTool(rawArgs: unknown) {
  const args = parseArgs(enqueuePlaylistInput, rawArgs)
  const { draft } = resolvePlaylistRef(args.playlistRef)

  let selected: PlaylistTrackDraft[]
  if (args.mode === 'selected') {
    if (!args.trackRefs?.length) {
      throw appError({ statusCode: 400, message: 'mode=selected 时需要提供 trackRefs' })
    }
    selected = args.trackRefs.map((ref) => {
      const resolved = resolveTrackRef(ref)
      if (resolved.source !== 'playlist') {
        throw appError({ statusCode: 400, message: '选中曲目必须来自同一个歌单' })
      }
      if (resolved.playlistRef !== args.playlistRef) {
        throw appError({ statusCode: 400, message: '选中曲目必须来自同一个歌单' })
      }
      return resolved.track
    })
  } else {
    selected = draft.tracks
  }

  if (!selected.length) {
    throw appError({ statusCode: 400, message: '歌单没有可下载的曲目' })
  }

  const params = {
    tool: 'enqueue_playlist',
    playlistRef: args.playlistRef,
    mode: args.mode,
    trackRefs: args.mode === 'selected' ? args.trackRefs : null,
    quality: args.quality ?? null,
  }

  return withIdempotentWrite(
    args.idempotencyKey,
    params,
    async () => matchPlaylistTracks(selected, { allowManualBypass: true, concurrency: 6 }),
    (prepared) => {
      const rows = prepared as PlaylistMatchRow[]
      const batchId = randomUUID()
      const inputs: EnqueueDownloadInput[] = []
      const inputIndex: number[] = []
      const needsSelection: Array<{
        title: string
        artist: string
        reason: string
        candidates: Array<{ ref: string; title: string; artist: string; album?: string; score?: number }>
      }> = []
      const failed: Array<{ title: string; artist: string; error?: string }> = []

      rows.forEach((row, index) => {
        if (row.selected && !row.needsConfirm) {
          inputIndex.push(index)
          const input = inputFromPlaylistTrack(
            {
              ...row.track,
              musicInfo: row.selected.musicInfo,
              externalId: row.selected.externalId,
              title: row.selected.title,
              artist: row.selected.artist,
              album: row.selected.album,
            },
            args.quality,
          )
          input.batchId = batchId
          input.playlistUrl = draft.url
          inputs.push(input)
          return
        }
        if (row.needsConfirm && row.selected) {
          const candidatePool = row.candidates.length ? row.candidates : [row.selected]
          const snapshot = putSearchSnapshot(
            candidatePool.map((candidate) => candidateToTrack(candidate, row.track.platform)),
          )
          needsSelection.push({
            title: row.track.title,
            artist: row.track.artist,
            reason: `匹配度 ${row.score.toFixed(2)}，低于自动下载阈值`,
            candidates: candidatePool.map((candidate, candidateIndex) => ({
              ref: snapshot.trackRefs[candidateIndex]!,
              title: candidate.title,
              artist: candidate.artist,
              album: candidate.album || undefined,
              score: candidate.score,
            })),
          })
          return
        }
        failed.push({
          title: row.track.title,
          artist: row.track.artist,
          error: row.error || '未匹配到可下载条目',
        })
      })

      let batch: ReturnType<typeof batchEnqueueDownload> | null = null
      if (inputs.length) {
        batch = batchEnqueueDownload(inputs, { silent: true })
        batch.results.forEach((item, index) => {
          if (!item.ok && !item.skipped) {
            const row = rows[inputIndex[index]!]!
            failed.push({
              title: row.track.title,
              artist: row.track.artist,
              error: item.error || '入队失败',
            })
          }
        })
      }

      const summary = {
        batchId,
        playlistRef: args.playlistRef,
        playlistTitle: draft.title,
        total: selected.length,
        enqueued: batch?.enqueued ?? 0,
        skipped: batch?.skipped ?? 0,
        replaced: batch?.replaced ?? 0,
        needsSelection,
        failed,
      }
      saveBatchSummary(batchId, summary)
      return {
        ...summary,
        needsSelectionCount: needsSelection.length,
        failedCount: failed.length,
        hint: '用 get_download_status(batchId) 查询进度；needsSelection 的候选 ref 可通过 enqueue_tracks 入队。',
      }
    },
  )
}

function parseVerification(raw: string | null) {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return undefined
  }
}

function compactTask(task: DownloadTaskRow) {
  return {
    taskId: task.id,
    title: task.title,
    artist: task.artist,
    album: task.album || undefined,
    platform: task.platform,
    quality: task.quality || undefined,
    status: task.status,
    progress: task.progress,
    error: task.error || undefined,
    verification: parseVerification(task.verify_json),
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  }
}

async function getDownloadStatusTool(rawArgs: unknown) {
  const args = parseArgs(getDownloadStatusInput, rawArgs)

  if (args.taskId) {
    const task = getTask(args.taskId)
    if (!task) throw appError({ statusCode: 404, message: '任务不存在' })
    return { item: compactTask(task) }
  }

  const batchId = args.batchId!
  const items = listTasks({ batchId, page: args.page, pageSize: args.limit }).map(compactTask)
  const stats = getTaskStats({ batchId })
  const summary = getBatchSummary(batchId)

  if (!items.length && !summary) {
    throw appError({ statusCode: 404, message: '批次不存在或已被清理' })
  }

  return {
    batchId,
    page: args.page,
    limit: args.limit,
    stats,
    items,
    summary,
  }
}

/**
 * 工具注册表：`mcpServer` 用同一组 schema 生成 `tools/list`，
 * 避免协议层与实现层字段漂移。
 */
export const MCP_TOOLS = [
  {
    name: 'search_tracks',
    description:
      'Search songs on 网易云/酷狗/酷我/QQ音乐. Returns compact items with a `ref` usable by enqueue_tracks. Read-only.',
    schema: searchTracksInput,
    handler: searchTracks,
  },
  {
    name: 'search_playlists',
    description:
      'Search playlists by keyword on 网易云/QQ音乐/酷狗/酷我. Returns playlist locators for get_playlist. Read-only.',
    schema: searchPlaylistsInput,
    handler: searchPlaylistsTool,
  },
  {
    name: 'get_playlist',
    description:
      'Open a playlist by search ref or share URL and page through its tracks. Returns a playlistRef plus per-track refs. Read-only.',
    schema: getPlaylistInput,
    handler: getPlaylistTool,
  },
  {
    name: 'enqueue_tracks',
    description:
      'Queue one or more songs for download. Only call after the user explicitly asks to download. Duplicates are skipped. Idempotent by idempotencyKey.',
    schema: enqueueTracksInput,
    handler: enqueueTracksTool,
  },
  {
    name: 'enqueue_playlist',
    description:
      'Queue a whole playlist or selected tracks. Low-confidence matches are returned for user choice instead of being queued. Idempotent by idempotencyKey.',
    schema: enqueuePlaylistInput,
    handler: enqueuePlaylistTool,
  },
  {
    name: 'get_download_status',
    description:
      'Check a task by taskId or a batch by batchId. Items include measured duration/bitrate verification when available. Only report success when the task status is completed.',
    schema: getDownloadStatusInput,
    handler: getDownloadStatusTool,
  },
] as const

export type McpToolName = (typeof MCP_TOOLS)[number]['name']