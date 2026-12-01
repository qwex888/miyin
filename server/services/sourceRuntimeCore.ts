import { createCipheriv, createHash, publicEncrypt, randomBytes, constants } from 'node:crypto'
import { inflate as zlibInflate, deflate as zlibDeflate } from 'node:zlib'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Script, createContext } from 'node:vm'
import { request as httpRequest } from 'node:https'
import { request as httpRequestPlain } from 'node:http'
import { URL } from 'node:url'
import { promisify } from 'node:util'
import { inspect } from 'node:util'
import { isMainThread } from 'node:worker_threads'
import type { SourceLogLevel } from '#shared/sourceBatchProgress'
import { parseScriptHeader, sourceError, type RuntimeConfig, type SourceLogEntry } from './sourceRuntimeProtocol'
import {
  mergeSourceUpdateInfo,
  parseSourceUpdateHint,
  type SourceUpdateInfo,
} from '#shared/sourceUpdate'

const inflateAsync = promisify(zlibInflate)
const deflateAsync = promisify(zlibDeflate)
const MAX_TIMERS = 32

function formatSourceLogArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a
      if (a instanceof Error) return a.stack || a.message
      if (typeof a === 'undefined') return 'undefined'
      try {
        return inspect(a, {
          depth: 4,
          breakLength: 100,
          maxStringLength: 4000,
          colors: false,
        })
      } catch {
        return String(a)
      }
    })
    .join(' ')
}

const BLOCKED_REQUIRE = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'child_process',
  'node:child_process',
  'worker_threads',
  'node:worker_threads',
  'os',
  'node:os',
  'net',
  'node:net',
  'dgram',
  'node:dgram',
  'cluster',
  'node:cluster',
  'vm',
  'node:vm',
])

function nodeHttpRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: any },
  cb: (err: any, resp?: { statusCode: number; body: any; headers: any }) => void,
  requests: Set<ReturnType<typeof httpRequest>>,
  isDisposed: () => boolean,
) {
  let req: ReturnType<typeof httpRequest> | undefined
  let settled = false
  const done = (err: any, resp?: { statusCode: number; body: any; headers: any }) => {
    if (settled) return
    settled = true
    if (req) requests.delete(req)
    if (isDisposed()) return
    cb(err, resp)
  }
  try {
    const u = new URL(url)
    const lib = u.protocol === 'http:' ? httpRequestPlain : httpRequest
    const method = (options.method || 'GET').toUpperCase()
    const headers = { ...(options.headers || {}) }
    let payload: string | undefined
    if (options.body != null) {
      payload = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json'
      }
      headers['Content-Length'] = String(Buffer.byteLength(payload))
    }
    req = lib(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        timeout: 15000,
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        const MAX = 8 * 1024 * 1024
        res.on('data', (c) => {
          size += c.length
          if (size > MAX) {
            req?.destroy()
            done(new Error('音源响应体过大'))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let body: any = raw
          const ct = String(res.headers['content-type'] || '')
          if (ct.includes('json') || raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
            try {
              body = JSON.parse(raw)
            } catch {
              body = raw
            }
          }
          done(null, { statusCode: res.statusCode || 0, body, headers: res.headers })
        })
        res.on('error', (err) => done(err))
      },
    )
    if (!settled) requests.add(req)
    req.on('error', (err) => done(err))
    req.on('timeout', () => {
      req?.destroy()
      done(new Error('request timeout'))
    })
    if (payload) req.write(payload)
    req.end()
  } catch (err) {
    done(err)
  }
}

/**
 * 对齐洛雪桌面端：支持 callback，同时返回 Promise。
 * 仅用 callback 时自动吞掉 Promise 拒绝，避免 unhandledRejection。
 */
function lxRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: any } | ((err: any, resp?: any) => void) | undefined,
  callback: ((err: any, resp?: any) => void) | undefined,
  requests: Set<ReturnType<typeof httpRequest>>,
  isDisposed: () => boolean,
  report: (error: unknown) => void,
): Promise<{ statusCode: number; body: any; headers: any }> {
  let opts: { method?: string; headers?: Record<string, string>; body?: any } = {}
  let cb = callback
  if (typeof options === 'function') {
    cb = options
    opts = {}
  } else if (options) {
    opts = options
  }
  const p = new Promise<{ statusCode: number; body: any; headers: any }>((resolve, reject) => {
    nodeHttpRequest(url, opts, (err, resp) => {
      if (err) reject(err)
      else resolve(resp!)
    }, requests, isDisposed)
  })
  if (cb) {
    void p.then(
      (resp) => { if (!isDisposed()) return cb!(null, resp) },
      (err) => { if (!isDisposed()) return cb!(err) },
    ).catch(report)
    // callback 路径已交付错误，避免仅用 callback 时出现 unhandledRejection
    p.catch(() => {})
  }
  return p
}

function createRestrictedRequire(parentRequire: NodeRequire) {
  return (id: string) => {
    if (BLOCKED_REQUIRE.has(id) || id.startsWith('fs') || id.includes('child_process')) {
      throw new Error(`沙箱禁止 require('${id}')`)
    }
    // 仅允许少量加密/工具库
    if (id === 'crypto' || id === 'node:crypto' || id === 'buffer' || id === 'node:buffer' || id === 'url' || id === 'node:url') {
      return parentRequire(id)
    }
    throw new Error(`沙箱禁止 require('${id}')`)
  }
}

function createLxUtils() {
  return {
    buffer: {
      from: (...args: any[]) => Buffer.from(...(args as [any])),
      bufToString: (buf: Buffer | string, format?: BufferEncoding) => {
        if (typeof buf === 'string') return Buffer.from(buf, 'binary').toString(format || 'utf8')
        return Buffer.from(buf).toString(format || 'utf8')
      },
    },
    crypto: {
      // 对齐洛雪桌面端 userApi preload 实现
      aesEncrypt(buffer: any, mode: string, key: any, iv: any) {
        const cipher = createCipheriv(mode, key, iv)
        return Buffer.concat([cipher.update(buffer), cipher.final()])
      },
      rsaEncrypt(buffer: any, key: any) {
        const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
        const padded = Buffer.concat([Buffer.alloc(Math.max(0, 128 - buf.length)), buf])
        return publicEncrypt({ key, padding: constants.RSA_NO_PADDING }, padded)
      },
      randomBytes(size: number) {
        return randomBytes(size)
      },
      md5(str: string) {
        return createHash('md5').update(String(str)).digest('hex')
      },
    },
    zlib: {
      inflate: (buf: Buffer) => inflateAsync(buf),
      deflate: (data: Buffer) => deflateAsync(data),
    },
  }
}

