import { describe, it, expect } from 'vitest'
import { meetsRequestedQuality, isExplicitQuality } from '#shared/quality'
import { isDurationOverrun } from '../server/utils/audioPreview'

describe('请求档位达标判定', () => {
  it('highest / 空值不设硬目标', () => {
    expect(isExplicitQuality('highest')).toBe(false)
    expect(isExplicitQuality('')).toBe(false)
    expect(meetsRequestedQuality('highest', { lossless: false, bitsPerSample: null, kbps: 128 })).toBeNull()
  })

  it('请求 flac：有损内容不合格', () => {
    expect(meetsRequestedQuality('flac', { lossless: false, bitsPerSample: null, kbps: 900 })).toBe(false)
  })

  it('请求 flac：无损内容合格（位深不参与 flac 判定）', () => {
    expect(meetsRequestedQuality('flac', { lossless: true, bitsPerSample: 16, kbps: 900 })).toBe(true)
  })

  it('请求 flac24bit：16bit 不合格，24bit 合格', () => {
    expect(meetsRequestedQuality('flac24bit', { lossless: true, bitsPerSample: 16, kbps: 1800 })).toBe(
      false,
    )
    expect(meetsRequestedQuality('flac24bit', { lossless: true, bitsPerSample: 24, kbps: 1800 })).toBe(
      true,
    )
  })

  it('位深未知时 flac24bit 退回码率下限', () => {
    expect(meetsRequestedQuality('flac24bit', { lossless: true, bitsPerSample: null, kbps: 1200 })).toBe(
      false,
    )
    expect(meetsRequestedQuality('flac24bit', { lossless: true, bitsPerSample: null, kbps: 1600 })).toBe(
      true,
    )
  })

  it('请求 320k：低于 256kbps 不合格，高于请求档位合格', () => {
    expect(meetsRequestedQuality('320k', { lossless: false, bitsPerSample: null, kbps: 128 })).toBe(false)
    expect(meetsRequestedQuality('320k', { lossless: false, bitsPerSample: null, kbps: 300 })).toBe(true)
    expect(meetsRequestedQuality('320k', { lossless: true, bitsPerSample: 16, kbps: 900 })).toBe(true)
  })

  it('码率未知时不判定', () => {
    expect(meetsRequestedQuality('320k', { lossless: false, bitsPerSample: null, kbps: null })).toBeNull()
  })
})

describe('时长上限', () => {
  it('允许 20% + 15 秒余量', () => {
    expect(isDurationOverrun(300, 240)).toBe(false)
    expect(isDurationOverrun(303, 240)).toBe(false)
    expect(isDurationOverrun(304, 240)).toBe(true)
  })

  it('短曲使用固定余量', () => {
    expect(isDurationOverrun(90, 60)).toBe(true)
    expect(isDurationOverrun(80, 60)).toBe(false)
  })

  it('缺少任一时长不判定', () => {
    expect(isDurationOverrun(0, 240)).toBe(false)
    expect(isDurationOverrun(300, 0)).toBe(false)
  })
})