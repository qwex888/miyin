import { Worker } from 'node:worker_threads'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import workerUrl from '#miyin-source-worker-url'
import { captureSourceContext, deliverSourceDiagnostic, deliverSourceLog, type SourceContext } from './sourceRuntimeLogging'
import { readRuntimeConfig, sourceError, type RuntimeOptions, type SourceMetadata, type WorkerMessage, type HostMessage, type RuntimeConfig } from './sourceRuntimeProtocol'

export type LxSourceHandle = SourceMetadata & {
  sourceKey: string
  getMusicUrl: (platform: string, info: Record<string, any>, quality: string, options?: RuntimeOptions) => Promise<string>
  dispose: () => void
}
type Handle = LxSourceHandle & {
  path: string; mtime: number; disposed: boolean; private: boolean; created: number; epoch: number
  context?: SourceContext; entry?: Entry; opening?: Promise<Entry>
}
type Pending = { resolve: (message: Extract<WorkerMessage, { type: 'result' }>) => void; reject: (error: Error) => void; cleanup: () => void; context?: SourceContext }
type Entry = {
  worker: Worker; handle: Handle; config: RuntimeConfig; state: 'opening' | 'ready' | 'closing' | 'dead'
  pending: Map<number, Pending>; boot: Promise<void>; bootResolve: () => void; bootReject: (error: Error) => void
  active: number; lastUsed: number; lastPong: number; sequence: number; pongSequence: number
  heartbeat?: ReturnType<typeof setInterval>; lastCheck: number; confirmation?: number; termination?: Promise<void>
  faultRecorded?: boolean
}
const TTL = 5 * 60_000
const entries = new Set<Entry>()
const handles = new Set<Handle>()
const cache = new Map<string, Handle>()
const circuit = new Map<string, { fails: number; until: number; updated: number }>()
const quarantine = new Map<string, number>()
const waiters = new Set<() => void>()
const activeOperations = new Set<Promise<unknown>>()
const recordedFailures = new WeakSet<object>()
const waitingTimeouts = new WeakSet<object>()
let epoch = 0
let sequence = 0
let operations = 0
let slots = 0
let boots = 0
let terminations = 0

function wake() { for (const callback of [...waiters]) callback() }
function check(handle: Handle) {
  if (handle.disposed || handle.epoch !== epoch) throw sourceError('SOURCE_DISPOSED', '音源已释放')
  const until = quarantine.get(handle.sourceKey)
  if (until && until > Date.now()) throw sourceError('SOURCE_QUARANTINED', '音源因执行停滞已临时隔离，请更新脚本或稍后重试')
  if (until) quarantine.delete(handle.sourceKey)
  const failure = circuit.get(handle.sourceKey)
  if (failure && failure.until > Date.now()) throw sourceError('SOURCE_CIRCUIT_OPEN', '音源熔断中，请稍后再试')
}
function recordFailure(handle: Handle, error: any) {
  if (handle.disposed || handle.epoch !== epoch) return
  if (/^SOURCE_(ABORTED|DISPOSED|BUSY|RUNTIME_RESET|WORKER_EXIT|VERSION_CHANGED|QUARANTINED|CIRCUIT_OPEN|SYNC_TIMEOUT|STALLED)$/.test(error?.code || '')) return
  if (error && typeof error === 'object') {
    if (waitingTimeouts.has(error) || recordedFailures.has(error)) return
    recordedFailures.add(error)
  }
  const current = circuit.get(handle.sourceKey) || { fails: 0, until: 0, updated: 0 }
  current.updated = Date.now()
  if (++current.fails >= 3) { current.until = Date.now() + 60_000; current.fails = 0 }
  circuit.delete(handle.sourceKey)
  circuit.set(handle.sourceKey, current)
  while (circuit.size > 128) circuit.delete(circuit.keys().next().value!)
}
function isHard(error: any) { return error?.code === 'SOURCE_SYNC_TIMEOUT' || error?.code === 'SOURCE_STALLED' }
function releaseUnowned(handle: Handle) {
  if (cache.get(handle.sourceKey) !== handle && !handle.entry && !handle.opening) handles.delete(handle)
}
function applyMetadata(entry: Entry, data?: SourceMetadata) {
  if (!data || entry.state === 'closing' || entry.state === 'dead') return
  entry.handle.platforms = data.platforms
  entry.handle.qualityMap = data.qualityMap
  entry.handle.updateAlerts.splice(0, entry.handle.updateAlerts.length, ...data.updateAlerts)
  entry.handle.updateInfo = data.updateInfo
}
function finish(entry: Entry) {
  if (entry.state === 'dead') return
  entry.state = 'dead'
  if (entry.heartbeat) clearInterval(entry.heartbeat)
  entries.delete(entry)
  slots--
  terminations++
  if (entry.handle.entry === entry) entry.handle.entry = undefined
  releaseUnowned(entry.handle)
  wake()
}

