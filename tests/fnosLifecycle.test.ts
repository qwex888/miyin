import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = fileURLToPath(new URL('..', import.meta.url))
const fixtures: Array<{ dir: string; children: ChildProcess[]; pids: number[] }> = []

async function until(check: () => boolean, message: string, timeout = 10000) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message)
    await delay(30)
  }
}

function alive(pid: number) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      if (stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[0] === 'Z') return false
    }
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function fixture(mode = 'normal') {
  const dir = mkdtempSync('/tmp/miyin-fnos-')
  const current = { dir, children: [] as ChildProcess[], pids: [] as number[] }
  fixtures.push(current)
  const app = join(dir, 'app')
  const server = join(app, 'server')
  mkdirSync(join(server, '.output/server'), { recursive: true })
  mkdirSync(join(dir, 'var'))
  mkdirSync(join(dir, 'etc'))
  writeFileSync(join(server, 'start.mjs'), readFileSync(join(root, 'packaging/fnos/server-entry.mjs')))
  writeFileSync(join(server, '.output/server/index.mjs'), `
import { createServer, request } from 'node:http'
import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const mode = process.env.FIXTURE_MODE
const descendantCode = mode === 'normal' ? 'setInterval(() => {}, 1000)' : "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
const child = spawn(process.execPath, ['-e', descendantCode], { stdio: 'ignore', env: mode === 'foreign-member' ? { ...process.env, MIYIN_INSTANCE_ID: '未知实例' } : process.env })
child.unref()
writeFileSync(process.env.FIXTURE_CHILD, String(child.pid))
writeFileSync(process.env.FIXTURE_NITRO, String(process.pid))
if (mode === 'ignore' || mode === 'leader-exit') process.on('SIGTERM', () => {})
if (mode === 'fail') process.exit(7)
const server = createServer((req, res) => {
  const challenge = req.headers['x-miyin-ready-challenge']
  if (typeof challenge === 'string') res.setHeader('x-miyin-ready-proof', createHmac('sha256', process.env.MIYIN_INSTANCE_ID).update(challenge).digest('hex'))
  res.end('实例正常')
})
if (mode === 'slow-fail') setTimeout(() => process.exit(7), 500)
else if (mode === 'delayed-listen') setTimeout(() => server.listen(Number(process.env.PORT), '127.0.0.1'), 500)
else server.listen(Number(process.env.PORT), '127.0.0.1')
if (mode === 'leader-exit') process.on('SIGUSR1', () => process.exit(0))
`)
  const reservation = createServer()
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject)
    reservation.listen(0, '127.0.0.1', resolve)
  })
  const port = (reservation.address() as { port: number }).port
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  const state = join(dir, 'var/app.pid')
  const socket = join(app, 'app.sock')
  const env = {
    ...process.env,
    TRIM_APPDEST: app,
    TRIM_PKGVAR: join(dir, 'var'),
    TRIM_PKGETC: join(dir, 'etc'),
    TRIM_TEMP_LOGFILE: join(dir, 'error.log'),
    SESSION_SECRET: '生命周期测试密钥',
    SOCKET_PATH: socket,
    PORT: String(port),
    FIXTURE_MODE: mode,
    FIXTURE_CHILD: join(dir, 'child.pid'),
    FIXTURE_NITRO: join(dir, 'nitro.pid'),
  }
  const cmd = join(dir, 'cmd')
  mkdirSync(cmd)
  writeFileSync(join(cmd, 'lib_config.sh'), readFileSync(join(root, 'packaging/fnos/miyin/cmd/lib_config.sh')))
  writeFileSync(join(cmd, 'main'), readFileSync(join(root, 'packaging/fnos/miyin/cmd/main'), 'utf8').replace('INTERNAL_PORT=18980', `INTERNAL_PORT=${port}`))
  function launch(command = process.execPath, args = [join(server, 'start.mjs')]) {
    const child = spawn(command, args, { env, stdio: 'ignore' })
    current.children.push(child)
    if (child.pid) current.pids.push(child.pid)
    return child
  }
  async function shell(action: string) {
    const child = launch('bash', [join(cmd, 'main'), action])
    return await new Promise<number | null>((resolve) => child.on('exit', resolve))
  }
  async function ready() {
    await until(() => existsSync(socket) && existsSync(env.FIXTURE_CHILD), '等待临时服务启动超时')
    const nitro = Number(readFileSync(env.FIXTURE_NITRO, 'utf8'))
    const descendant = Number(readFileSync(env.FIXTURE_CHILD, 'utf8'))
    current.pids.push(nitro, descendant)
    // 后代写入标记后才检查信号，避免测试与 Node 初始化竞争。
    await delay(80)
    return { nitro, descendant }
  }
  return { dir, server, state, socket, env, launch, shell, ready }
}

