/**
 * 授权回调消息里的 state 校验策略（纯函数，便于测试）。
 * - 本地没有 expected：直接拒绝（未发起本次授权）。
 * - 回调未携带 state：放行但标记 untracked（部分 SDK 版本的 AppAuthResult 不回传 state，
 *   不能因此把成功授权静默丢掉）；调用方负责记录告警。
 * - 回调 state 与 expected 不一致：拒绝（可能是别的窗口/过期回调）。
 */
export type AuthStateVerdict = 'accept' | 'accept-untracked' | 'reject'

export function checkAuthResultState(expected: string, actual: string | null | undefined): AuthStateVerdict {
  if (!expected) return 'reject'
  if (actual == null || actual === '') return 'accept-untracked'
  return actual === expected ? 'accept' : 'reject'
}
