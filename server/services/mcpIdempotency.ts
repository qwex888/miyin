import { createHash } from 'node:crypto'
import { getDb } from '../utils/db'
import { appError } from '../utils/appError'

/** 同一幂等键的进程内串行化（Nitro 单进程部署，足以覆盖并发重试） */
const inflight = new Map<string, Promise<unknown>>()

const KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/

export function fingerprintOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function assertKey(key: string) {
  if (!KEY_PATTERN.test(key)) {
    throw appError({
      statusCode: 400,
      message: '幂等键需为 8–128 位字母、数字、冒号、下划线或短横线',
    })
  }
}

function readRecord(key: string): { fingerprint: string; resultJson: string } | undefined {
  return getDb()
    .prepare('SELECT fingerprint, result_json AS resultJson FROM mcp_idempotency WHERE key = ?')
    .get(key) as { fingerprint: string; resultJson: string } | undefined
}

function writeRecord(key: string, fingerprint: string, result: unknown) {
  getDb()
    .prepare(
      `INSERT INTO mcp_idempotency (key, fingerprint, result_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result_json = excluded.result_json`,
    )
    .run(key, fingerprint, JSON.stringify(result), new Date().toISOString())
  pruneMcpRecords()
}

function assertSameRequest(record: { fingerprint: string; resultJson: string }, fingerprint: string) {
  if (record.fingerprint !== fingerprint) {
    throw appError({
      statusCode: 409,
      message: '该幂等键已用于不同的请求参数',
    })
  }
  return JSON.parse(record.resultJson) as unknown
}

/**
 * 幂等执行（异步任务）：已有记录直接复用，同键并发串行化。
 * 结果记录在任务完成后写入；需要「提交与记录同一事务」的写入请用 withIdempotentWrite。
 */
export async function withIdempotency<T>(key: string, params: unknown, run: () => Promise<T>): Promise<T> {
  assertKey(key)
  const fingerprint = fingerprintOf(params)

  const existing = readRecord(key)
  if (existing) return assertSameRequest(existing, fingerprint) as T

  const pending = inflight.get(key)
  if (pending) {
    try {
      await pending
    } catch {
      /* 先到者失败：继续走自己的执行路径 */
    }
    const settled = readRecord(key)
    if (settled) return assertSameRequest(settled, fingerprint) as T
  }

  const task = (async () => {
    const result = await run()
    getDb().transaction(() => {
      const again = readRecord(key)
      if (!again) writeRecord(key, fingerprint, result)
      return null
    })()
    const stored = readRecord(key)
    if (stored) return assertSameRequest(stored, fingerprint) as T
    return result
  })()
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

/**
 * 幂等写入：`prepare` 可做网络匹配等耗时工作，`commit` 必须是同步的。
 * 提交与幂等记录写在**同一个 SQLite 事务**里，避免写入成功但记录失败导致重试重复入队。
 */
export async function withIdempotentWrite<T>(
  key: string,
  params: unknown,
  prepare: () => Promise<unknown>,
  commit: (prepared: unknown) => T,
): Promise<T> {
  assertKey(key)
  const fingerprint = fingerprintOf(params)

  const existing = readRecord(key)
  if (existing) return assertSameRequest(existing, fingerprint) as T

  const pending = inflight.get(key)
  if (pending) {
    try {
      await pending
    } catch {
      /* 先到者失败：继续走自己的执行路径 */
    }
    const settled = readRecord(key)
    if (settled) return assertSameRequest(settled, fingerprint) as T
  }

  const task = (async () => {
    const ready = await prepare()
    return getDb().transaction(() => {
      const again = readRecord(key)
      if (again) return assertSameRequest(again, fingerprint) as T
      const result = commit(ready)
      writeRecord(key, fingerprint, result)
      return result
    })()
  })()
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}



export function saveBatchSummary(batchId: string, summary: unknown) {
  getDb()
    .prepare(
      `INSERT INTO mcp_batches (batch_id, summary_json, created_at) VALUES (?, ?, ?)
       ON CONFLICT(batch_id) DO UPDATE SET summary_json = excluded.summary_json`,
    )
    .run(batchId, JSON.stringify(summary), new Date().toISOString())
  pruneMcpRecords()
}

export function getBatchSummary<T = unknown>(batchId: string): T | undefined {
  const row = getDb()
    .prepare('SELECT summary_json AS summaryJson FROM mcp_batches WHERE batch_id = ?')
    .get(batchId) as { summaryJson: string } | undefined
  if (!row) return undefined
  try {
    return JSON.parse(row.summaryJson) as T
  } catch {
    return undefined
  }
}

/** 30 天清理：避免 MCP 记录无限增长 */
export function pruneMcpRecords(retentionDays = 30) {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
  const db = getDb()
  db.prepare('DELETE FROM mcp_idempotency WHERE created_at < ?').run(cutoff)
  db.prepare('DELETE FROM mcp_batches WHERE created_at < ?').run(cutoff)
}

/** 仅供测试：清空进程内等待队列 */
export function resetMcpIdempotencyForTest() {
  inflight.clear()
}