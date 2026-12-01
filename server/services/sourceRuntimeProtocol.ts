import type { SourceLogLevel } from '#shared/sourceBatchProgress'
import type { SourceUpdateInfo } from '#shared/sourceUpdate'

export type SourceLogEntry = { level: SourceLogLevel; message: string }
export type SourceMetadata = {
  platforms: string[]
  qualityMap: Record<string, string[]>
  updateAlerts: string[]
  updateInfo: SourceUpdateInfo | null
}
export type RuntimeConfig = { loadMs: number; initMs: number; callMs: number; syncMs: number; stallMs: number; maxWorkers: number }
export type RuntimeOptions = { timeoutMs?: number; signal?: AbortSignal }
export type SourceFailure = { code: string; message: string; updateInfo?: SourceUpdateInfo | null }
export type SourceDiagnosticEntry = SourceLogEntry & { id?: number; diagnostic?: SourceFailure }
export type HostMessage =
  | { type: 'init'; id: number; path: string; mtime: number }
  | { type: 'call'; id: number; platform: string; info: Record<string, any>; quality: string; syncMs: number }
  | { type: 'ping'; sequence: number }
  | { type: 'ack' }
export type WorkerMessage =
  | { type: 'boot' }
  | { type: 'pong'; sequence: number }
  | { type: 'result'; id: number; url?: string; metadata: SourceMetadata }
  | { type: 'error'; id?: number; error: SourceFailure; metadata?: SourceMetadata }
  | { type: 'logs'; entries: SourceDiagnosticEntry[]; metadata?: SourceMetadata }

export function sourceError(code: string, message: string, updateInfo?: SourceUpdateInfo | null) {
  return Object.assign(new Error(message), { code, updateInfo })
}

/** 取消、容量与生命周期变化不是音源内容失效。 */
export function isSourceControlError(error: any): boolean {
  return error?.name === 'AbortError' || /^SOURCE_(BUSY|ABORTED|DISPOSED|RUNTIME_RESET)$/.test(error?.code || '')
}

const warnedConfig = new Set<string>()

export function readRuntimeConfig(): RuntimeConfig {
  const read = (name: string, fallback: number) => {
    const raw = process.env[name]
    if (!raw) return fallback
    const value = Number(raw)
    if (Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647) return value
    if (!warnedConfig.has(name)) {
      warnedConfig.add(name)
      console.warn(`[source] ${name} 无效，使用默认值 ${fallback}`)
    }
    return fallback
  }
  const loadMs = read('MIYIN_SOURCE_LOAD_TIMEOUT_MS', 5000)
  return {
    loadMs,
    initMs: read('MIYIN_SOURCE_INIT_WAIT_MS', 10000),
    callMs: read('MIYIN_SOURCE_CALL_TIMEOUT_MS', 20000),
    syncMs: read('MIYIN_SOURCE_SYNC_TIMEOUT_MS', 3000),
    stallMs: Math.max(loadMs + 100, read('MIYIN_SOURCE_WORKER_STALL_MS', 6000)),
    maxWorkers: Math.min(32, read('MIYIN_SOURCE_MAX_WORKERS', 4)),
  }
}

/** 只解析元数据，不执行脚本。 */
export function parseScriptHeader(code: string) {
  const head = code.slice(0, 4000)
  const get = (key: string) => (head.match(new RegExp(`@${key}\\s+([^\\r\\n*]+)`, 'i'))?.[1] || '').trim()
  return { name: get('name'), description: get('description'), version: get('version'), author: get('author'), homepage: get('homepage'), rawScript: code }
}

export function isBenignSourceNetworkError(reason: unknown): boolean {
  const err = reason as { code?: string; message?: string } | null
  return /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|EHOSTUNREACH|EPIPE/.test(err?.code || '') ||
    /getaddrinfo|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|EHOSTUNREACH|request timeout|socket hang up|音源响应体过大/i.test(String(err?.message || reason || ''))
}

export function isBenignSourceScriptError(reason: unknown): boolean {
  return isBenignSourceNetworkError(reason) || /Cannot read propert(y|ies) of (undefined|null)/i.test(String((reason as Error)?.message || reason || ''))
}
