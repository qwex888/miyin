import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const tempDirs: string[] = []
const initialManifest = 'appname=miyin\nversion=0.5.0\ndisplay_name=觅音\nchangelog=旧版说明\n'

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function release(
  unreleased: string,
  existingVersion = '',
  manifest = initialManifest,
  opts: {
    env?: Record<string, string>
    withFpkScript?: boolean
    fakePnpm?: boolean
    failBuild?: boolean
    allowFailure?: boolean
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'miyin-release-'))
  tempDirs.push(dir)
  const repo = join(dir, 'repo')
  const remote = join(dir, 'remote.git')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(join(repo, 'packaging/fnos/miyin'), { recursive: true })
  for (const name of ['release.sh', 'generate-release-notes.sh', 'changelog-entry.sh']) {
    copyFileSync(new URL(`../scripts/${name}`, import.meta.url), join(repo, 'scripts', name))
  }
  writeFileSync(join(repo, 'package.json'), '{"version":"0.5.0"}\n')
  writeFileSync(join(repo, 'packaging/fnos/miyin/manifest'), manifest)
  if (opts.withFpkScript) {
    mkdirSync(join(repo, 'packaging/fnos/scripts'), { recursive: true })
    const stub = join(repo, 'packaging/fnos/scripts/build-fpk.sh')
    const body = opts.failBuild
      ? '#!/usr/bin/env bash\necho "build-fpk|$(git rev-parse --short HEAD 2>/dev/null)|$(git tag -l v0.5.1)" >> "$PNPM_LOG"\nexit 1\n'
      : '#!/usr/bin/env bash\necho "build-fpk|$(git rev-parse --short HEAD 2>/dev/null)|$(git tag -l v0.5.1)" >> "$PNPM_LOG"\n'
    writeFileSync(stub, body)
    chmodSync(stub, 0o755)
  }
  let fakeBin = ''
  const pnpmLog = join(dir, 'pnpm.log')
  if (opts.fakePnpm) {
    fakeBin = join(dir, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    const fake = join(fakeBin, 'pnpm')
    writeFileSync(
      fake,
      '#!/usr/bin/env bash\necho "$*|$(git rev-parse --short HEAD 2>/dev/null)|$(git tag -l v0.5.1)" >> "$PNPM_LOG"\n',
    )
    chmodSync(fake, 0o755)
  }
  writeFileSync(join(repo, 'CHANGELOG.md'), `# 更新日志

## [Unreleased]

${unreleased}

${existingVersion}
## [0.5.0] - 2026-09-02

### Added

- 旧版本功能

[Unreleased]: https://github.com/qwex888/miyin/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/qwex888/miyin/compare/v0.4.3...v0.5.0
`)
  const env = {
    ...process.env,
    SKIP_CHECKS: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: '发版测试',
    GIT_AUTHOR_EMAIL: 'release@example.invalid',
    GIT_COMMITTER_NAME: '发版测试',
    GIT_COMMITTER_EMAIL: 'release@example.invalid',
    ...(opts.fakePnpm
      ? { PNPM_LOG: pnpmLog, PATH: `${fakeBin}:${process.env.PATH ?? ''}` }
      : {}),
    ...opts.env,
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' }).toString()
  git('init', '--quiet', '--initial-branch=main')
  git('init', '--quiet', '--bare', '--initial-branch=main', remote)
  git('remote', 'add', 'origin', remote)
  git('add', '.')
  git('commit', '--quiet', '-m', 'chore: 初始化发版测试')
  git('tag', 'v0.5.0')
  const initialHead = git('rev-parse', '--short', 'HEAD').trim()
  let runError: Error | null = null
  try {
    execFileSync('bash', ['scripts/release.sh', 'patch'], { cwd: repo, env, stdio: 'pipe' })
  } catch (err) {
    runError = err as Error
  }
  if (runError && !opts.allowFailure) throw runError
  const rawLog = opts.fakePnpm && existsSync(pnpmLog)
    ? readFileSync(pnpmLog, 'utf8').split('\n').filter(Boolean)
    : []
  return {
    manifest: readFileSync(join(repo, 'packaging/fnos/miyin/manifest'), 'utf8'),
    changelog: readFileSync(join(repo, 'CHANGELOG.md'), 'utf8'),
    committedManifest: runError ? '' : git('show', 'v0.5.1:packaging/fnos/miyin/manifest'),
    pnpmLog: rawLog.map((line) => line.split('|')[0]!),
    pnpmLogRecords: rawLog.map((line) => {
      const [cmd, head, tag] = line.split('|')
      return { cmd: cmd!, head: head!, tag: tag! }
    }),
    initialHead,
    head: git('rev-parse', '--short', 'HEAD').trim(),
    tags: git('tag', '-l').split('\n').filter(Boolean),
    remoteTags: git('ls-remote', '--tags', 'origin'),
    runError,
  }
}

// 这些用例每次都真实执行 git init/add/commit/tag/push 与 bash/node/python3 子进程，
// 在 `pnpm test` 的 forks 并行满载下，单条耗时会远超默认 20s 阈值而假失败。
// 显式放宽超时，保证「时间都花在等 CPU/子进程」时不会被误判为失败。
describe('发版时同步飞牛更新说明', { timeout: 120_000 }, () => {
  it('将当前版本的简短说明与版本号一起写入发版提交', () => {
    const result = release('### Added\n\n- 支持按专辑归档下载\n\n### Fixed\n\n- 修复试听切换失败')

    expect(result.manifest).toBe('appname=miyin\nversion=0.5.1\ndisplay_name=觅音\nchangelog=支持按专辑归档下载；修复试听切换失败。\n')
    expect(result.committedManifest).toBe(result.manifest)
    expect(result.changelog).toContain('## [0.5.1]')
  })

  it('清理格式和附注，仅保留去重后的前三条简短说明', () => {
    const result = release(`### Added

- **支持按专辑归档下载**（默认按专辑名建文件夹）（@贡献者, PR #24）
- **支持按专辑归档下载** (@contributor)
- 支持[试听进度拖动](https://example.com/player)；切换页面仍可播放
  - 内部实现细节
- 修复 \`iOS 15\` 页面白屏。改善旧设备兼容性 (PR #25)
- 优化音源更新提示
`)

    expect(result.manifest).toContain('changelog=支持按专辑归档下载；支持试听进度拖动；修复 iOS 15 页面白屏。\n')
  })

  it('限制过长说明并保持 manifest 为单行字段', () => {
    const result = release(`### Changed\n\n- ${'优化试听体验'.repeat(40)}`)
    const summary = result.manifest.split('\n').find(line => line.startsWith('changelog='))!.slice(10)

    expect(summary.length).toBeLessThanOrEqual(180)
    expect(summary).toMatch(/^优化试听体验.+…$/)
    expect(result.manifest.split('\n')).toHaveLength(initialManifest.split('\n').length)
  })

  it('清理格式时保留配置名、通配符和音质范围中的字面字符', () => {
    const result = release('### Changed\n\n- 支持 `AUTH_TOKEN` 和 `DOWNLOAD_DIR` 设置\n- 识别 *.flac 文件与 160~320 kbps 音质\n- *支持*自定义 MIYIN_DOWNLOAD_DIR')

    expect(result.manifest).toContain('changelog=支持 AUTH_TOKEN 和 DOWNLOAD_DIR 设置；识别 *.flac 文件与 160~320 kbps 音质；支持自定义 MIYIN_DOWNLOAD_DIR。\n')
  })

  it('按中文感叹号和问号提取首句后去重', () => {
    const result = release('### Added\n\n- 支持整专下载！支持试听。\n- 支持整专下载！支持归档。\n- 遇到歌单导入失败？现在可查看失败原因。\n- 优化试听进度条')

    expect(result.manifest).toContain('changelog=支持整专下载；遇到歌单导入失败；优化试听进度条。\n')
  })

  it('目标版本已存在时使用该版本说明，并补齐缺失的 changelog 字段', () => {
    const result = release(
      '### Added\n\n- 尚未发布的新功能',
      '## [0.5.1] - 2026-09-15\n\n### Fixed\n\n- 修复歌单导入失败\n',
      initialManifest.replace('changelog=旧版说明\n', ''),
    )

    expect(result.manifest).toContain('changelog=修复歌单导入失败。\n')
    expect(result.changelog.match(/^## \[0\.5\.1\]/gm)).toHaveLength(1)
    expect(result.manifest).not.toContain('尚未发布的新功能')
  })

  it.each(['', '### Changed'])('没有更新条目时写入维护说明（%s）', (body) => {
    const result = release(body)

    expect(result.manifest).toContain('changelog=维护版本更新。\n')
  })
})

describe('发版脚本不重复构建（R9）', { timeout: 120_000 }, () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')
  const releaseScript = read('../scripts/release.sh')
  const lines = releaseScript.split('\n')
  const buildIndexes = lines
    .map((line, idx) => (/^\s*pnpm build\b/.test(line) ? idx : -1))
    .filter((idx) => idx >= 0)

  it('整份 release.sh 只允许一处 pnpm build，且仅在 NEED_DEFAULT_BUILD=1 时执行', () => {
    expect(buildIndexes).toHaveLength(1)
    const idx = buildIndexes[0]!
    // 默认构建只作为「跳过签名 FPK」或「缺少 build-fpk.sh」的替代分支，由 NEED_DEFAULT_BUILD 汇总门控
    const ctx = lines.slice(Math.max(0, idx - 30), idx).join('\n')
    expect(ctx).toContain('NEED_DEFAULT_BUILD=1')
    expect(ctx).toContain('SKIP_SIGNED_FPK')
    expect(ctx).toContain('HAS_FPK_SCRIPT')
    expect(lines[idx - 2]).toContain('NEED_DEFAULT_BUILD')
  })

  it('build-fpk.sh 仍以网关 baseURL 构建，release.sh 只调用它一次', () => {
    const buildFpk = read('../packaging/fnos/scripts/build-fpk.sh')
    expect(buildFpk).toMatch(/NUXT_APP_BASE_URL=\/app\/miyin\/[^\n]*pnpm build/)
    expect(releaseScript.match(/bash packaging\/fnos\/scripts\/build-fpk\.sh/g)).toHaveLength(1)
  })

  it('签名包构建完成后提示 .output 为网关形态', () => {
    expect(releaseScript).toContain('本地 .output 当前为飞牛网关构建')
  })

  it('脏文件白名单与 git add 共用同一份 RELEASE_FILES 清单', () => {
    expect(releaseScript).toMatch(/RELEASE_FILES=\(([^)]+)\)/)
    const files = releaseScript.match(/RELEASE_FILES=\(([^)]+)\)/)![1]!.split(/\s+/).filter(Boolean)
    expect(files.sort()).toEqual(
      ['package.json', 'packaging/fnos/miyin/manifest', 'CHANGELOG.md', 'release_notes.md'].sort(),
    )
    expect(releaseScript).toContain('grep -Ev "^.. (${RELEASE_FILES_RE})$"')
    expect(releaseScript).toContain('git add "${RELEASE_FILES[@]}"')
    // 不再存在硬编码的第二份白名单 / git add 清单
    expect(releaseScript).not.toContain('grep -Ev \'^.. (package.json|')
    expect(releaseScript).not.toContain('git add package.json packaging/')
  })

  it('release.sh 语法检查通过（bash -n）', () => {
    const out = execFileSync('bash', ['-n', new URL('../scripts/release.sh', import.meta.url).pathname], {
      stdio: 'pipe',
    })
    expect(out.toString()).toBe('')
  })

  it('默认发版只跑 pnpm test，构建交给 build-fpk.sh 一次', () => {
    const result = release('### Fixed\n\n- 修复一项问题', '', initialManifest, {
      withFpkScript: true,
      fakePnpm: true,
      env: { SKIP_CHECKS: '0' },
    })
    expect(result.pnpmLog).toEqual(['test', 'build-fpk'])
  })

  it('跳过签名 FPK 时检测阶段仍会执行一次 pnpm build', () => {
    const result = release('### Fixed\n\n- 修复一项问题', '', initialManifest, {
      withFpkScript: true,
      fakePnpm: true,
      env: { SKIP_CHECKS: '0', SKIP_SIGNED_FPK: '1' },
    })
    expect(result.pnpmLog).toEqual(['test', 'build'])
  })

  it('构建/检测发生在 commit、tag、push 之前', () => {
    const result = release('### Fixed\n\n- 修复一项问题', '', initialManifest, {
      withFpkScript: true,
      fakePnpm: true,
      env: { SKIP_CHECKS: '0' },
    })
    // 测试与签名 FPK 构建执行时：HEAD 仍是发版前提交，且尚未打 tag
    expect(result.pnpmLogRecords).toHaveLength(2)
    for (const rec of result.pnpmLogRecords) {
      expect(rec.head).toBe(result.initialHead)
      expect(rec.tag).toBe('')
    }
    // 全部通过后才产生 release 提交并推送 tag
    expect(result.head).not.toBe(result.initialHead)
    expect(result.tags).toContain('v0.5.1')
    expect(result.remoteTags).toContain('refs/tags/v0.5.1')
  })

  it('签名 FPK 构建失败时不提交、不打 tag、不推送', () => {
    const result = release('### Fixed\n\n- 修复一项问题', '', initialManifest, {
      withFpkScript: true,
      fakePnpm: true,
      failBuild: true,
      allowFailure: true,
      env: { SKIP_CHECKS: '0' },
    })
    expect(result.runError).not.toBeNull()
    expect(result.head).toBe(result.initialHead)
    expect(result.tags).not.toContain('v0.5.1')
    expect(result.remoteTags).not.toContain('refs/tags/v0.5.1')
  })
})
