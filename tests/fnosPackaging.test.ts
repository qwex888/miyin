import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')

describe('飞牛打包脚本一致性', () => {
  it('仓库内入口与打包副本保持一致（副本被 gitignore，缺失时校验构建脚本会重新拷贝）', () => {
    const script = read('packaging/fnos/scripts/build-fpk.sh')
    expect(script).toContain('cp "$ENTRY_SRC" "$SERVER_DIR/start.mjs"')
    let packed: string | null = null
    try {
      packed = read('packaging/fnos/miyin/app/server/start.mjs')
    } catch {
      packed = null
    }
    if (packed !== null) expect(packed).toBe(read('packaging/fnos/server-entry.mjs'))
  })

  it('build-fpk 不再用全盘 find 取产物，并校验本次构建刷新过 miyin.fpk', () => {
    const script = read('packaging/fnos/scripts/build-fpk.sh')
    expect(script).not.toMatch(/find "\$PACK_DIR" "\$ROOT" -maxdepth 2 -name 'miyin\.fpk'/)
    expect(script).toContain('rm -f "$PACK_DIR/miyin.fpk"')
    expect(script).toContain('[ ! "$FPK_SRC" -nt "$FPK_STAMP" ]')
  })

  it.skipIf(process.platform === 'win32')('shell 脚本语法有效', () => {
    for (const rel of [
      'packaging/fnos/miyin/cmd/main',
      'packaging/fnos/miyin/cmd/lib_config.sh',
      'packaging/fnos/miyin/cmd/install_init',
      'packaging/fnos/miyin/cmd/install_callback',
      'packaging/fnos/scripts/build-fpk.sh',
      'scripts/release.sh',
    ]) {
      expect(() => execFileSync('bash', ['-n', join(root, rel)], { stdio: 'pipe' })).not.toThrow()
    }
  })
})
