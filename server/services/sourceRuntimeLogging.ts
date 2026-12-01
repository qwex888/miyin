import { AsyncLocalStorage } from 'node:async_hooks'
import { inspect } from 'node:util'
import type { SourceLogEntry } from './sourceRuntimeProtocol'

export type SourceLogSink = (entry: SourceLogEntry) => void
type Bucket = { errors: Error[] }
export type SourceContext = { sink?: SourceLogSink; buckets: Set<Bucket> }
const storage = new AsyncLocalStorage<SourceContext>()

export function captureSourceContext() { return storage.getStore() }

export function runWithSourceLogSink<T>(sink: SourceLogSink, fn: () => Promise<T>): Promise<T> {
  return storage.run({ sink, buckets: new Set() }, fn)
}

export function deliverSourceLog(entry: SourceLogEntry, context?: SourceContext) {
  const printer = entry.level === 'error' ? console.error : entry.level === 'warn' ? console.warn : console.log
  printer('[source]', entry.message)
  try { context?.sink?.(entry) } catch { /* 日志槽不影响音源执行。 */ }
}

export function emitSourceLog(level: SourceLogEntry['level'], ...args: unknown[]) {
  deliverSourceLog({ level, message: args.map((arg) => typeof arg === 'string' ? arg : inspect(arg, { depth: 4, maxStringLength: 4000 })).join(' ') }, captureSourceContext())
}

export function deliverSourceDiagnostic(error: Error, context?: SourceContext) {
  for (const bucket of context?.buckets || []) {
    if (bucket.errors.length < 50) bucket.errors.push(error)
  }
  deliverSourceLog({ level: 'warn', message: error.message }, context)
}

/** 保留探针接口，只收集所属异步上下文的错误，不修改进程监听器。 */
export function acquireSourceRejectionGuard() {
  let context = storage.getStore()
  if (!context) { context = { buckets: new Set() }; storage.enterWith(context) }
  const bucket: Bucket = { errors: [] }
  context.buckets.add(bucket)
  return { errors: bucket.errors, release: () => { context!.buckets.delete(bucket) } }
}

export async function settleSourceNetworkErrors(guard: { errors: Error[] }, ms = Number(process.env.MIYIN_SOURCE_UPDATE_GRACE_MS || 2500), signal?: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve() }
    const onAbort = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(new Error('音源检测已取消')) }
    const timer = setTimeout(done, ms)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
  return guard.errors.slice()
}

export function resetSourceRejectionGuardForTests() { storage.disable() }
