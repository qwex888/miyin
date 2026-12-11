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
import {
  generateMcpToken,
  getMcpSettings,
  getMcpStatus,
  isValidMcpToken,
  resetMcpSettingsForTest,
  saveMcpSettings,
} from '../server/services/mcpSettings'

describe('mcpSettings', () => {
  let tmpDir: string
  let prevDataDir: string | undefined
  let prevMcpToken: string | undefined

  beforeEach(() => {
    closeDb()
    prevDataDir = process.env.DATA_DIR
    prevMcpToken = process.env.MCP_TOKEN
    delete process.env.MCP_TOKEN
    tmpDir = mkdtempSync(join(tmpdir(), 'miyin-mcp-settings-'))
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

  it('is disabled by default', () => {
    expect(getMcpSettings()).toEqual({ enabled: false, token: '', source: 'none' })
  })

  it('uses MCP_TOKEN when nothing is saved', () => {
    process.env.MCP_TOKEN = 'test-mcp-token-env-0001'
    expect(getMcpSettings()).toEqual({
      enabled: true,
      token: 'test-mcp-token-env-0001',
      source: 'env',
    })
  })

  it('saved settings win over env', () => {
    process.env.MCP_TOKEN = 'test-mcp-token-env-0001'
    saveMcpSettings({ enabled: true, token: 'test-mcp-token-custom-01' })
    expect(getMcpSettings()).toEqual({
      enabled: true,
      token: 'test-mcp-token-custom-01',
      source: 'settings',
    })
  })

  it('explicit disable keeps the token but stops env fallback', () => {
    process.env.MCP_TOKEN = 'test-mcp-token-env-0001'
    saveMcpSettings({ enabled: true, token: 'test-mcp-token-custom-01' })
    saveMcpSettings({ enabled: false })
    expect(getMcpSettings()).toEqual({
      enabled: false,
      token: 'test-mcp-token-custom-01',
      source: 'settings',
    })
  })

  it('enabling without a token generates one', () => {
    const saved = saveMcpSettings({ enabled: true })
    expect(saved.enabled).toBe(true)
    expect(isValidMcpToken(saved.token)).toBe(true)
    expect(saved.token.startsWith('mcp_')).toBe(true)
  })

  it('regenerate replaces the token', () => {
    const first = saveMcpSettings({ enabled: true, token: 'test-mcp-token-custom-01' })
    const second = saveMcpSettings({ regenerate: true })
    expect(second.token).not.toBe(first.token)
    expect(isValidMcpToken(second.token)).toBe(true)
  })

  it('rejects invalid custom tokens', () => {
    expect(() => saveMcpSettings({ enabled: true, token: 'short' })).toThrow()
    expect(() => saveMcpSettings({ enabled: true, token: 'bad token with spaces' })).toThrow()
  })

  it('status exposes the endpoint and token only for the admin UI', () => {
    saveMcpSettings({ enabled: true, token: 'test-mcp-token-custom-01' })
    expect(getMcpStatus()).toEqual({
      enabled: true,
      token: 'test-mcp-token-custom-01',
      source: 'settings',
      endpoint: '/api/mcp',
    })
  })

  it('generated tokens match the accepted pattern', () => {
    for (let i = 0; i < 20; i++) {
      expect(isValidMcpToken(generateMcpToken())).toBe(true)
    }
  })
})