import { describe, it, expect, afterEach } from 'vitest'
import {
  mapKgPlaylistSearch,
  mapKwPlaylistSearch,
  mapTxPlaylistSearch,
  mapWyPlaylistSearch,
  searchPlaylists,
} from '../server/services/playlistSearch'

describe('playlist search mapping', () => {
  it('maps netease playlists', () => {
    const items = mapWyPlaylistSearch({
      result: {
        playlists: [
          {
            id: 6792103822,
            name: '周杰伦-Jay 精选',
            coverImgUrl: 'http://p1.music.126.net/cover.jpg',
            creator: { nickname: 'Buradarrr', userId: 1 },
            trackCount: 145,
            playCount: 35583992,
          },
        ],
      },
    })
    expect(items).toEqual([
      {
        platform: 'wy',
        playlistId: '6792103822',
        name: '周杰伦-Jay 精选',
        creator: 'Buradarrr',
        trackCount: 145,
        playCount: 35583992,
        cover: 'http://p1.music.126.net/cover.jpg',
      },
    ])
  })

  it('maps qq playlists', () => {
    const items = mapTxPlaylistSearch({
      data: {
        list: [
          {
            dissid: '3805603854',
            dissname: '周杰伦歌曲大全',
            imgurl: 'http://p.qpic.cn/cover.jpg',
            listennum: 911107852,
            creator: { name: '歌单狂魔' },
          },
        ],
      },
    })
    expect(items[0]).toMatchObject({
      platform: 'tx',
      playlistId: '3805603854',
      name: '周杰伦歌曲大全',
      creator: '歌单狂魔',
      playCount: 911107852,
    })
  })

  it('maps kugou playlists including nested cover', () => {
    const items = mapKgPlaylistSearch({
      status: 1,
      data: {
        info: [
          {
            specialid: 6409645,
            specialname: '周杰伦出道 26 周年',
            songcount: 194,
            nickname: '酷乐推荐',
            playcount: 40328695,
            trans_param: { skin: { thumbnail: 'https://mobileservicebssdl.kugou.com/t.jpg' } },
          },
        ],
      },
    })
    expect(items[0]).toMatchObject({
      platform: 'kg',
      playlistId: '6409645',
      name: '周杰伦出道 26 周年',
      creator: '酷乐推荐',
      trackCount: 194,
      cover: 'https://mobileservicebssdl.kugou.com/t.jpg',
    })
  })

  it('maps kuwo playlists from pseudo JSON', () => {
    const items = mapKwPlaylistSearch({
      abslist: [
        {
          DC_TARGETID: '2867496601',
          DC_TARGETTYPE: 'songlist',
          name: '终于等到周杰伦',
          nickname: '第一天',
          songnum: '88',
          playcnt: '1200',
          hts_pic: 'https://img1.kuwo.cn/cover.jpg',
        },
      ],
    })
    expect(items[0]).toMatchObject({
      platform: 'kw',
      playlistId: '2867496601',
      name: '终于等到周杰伦',
      creator: '第一天',
      trackCount: 88,
      playCount: 1200,
    })
  })

  it('drops entries without id or name', () => {
    expect(mapWyPlaylistSearch({ result: { playlists: [{ id: 1, name: '' }, { name: 'x' }] } })).toEqual([])
  })
})

describe('searchPlaylists failure isolation', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('keeps other platforms when one fails', async () => {
    globalThis.fetch = (async (url: any) => {
      const href = String(url)
      if (href.includes('music.163.com')) throw new Error('wy down')
      if (href.includes('c.y.qq.com')) {
        return new Response(JSON.stringify({ code: 0, data: { list: [{ dissid: '1', dissname: 'QQ 歌单' }] } }), {
          status: 200,
        })
      }
      if (href.includes('kugou.com')) {
        return new Response(JSON.stringify({ status: 1, data: { info: [] } }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const res = await searchPlaylists('周杰伦', ['wy', 'tx', 'kg'])
    expect(res.items).toHaveLength(1)
    expect(res.items[0]).toMatchObject({ platform: 'tx', name: 'QQ 歌单' })
    expect(res.failures).toEqual([{ platform: 'wy', message: 'wy down' }])
  })
})