function unexpectedExit(entry: Entry, error: unknown) {
  if (entry.state === 'closing' || entry.state === 'dead') return
  const reason = error instanceof Error ? error : new Error(String(error))
  if (!entry.faultRecorded) {
    entry.faultRecorded = true
    recordFailure(entry.handle, sourceError('SOURCE_RUNTIME_ERROR', reason.message))
    deliverSourceLog({ level: 'error', message: reason.message }, entry.handle.context)
  }
  void close(entry, sourceError('SOURCE_WORKER_EXIT', reason.message), entry.pending.keys().next().value)
}

/** 先拒绝业务，再等待真实线程退出；终止中的线程继续占容量。 */
function close(entry: Entry, reason: Error = sourceError('SOURCE_RUNTIME_RESET', '音源运行时已重置'), primaryId?: number): Promise<void> {
  if (entry.termination) return entry.termination
  entry.state = 'closing'
  if (entry.heartbeat) clearInterval(entry.heartbeat)
  entry.bootReject(reason)
  for (const [id, pending] of entry.pending) {
    pending.cleanup()
    pending.reject(id === primaryId || isHard(reason) ? reason : sourceError('SOURCE_RUNTIME_RESET', '同音源运行时已重置'))
  }
  entry.pending.clear()
  if (entry.handle.entry === entry) entry.handle.entry = undefined
  const timer = setTimeout(() => {
    deliverSourceLog({ level: 'error', message: `SOURCE_TERMINATION_STALLED：音源线程终止尚未完成 ${entry.handle.path}` }, entry.handle.context)
  }, 2000)
  timer.unref()
  entry.termination = entry.worker.terminate().then(() => { finish(entry) }).finally(() => clearTimeout(timer))
  void entry.termination.catch((error) => deliverSourceLog({ level: 'error', message: String(error) }, entry.handle.context))
  return entry.termination
}

function isolate(entry: Entry, error: Error, primaryId?: number) {
  quarantine.set(entry.handle.sourceKey, Date.now() + 30 * 60_000)
  deliverSourceLog({ level: 'error', message: `${error.message}，该音源版本已临时隔离：${entry.handle.path}` }, entry.handle.context)
  for (const other of entries) {
    if (other.handle.sourceKey === entry.handle.sourceKey) void close(other, error, other === entry ? primaryId : undefined)
  }
}

function supervise(entry: Entry) {
  const now = performance.now()
  const interval = Math.max(10, Math.min(1000, Math.floor(entry.config.stallMs / 3)))
  // 主线程自己暂停后，先让已排队的 pong 被消费，再确认一次。
  const hostPaused = now - entry.lastCheck > interval * 3
  entry.lastCheck = now
  if (hostPaused) entry.confirmation = now + interval
  if (now - entry.lastPong > entry.config.stallMs && !hostPaused) {
    if (entry.confirmation === undefined) entry.confirmation = now + interval
    else if (now >= entry.confirmation) {
      isolate(entry, sourceError('SOURCE_STALLED', '音源运行时停滞（疑似异步死循环）'))
      return
    }
  }
  entry.worker.postMessage({ type: 'ping', sequence: ++entry.sequence } satisfies HostMessage)
  if (entry.state === 'ready' && !entry.active && !entry.handle.private && now - entry.lastUsed > TTL) void close(entry)
}

