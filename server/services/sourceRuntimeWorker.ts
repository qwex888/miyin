import { parentPort, workerData } from 'node:worker_threads'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createLxSourceRuntime } from './sourceRuntimeCore'
import { isBenignSourceScriptError, type HostMessage, type WorkerMessage, type SourceFailure, type SourceMetadata, type SourceDiagnosticEntry, type RuntimeConfig } from './sourceRuntimeProtocol'

const port = parentPort!
const config: RuntimeConfig = workerData.config
const calls = new AsyncLocalStorage<number>()
let runtime: Awaited<ReturnType<typeof createLxSourceRuntime>> | undefined
let initializing = false
let outstanding = false
let dropped = 0
const logs: SourceDiagnosticEntry[] = []
let fatal = false
const enqueue = (entry: SourceDiagnosticEntry) => {
  if (logs.length < 50) logs.push(entry)
  else {
    // 保留失败事实，避免普通输出让探针漏掉更新检查错误。
    const replace = entry.diagnostic ? logs.findIndex((item) => !item.diagnostic) : -1
    if (replace >= 0) { logs.splice(replace, 1); logs.push(entry) }
    dropped++
  }
}
const send = (message: WorkerMessage) => port.postMessage(message)
const metadata = (): SourceMetadata | undefined => {
  if (!runtime) return undefined
  const info = runtime.updateInfo
  return {
    platforms: runtime.platforms.slice(0, 32).map((p) => String(p).slice(0, 64)),
    qualityMap: Object.fromEntries(Object.entries(runtime.qualityMap).slice(0, 32).map(([key, values]) => [key.slice(0, 64), Array.from(values).slice(0, 32).map((v) => String(v).slice(0, 64))])),
    updateAlerts: runtime.updateAlerts.slice(-50).map((v) => String(v).slice(0, 4000)),
    updateInfo: info ? Object.fromEntries(['version', 'updateUrl', 'description', 'message'].filter((key) => typeof info[key as keyof typeof info] === 'string').map((key) => [key, String(info[key as keyof typeof info]).slice(0, 8000)])) : null,
  }
}
const failure = (error: any): SourceFailure => ({
  code: String(error?.code || 'SOURCE_RUNTIME_ERROR').slice(0, 100),
  message: String(error?.message || error || '音源运行时异常').slice(0, 4000),
  updateInfo: metadata()?.updateInfo || (error?.updateInfo ? Object.fromEntries(['version', 'updateUrl', 'description', 'message'].filter((key) => typeof error.updateInfo[key] === 'string').map((key) => [key, error.updateInfo[key].slice(0, 8000)])) : null),
})
const report = (error: unknown) => {
  if (isBenignSourceScriptError(error)) {
    const diagnostic = failure(error)
    enqueue({ level: 'warn', message: diagnostic.message, id: calls.getStore(), diagnostic })
  } else if (!fatal) {
    fatal = true
    send({ type: 'error', error: failure(error), metadata: metadata() })
  }
}
process.on('unhandledRejection', report)
process.on('uncaughtException', report)

function flush() {
  if (outstanding || !logs.length) return
  const entries = logs.splice(0, 50)
  if (dropped) { entries[0]!.message += `（另丢弃 ${dropped} 条日志）`; dropped = 0 }
  outstanding = true
  send({ type: 'logs', entries, metadata: metadata() })
}
const timer = setInterval(flush, 100)
timer.unref()

port.on('message', (message: HostMessage) => {
  if (message.type === 'ping') { send({ type: 'pong', sequence: message.sequence }); return }
  if (message.type === 'ack') { outstanding = false; return }
  void calls.run(message.id, async () => {
    try {
      if (message.type === 'init') {
        if (initializing) throw new Error('音源运行时不能重复初始化')
        initializing = true
        runtime = await createLxSourceRuntime(message.path, message.mtime, config, (entry) => {
          enqueue({ ...entry, id: calls.getStore() })
        }, (error) => {
          const diagnostic = failure(error)
          enqueue({ level: 'warn', message: diagnostic.message, id: calls.getStore(), diagnostic })
        })
        send({ type: 'result', id: message.id, metadata: metadata()! })
      } else {
        if (!runtime) throw new Error('音源尚未完成初始化')
        const url = await runtime.getMusicUrl(message.platform, message.info, message.quality, message.syncMs)
        if (typeof url !== 'string' || url.length > 65536) throw new Error('音源返回的播放地址无效或过长')
        send({ type: 'result', id: message.id, url, metadata: metadata()! })
      }
      flush()
    } catch (error) {
      send({ type: 'error', id: message.id, error: failure(error), metadata: metadata() })
    }
  })
})
send({ type: 'boot' })