afterEach(async () => {
  for (const item of fixtures.splice(0)) {
    for (const file of ['child.pid', 'nitro.pid']) {
      try { item.pids.push(Number(readFileSync(join(item.dir, file), 'utf8'))) } catch { /* 启动失败时标记可能尚未生成。 */ }
    }
    for (const pid of item.pids.reverse()) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 进程可能已经回收。 */ }
    }
    await Promise.all(item.children.map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    }))
    rmSync(item.dir, { recursive: true, force: true })
  }
})

describe.skipIf(process.platform === 'win32')('fnOS supervisor 生命周期', () => {
  it('应用中心停服后，升级前钩子直接返回且不再调用 main', () => {
    const dir = mkdtempSync('/tmp/miyin-fnos-upgrade-')
    try {
      copyFileSync(join(root, 'packaging/fnos/miyin/cmd/upgrade_init'), join(dir, 'upgrade_init'))
      writeFileSync(join(dir, 'main'), '#!/bin/sh\necho "$1" > main-called\n', { mode: 0o755 })
      execFileSync('bash', ['upgrade_init'], { cwd: dir, timeout: 3000 })
      expect(existsSync(join(dir, 'main-called'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('保留数据重装时空白向导不清空已有 AUTH_TOKEN，全新安装仍可开放模式', () => {
    const dir = mkdtempSync('/tmp/miyin-fnos-cfg-')
    try {
      const etc = join(dir, 'etc')
      const varDir = join(dir, 'var')
      const cmd = join(dir, 'cmd')
      mkdirSync(etc)
      mkdirSync(varDir)
      mkdirSync(cmd)
      writeFileSync(join(cmd, 'lib_config.sh'), readFileSync(join(root, 'packaging/fnos/miyin/cmd/lib_config.sh')))
      writeFileSync(join(cmd, 'install_callback'), readFileSync(join(root, 'packaging/fnos/miyin/cmd/install_callback')))
      const cfg = join(etc, 'miyin.env')
      const env = {
        ...process.env,
        TRIM_PKGETC: etc,
        TRIM_PKGVAR: varDir,
        TRIM_TEMP_LOGFILE: join(dir, 'error.log'),
        wizard_auth_token: '',
        wizard_download_mode: 'default',
        wizard_download_dir: '',
      }
      execFileSync('bash', [join(cmd, 'install_callback')], { env })
      const fresh = readFileSync(cfg, 'utf8')
      expect(fresh).toContain("AUTH_TOKEN=''\n")
      const secret = fresh.match(/^SESSION_SECRET='(.+)'$/m)![1]

      writeFileSync(cfg, fresh.replace("AUTH_TOKEN=''\n", "AUTH_TOKEN='p@ssw0rd-ok'\n"))
      execFileSync('bash', [join(cmd, 'install_callback')], { env })
      const reinstalled = readFileSync(cfg, 'utf8')
      expect(reinstalled).toContain("AUTH_TOKEN='p@ssw0rd-ok'\n")
      expect(reinstalled).toContain(`SESSION_SECRET='${secret}'\n`)
      expect(readFileSync(join(varDir, 'app.log'), 'utf8')).toContain('保留已有 AUTH_TOKEN')

      expect(() => execFileSync('bash', [join(cmd, 'install_callback')], {
        env: { ...env, wizard_auth_token: '123' },
        stdio: 'pipe',
      })).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('第二个启动失败不能覆盖或删除正在运行实例的身份文件', async () => {
    const f = await fixture()
    const first = f.launch()
    await f.ready()
    const original = readFileSync(f.state, 'utf8')
    const second = f.launch()
    await until(() => second.exitCode !== null, '第二个 supervisor 未退出')
    expect(second.exitCode).not.toBe(0)
    expect(alive(first.pid!)).toBe(true)
    expect(readFileSync(f.state, 'utf8')).toBe(original)
  })

  it('停止时不删除监听后被替换为未知占用的 socket 路径', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    await f.ready()
    unlinkSync(f.socket)
    writeFileSync(f.socket, '后来替换的未知占用')
    supervisor.kill('SIGTERM')
    await until(() => supervisor.exitCode !== null, '替换 socket 后未停止本实例')
    expect(readFileSync(f.socket, 'utf8')).toBe('后来替换的未知占用')
  })

  it('收到 TERM 后等待整组回收，再移除 socket 与状态', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    const started = Date.now()
    supervisor.kill('SIGTERM')
    await until(() => supervisor.exitCode !== null, 'supervisor 未完成停止')
    expect(alive(nitro)).toBe(false)
    expect(alive(descendant)).toBe(false)
    expect(existsSync(f.socket)).toBe(false)
    expect(existsSync(f.state)).toBe(false)
    expect(Date.now() - started).toBeLessThan(12000)
  })

  it('忽略 TERM 时在五秒宽限后升级 KILL，重复 TERM 不提前退出', async () => {
    const f = await fixture('ignore')
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    const started = Date.now()
    supervisor.kill('SIGTERM')
    await delay(100)
    supervisor.kill('SIGTERM')
    await delay(150)
    expect(supervisor.exitCode).toBe(null)
    expect(existsSync(f.socket)).toBe(true)
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request({ socketPath: f.socket, path: '/' }, (res) => { res.resume(); resolve(res.statusCode) }).on('error', reject).end()
    })
    expect(status).toBe(503)
    await until(() => supervisor.exitCode !== null, '忽略 TERM 的进程组未回收')
    expect(Date.now() - started).toBeGreaterThanOrEqual(4800)
    expect(alive(nitro)).toBe(false)
    expect(alive(descendant)).toBe(false)
  })

  it('Nitro 组长自然退出后仍回收留在进程组的后代', async () => {
    const f = await fixture('leader-exit')
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    process.kill(nitro, 'SIGUSR1')
    await until(() => supervisor.exitCode !== null, '自然退出后未结束 supervisor')
    expect(alive(descendant)).toBe(false)
    expect(existsSync(f.socket)).toBe(false)
  })

  it('Nitro 启动失败后回收其后代并返回失败', async () => {
    const f = await fixture('fail')
    const supervisor = f.launch()
    await until(() => supervisor.exitCode !== null, '启动失败后 supervisor 未退出')
    const descendant = Number(readFileSync(f.env.FIXTURE_CHILD, 'utf8'))
    expect(alive(descendant)).toBe(false)
    expect(supervisor.exitCode).not.toBe(0)
    expect(existsSync(f.state)).toBe(false)
  })

  it('状态写入失败时仍停止已创建的 Nitro，且不启动代理', async () => {
    const f = await fixture()
    mkdirSync(f.state)
    const supervisor = f.launch()
    await until(() => supervisor.exitCode !== null, '状态写入失败后 supervisor 未退出', 3000)
    expect(supervisor.exitCode).not.toBe(0)
    expect(existsSync(f.socket)).toBe(false)
    for (const file of [f.env.FIXTURE_NITRO, f.env.FIXTURE_CHILD]) {
      if (existsSync(file)) expect(alive(Number(readFileSync(file, 'utf8')))).toBe(false)
    }
  })

  it('未知占用的 socket 不得删除，代理启动失败后回收本实例', async () => {
    const f = await fixture()
    writeFileSync(f.socket, '无关占用')
    const supervisor = f.launch()
    await until(() => supervisor.exitCode !== null, '代理启动失败后未退出')
    expect(supervisor.exitCode).not.toBe(0)
    expect(readFileSync(f.socket, 'utf8')).toBe('无关占用')
    expect(alive(Number(readFileSync(f.env.FIXTURE_CHILD, 'utf8')))).toBe(false)
    expect(existsSync(f.state)).toBe(false)
  })

  it('端口被其它服务占用时仅回收本实例，不终止占用者', async () => {
    const f = await fixture()
    const unrelated = createServer((req, res) => res.end('无关服务'))
    await new Promise<void>((resolve, reject) => {
      unrelated.once('error', reject)
      unrelated.listen(Number(f.env.PORT), '127.0.0.1', resolve)
    })
    try {
      const supervisor = f.launch()
      await until(() => supervisor.exitCode !== null, '端口占用时未结束本实例')
      const body = await new Promise<string>((resolve, reject) => {
        request({ host: '127.0.0.1', port: Number(f.env.PORT) }, (res) => {
          let content = ''
          res.on('data', (data) => { content += data })
          res.on('end', () => resolve(content))
        }).on('error', reject).end()
      })
      expect(body).toBe('无关服务')
      expect(existsSync(f.socket)).toBe(false)
    } finally {
      await new Promise<void>((resolve) => unrelated.close(() => resolve()))
    }
  })

  it('本次 Nitro 尚未监听时，不得把占用端口的无关服务报告为就绪', async () => {
    const f = await fixture('delayed-listen')
    const unrelated = createServer((_, res) => res.end('无关服务'))
    await new Promise<void>((resolve) => unrelated.listen(Number(f.env.PORT), '127.0.0.1', resolve))
    let ready = false
    let exposed = false
    try {
      const supervisor = f.launch()
      await until(() => {
        if (existsSync(f.state) && readFileSync(f.state, 'utf8').includes('ready=1\n')) ready = true
        if (existsSync(f.socket)) exposed = true
        return supervisor.exitCode !== null
      }, '端口占用后未停止临时实例')
      expect(ready).toBe(false)
      expect(exposed).toBe(false)
      expect(unrelated.listening).toBe(true)
    } finally { await new Promise<void>((resolve) => unrelated.close(() => resolve())) }
  })

  it('以原子文本保存进程身份且保持 app.pid 首行兼容', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro } = await f.ready()
    expect(existsSync(f.state)).toBe(true)
    const state = readFileSync(f.state, 'utf8')
    expect(state.split('\n')[0]).toBe(String(supervisor.pid))
    expect(state).toContain(`nitroPid=${nitro}\n`)
    expect(state).toContain(`nitroPgid=${nitro}\n`)
    expect(state).toContain(`entry=${realpathSync(join(f.server, 'start.mjs'))}\n`)
    expect(state).toMatch(/instanceId=[a-f0-9]{32}\n/)
    if (process.platform === 'linux') {
      expect(state).toMatch(/supervisorStart=\d+\n/)
      expect(state).toMatch(/nitroStart=\d+\n/)
      expect(state).toMatch(/bootId=[a-f0-9-]+\n/)
    }
  })
})

describe.skipIf(process.platform !== 'linux')('fnOS shell 的 Linux 身份回收', () => {
  it.each(['0.5.5', '0.5.6', '0.5.8'])('升级后启动会回收 %s 停服脚本误拉起的旧服务', async (version) => {
    const f = await fixture()
    const legacy = join(f.dir, `appcenter-downloads/miyin-${version}-tpk/cmd`)
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'main'), 'node "$TRIM_APPDEST/server/start.mjs" --stop\nexit $?\n')
    const entry = join(f.server, 'start.mjs')
    const nitro = join(f.server, '.output/server/index.mjs')
    const currentEntry = readFileSync(entry)
    const currentNitro = readFileSync(nitro)
    writeFileSync(entry, `
import { spawn } from 'node:child_process'
const child = spawn(process.execPath, [process.env.TRIM_APPDEST + '/server/.output/server/index.mjs'], { cwd: process.env.TRIM_APPDEST + '/server' })
process.on('SIGTERM', () => child.kill('SIGTERM'))
child.on('exit', () => process.exit(0))
`)
    writeFileSync(nitro, `
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
createServer().listen(Number(process.env.PORT), '127.0.0.1', () => writeFileSync(process.env.FIXTURE_NITRO, String(process.pid)))
`)
    const oldShell = f.launch('bash', [join(legacy, 'main'), 'stop'])
    await until(() => existsSync(f.env.FIXTURE_NITRO), '旧服务未监听')
    const oldPid = Number(readFileSync(f.env.FIXTURE_NITRO, 'utf8'))
    rmSync(f.server, { recursive: true })
    mkdirSync(join(f.server, '.output/server'), { recursive: true })
    writeFileSync(entry, currentEntry)
    writeFileSync(nitro, currentNitro)
    expect(await f.shell('start')).toBe(0)
    await until(() => oldShell.exitCode !== null, '旧停服脚本未退出')
    expect(alive(oldPid)).toBe(false)
    expect(await f.shell('stop')).toBe(0)
  })

  it('绑定前 supervisor 被强杀时，外层停止不得删除未知 socket 占用', async () => {
    const f = await fixture('delayed-listen')
    writeFileSync(f.socket, '无关占用')
    const supervisor = f.launch()
    await until(() => existsSync(f.state) && existsSync(f.env.FIXTURE_NITRO), '等待实例身份超时')
    supervisor.kill('SIGKILL')
    await until(() => supervisor.signalCode !== null, 'supervisor 未退出')
    expect(await f.shell('stop')).toBe(0)
    expect(readFileSync(f.socket, 'utf8')).toBe('无关占用')
    expect(existsSync(f.state)).toBe(false)
  })

  it('重启后残留的上次启动状态与套接字可被清理并重新启动', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    for (const pid of [descendant, nitro, supervisor.pid!]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    await until(() => ![supervisor.pid, nitro, descendant].some(alive), '旧实例未退出')
    expect(existsSync(f.socket)).toBe(true)
    const old = readFileSync(f.state, 'utf8')
    const oldInstance = old.match(/^instanceId=(.+)$/m)![1]
    writeFileSync(f.state, old.replace(/^bootId=.*$/m, 'bootId=00000000-0000-0000-0000-000000000000'))
    expect(await f.shell('status')).toBe(3)
    expect(await f.shell('start')).toBe(0)
    expect(readFileSync(f.state, 'utf8')).not.toContain(`instanceId=${oldInstance}`)
    expect(await f.shell('status')).toBe(0)
    expect(await f.shell('stop')).toBe(0)
  })

  it('重启后清理过期状态时保留非套接字的未知占用', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    for (const pid of [descendant, nitro, supervisor.pid!]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    await until(() => ![supervisor.pid, nitro, descendant].some(alive), '旧实例未退出')
    unlinkSync(f.socket)
    writeFileSync(f.socket, '未知占用')
    const old = readFileSync(f.state, 'utf8')
    writeFileSync(f.state, old.replace(/^bootId=.*$/m, 'bootId=00000000-0000-0000-0000-000000000000'))
    expect(await f.shell('start')).not.toBe(0)
    expect(readFileSync(f.socket, 'utf8')).toBe('未知占用')
  })

  it('0.5.4 及更早遗留的失效单行 PID 与套接字可被清理并启动', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    for (const pid of [descendant, nitro, supervisor.pid!]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    await until(() => ![supervisor.pid, nitro, descendant].some(alive), '旧实例未退出')
    expect(existsSync(f.socket)).toBe(true)
    writeFileSync(f.state, '999999\n')
    expect(await f.shell('start')).toBe(0)
    expect(await f.shell('status')).toBe(0)
    expect(await f.shell('stop')).toBe(0)
  })

  it('无状态文件时残留的失效套接字不会阻断启动', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    for (const pid of [descendant, nitro, supervisor.pid!]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    await until(() => ![supervisor.pid, nitro, descendant].some(alive), '旧实例未退出')
    rmSync(f.state)
    expect(existsSync(f.socket)).toBe(true)
    expect(await f.shell('start')).toBe(0)
    expect(await f.shell('status')).toBe(0)
    expect(await f.shell('stop')).toBe(0)
  })

  it('无状态文件但残留本应用 Nitro 占用端口时可回收后启动', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    supervisor.kill('SIGKILL')
    await until(() => supervisor.signalCode !== null, 'supervisor 未退出')
    rmSync(f.state)
    expect(alive(nitro)).toBe(true)
    expect(await f.shell('start')).toBe(0)
    await until(() => !alive(nitro) && !alive(descendant), '残留 Nitro 未被回收')
    expect(await f.shell('status')).toBe(0)
    expect(await f.shell('stop')).toBe(0)
  })

  it('仍有监听者的套接字不得被抢占或删除', async () => {
    const f = await fixture()
    const holder = createNetServer()
    await new Promise<void>((resolve, reject) => {
      holder.once('error', reject)
      holder.listen(f.socket, resolve)
    })
    try {
      expect(await f.shell('start')).not.toBe(0)
      expect(holder.listening).toBe(true)
      expect(existsSync(f.socket)).toBe(true)
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()))
    }
  })

  it('正常停止也先核验组内成员身份，发现未知成员时拒绝杀组', async () => {
    const f = await fixture('foreign-member')
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    supervisor.kill('SIGTERM')
    await until(() => supervisor.exitCode !== null, 'supervisor 未报告身份核验失败')
    expect(supervisor.exitCode).not.toBe(0)
    expect(alive(nitro)).toBe(true)
    expect(alive(descendant)).toBe(true)
    expect(existsSync(f.state)).toBe(true)
  })

  it('shell 启动遇到延迟失败时不得提前报告成功', async () => {
    const f = await fixture('slow-fail')
    expect(await f.shell('start')).not.toBe(0)
    expect(existsSync(f.socket)).toBe(false)
  })

  it('shell 从相对入口启动后能够 status 和 stop', async () => {
    const f = await fixture()
    expect(await f.shell('start')).toBe(0)
    const { nitro } = await f.ready()
    expect(await f.shell('status')).toBe(0)
    expect(await f.shell('stop')).toBe(0)
    expect(alive(nitro)).toBe(false)
    expect(await f.shell('status')).toBe(3)
  })

  it('supervisor 提前退出后仍按状态回收本实例进程组，重复 stop 成功', async () => {
    const f = await fixture('ignore')
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    supervisor.kill('SIGKILL')
    await until(() => supervisor.signalCode !== null, '未回收临时 supervisor')
    expect(await f.shell('stop')).toBe(0)
    expect(alive(nitro)).toBe(false)
    expect(alive(descendant)).toBe(false)
    expect(existsSync(f.socket)).toBe(false)
    expect(existsSync(f.state)).toBe(false)
    expect(await f.shell('stop')).toBe(0)
  })

  it('supervisor 与组长先退出后，通过继承实例标记核验残留成员', async () => {
    const f = await fixture('leader-exit')
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    supervisor.kill('SIGKILL')
    await until(() => supervisor.signalCode !== null, '未回收临时 supervisor')
    process.kill(nitro, 'SIGKILL')
    await until(() => !alive(nitro), '未回收临时 Nitro')
    expect(await f.shell('stop')).toBe(0)
    expect(alive(descendant)).toBe(false)
  })

  it.each(['bootId', 'supervisorStart', 'nitroStart', 'instanceId', 'entry'])('过期 %s 不得终止无关进程', async (field) => {
    const f = await fixture('ignore')
    const supervisor = f.launch()
    const { nitro } = await f.ready()
    const state = readFileSync(f.state, 'utf8')
    const stale = field === 'instanceId' ? '0'.repeat(32) : field.endsWith('Start') ? '1' : '/过期身份'
    writeFileSync(f.state, state.replace(new RegExp(`^${field}=.*$`, 'm'), `${field}=${stale}`))
    expect(await f.shell('stop')).not.toBe(0)
    expect(alive(supervisor.pid!)).toBe(true)
    expect(alive(nitro)).toBe(true)
    expect(readFileSync(f.state, 'utf8')).toContain(`${field}=${stale}`)
  })

  it('旧 PID 文件与未知 socket 不允许触发进程扫描或删除', async () => {
    const f = await fixture()
    const unrelated = f.launch(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    writeFileSync(f.state, `${unrelated.pid}\n`)
    writeFileSync(f.socket, '无关占用')
    expect(await f.shell('stop')).not.toBe(0)
    expect(alive(unrelated.pid!)).toBe(true)
    expect(readFileSync(f.socket, 'utf8')).toBe('无关占用')
  })

  it('有效停止不影响独立进程组中的无关进程', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro } = await f.ready()
    const unrelated = f.launch(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    expect(await f.shell('stop')).toBe(0)
    expect(alive(nitro)).toBe(false)
    expect(alive(supervisor.pid!)).toBe(false)
    expect(alive(unrelated.pid!)).toBe(true)
  })

  it.each([
    ['空文件', '\n'],
    ['截断写入', '12345\nversion=1\nsupervisorPid=12345\nnitroPid=12346\n'],
    ['乱码', 'garbage-without-newline'],
  ])('状态文件损坏（%s）时停止可隔离残留并重新启动', async (_name, raw) => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    for (const pid of [descendant, nitro, supervisor.pid!]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    await until(() => ![supervisor.pid, nitro, descendant].some(alive), '旧实例未退出')
    const unrelated = f.launch(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    writeFileSync(f.state, raw)
    expect(await f.shell('status')).toBe(3)
    expect(await f.shell('stop')).toBe(0)
    expect(alive(unrelated.pid!)).toBe(true)
    expect(existsSync(f.state)).toBe(false)
    const quarantined = readdirSync(join(f.dir, 'var')).filter((name) => name.startsWith('app.pid.corrupt.'))
    expect(quarantined).toHaveLength(1)
    expect(readFileSync(join(f.dir, 'var', quarantined[0]), 'utf8')).toBe(raw)
    expect(await f.shell('start')).toBe(0)
    expect(await f.shell('status')).toBe(0)
    expect(await f.shell('stop')).toBe(0)
  })

  it('状态文件损坏且 socket 路径被未知占用时停止仍成功并保留占用现场', async () => {
    const f = await fixture()
    writeFileSync(f.state, 'garbage\n')
    writeFileSync(f.socket, '未知占用')
    expect(await f.shell('stop')).toBe(0)
    expect(existsSync(f.state)).toBe(false)
    expect(readFileSync(f.socket, 'utf8')).toBe('未知占用')
    expect(await f.shell('start')).not.toBe(0)
    expect(readFileSync(f.socket, 'utf8')).toBe('未知占用')
    expect(readFileSync(join(f.dir, 'var/app.log'), 'utf8')).toContain('启动失败')
  })

  it('陈旧状态遇未知 socket 文件占用时停止成功清理状态并保留占用现场', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    for (const pid of [descendant, nitro, supervisor.pid!]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    await until(() => ![supervisor.pid, nitro, descendant].some(alive), '旧实例未退出')
    unlinkSync(f.socket)
    writeFileSync(f.socket, '未知占用')
    const old = readFileSync(f.state, 'utf8')
    writeFileSync(f.state, old.replace(/^bootId=.*$/m, 'bootId=00000000-0000-0000-0000-000000000000'))
    expect(await f.shell('stop')).toBe(0)
    expect(existsSync(f.state)).toBe(false)
    expect(readFileSync(f.socket, 'utf8')).toBe('未知占用')
    expect(await f.shell('start')).not.toBe(0)
    expect(readFileSync(f.socket, 'utf8')).toBe('未知占用')
    expect(readFileSync(join(f.dir, 'var/app.log'), 'utf8')).toContain('启动失败')
  })

  it('陈旧状态遇仍在监听的 socket 时停止成功清理状态且不抢占监听者', async () => {
    const f = await fixture()
    const supervisor = f.launch()
    const { nitro, descendant } = await f.ready()
    for (const pid of [descendant, nitro, supervisor.pid!]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    await until(() => ![supervisor.pid, nitro, descendant].some(alive), '旧实例未退出')
    unlinkSync(f.socket)
    const holder = createNetServer()
    await new Promise<void>((resolve, reject) => {
      holder.once('error', reject)
      holder.listen(f.socket, resolve)
    })
    try {
      const old = readFileSync(f.state, 'utf8')
      writeFileSync(f.state, old.replace(/^bootId=.*$/m, 'bootId=00000000-0000-0000-0000-000000000000'))
      expect(await f.shell('stop')).toBe(0)
      expect(existsSync(f.state)).toBe(false)
      expect(holder.listening).toBe(true)
      expect(existsSync(f.socket)).toBe(true)
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()))
    }
  })

  it('0.5.4 失效单行 PID 遇未知 socket 占用时停止仍成功并保留现场', async () => {
    const f = await fixture()
    writeFileSync(f.state, '999999\n')
    writeFileSync(f.socket, '未知占用')
    expect(await f.shell('stop')).toBe(0)
    expect(existsSync(f.state)).toBe(false)
    expect(readFileSync(f.socket, 'utf8')).toBe('未知占用')
  })
})
