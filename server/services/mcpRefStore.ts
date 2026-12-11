import { randomBytes } from 'node:crypto'
import type { PlaylistDraft, PlaylistTrackDraft } from './playlistService'
import type { SearchTrack } from './platformSearch'
import { appError } from '../utils/appError'

type SearchSnapshot = { kind: 'search'; at: number; items: SearchTrack[] }
type PlaylistSnapshot = { kind: 'playlist'; at: number; draft: PlaylistDraft }
type Snapshot = SearchSnapshot | PlaylistSnapshot

const TTL_MS = 30 * 60 * 1000
const MAX_SNAPSHOTS = 500

const store = new Map<string, Snapshot>()

function newKey(prefix: 's' | 'p') {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

function prune() {
  const now = Date.now()
  for (const [key, value] of store) {
    if (now - value.at > TTL_MS) store.delete(key)
  }
  while (store.size > MAX_SNAPSHOTS) {
    const oldest = store.keys().next().value
    if (!oldest) break
    store.delete(oldest)
  }
}

function expired(): never {
  throw appError({
    statusCode: 410,
    message: '引用已过期或不存在，请重新搜索歌曲或读取歌单',
  })
}

export function putSearchSnapshot(items: SearchTrack[]) {
  prune()
  const key = newKey('s')
  store.set(key, { kind: 'search', at: Date.now(), items })
  return {
    snapshotRef: key,
    trackRefs: items.map((_, index) => `t_${key}_${index}`),
  }
}

export function putPlaylistSnapshot(draft: PlaylistDraft) {
  prune()
  const key = newKey('p')
  store.set(key, { kind: 'playlist', at: Date.now(), draft })
  return {
    playlistRef: `pl_${key}`,
    trackRefs: draft.tracks.map((_, index) => `pt_${key}_${index}`),
  }
}

export function isPlaylistRef(ref: string) {
  return /^pl_[a-z0-9_]+$/.test(ref) || /^pg_[a-z]{2}_\d+$/.test(ref)
}

/** 搜索结果里的歌单定位（未拉取曲目，只记录平台 + id） */
export function makePlaylistLocator(platform: string, playlistId: string) {
  return `pg_${platform}_${playlistId}`
}

export function parsePlaylistLocator(ref: string): { platform: string; playlistId: string } | null {
  const match = /^pg_([a-z]{2})_(\d+)$/.exec(String(ref || '').trim())
  if (!match) return null
  return { platform: match[1]!, playlistId: match[2]! }
}


export type ResolvedTrackRef =
  | { source: 'search'; ref: string; track: SearchTrack }
  | {
      source: 'playlist'
      ref: string
      track: PlaylistTrackDraft
      playlistRef: string
    }

function lookup(key: string): Snapshot | undefined {
  const found = store.get(key)
  if (!found) return undefined
  if (Date.now() - found.at > TTL_MS) {
    store.delete(key)
    return undefined
  }
  return found
}

/**
 * 解析曲目引用：
 * - `t_<snapshot>_<index>`：歌曲搜索结果
 * - `pt_<snapshot>_<index>`：歌单内曲目
 */
export function resolveTrackRef(ref: string): ResolvedTrackRef {
  const match = /^(t|pt)_([a-z0-9_]+)_(\d+)$/.exec(String(ref || '').trim())
  if (!match) expired()
  const [, kind, key, indexText] = match
  const snapshot = lookup(key!)
  if (!snapshot) expired()
  const index = Number(indexText)

  if (kind === 't') {
    if (snapshot.kind !== 'search') expired()
    const track = snapshot.items[index]
    if (!track) expired()
    return { source: 'search', ref, track }
  }

  if (snapshot.kind !== 'playlist') expired()
  const track = snapshot.draft.tracks[index!]
  if (!track) expired()
  return {
    source: 'playlist',
    ref,
    track,
    playlistRef: `pl_${key}`,
  }
}

export function resolvePlaylistRef(ref: string): { draft: PlaylistDraft; playlistRef: string } {
  const match = /^pl_([a-z0-9_]+)$/.exec(String(ref || '').trim())
  if (!match) expired()
  const key = match[1]!
  const snapshot = lookup(key)
  if (!snapshot || snapshot.kind !== 'playlist') expired()
  return { draft: snapshot.draft, playlistRef: ref }
}

/** 按快照内的下标取曲目引用（用于状态/候选回填） */
export function trackRefOfPlaylist(playlistRef: string, index: number) {
  return `pt_${playlistRef.replace(/^pl_/, '')}_${index}`
}

export function resetMcpRefStore() {
  store.clear()
}

/** 仅供测试：读取快照数量 */
export function mcpRefStoreSize() {
  return store.size
}

export const MCP_REF_TTL_MS = TTL_MS