function receive(entry: Entry, message: WorkerMessage) {
  if (entry.state === 'closing' || entry.state === 'dead') return
  if (message.type === 'boot') {
    entry.lastPong = performance.now()
    entry.bootResolve()
    const interval = Math.max(10, Math.min(1000, Math.floor(entry.config.stallMs / 3)))
    entry.heartbeat = setInterval(() => supervise(entry), interval)
    entry.heartbeat.unref()
    return
  }
  if (message.type === 'pong') {
    if (message.sequence > entry.pongSequence && message.sequence <= entry.sequence) {
      entry.pongSequence = message.sequence
      entry.lastPong = performance.now()
      entry.confirmation = undefined
    }
    return
  }
  applyMetadata(entry, message.metadata)
  if (message.type === 'logs') {
    for (const log of message.entries.slice(0, 50)) {
      const context = (log.id && entry.pending.get(log.id)?.context) || entry.handle.context
      if (log.diagnostic) deliverSourceDiagnostic(sourceError(log.diagnostic.code, log.diagnostic.message), context)
      else deliverSourceLog(log, context)
    }
    entry.worker.postMessage({ type: 'ack' } satisfies HostMessage)
    return
  }
  if (message.type === 'error') {
    const error = sourceError(message.error.code, message.error.message, message.error.updateInfo)
    if (isHard(error)) { isolate(entry, error, message.id); return }
    if (message.id === undefined) {
      deliverSourceLog({ level: 'error', message: error.message }, entry.handle.context)
      unexpectedExit(entry, error); return
    }
    const pending = entry.pending.get(message.id)
    if (pending) { entry.pending.delete(message.id); pending.cleanup(); pending.reject(error) }
    return
  }
  const pending = entry.pending.get(message.id)
  if (pending) { entry.pending.delete(message.id); pending.cleanup(); pending.resolve(message) }
}

function rpc(entry: Entry, message: Omit<Extract<HostMessage, { type: 'call' }>, 'id'> | Omit<Extract<HostMessage, { type: 'init' }>, 'id'>, deadline: number, signal?: AbortSignal) {
  try { check(entry.handle) } catch (error) { return Promise.reject(error) }
  if (entry.state === 'closing' || entry.state === 'dead') return Promise.reject(sourceError('SOURCE_RUNTIME_RESET', '音源运行时已重置'))
  if (signal?.aborted) return Promise.reject(sourceError('SOURCE_ABORTED', '音源操作已取消'))
  const id = ++sequence
  return new Promise<Extract<WorkerMessage, { type: 'result' }>>((resolve, reject) => {
    const onAbort = () => { void close(entry, sourceError('SOURCE_ABORTED', '音源操作已取消'), id) }
    const timer = setTimeout(() => {
      void close(entry, sourceError('SOURCE_CALL_TIMEOUT', message.type === 'init' ? '音源初始化超时' : '取链超时'), id)
    }, Math.max(1, deadline - performance.now()))
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    entry.pending.set(id, { resolve, reject, cleanup, context: captureSourceContext() })
    signal?.addEventListener('abort', onAbort, { once: true })
    try { entry.worker.postMessage({ ...message, id }) } catch (error) {
      entry.pending.delete(id); cleanup(); reject(error)
    }
  })
}

async function capacity(handle: Handle, config: RuntimeConfig, deadline: number, signal?: AbortSignal) {
  const until = Math.min(deadline, performance.now() + 10000)
  while (slots >= config.maxWorkers) {
    check(handle)
    if (signal?.aborted) throw sourceError('SOURCE_ABORTED', '音源操作已取消')
    const idle = [...entries].filter((entry) => entry.state === 'ready' && !entry.active && !entry.handle.private).sort((a, b) => a.lastUsed - b.lastUsed)[0]
    if (idle) void close(idle)
    if (performance.now() >= until) throw sourceError('SOURCE_BUSY', '音源运行容量繁忙，请稍后重试')
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); waiters.delete(done); signal?.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, Math.max(1, until - performance.now()))
      waiters.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }
  check(handle)
  if (signal?.aborted) throw sourceError('SOURCE_ABORTED', '音源操作已取消')
  slots++
}

