declare global {
  var createError: (input: {
    statusCode?: number
    statusMessage?: string
    message?: string
    data?: unknown
  }) => Error
}

if (!globalThis.createError) {
  globalThis.createError = (input) => {
    const err = new Error(input.message || input.statusMessage || 'Error') as Error & {
      statusCode?: number
      statusMessage?: string
      data?: unknown
    }
    err.statusCode = input.statusCode
    err.statusMessage = input.statusMessage
    err.data = input.data
    return err
  }
}

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, getDb } from '../server/utils/db'
import { resetMcpSettingsForTest, saveMcpSettings } from '../server/services/mcpSettings'
import { authorizeMcpRequest } from '../server/utils/mcpAuth'

const TOKEN = 'mcp_test_token_auth_0001'

describe('mcpAuth', () => {
  let tmpDir: string
  let prevDataDir: string | undefined
  let prevMcpToken: string | undefined

  beforeEach(() => {
    closeDb()
    prevDataDir = process.env.DATA_DIR
    prevMcpToken = process.env.MCP_TOKEN
    delete process.env.MCP_TOKEN
    tmpDir = mkdtempSync(join(tmpdir(), 'miyin-mcp-auth-'))
    process.env.DATA_DIR = tmpDir
    getDb()
    resetMcpSettingsForTest()
  })

  afterEach(() => {
    closeDb()
    if (prevDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = prevDataDir
    if (prevMcpToken === undefined) delete process.env.MCP_TOKEN
    else process.env.MCP_TOKEN = prevMcpToken
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it('rejects everything while MCP is disabled', () => {
    const res = authorizeMcpRequest({ authorization: `Bearer ${TOKEN}` })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.statusCode).toBe(401)
  })

  it('accepts the configured bearer token', () => {
    saveMcpSettings({ enabled: true, token: TOKEN })
    expect(authorizeMcpRequest({ authorization: `Bearer ${TOKEN}` })).toEqual({ ok: true })
  })

  it('rejects a missing or wrong bearer token', () => {
    saveMcpSettings({ enabled: true, token: TOKEN })
    const missing = authorizeMcpRequest({})
    const wrong = authorizeMcpRequest({ authorization: 'Bearer wrong-token-000000000' })
    expect(missing.ok).toBe(false)
    expect(wrong.ok).toBe(false)
    if (!missing.ok) expect(missing.statusCode).toBe(401)
    if (!wrong.ok) expect(wrong.statusCode).toBe(401)
  })

  it('rejects a cross-site browser origin', () => {
    saveMcpSettings({ enabled: true, token: TOKEN })
    const res = authorizeMcpRequest({
      authorization: `Bearer ${TOKEN}`,
      origin: 'https://evil.example',
      host: 'miyin.local:18980',
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.statusCode).toBe(403)
  })

  it('accepts an origin matching the request host', () => {
    saveMcpSettings({ enabled: true, token: TOKEN })
    expect(
      authorizeMcpRequest({
        authorization: `Bearer ${TOKEN}`,
        origin: 'http://miyin.local:18980',
        host: 'miyin.local:18980',
      }),
    ).toEqual({ ok: true })
  })

  it('rejects a malformed origin', () => {
    saveMcpSettings({ enabled: true, token: TOKEN })
    const res = authorizeMcpRequest({ authorization: `Bearer ${TOKEN}`, origin: 'not a url', host: 'miyin.local' })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.statusCode).toBe(403)
  })

  it('works with an env-provided token while nothing is saved', () => {
    process.env.MCP_TOKEN = TOKEN
    expect(authorizeMcpRequest({ authorization: `Bearer ${TOKEN}` })).toEqual({ ok: true })
  })
})