#!/usr/bin/env node
/**
 * 飞牛 Native 入口：Nitro 监听本机 TCP，Unix Socket 反向代理到网关。
 * 当前 Nuxt/Nitro 运行时未稳定暴露 NITRO_UNIX_SOCKET，故用此包装。
 * better-sqlite3@13+ 通过包内 prebuilds/ 按 platform+arch 自动加载（胖包双架构）。
 */
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, unlinkSync, chmodSync, mkdirSync, readFileSync, writeFileSync, renameSync, realpathSync, readdirSync, lstatSync, linkSync, readlinkSync } from 'node:fs'
import { createHmac, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SOCKET_PATH = process.env.SOCKET_PATH || process.env.NITRO_UNIX_SOCKET || ''
const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT || process.env.NITRO_PORT || 18980)
const READY_PATH = `${(process.env.NUXT_APP_BASE_URL || process.env.GATEWAY_PREFIX || '/app/miyin/').replace(/\/+$/, '')}/api/health`
const ENTRY = realpathSync(fileURLToPath(import.meta.url))
const SERVER_ENTRY = join(__dirname, '.output', 'server', 'index.mjs')
const NITRO_ENTRY = existsSync(SERVER_ENTRY) ? realpathSync(SERVER_ENTRY) : SERVER_ENTRY
const STATE_FILE = process.env.TRIM_PKGVAR ? join(process.env.TRIM_PKGVAR, 'app.pid') : ''
const GRACE_MS = 5000
const REAP_MS = 2000
const STATE_KEYS = ['version', 'supervisorPid', 'supervisorStart', 'nitroPid', 'nitroPgid', 'nitroStart', 'bootId', 'entry', 'nitroEntry', 'instanceId', 'socketPath', 'socketDev', 'socketIno', 'ready']

function processInfo(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/)
    return { state: fields[0], ppid: Number(fields[1]), pgid: Number(fields[2]), session: Number(fields[3]), start: fields[19] }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null
    throw error
  }
}

function bootId() {
  return process.platform === 'linux' ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() : ''
}

function running(pid) {
  if (process.platform === 'linux') {
    const info = processInfo(pid)
    return info && info.state !== 'Z' && info.state !== 'X'
  }
  try { process.kill(pid, 0); return true } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

function groupMembers(pgid) {
  return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    const info = processInfo(name)
    return info && info.pgid === pgid && info.state !== 'Z' && info.state !== 'X'
      ? [{ pid: Number(name), ...info }] : []
  })
}

function groupRunning(pgid) {
  if (process.platform === 'linux') return groupMembers(pgid).length > 0
  // macOS 的孤儿僵尸组可能对 kill(0) 返回 EPERM；僵尸已不能执行任务。
  const result = spawnSync('ps', ['-o', 'stat=', '-g', String(pgid)], { encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status === 1 && !result.stdout.trim()) return false
  if (result.status !== 0) throw new Error('无法核验进程组存活状态')
  return result.stdout.trim().split(/\s+/).some((state) => state && !state.startsWith('Z') && !state.startsWith('X'))
}

function signalGroup(pgid, signal) {
  try { process.kill(-pgid, signal) } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

async function waitUntil(check, timeout) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() >= deadline) return false
    await delay(50)
  }
  return true
}

function readState() {
  if (!STATE_FILE || !existsSync(STATE_FILE)) return null
  const raw = readFileSync(STATE_FILE, 'utf8')
  const lines = raw.trimEnd().split('\n')
  const state = {}
  for (const line of lines.slice(1)) {
    const at = line.indexOf('=')
    const key = line.slice(0, at)
    if (at < 1 || !STATE_KEYS.includes(key) || key in state) throw new Error('生命周期状态格式无效，拒绝停止未知进程')
    state[key] = line.slice(at + 1)
  }
  if (lines.length !== STATE_KEYS.length + 1 || STATE_KEYS.some((key) => !(key in state))
    || state.version !== '1' || lines[0] !== state.supervisorPid
    || !['supervisorPid', 'nitroPid', 'nitroPgid'].every((key) => /^[1-9]\d*$/.test(state[key]) && Number.isSafeInteger(Number(state[key])))
    || state.nitroPid !== state.nitroPgid || !/^[a-f0-9]{32}$/.test(state.instanceId)
    || state.entry !== ENTRY || state.nitroEntry !== NITRO_ENTRY
    || process.platform !== 'linux' || state.bootId !== bootId()
    || !/^\d+$/.test(state.supervisorStart) || !/^\d+$/.test(state.nitroStart)
    || !/^[01]$/.test(state.ready) || state.socketPath !== SOCKET_PATH
    || !((state.socketDev === '' && state.socketIno === '') || (/^\d+$/.test(state.socketDev) && /^\d+$/.test(state.socketIno)))) {
    throw new Error('生命周期状态身份无效，拒绝停止未知进程')
  }
  return { ...state, raw }
}

