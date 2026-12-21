import { getTaskStats } from '~~/server/services/downloadQueue'
import { elapsedMs, perfLog } from '~~/server/utils/perfLog'

function str(v: unknown) {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

export default defineEventHandler((event) => {
  const startedAt = Date.now()
  const query = getQuery(event)
  // 与 /api/downloads 使用同一组过滤条件，保证 tab 角标与检索结果一致
  const stats = getTaskStats({
    playlistUrl: str(query.playlist_url),
    batchId: str(query.batch_id),
    q: str(query.q),
    platform: str(query.platform),
    quality: str(query.quality),
    since: str(query.since),
    until: str(query.until),
  })
  perfLog('downloads.stats', { ms: elapsedMs(startedAt), total: stats.total })
  return stats
})
