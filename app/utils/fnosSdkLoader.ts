/**
 * 飞牛 JS SDK 懒加载器：缓存单例、单次 ready 超时、失败后销毁重建并有限重试。
 * 独立于 Nuxt 运行时，便于在 node 测试环境验证重试与单例重建语义。
 */

export type TrimAppLike = {
  ready: () => unknown
  destroy?: () => void
  dispose?: () => void
}

export type TrimAppCtor<T extends TrimAppLike = TrimAppLike> = new (options?: { debug?: boolean }) => T

export type SdkLoaderOptions<T extends TrimAppLike> = {
  loadCtor: () => Promise<TrimAppCtor<T>>
  timeoutMs?: number
  retries?: number
  retryDelayMs?: number
  wait?: (ms: number) => Promise<void>
  onAttemptError?: (error: unknown, attempt: number) => void
}

export const FNOS_SDK_READY_TIMEOUT_MS = 15_000
export const FNOS_SDK_RETRIES = 2
export const FNOS_SDK_RETRY_DELAY_MS = 500

export function createSdkLoader<T extends TrimAppLike>(options: SdkLoaderOptions<T>) {
  const timeoutMs = options.timeoutMs ?? FNOS_SDK_READY_TIMEOUT_MS
  const retries = options.retries ?? FNOS_SDK_RETRIES
  const retryDelayMs = options.retryDelayMs ?? FNOS_SDK_RETRY_DELAY_MS
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let current: T | null = null

  function release() {
    if (!current) return
    const sdk = current
    current = null
    try {
      sdk.destroy?.()
      sdk.dispose?.()
    } catch {
      /* ignore */
    }
  }

  async function readyOnce(): Promise<T> {
    if (!current) {
      const Ctor = await options.loadCtor()
      current = new Ctor({ debug: false })
    }
    const sdk = current
    if (!sdk) throw new Error('飞牛 SDK 初始化失败')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`飞牛 SDK 初始化超时（${Math.round(timeoutMs / 1000)}s），请重试或到系统应用设置中操作`))
        }, timeoutMs)
        Promise.resolve(sdk.ready()).then(
          () => resolve(),
          (error) => reject(error),
        )
      })
    } finally {
      if (timer) clearTimeout(timer)
    }
    return sdk
  }

  async function get(): Promise<T> {
    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await readyOnce()
      } catch (error) {
        lastError = error
        options.onAttemptError?.(error, attempt + 1)
        release()
        if (attempt < retries) await wait(retryDelayMs * (attempt + 1))
      }
    }
    throw lastError instanceof Error ? lastError : new Error('飞牛 SDK 初始化失败')
  }

  return { get, release, peek: () => current }
}