function processEntry(pid) {
  const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
  if (!args[1]) return ''
  try { return realpathSync(args[1].startsWith('/') ? args[1] : `/proc/${pid}/cwd/${args[1]}`) } catch { return '' }
}

function verifyGroup(state) {
  const pgid = Number(state.nitroPgid)
  if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === processInfo(process.pid)?.pgid) throw new Error('进程组身份无效，拒绝发信号')
  const members = groupMembers(pgid)
  for (const member of members) {
    let environment
    try { environment = readFileSync(`/proc/${member.pid}/environ`, 'utf8').split('\0') } catch (error) {
      if ((error.code === 'ENOENT' || error.code === 'ESRCH') && !running(member.pid)) continue
      throw error
    }
    if (member.session !== pgid
      || (member.pid === Number(state.nitroPid) && member.start !== state.nitroStart)
      || !environment.includes(`MIYIN_INSTANCE_ID=${state.instanceId}`)) {
      throw new Error('Nitro 进程组归属不明，拒绝停止未知进程')
    }
  }
  return members
}

function verifyState(state) {
  const supervisor = processInfo(state.supervisorPid)
  const supervisorAlive = supervisor && supervisor.state !== 'Z' && supervisor.state !== 'X'
  if (supervisorAlive && (supervisor.start !== state.supervisorStart
    || processEntry(state.supervisorPid) !== state.entry)) {
    throw new Error('supervisor 身份已过期，拒绝停止未知进程')
  }
  const members = verifyGroup(state)
  return { supervisorAlive, members }
}

function removeOwnedSocket(state) {
  if (!state?.socketPath || !state.socketDev || !state.socketIno) return
  try {
    const info = lstatSync(state.socketPath, { bigint: true })
    if (info.isSocket() && String(info.dev) === state.socketDev && String(info.ino) === state.socketIno) unlinkSync(state.socketPath)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}

function removeOwnedState(raw, state) {
  if (!STATE_FILE || !existsSync(STATE_FILE) || readFileSync(STATE_FILE, 'utf8') !== raw) return false
  removeOwnedSocket(state)
  unlinkSync(STATE_FILE)
  return true
}

async function control(action) {
  const state = readState()
  if (!state) return action === '--stop' ? 0 : 1
  const initial = verifyState(state)
  if (action === '--status') return initial.supervisorAlive && initial.members.length && state.ready === '1' ? 0 : 1
  if (initial.supervisorAlive) process.kill(Number(state.supervisorPid), 'SIGTERM')
  else if (initial.members.length) signalGroup(Number(state.nitroPgid), 'SIGTERM')
  if (!await waitUntil(() => !groupRunning(Number(state.nitroPgid)), GRACE_MS + 1000)) {
    // supervisor 被意外终止时也必须重新核验，不能仅凭旧 PGID 发 KILL。
    if (readState()?.instanceId !== state.instanceId) throw new Error('停止期间实例状态已变化')
    if (verifyState(state).members.length) signalGroup(Number(state.nitroPgid), 'SIGKILL')
  }
  if (!await waitUntil(() => !groupRunning(Number(state.nitroPgid)), REAP_MS)) throw new Error('Nitro 进程组尚未回收，保留状态')
  if (!await waitUntil(() => !running(Number(state.supervisorPid)), 1000)) {
    if (readState()?.instanceId !== state.instanceId) throw new Error('停止期间实例状态已变化')
    if (verifyState(state).supervisorAlive) process.kill(Number(state.supervisorPid), 'SIGKILL')
    if (!await waitUntil(() => !running(Number(state.supervisorPid)), REAP_MS)) throw new Error('supervisor 尚未回收，保留状态')
  }
  const latest = readState()
  if (latest?.instanceId === state.instanceId) removeOwnedState(latest.raw, latest)
  return 0
}

async function waitReady(host, port, signal, instanceId, timeoutMs = 30000) {
  const start = Date.now()
  while (!signal.aborted) {
    const challenge = randomBytes(16).toString('hex')
    const expected = createHmac('sha256', instanceId).update(challenge).digest('hex')
    const connected = await new Promise((resolve) => {
      const request = httpRequest({ host, port, path: READY_PATH, signal, timeout: 1000, headers: { 'x-miyin-ready-challenge': challenge } }, (response) => {
        const valid = response.statusCode === 200 && response.headers['x-miyin-ready-proof'] === expected
        response.destroy()
        resolve(valid)
      })
      request.once('timeout', () => request.destroy())
      request.once('error', () => resolve(false))
      request.end()
    })
    if (connected) return
    if (Date.now() - start >= timeoutMs) throw new Error(`等待本次 Nitro 实例 ${port} 就绪超时`)
    await delay(100, undefined, { signal })
  }
  throw new Error('服务正在停止')
}

function startProxy(socketPath, port, signal) {
  mkdirSync(dirname(socketPath), { recursive: true })

  const proxy = createHttpServer((req, res) => {
    if (signal.aborted) {
      res.writeHead(503, { connection: 'close' })
      res.end('服务正在停止')
      return
    }
    const headers = { ...req.headers, host: `${HOST}:${port}` }
    // 网关可能发送带 /app/miyin 前缀的路径，也可能由反代剥离；Nitro 配置了 baseURL=/app/miyin/
    let targetPath = req.url || '/'
    if (!targetPath.startsWith('/app/miyin') && !targetPath.startsWith('/app/miyin/')) {
      targetPath = `/app/miyin${targetPath.startsWith('/') ? '' : '/'}${targetPath}`
    }
    const upstream = httpRequest(
      {
        host: HOST,
        port,
        path: targetPath,
        method: req.method,
        headers,
      },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers)
        up.pipe(res)
      },
    )
    upstream.on('error', (err) => {
      res.statusCode = 502
      res.end(String(err?.message || err))
    })
    req.pipe(upstream)
  })

  proxy.listen(socketPath, () => {
    try {
      chmodSync(socketPath, 0o777)
    } catch {
      /* ignore */
    }
    console.log(`[miyin] gateway socket listening: ${socketPath} -> ${HOST}:${port}`)
  })

  return proxy
}

