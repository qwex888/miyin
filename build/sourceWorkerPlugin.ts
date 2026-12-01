import { build } from 'esbuild'
import { dirname, resolve } from 'node:path'

/** 独立构建后作为资产交给 Nitro，避免线程反向依赖主服务 chunk。 */
export function sourceWorkerPlugin(entry: string) {
  const id = '\0miyin-source-worker-url'
  let reference: string
  return {
    name: 'miyin-source-worker',
    async buildStart(this: { emitFile: (asset: { type: 'asset'; fileName: string; source: string }) => string; addWatchFile: (path: string) => void }) {
      const result = await build({
        entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22',
        alias: { '#shared': resolve(dirname(entry), '../../shared') },
        metafile: true,
      })
      for (const input of Object.keys(result.metafile.inputs)) this.addWatchFile(resolve(input))
      reference = this.emitFile({ type: 'asset', fileName: 'workers/source-runtime.mjs', source: result.outputFiles[0]!.text })
    },
    resolveId(source: string) { if (source === '#miyin-source-worker-url') return id },
    load(source: string) {
      if (source !== id) return
      return `export default import.meta.ROLLUP_FILE_URL_${reference};`
    },
    resolveFileUrl({ referenceId, relativePath }: { referenceId: string; relativePath: string }) {
      // Nitro 的替换器最后将此标记变为原生 import.meta.url，避免全局基准串用。
      if (referenceId === reference) return `new URL(${JSON.stringify(relativePath)}, _import_meta_url_).href`
    },
  }
}
