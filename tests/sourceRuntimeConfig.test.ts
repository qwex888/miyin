import { describe, expect, it } from 'vitest'
import { buildSync } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

describe('音源运行时配置', () => {
  it('无效配置回退默认值，重复读取只告警一次', () => {
    const built = buildSync({ entryPoints: [fileURLToPath(new URL('../server/services/sourceRuntimeProtocol.ts', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node' })
    const url = 'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0]!.text).toString('base64')
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `const {readRuntimeConfig}=await import(${JSON.stringify(url)});console.log(JSON.stringify([readRuntimeConfig(),readRuntimeConfig()]))`], {
      encoding: 'utf8', env: { ...process.env, MIYIN_SOURCE_SYNC_TIMEOUT_MS: 'NaN' },
    })
    expect(child.status, child.stderr).toBe(0)
    expect(JSON.parse(child.stdout).map((config: { syncMs: number }) => config.syncMs)).toEqual([3000, 3000])
    expect(child.stderr.match(/MIYIN_SOURCE_SYNC_TIMEOUT_MS 无效/g)).toHaveLength(1)
  })
})
