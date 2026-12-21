import { describe, expect, it } from 'vitest'
import { checkAuthResultState } from '../app/utils/fnosAuthMessage'

describe('授权回调 state 校验', () => {
  it('本地发起态缺失时拒绝任何回调', () => {
    expect(checkAuthResultState('', 'abc')).toBe('reject')
    expect(checkAuthResultState('', undefined)).toBe('reject')
  })

  it('回调携带 state 且一致时接受', () => {
    expect(checkAuthResultState('abc', 'abc')).toBe('accept')
  })

  it('回调携带的 state 不一致时拒绝', () => {
    expect(checkAuthResultState('abc', 'xyz')).toBe('reject')
  })

  it('回调未携带 state 时放行但标记 untracked（避免 SDK 不回传 state 导致授权静默丢失）', () => {
    expect(checkAuthResultState('abc', undefined)).toBe('accept-untracked')
    expect(checkAuthResultState('abc', null)).toBe('accept-untracked')
    expect(checkAuthResultState('abc', '')).toBe('accept-untracked')
  })
})
