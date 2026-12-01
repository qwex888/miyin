import { createContext, runInContext } from 'node:vm'
export { loadLxSource, resetSourceRuntimeState, invalidateSourceRuntime, sourceRuntimeStats } from './sourceRuntimeHost'
export type { LxSourceHandle } from './sourceRuntimeHost'
export { parseScriptHeader, isBenignSourceNetworkError, isBenignSourceScriptError } from './sourceRuntimeProtocol'
export { emitSourceLog, runWithSourceLogSink, acquireSourceRejectionGuard, settleSourceNetworkErrors, resetSourceRejectionGuardForTests } from './sourceRuntimeLogging'
export type { SourceLogSink } from './sourceRuntimeLogging'

export function pickQuality(available: string[], preferred: string) {
  if (!available.length) return preferred === 'highest' ? '320k' : preferred
  if (preferred === 'highest') {
    const order = ['flac24bit', 'flac', '320k', '192k', '128k']
    for (const q of order) {
      if (available.includes(q)) return q
    }
    return available[available.length - 1]
  }
  if (available.includes(preferred)) return preferred
  return available[available.length - 1]
}

/** 供单测：在超时上下文中跑同步死循环应抛错 */
export function runSandboxedSync(code: string, timeoutMs = 100) {
  const context = createContext({})
  runInContext(code, context, { timeout: timeoutMs })
}
