/**
 * 下载失败原因分类（服务端写库 + 前端展示共用）。
 *
 * 目的：把源码级长文案（`取链失败（已轮询 N 个音源并尝试降级）：…`）
 * 收敛成有限枚举，前端据此给出「人话 + 下一步动作」，原始文案保留在 tooltip。
 *
 * 分类优先看错误 code（若有），其次按常见文案兜底；无法识别归 unknown。
 * 注意：这里只做归类，不改变任何失败/重试判定。
 */
import { QUALITY_LADDER, qualityRank, type ConcreteQuality } from './quality'

export type DownloadFailureCode =
  | 'no_source'
  | 'upstream_failed'
  | 'preview_only'
  | 'quality_too_low'
  | 'invalid_content'
  | 'duration_mismatch'
  | 'permission'
  | 'disk'
  | 'network'
  | 'cancelled'
  | 'unknown'

export const DOWNLOAD_FAILURE_CODES: readonly DownloadFailureCode[] = [
  'no_source',
  'upstream_failed',
  'preview_only',
  'quality_too_low',
  'invalid_content',
  'duration_mismatch',
  'permission',
  'disk',
  'network',
  'cancelled',
  'unknown',
]

/** 队列卡片展示的短文案（空串 = 回退到原始 error 文本） */
export const FAILURE_LABELS: Record<DownloadFailureCode, string> = {
  no_source: '未配置可用音源，无法试听或下载',
  upstream_failed: '上游音源暂时不可用，可稍后重试',
  preview_only: '只找到试听片段，换个音源试试',
  quality_too_low: '现有音源只提供更低音质',
  invalid_content: '音源返回的不是有效音频，建议换源重试',
  duration_mismatch: '音源版本与预期时长不符（疑似 Live/拼接版），建议换源',
  permission: '无下载目录写入权限，请检查目录或重新授权',
  disk: '磁盘空间不足或写入失败',
  network: '网络异常或超时，请稍后重试',
  cancelled: '已取消',
  unknown: '',
}

const CODE_MAP: Record<string, DownloadFailureCode> = {
  NO_SOURCE: 'no_source',
  PREVIEW_CLIP: 'preview_only',
  INVALID_CONTENT: 'invalid_content',
  QUALITY_BELOW: 'quality_too_low',
  DURATION_MISMATCH: 'duration_mismatch',
  GET_URL_FAILED: 'upstream_failed',
  HTTP_FATAL: 'upstream_failed',
  HTTP_RETRY: 'network',
  EACCES: 'permission',
  EPERM: 'permission',
  EROFS: 'permission',
  ENOSPC: 'disk',
}

function classifyByCode(code: string): DownloadFailureCode | null {
  const key = code.trim().toUpperCase()
  // 用 hasOwn 避免命中 Object.prototype 上的继承键（constructor/toString/__proto__ 等）
  if (Object.hasOwn(CODE_MAP, key)) return CODE_MAP[key]!
  return null
}

function classifyByMessage(message: string): DownloadFailureCode {
  if (/用户取消|^cancelled$/i.test(message)) return 'cancelled'
  if (/没有可用音源|未配置.*音源|无可用音源/.test(message)) return 'no_source'
  if (/试听片段/.test(message)) return 'preview_only'
  if (/音质均低于|低于请求|实测音质.*低于/.test(message)) return 'quality_too_low'
  if (/时长.*与预期不符|DURATION_MISMATCH/.test(message)) return 'duration_mismatch'
  if (/非音频|不是有效音频|无效音频|内容损坏|落地页|HTML 页面|返回了 HTML/i.test(message)) {
    return 'invalid_content'
  }
  if (/无下载目录写入权限|目录不可写|只读文件系统|EACCES|EPERM|EROFS/.test(message)) return 'permission'
  if (/ENOSPC|磁盘空间不足|No space left/i.test(message)) return 'disk'
  if (/取链失败|全通道失败|上游.*失败|全部通道/.test(message)) return 'upstream_failed'
  if (/超时|timeout|ECONNREFUSED|ECONNRESET|ENOTFOUND|fetch failed|网络/i.test(message)) return 'network'
  return 'unknown'
}

/**
 * 归类一条失败记录。`code` 为错误对象上的机器码（如 PREVIEW_CLIP），可缺省。
 */
export function classifyDownloadFailure(
  message: string | null | undefined,
  code?: string | null,
): DownloadFailureCode {
  if (code) {
    const byCode = classifyByCode(code)
    if (byCode) return byCode
  }
  const text = (message ?? '').trim()
  if (!text) return 'unknown'
  return classifyByMessage(text)
}

/** 队列卡片展示文案：已知分类返回人话，未知回退原始 error */
export function describeDownloadFailure(
  code: string | null | undefined,
  fallback?: string | null,
): string {
  // hasOwn 避免 'toString' / 'constructor' / '__proto__' 这类原型键被当成已知分类
  if (code && Object.hasOwn(FAILURE_LABELS, code)) {
    const label = FAILURE_LABELS[code as DownloadFailureCode]
    if (typeof label === 'string' && label) return label
  }
  return (fallback ?? '').trim()
}

/**
 * 音质不达标时建议的下一档（按全仓唯一阶梯 QUALITY_LADDER）。
 * 未知档位按 320k 起步；已是最低档返回 null（没有可降级的选项）。
 */
export function suggestLowerQuality(current: string | null | undefined): ConcreteQuality | null {
  const rank = qualityRank(current)
  if (rank == null) return '320k'
  return QUALITY_LADDER[rank + 1] ?? null
}
