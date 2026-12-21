import { describe, expect, it } from 'vitest'
import { fnOsOpenApiFailureMessage } from '../server/utils/fnosOpenApi'

describe('fnOsOpenApiFailureMessage（对照飞牛官方错误码）', () => {
  it('200004 提示凭据无效/过期并指向重启应用', () => {
    expect(fnOsOpenApiFailureMessage({ code: 200004, msg: 'Unauthorized' })).toContain('重启应用')
  })

  it('200003 提示检查 api-scope', () => {
    const message = fnOsOpenApiFailureMessage({ code: 200003, msg: 'Forbidden' })
    expect(message).toContain('trim.file.sharedAccess')
  })

  it('200005 提示系统版本要求 1.2.0401', () => {
    expect(fnOsOpenApiFailureMessage({ code: 200005, msg: 'Not Found' })).toContain('1.2.0401')
  })

  it('200001 / 200006 保留原始 msg', () => {
    expect(fnOsOpenApiFailureMessage({ code: 200001, msg: 'Invalid Params' })).toContain('Invalid Params')
    expect(fnOsOpenApiFailureMessage({ code: 200006, msg: 'Internal Error' })).toContain('Internal Error')
  })

  it('未知错误码回退到 msg 或带 code 的兜底', () => {
    expect(fnOsOpenApiFailureMessage({ code: 999, msg: '自定义错误' })).toBe('自定义错误')
    expect(fnOsOpenApiFailureMessage({ code: 999, msg: '' })).toContain('code=999')
  })
})
