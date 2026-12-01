import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 与生产使用相同的独立构建方式；子隔离测试复用父测试产物。 */
export default async function setup() {
  if (process.env.MIYIN_SOURCE_WORKER_TEST_URL) return
  const root = fileURLToPath(new URL('../', import.meta.url))
  const outDir = mkdtempSync(join(tmpdir(), 'miyin-test-worker-'))
  await build({
    entryPoints: [join(root, 'server/services/sourceRuntimeWorker.ts')], bundle: true, platform: 'node', format: 'esm', target: 'node22',
    alias: { '#shared': join(root, 'shared') }, outfile: join(outDir, 'source-runtime.mjs'),
  })
  process.env.MIYIN_SOURCE_WORKER_TEST_URL = pathToFileURL(join(outDir, 'source-runtime.mjs')).href
  return () => { delete process.env.MIYIN_SOURCE_WORKER_TEST_URL; rmSync(outDir, { recursive: true, force: true }) }
}
