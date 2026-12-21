import { describe, expect, it } from 'vitest'
import {
  DOWNLOAD_FAILURE_CODES,
  FAILURE_LABELS,
  classifyDownloadFailure,
  describeDownloadFailure,
  suggestLowerQuality,
} from '../shared/downloadFailure'

describe('失败原因分类 classifyDownloadFailure', () => {
  it('优先按错误 code 归类', () => {
    expect(classifyDownloadFailure('任意文案', 'NO_SOURCE')).toBe('no_source')
    expect(classifyDownloadFailure('任意文案', 'PREVIEW_CLIP')).toBe('preview_only')
    expect(classifyDownloadFailure('任意文案', 'INVALID_CONTENT')).toBe('invalid_content')
    expect(classifyDownloadFailure('任意文案', 'QUALITY_BELOW')).toBe('quality_too_low')
    expect(classifyDownloadFailure('任意文案', 'DURATION_MISMATCH')).toBe('duration_mismatch')
    expect(classifyDownloadFailure('任意文案', 'GET_URL_FAILED')).toBe('upstream_failed')
    expect(classifyDownloadFailure('任意文案', 'HTTP_FATAL')).toBe('upstream_failed')
    expect(classifyDownloadFailure('任意文案', 'HTTP_RETRY')).toBe('network')
    expect(classifyDownloadFailure('任意文案', 'EACCES')).toBe('permission')
    expect(classifyDownloadFailure('任意文案', 'EPERM')).toBe('permission')
    expect(classifyDownloadFailure('任意文案', 'EROFS')).toBe('permission')
    expect(classifyDownloadFailure('任意文案', 'ENOSPC')).toBe('disk')
  })

  it('无可识别 code 或未知 code 时按真实失败文案兜底', () => {
    const cases: Array<[string, string]> = [
      ['没有可用音源支持平台 wy', 'no_source'],
      ['没有可用音源（平台 wy）', 'no_source'],
      ['疑似试听片段（实际 60s / 期望约 223s），请换源后重试', 'preview_only'],
      ['已试过 3 个音源/音质组合，均只返回试听片段，该曲目在当前平台可能仅对会员开放', 'preview_only'],
      ['已试过 3 个音源/音质组合，实测音质均低于请求档位', 'quality_too_low'],
      ['时长与预期不符（实际 180s / 期望约 223s，疑似 Live/拼接版），请换源后重试', 'duration_mismatch'],
      ['已试过 2 个音源/音质组合，实测时长均与预期不符（疑似 Live/拼接版）', 'duration_mismatch'],
      ['音源返回了 HTML 页面', 'invalid_content'],
      ['内容损坏，非音频文件', 'invalid_content'],
      ['无下载目录写入权限: /vol1/1000/music', 'permission'],
      ['ENOSPC: no space left on device', 'disk'],
      ['取链失败（已轮询 2 个音源）：a: 超时 | b: 全通道失败', 'upstream_failed'],
      ['fetch failed', 'network'],
      ['请求超时', 'network'],
      ['用户取消', 'cancelled'],
      ['用户取消（已完成文件已删除）', 'cancelled'],
    ]
    for (const [message, expected] of cases) {
      expect(classifyDownloadFailure(message), message).toBe(expected)
    }
  })

  it('空消息或无法识别归 unknown', () => {
    expect(classifyDownloadFailure('')).toBe('unknown')
    expect(classifyDownloadFailure(null)).toBe('unknown')
    expect(classifyDownloadFailure(undefined)).toBe('unknown')
    expect(classifyDownloadFailure('某个没人见过的新错误')).toBe('unknown')
    expect(classifyDownloadFailure('某个错误', 'TOTALLY_NEW_CODE')).toBe('unknown')
  })

  it('原型链键不会命中分类表（constructor / toString / __proto__）', () => {
    for (const code of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(classifyDownloadFailure('某个错误', code), code).toBe('unknown')
    }
  })

  it('枚举、短文案一一对应', () => {
    for (const code of DOWNLOAD_FAILURE_CODES) {
      expect(FAILURE_LABELS[code]).toBeTypeOf('string')
    }
    expect(Object.keys(FAILURE_LABELS).sort()).toEqual([...DOWNLOAD_FAILURE_CODES].sort())
  })
})

describe('失败卡片文案 describeDownloadFailure', () => {
  it('已知分类返回人话，未知或空分类回退原始 error', () => {
    expect(describeDownloadFailure('preview_only', '原始长文案')).toBe(FAILURE_LABELS.preview_only)
    expect(describeDownloadFailure('unknown', '原始长文案')).toBe('原始长文案')
    expect(describeDownloadFailure(null, ' 原始长文案 ')).toBe('原始长文案')
    expect(describeDownloadFailure('not_a_code', '原始')).toBe('原始')
    expect(describeDownloadFailure(null, null)).toBe('')
  })

  it('原型链键不会命中短文案表，也不会把函数当文案返回', () => {
    for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
      const out = describeDownloadFailure(key, '原始报错')
      expect(out, key).toBe('原始报错')
      expect(typeof out, key).toBe('string')
    }
  })
})

describe('音质降级建议 suggestLowerQuality', () => {
  it('按唯一阶梯 QUALITY_LADDER 给出下一档', () => {
    expect(suggestLowerQuality('flac24bit')).toBe('flac')
    expect(suggestLowerQuality('flac')).toBe('320k')
    expect(suggestLowerQuality('320k')).toBe('192k')
    expect(suggestLowerQuality('192k')).toBe('128k')
  })

  it('最低档无更低选项返回 null', () => {
    expect(suggestLowerQuality('128k')).toBeNull()
  })

  it('未知档位（含 highest）按 320k 起步', () => {
    expect(suggestLowerQuality('highest')).toBe('320k')
    expect(suggestLowerQuality(null)).toBe('320k')
    expect(suggestLowerQuality('')).toBe('320k')
  })
})