// 0.5.5 的升级脚本曾用 --stop 误启动旧入口。这些实例没有 app.pid，
// 只识别同一用户、同一安装路径和已被升级替换的工作目录对应的完整父子链。
function legacyUpgradeProcess(pid) {
  try {
    const proc = `/proc/${pid}`
    if (lstatSync(proc).uid !== process.getuid()) return
    const info = processInfo(pid)
    if (!info || readFileSync(`${proc}/cmdline`, 'utf8') !== `node\0${ENTRY}\0--stop\0`) return
    if (readlinkSync(`${proc}/exe`) !== process.execPath) return
    const parent = readFileSync(`/proc/${info.ppid}/cmdline`, 'utf8').split('\0')
    if (parent.length !== 4 || !['bash', '/bin/bash'].includes(parent[0])
      || !parent[1].endsWith('/appcenter-downloads/miyin-0.5.5-tpk/cmd/main') || parent[2] !== 'stop') return
    const children = readFileSync(`${proc}/task/${pid}/children`, 'utf8').trim()
    if (!/^\d+$/.test(children)) return
    const child = Number(children)
    if (processInfo(child)?.ppid !== pid || processEntry(child) !== NITRO_ENTRY
      || readlinkSync(`/proc/${child}/cwd`) !== `${__dirname} (deleted)`) return
    return { pid, start: info.start, child }
  } catch (error) {
    if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error
  }
}