export async function createLxSourceRuntime(
  localPath: string,
  expectedMtime: number,
  config: RuntimeConfig,
  onLog: (entry: SourceLogEntry) => void,
  onBackgroundError: (error: unknown) => void,
) {
  if (isMainThread) throw new Error('音源内核只能在 Worker 内执行')
  if (statSync(localPath).mtimeMs !== expectedMtime) throw sourceError('SOURCE_VERSION_CHANGED', '音源文件版本已变化')
  const code = readFileSync(localPath, 'utf8')
  if (statSync(localPath).mtimeMs !== expectedMtime) throw sourceError('SOURCE_VERSION_CHANGED', '音源文件版本已变化')
  if (code.length > 2 * 1024 * 1024) {
    throw new Error('音源脚本过大，拒绝加载')
  }

  const handlers: Array<(payload: any) => any> = []
  const updateAlerts: string[] = []
  let updateInfo: SourceUpdateInfo | null = null
  let platforms: string[] = []
  let qualityMap: Record<string, string[]> = {}
  let disposed = false
  let didInit = false
  let resolveInit: (() => void) | null = null
  const initPromise = new Promise<void>((resolve) => {
    resolveInit = resolve
  })
  const timers = new Set<NodeJS.Timeout>()
  const requests = new Set<ReturnType<typeof httpRequest>>()
  const emitSourceLog = (level: SourceLogLevel, ...args: unknown[]) => onLog({ level, message: formatSourceLogArgs(args).slice(0, 4000) })
  const report = (error: unknown) => onBackgroundError(error)
  const dispose = () => {
    if (disposed) return
    disposed = true
    handlers.length = 0
    for (const timer of timers) safeClear(timer)
    for (const req of requests) req.destroy()
    requests.clear()
  }

  const ingestUpdateHints = (...args: unknown[]) => {
    for (const arg of args) {
      updateInfo = mergeSourceUpdateInfo(updateInfo, parseSourceUpdateHint(arg))
    }
    if (args.length > 1) {
      updateInfo = mergeSourceUpdateInfo(updateInfo, parseSourceUpdateHint(formatSourceLogArgs(args)))
    }
  }

  const EVENT_NAMES = {
    request: 'request',
    inited: 'inited',
    updateAlert: 'updateAlert',
  }

  const trackTimer = (id: NodeJS.Timeout) => {
    if (disposed) {
      clearTimeout(id)
      return id
    }
    if (timers.size >= MAX_TIMERS) {
      clearTimeout(id)
      throw new Error('沙箱定时器数量超限')
    }
    timers.add(id)
    return id
  }

  const safeSetTimeout = (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const id = setTimeout(() => {
      timers.delete(id)
      if (!disposed) fn(...args)
    }, ms)
    return trackTimer(id)
  }
  const safeSetInterval = (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const id = setInterval(() => {
      if (disposed) {
        clearInterval(id)
        timers.delete(id)
        return
      }
      fn(...args)
    }, ms)
    return trackTimer(id)
  }
  const safeClear = (id: any) => {
    clearTimeout(id)
    clearInterval(id)
    timers.delete(id)
  }

  const failLoad = (message: string): never => {
    for (const t of timers) safeClear(t)
    dispose()
    const err = new Error(message) as Error & { updateInfo?: SourceUpdateInfo | null }
    err.updateInfo = updateInfo
    throw err
  }

  const parentRequire = createRequire(import.meta.url)
  const scriptInfo = parseScriptHeader(code)
  const lx = {
    EVENT_NAMES,
    env: 'desktop',
    // 自定义源 API 版本（与洛雪桌面端一致，不是应用版本号）
    version: '2.0.0',
    currentScriptInfo: scriptInfo,
    utils: createLxUtils(),
    request: (url: string, options?: any, callback?: any) => lxRequest(url, options, callback, requests, () => disposed, report),
    on(name: string, fn: (payload: any) => any) {
      if (name === EVENT_NAMES.request) handlers.push(fn)
      return Promise.resolve()
    },
    send(name: string, payload: any) {
      if (name === EVENT_NAMES.inited) {
        didInit = true
        const sources = payload?.sources || payload?.init?.sources || {}
        const srcObj = sources.sources || sources
        platforms = Object.keys(srcObj || {}).filter((k) => k && typeof (srcObj as any)[k] === 'object')
        qualityMap = {}
        for (const [k, v] of Object.entries(srcObj || {}) as Array<[string, any]>) {
          if (!v || typeof v !== 'object') continue
          qualityMap[k] = v?.qualitys || ['128k']
        }
        if (payload?.init?.sources) {
          platforms = Object.keys(payload.init.sources)
          for (const [k, v] of Object.entries(payload.init.sources) as Array<[string, any]>) {
            qualityMap[k] = v?.qualitys || ['128k']
          }
        }
        resolveInit?.()
      }
      // updateAlert：记录供检测展示（如脚本版本过旧）
      if (name === EVENT_NAMES.updateAlert) {
        ingestUpdateHints(payload)
        const text = String(payload?.log || payload?.message || payload || '').trim()
        if (text) updateAlerts.push(text)
        else if (updateInfo?.description) updateAlerts.push(updateInfo.description)
        else if (updateInfo?.version) updateAlerts.push(`发现新版本 v${updateInfo.version}`)
        emitSourceLog('warn', 'updateAlert', text || payload)
      }
      return Promise.resolve()
    },
  }

  const sandbox: Record<string, any> = {
    console: {
      log: (...a: any[]) => {
        ingestUpdateHints(...a)
        emitSourceLog('log', ...a)
      },
      warn: (...a: any[]) => {
        ingestUpdateHints(...a)
        emitSourceLog('warn', ...a)
      },
      error: (...a: any[]) => {
        ingestUpdateHints(...a)
        emitSourceLog('error', ...a)
      },
      info: (...a: any[]) => {
        ingestUpdateHints(...a)
        emitSourceLog('info', ...a)
      },
      group: () => {},
      groupEnd: () => {},
    },
    setTimeout: safeSetTimeout,
    clearTimeout: safeClear,
    setInterval: safeSetInterval,
    clearInterval: safeClear,
    Buffer,
    URL,
    module: { exports: {} },
    exports: {},
    require: createRestrictedRequire(parentRequire),
  }
  sandbox.globalThis = sandbox
  sandbox.global = sandbox
  sandbox.globalThis.lx = lx
  sandbox.lx = lx

  let pendingPayload: any
  const invoke = new Script('globalThis.__miyinInvoke()', { filename: 'miyin-invoke' })
  Object.defineProperty(sandbox, '__miyinInvoke', {
    value: () => { const payload = pendingPayload; pendingPayload = undefined; return handlers[0]!(payload) },
    writable: false, configurable: false,
  })
  const script = new Script(code, { filename: localPath })
  const context = createContext(sandbox, { name: `miyin-source:${localPath}` })
  try {
    script.runInContext(context, { timeout: config.loadMs, breakOnSigint: true })
  } catch (err: any) {
    for (const t of timers) safeClear(t)
    dispose()
    if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      const timeoutErr = sourceError('SOURCE_SYNC_TIMEOUT', '音源脚本初始化超时（疑似死循环）') as Error & {
        updateInfo?: SourceUpdateInfo | null
      }
      timeoutErr.updateInfo = updateInfo
      throw timeoutErr
    }
    if (err && typeof err === 'object') {
      ;(err as Error & { updateInfo?: SourceUpdateInfo | null }).updateInfo = updateInfo
    }
    throw err
  }

  // 部分音源（如花）会先请求远端配置再异步 send(inited)
  if (!didInit) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = await Promise.race([
      initPromise.then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), config.initMs) }),
    ]).finally(() => { if (timer) clearTimeout(timer) })
    if (timedOut && !didInit) {
      failLoad(`音源初始化超时（${config.initMs}ms 内未发送 inited）`)
    }
  }

  if (!didInit) {
    failLoad('音源未完成初始化（未发送 inited）')
  }
  if (!handlers.length) {
    failLoad('音源未注册 musicUrl 处理函数')
  }
  if (!platforms.length) {
    platforms = ['wy', 'kw', 'kg', 'tx', 'mg']
    qualityMap = Object.fromEntries(platforms.map((p) => [p, ['128k', '320k']]))
  }

  async function getMusicUrl(platform: string, musicInfo: Record<string, any>, quality: string, syncMs: number) {
    if (disposed) throw new Error('音源已释放')
    if (!handlers.length) throw new Error('音源未注册 musicUrl 处理函数')
    const info = { type: quality, musicInfo }
    try {
      pendingPayload = { action: 'musicUrl', source: platform, info }
      const ret = await invoke.runInContext(context, { timeout: syncMs })
      let url: string | undefined
      if (typeof ret === 'string' && ret.startsWith('http')) url = ret
      else if (ret?.url) url = ret.url
      if (!url) throw new Error('未能获取播放地址')
      return url
    } catch (err: any) {
      if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw sourceError('SOURCE_SYNC_TIMEOUT', '音源取链同步执行超时（疑似死循环）')
      throw err
    } finally {
      pendingPayload = undefined
    }
  }
  return {
    get platforms() { return platforms },
    get qualityMap() { return qualityMap },
    get updateAlerts() { return updateAlerts },
    get updateInfo() { return updateInfo },
    getMusicUrl,
    dispose,
  }
}
