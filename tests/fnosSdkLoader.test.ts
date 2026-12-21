import { describe, expect, it } from 'vitest'
import { createSdkLoader, type TrimAppLike } from '../app/utils/fnosSdkLoader'

class FakeSdk implements TrimAppLike {
  static created = 0
  static destroyed = 0
  static readyImpl: (instance: FakeSdk) => Promise<void> = async () => {}
  static readyCalls = 0

  id: number
  destroyed = false

  constructor(_options?: { debug?: boolean }) {
    this.id = ++FakeSdk.created
  }

  ready() {
    FakeSdk.readyCalls++
    return FakeSdk.readyImpl(this)
  }

  destroy() {
    this.destroyed = true
    FakeSdk.destroyed++
  }
}

function resetFake() {
  FakeSdk.created = 0
  FakeSdk.destroyed = 0
  FakeSdk.readyCalls = 0
  FakeSdk.readyImpl = async () => {}
}

describe('fnosSdkLoader', () => {
  it('首次 ready 失败时销毁单例，重试创建新实例并成功', async () => {
    resetFake()
    FakeSdk.readyImpl = async (sdk) => {
      if (sdk.id === 1) throw new Error('init failed')
    }
    const waits: number[] = []
    const loader = createSdkLoader<FakeSdk>({
      loadCtor: async () => FakeSdk,
      retryDelayMs: 10,
      wait: async (ms) => { waits.push(ms) },
    })
    const sdk = await loader.get()
    expect(sdk.id).toBe(2)
    expect(FakeSdk.created).toBe(2)
    expect(FakeSdk.destroyed).toBe(1)
    expect(waits).toEqual([10])
    expect(loader.peek()).toBe(sdk)
  })

  it('ready 超时后重建实例并重试成功', async () => {
    resetFake()
    FakeSdk.readyImpl = (sdk) => (sdk.id === 1 ? new Promise<void>(() => {}) : Promise.resolve())
    const loader = createSdkLoader<FakeSdk>({
      loadCtor: async () => FakeSdk,
      timeoutMs: 20,
      retries: 1,
      retryDelayMs: 1,
      wait: async () => {},
    })
    const sdk = await loader.get()
    expect(sdk.id).toBe(2)
    expect(FakeSdk.destroyed).toBe(1)
  })

  it('重试耗尽后抛出最后一次错误且不保留坏实例', async () => {
    resetFake()
    FakeSdk.readyImpl = async (sdk) => { throw new Error(`boom-${sdk.id}`) }
    const loader = createSdkLoader<FakeSdk>({
      loadCtor: async () => FakeSdk,
      retries: 2,
      retryDelayMs: 1,
      wait: async () => {},
    })
    await expect(loader.get()).rejects.toThrow('boom-3')
    expect(FakeSdk.created).toBe(3)
    expect(FakeSdk.destroyed).toBe(3)
    expect(loader.peek()).toBeNull()
  })

  it('成功后复用单例，release 后下次 get 重新创建', async () => {
    resetFake()
    const loader = createSdkLoader<FakeSdk>({
      loadCtor: async () => FakeSdk,
      retryDelayMs: 1,
      wait: async () => {},
    })
    const a = await loader.get()
    const b = await loader.get()
    expect(a).toBe(b)
    expect(FakeSdk.created).toBe(1)
    loader.release()
    expect(a.destroyed).toBe(true)
    expect(loader.peek()).toBeNull()
    const c = await loader.get()
    expect(c.id).toBe(2)
  })
})
