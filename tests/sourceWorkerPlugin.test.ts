import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { sourceWorkerPlugin } from '../build/sourceWorkerPlugin'

describe('音源 Worker 独立构建', () => {
  it('把独立构建的源码依赖登记到开发监听', async () => {
    const watched: string[] = []
    const entry = fileURLToPath(new URL('../server/services/sourceRuntimeWorker.ts', import.meta.url))
    await sourceWorkerPlugin(entry).buildStart.call({
      emitFile: () => '测试线程资产',
      addWatchFile: (path: string) => { watched.push(path) },
    })
    expect(watched).toContain(entry)
    expect(watched).toContain(fileURLToPath(new URL('../server/services/sourceRuntimeCore.ts', import.meta.url)))
  })
})
