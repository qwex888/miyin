import { describe, it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cases = ['直接同步', 'await续体', 'Promise回调', '定时器', '请求回调', 'then访问器', 'url访问器', '空闲后台', '宿主停顿', '取链后立即释放', '取链期间加载其他源']

describe.skipIf(process.platform === 'win32')('音源故障隔离（外部进程监督）', () => {
  for (const name of cases) {
    it(`${name}场景保持故障隔离`, async () => {
      const result = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, [
          fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url)),
          'run', 'tests/fixtures/sourceRuntimeIsolationCase.test.ts', '--maxWorkers=1', '--reporter=dot',
        ], {
          env: { ...process.env, MIYIN_ISOLATION_CASE: name },
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let output = ''
        const capture = (data: Buffer) => { output = (output + data.toString()).slice(-16000) }
        child.stdout.on('data', capture)
        child.stderr.on('data', capture)
        /**
         * 硬期限只用于回收「真的卡死」的子进程：
         * 子 vitest 启动约 1–2s，夹具自身超时 5.5s，满载时并发 4 个 worker
         * 会把启动与用例一起拖慢，8s 会被正常用例顶穿（曾误杀「then访问器」）。
         * 25s 仍能在卡死时回收，但不会把负载抖动当成隔离失效。
         */
        const timer = setTimeout(() => {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
          reject(new Error(`隔离子测试超过硬期限，已强制回收：${name}\n${output}`))
        }, 25000)
        child.once('error', (error) => { clearTimeout(timer); reject(error) })
        child.once('exit', (code) => {
          clearTimeout(timer)
          if (code === 0) resolve(output)
          else reject(new Error(`隔离子测试失败：${name}，退出码 ${code}\n${output}`))
        })
      })
      expect(result).toContain('1 passed')
    }, 30000)
  }
})