async function open(handle: Handle, deadline: number, options: RuntimeOptions, lease = false): Promise<Entry> {
  check(handle)
  if (options.signal?.aborted) throw sourceError('SOURCE_ABORTED', '音源操作已取消')
  const reserve = (entry: Entry) => {
    check(handle)
    if (entry.state !== 'ready') throw sourceError('SOURCE_RUNTIME_RESET', '音源运行时已重置')
    if (lease) { entry.active++; entry.worker.ref() }
    return entry
  }
  if (handle.entry && handle.entry.state === 'ready') return reserve(handle.entry)
  if (handle.opening) return reserve(await waitForOpening(handle.opening, deadline, options.signal))
  const config = readRuntimeConfig()
  handles.add(handle)
  handle.opening = (async () => {
    await capacity(handle, config, deadline, options.signal)
    let worker: Worker
    try {
      check(handle)
      worker = new Worker(new URL(workerUrl), { workerData: { config }, resourceLimits: { maxOldGenerationSizeMb: 128 }, stdout: true, stderr: true })
    } catch (error) { slots--; wake(); throw error }
    boots++
    let bootResolve!: () => void
    let bootReject!: (error: Error) => void
    const boot = new Promise<void>((resolve, reject) => { bootResolve = resolve; bootReject = reject })
    // 终止与启动超时可能先于 await 注册，不允许产生未处理拒绝。
    void boot.catch(() => {})
    const now = performance.now()
    const entry: Entry = { worker, handle, config, state: 'opening', pending: new Map(), boot, bootResolve, bootReject, active: 1, lastUsed: now, lastPong: now, lastCheck: now, sequence: 0, pongSequence: 0 }
    entries.add(entry)
    handle.entry = entry
    worker.stdout?.resume()
    worker.stderr?.resume()
    worker.on('message', (message: WorkerMessage) => receive(entry, message))
    worker.on('error', (error) => unexpectedExit(entry, error))
    worker.on('exit', () => { unexpectedExit(entry, sourceError('SOURCE_RUNTIME_ERROR', '音源线程意外退出')); finish(entry) })
    const bootTimer = setTimeout(() => { void close(entry, sourceError('SOURCE_BOOT_TIMEOUT', '音源线程启动超时')) }, Math.max(1, Math.min(5000, deadline - performance.now())))
    try {
      await boot
      clearTimeout(bootTimer)
      await rpc(entry, { type: 'init', path: handle.path, mtime: handle.mtime }, deadline, options.signal)
      check(handle)
      entry.state = 'ready'
      return entry
    } catch (error) { void close(entry, error as Error); throw error }
    finally { clearTimeout(bootTimer); entry.active--; entry.lastUsed = performance.now(); if (!handle.private) worker.unref() }
  })().catch((error) => { recordFailure(handle, error); throw error }).finally(() => {
    handle.opening = undefined
    if (!handle.platforms.length && !handle.entry && cache.get(handle.sourceKey) === handle) cache.delete(handle.sourceKey)
    releaseUnowned(handle)
  })
  return reserve(await waitForOpening(handle.opening, deadline, options.signal))
}

/** 合并底层初始化，但每位等待者仍有独立取消和期限。 */
function waitForOpening<T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(sourceError('SOURCE_ABORTED', '音源操作已取消'))
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    const onAbort = () => { cleanup(); reject(sourceError('SOURCE_ABORTED', '音源操作已取消')) }
    const timer = setTimeout(() => {
      cleanup()
      const error = sourceError('SOURCE_CALL_TIMEOUT', '音源初始化等待超时')
      waitingTimeouts.add(error)
      reject(error)
    }, Math.max(1, deadline - performance.now()))
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then((result) => { cleanup(); resolve(result) }, (error) => { cleanup(); reject(error) })
  })
}

function operation<T>(handle: Handle, fn: () => Promise<T>): Promise<T> {
  check(handle)
  if (operations >= 64) throw sourceError('SOURCE_BUSY', '音源运行容量繁忙，请稍后重试')
  operations++
  const promise = (async () => {
    try { return await fn() } catch (error) { recordFailure(handle, error); throw error } finally { operations--; wake() }
  })()
  activeOperations.add(promise)
  void promise.then(() => activeOperations.delete(promise), () => activeOperations.delete(promise))
  return promise
}

