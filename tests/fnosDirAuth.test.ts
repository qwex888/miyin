import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb } from '../server/utils/db'
import { getFnOsDirAuthStatus } from '../server/services/fnosDirAuth'

declare global {
  var createError: (input: { statusCode?: number; statusMessage?: string; data?: unknown }) => Error
}

globalThis.createError = (input: { statusCode?: number; statusMessage?: string; data?: unknown }) => {
  const err = new Error(input.statusMessage || 'Error') as Error & { statusCode?: number; data?: unknown }
  err.statusCode = input.statusCode
  err.data = input.data
  return err
}

const KEYS = ['TRIM_API_TOKEN', 'TRIM_PKGETC', 'TRIM_APPNAME', 'DOWNLOAD_MODE', 'DOWNLOAD_DIR', 'CUSTOM_DOWNLOAD_DIR'] as const

describe('getFnOsDirAuthStatus 诊断字段', () => {
  const saved = new Map<string, string | undefined>()
  let dataDir = ''
  let downloadDir = ''

  beforeEach(() => {
    closeDb()
    dataDir = mkdtempSync(join(tmpdir(), 'miyin-dirauth-test-'))
    downloadDir = mkdtempSync(join(tmpdir(), 'miyin-dirauth-dl-'))
    for (const key of KEYS) saved.set(key, process.env[key])
    process.env.DATA_DIR = dataDir
    process.env.DOWNLOAD_DIR = downloadDir
    delete process.env.TRIM_API_TOKEN
    delete process.env.TRIM_PKGETC
    delete process.env.TRIM_APPNAME
    delete process.env.DOWNLOAD_MODE
    delete process.env.CUSTOM_DOWNLOAD_DIR
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDb()
    for (const key of KEYS) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    saved.clear()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(downloadDir, { recursive: true, force: true })
  })

  it('非飞牛环境返回 non-fnos 诊断', async () => {
    const status = await getFnOsDirAuthStatus()
    expect(status.supported).toBe(false)
    expect(status.runtimeSource).toBe('non-fnos')
    expect(status.hasToken).toBe(false)
  })

  it('飞牛环境缺少 token 时返回明确原因且只告警一次', async () => {
    process.env.TRIM_APPNAME = 'miyin'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const first = await getFnOsDirAuthStatus()
    const second = await getFnOsDirAuthStatus()
    expect(first).toMatchObject({
      supported: true,
      reason: 'missing-api-token',
      runtimeSource: 'fnos',
      hasToken: false,
      downloadMode: 'default',
      authorized: true,
      needsAuth: false,
    })
    expect(second.reason).toBe('missing-api-token')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('TRIM_API_TOKEN')
  })
})
