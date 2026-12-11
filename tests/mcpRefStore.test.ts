declare global {
  var createError: (input: {
    statusCode?: number
    statusMessage?: string
    message?: string
    data?: unknown
  }) => Error
}

if (!globalThis.createError) {
  globalThis.createError = (input) => {
    const err = new Error(input.message || input.statusMessage || 'Error') as Error & {
      statusCode?: number
      statusMessage?: string
      data?: unknown
    }
    err.statusCode = input.statusCode
    err.statusMessage = input.statusMessage
    err.data = input.data
    return err
  }
}

import { describe, it, expect, beforeEach } from 'vitest'
import type { SearchTrack } from '../server/services/platformSearch'
import type { PlaylistDraft } from '../server/services/playlistService'
import {
  putPlaylistSnapshot,
  putSearchSnapshot,
  resetMcpRefStore,
  resolvePlaylistRef,
  resolveTrackRef,
  trackRefOfPlaylist,
} from '../server/services/mcpRefStore'

function track(id: string): SearchTrack {
  return {
    id: `wy:${id}`,
    externalId: id,
    title: `歌曲 ${id}`,
    artist: '歌手',
    album: '专辑',
    duration: 200,
    platform: 'wy',
    qualitys: ['320k'],
    musicInfo: { songmid: id, source: 'wy' },
  }
}

function draft(): PlaylistDraft {
  return {
    platform: 'wy',
    title: '测试歌单',
    url: 'https://music.163.com/#/playlist?id=1',
    tracks: [
      { externalId: '1', title: 'A', artist: 'X', platform: 'wy' },
      { externalId: '2', title: 'B', artist: 'Y', platform: 'wy' },
    ],
  }
}

describe('mcpRefStore', () => {
  beforeEach(() => resetMcpRefStore())

  it('resolves search track refs', () => {
    const { trackRefs } = putSearchSnapshot([track('1'), track('2')])
    expect(trackRefs).toHaveLength(2)
    const resolved = resolveTrackRef(trackRefs[1]!)
    expect(resolved.source).toBe('search')
    if (resolved.source === 'search') expect(resolved.track.externalId).toBe('2')
  })

  it('resolves playlist refs and track refs', () => {
    const { playlistRef, trackRefs } = putPlaylistSnapshot(draft())
    expect(playlistRef.startsWith('pl_')).toBe(true)
    expect(trackRefs[0]).toBe(trackRefOfPlaylist(playlistRef, 0))
    expect(resolvePlaylistRef(playlistRef).draft.title).toBe('测试歌单')
    const resolved = resolveTrackRef(trackRefs[1]!)
    expect(resolved.source).toBe('playlist')
    if (resolved.source === 'playlist') {
      expect(resolved.track.title).toBe('B')
      expect(resolved.playlistRef).toBe(playlistRef)
    }
  })

  it('rejects unknown or malformed refs', () => {
    expect(() => resolveTrackRef('t_nope_0')).toThrow()
    expect(() => resolveTrackRef('garbage')).toThrow()
    expect(() => resolvePlaylistRef('pl_nope')).toThrow()
    expect(() => resolvePlaylistRef('t_s_1_0')).toThrow()
  })

  it('rejects an out-of-range index', () => {
    const { playlistRef } = putPlaylistSnapshot(draft())
    const key = playlistRef.replace(/^pl_/, '')
    expect(() => resolveTrackRef(`pt_${key}_9`)).toThrow()
  })
})