export async function loadLxSource(localPath: string, options: RuntimeOptions & { bypassCache?: boolean } = {}): Promise<LxSourceHandle> {
  if (options.signal?.aborted) throw sourceError('SOURCE_ABORTED', '音源操作已取消')
  const path = resolve(localPath)
  const mtime = statSync(path).mtimeMs
  const key = `${path}:${mtime}`
  for (const old of [...handles]) if (old.path === path && old.sourceKey !== key) old.dispose()
  const now = Date.now()
  for (const [version, value] of circuit) {
    if ((version.startsWith(`${path}:`) && version !== key) || (value.until <= now && now - value.updated >= 60_000)) circuit.delete(version)
  }
  for (const [version, until] of quarantine) {
    if (until <= now || (version.startsWith(`${path}:`) && version !== key)) quarantine.delete(version)
  }
  let handle = options.bypassCache ? undefined : cache.get(key)
  if (handle && performance.now() - handle.created > TTL) { cache.delete(key); releaseUnowned(handle); handle = undefined }
  // 解析器会先收集所有源的音质；已缓存元数据时不为此抢占或重建线程。
  if (handle?.platforms.length) { check(handle); return handle }
  if (!handle) {
    handle = {
      path, mtime, sourceKey: key, disposed: false, private: Boolean(options.bypassCache), created: performance.now(), epoch,
      context: captureSourceContext(), platforms: [], qualityMap: {}, updateAlerts: [], updateInfo: null,
      async getMusicUrl(platform, info, quality, callOptions = {}) {
        const self = handle!
        const config = readRuntimeConfig()
        const deadline = performance.now() + Math.min(config.callMs, callOptions.timeoutMs ?? config.callMs)
        return operation(self, async () => {
          if (statSync(path).mtimeMs !== mtime) throw sourceError('SOURCE_VERSION_CHANGED', '音源文件版本已变化，请重新加载')
          const entry = await open(self, deadline, callOptions, true)
          try {
            const response = await rpc(entry, { type: 'call', platform, info, quality, syncMs: Math.max(1, Math.min(config.syncMs, Math.floor((deadline - performance.now()) / 2))) }, deadline, callOptions.signal)
            check(self)
            circuit.delete(key)
            return response.url!
          } finally {
            entry.active--; entry.lastUsed = performance.now()
            if (!self.private && !entry.active) entry.worker.unref()
            wake()
          }
        })
      },
      dispose() {
        const self = handle!
        self.disposed = true
        handles.delete(self)
        if (cache.get(key) === self) cache.delete(key)
        if (self.entry) void close(self.entry, sourceError('SOURCE_DISPOSED', '音源已释放'))
        wake()
      },
    }
    handles.add(handle)
    if (!options.bypassCache) cache.set(key, handle)
  }
  const self = handle
  const config = readRuntimeConfig()
  const budget = Math.min(options.timeoutMs ?? Infinity, 5000 + config.loadMs + config.initMs + 1000)
  try { check(self); await operation(self, () => open(self, performance.now() + budget, options)) }
  catch (error) {
    if (self.private) self.dispose()
    else if (!self.platforms.length && !self.entry && !self.opening) {
      if (cache.get(key) === self) cache.delete(key)
      releaseUnowned(self)
    }
    throw error
  }
  while (cache.size > 128) {
    const oldest = cache.values().next().value!
    cache.delete(oldest.sourceKey)
    releaseUnowned(oldest)
  }
  return self
}

export function invalidateSourceRuntime(localPath: string) {
  const path = resolve(localPath)
  for (const handle of [...handles]) if (handle.path === path) handle.dispose()
}

export async function resetSourceRuntimeState() {
  epoch++
  for (const handle of [...handles]) handle.dispose()
  cache.clear(); circuit.clear(); quarantine.clear()
  wake()
  await Promise.allSettled([...activeOperations, ...[...entries].map((entry) => close(entry))])
  await Promise.all([...entries].map((entry) => close(entry)))
}

/** 运维和回归验证共用的轻量状态，不暴露脚本内容。 */
export function sourceRuntimeStats() { return { workers: entries.size, slots, operations, queued: waiters.size, boots, terminations, cached: cache.size, retained: handles.size, circuits: circuit.size } }
