/**
 * B5 性能打点：统一 `[perf]` 前缀的结构化单行日志，便于从 app.log 里 grep / 统计 P50/P95。
 *
 * 只做记录、不改任何行为；字段值为 undefined/null 时自动省略。
 * 飞牛部署下 stdout 会落到 `${TRIM_PKGVAR}/app.log`。
 */

export type PerfValue = string | number | boolean | null | undefined

export function formatPerfLine(scope: string, fields: Record<string, PerfValue> = {}): string {
  const parts = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => {
      const text = String(value)
      return `${key}=${/\s/.test(text) ? JSON.stringify(text) : text}`
    })
  return `[perf] ${scope}${parts.length ? ` ${parts.join(' ')}` : ''}`
}

export function perfLog(scope: string, fields: Record<string, PerfValue> = {}) {
  console.info(formatPerfLine(scope, fields))
}

export function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}