async function retireLegacyUpgrades() {
  if (process.platform !== 'linux' || !STATE_FILE || existsSync(STATE_FILE) || existsSync(SOCKET_PATH)) return
  const retiring = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const legacy = legacyUpgradeProcess(Number(name))
    if (!legacy || processInfo(legacy.pid)?.start !== legacy.start) continue
    try {
      process.kill(legacy.pid, 'SIGTERM')
      retiring.push(legacy.pid, legacy.child)
      console.log(`[miyin] 正在回收 0.5.5 升级遗留实例 ${legacy.pid}`)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  if (retiring.length && !await waitUntil(() => !retiring.some(running), GRACE_MS)) {
    throw new Error('等待旧版升级遗留实例退出超时')
  }
}

async function supervise() {
  if (!existsSync(SERVER_ENTRY)) throw new Error(`缺少 ${SERVER_ENTRY}，请先构建应用`)
  await retireLegacyUpgrades()
  const instanceId = randomBytes(16).toString('hex')
  const abort = new AbortController()
  let proxy
  let stopping
  let stateRaw = ''
  let childExited = false
  const child = spawn(process.execPath, [NITRO_ENTRY], {
    cwd: __dirname,
    detached: true,
    env: {
      ...process.env,
      MIYIN_INSTANCE_ID: instanceId,
      HOST,
      PORT: String(PORT),
      NITRO_HOST: HOST,
      NITRO_PORT: String(PORT),
      NODE_ENV: 'production',
    },
    stdio: 'inherit',
  })
  const state = {
    version: '1', supervisorPid: process.pid,
    supervisorStart: process.platform === 'linux' ? processInfo(process.pid)?.start || '' : '',
    nitroPid: child.pid, nitroPgid: child.pid,
    nitroStart: process.platform === 'linux' ? processInfo(child.pid)?.start || '0' : '',
    bootId: bootId(), entry: ENTRY, nitroEntry: NITRO_ENTRY, instanceId,
    socketPath: SOCKET_PATH, socketDev: '', socketIno: '', ready: '0',
  }

  function persistState() {
    if (!STATE_FILE) return
    if (stateRaw && (!existsSync(STATE_FILE) || readFileSync(STATE_FILE, 'utf8') !== stateRaw)) throw new Error('实例状态已变化，拒绝覆盖')
    if (Object.values(state).some((value) => /[\r\n]/.test(String(value)))) throw new Error('实例路径不能包含换行')
    mkdirSync(dirname(STATE_FILE), { recursive: true })
    const raw = `${process.pid}\n${STATE_KEYS.map((key) => `${key}=${state[key]}`).join('\n')}\n`
    const temporary = `${STATE_FILE}.${instanceId}.tmp`
    try {
      writeFileSync(temporary, raw, { mode: 0o600, flag: 'wx' })
      if (stateRaw) renameSync(temporary, STATE_FILE)
      else linkSync(temporary, STATE_FILE)
      stateRaw = raw
    } finally { if (existsSync(temporary)) unlinkSync(temporary) }
  }

  function stopGroup(signal) {
    if (process.platform === 'linux') {
      if (!verifyGroup(state).length) return
    } else if (!groupRunning(child.pid)) return
    signalGroup(child.pid, signal)
  }

  function stop(code) {
    if (stopping) return stopping
    stopping = (async () => {
      abort.abort()
      // 监听句柄由进程退出关闭，避免 Node close() 自动删除后来替换的 socket 路径。
      if (proxy) proxy.closeAllConnections()
      if (child.pid) {
        stopGroup('SIGTERM')
        if (!await waitUntil(() => !groupRunning(child.pid), GRACE_MS)) stopGroup('SIGKILL')
        if (!await waitUntil(() => childExited && !groupRunning(child.pid), REAP_MS)) {
          console.error('[miyin] 进程组尚未回收，保留实例状态供外层清理')
          process.exit(1)
        }
      }
      if (stateRaw) removeOwnedState(stateRaw, state)
      else removeOwnedSocket(state)
      process.exit(code)
    })().catch((error) => { console.error(error); process.exit(1) })
    return stopping
  }

  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop(0) })
  child.once('error', (error) => { childExited = true; console.error(error); void stop(1) })
  child.once('exit', (code, signal) => {
    childExited = true
    console.error(`[miyin] Nitro 已退出 code=${code} signal=${signal}`)
    void stop(code || 1)
  })
  try {
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    persistState()
    await waitReady(HOST, PORT, abort.signal, instanceId)
    if (stopping) return
    if (SOCKET_PATH) {
      proxy = startProxy(SOCKET_PATH, PORT, abort.signal)
      proxy.once('listening', () => {
        try {
          const info = lstatSync(SOCKET_PATH, { bigint: true })
          if (!info.isSocket()) throw new Error('监听路径不再属于本实例')
          state.socketDev = String(info.dev)
          state.socketIno = String(info.ino)
          state.ready = stopping ? '0' : '1'
          persistState()
        } catch (error) { console.error(error); void stop(1) }
      })
      proxy.once('error', (error) => { console.error(error); void stop(1) })
    } else {
      state.ready = '1'
      persistState()
      console.log(`[miyin] Nitro 监听 http://${HOST}:${PORT}`)
    }
  } catch (error) {
    if (!stopping) { console.error(error); await stop(1) }
  }
}

try {
  if (process.argv[2] === '--stop' || process.argv[2] === '--status') process.exitCode = await control(process.argv[2])
  else await supervise()
} catch (error) {
  console.error(`[miyin] ${error.message}`)
  process.exitCode = 1
}
