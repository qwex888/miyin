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
  getBatchSummary,
  resetMcpIdempotencyForTest,
  saveBatchSummary,
  withIdempotency,
  withIdempotentWrite,
} from '../server/services/mcpIdempotency'

describe('mcpIdempotency', () => {
  let tmpDir: string
  let prevDataDir: string | undefined

  beforeEach(() => {
    closeDb()
    prevDataDir = process.env.DATA_DIR
    tmpDir = mkdtempSync(join(tmpdir(), 'miyin-mcp-idem-'))
    process.env.DATA_DIR = tmpDir
    getDb()
    resetMcpIdempotencyForTest()
  })

  afterEach(() => {
    closeDb()
    if (prevDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = prevDataDir
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it('runs once for the same key and params', async () => {
    let calls = 0
    const run = async () => {
      calls++
      return { taskId: 't1', at: calls }
    }
    const first = await withIdempotency('req-key-0001', { a: 1 }, run)
    const second = await withIdempotency('req-key-0001', { a: 1 }, run)
    expect(calls).toBe(1)
    expect(second).toEqual(first)
  })

  it('serializes concurrent calls with the same key', async () => {
    let calls = 0
    const run = async () => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { n: calls }
    }
    const [a, b] = await Promise.all([
      withIdempotency('req-key-0002', { a: 1 }, run),
      withIdempotency('req-key-0002', { a: 1 }, run),
    ])
    expect(calls).toBe(1)
    expect(a).toEqual(b)
  })

  it('rejects a key reused with different params', async () => {
    await withIdempotency('req-key-0003', { a: 1 }, async () => ({ ok: true }))
    await expect(withIdempotency('req-key-0003', { a: 2 }, async () => ({ ok: true }))).rejects.toThrow()
  })

  it('does not record a failed run', async () => {
    await expect(
      withIdempotency('req-key-0004', { a: 1 }, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    const result = await withIdempotency('req-key-0004', { a: 1 }, async () => ({ ok: true }))
    expect(result).toEqual({ ok: true })
  })

  it('commits prepared work and the record together', async () => {
    const result = await withIdempotentWrite(
      'req-key-0005',
      { a: 1 },
      async () => ({ value: 1 }),
      (prepared) => ({ ok: true, prepared }),
    )
    expect(result).toEqual({ ok: true, prepared: { value: 1 } })
    const again = await withIdempotentWrite(
      'req-key-0005',
      { a: 1 },
      async () => ({ value: 2 }),
      () => ({ ok: false }),
    )
    expect(again).toEqual(result)
  })

  it('rolls back and records nothing when commit throws', async () => {
    await expect(
      withIdempotentWrite(
        'req-key-0006',
        { a: 1 },
        async () => 1,
        () => {
          throw new Error('commit failed')
        },
      ),
    ).rejects.toThrow('commit failed')
    const retry = await withIdempotentWrite(
      'req-key-0006',
      { a: 1 },
      async () => 2,
      (prepared) => prepared,
    )
    expect(retry).toBe(2)
  })

  it('rejects malformed keys', async () => {
    await expect(withIdempotency('bad key', {}, async () => ({}))).rejects.toThrow()
    await expect(withIdempotency('short', {}, async () => ({}))).rejects.toThrow()
  })

  it('stores and reads batch summaries', () => {
    saveBatchSummary('batch-1', { needsSelection: 2, skipped: 1 })
    expect(getBatchSummary('batch-1')).toEqual({ needsSelection: 2, skipped: 1 })
    expect(getBatchSummary('missing')).toBeUndefined()
  })
})