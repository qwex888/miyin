import { describe, expect, it } from 'vitest'
import { elapsedMs, formatPerfLine } from '../server/utils/perfLog'

describe('性能打点格式 formatPerfLine', () => {
  it('固定 [perf] 前缀与空格分隔的 k=v', () => {
    expect(formatPerfLine('search', { platform: 'wy', ms: 12, fallback: 0 })).toBe(
      '[perf] search platform=wy ms=12 fallback=0',
    )
  })

  it('省略 undefined/null，保留 0 与空串', () => {
    expect(formatPerfLine('task', { a: undefined, b: null, c: 0, d: '' })).toBe(
      '[perf] task c=0 d=',
    )
  })

  it('含空白或引号的值用 JSON 引号包裹，保证单行可解析', () => {
    const line = formatPerfLine('downloads.list', { scope: 'a b', rows: 2 })
    expect(line).toBe('[perf] downloads.list scope="a b" rows=2')
    expect(line.includes('\n')).toBe(false)
  })

  it('无字段时只输出 scope', () => {
    expect(formatPerfLine('sse.snapshot', {})).toBe('[perf] sse.snapshot')
    expect(formatPerfLine('x')).toBe('[perf] x')
  })
})

describe('elapsedMs', () => {
  it('不小于 0 且随时间递增', () => {
    const start = Date.now() - 5
    expect(elapsedMs(start)).toBeGreaterThanOrEqual(5)
    expect(elapsedMs(Date.now() + 10_000)).toBe(0)
  })
})
