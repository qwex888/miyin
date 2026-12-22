#!/usr/bin/env node
/**
 * 飞牛 Native 入口：Nitro 监听本机 TCP，Unix Socket 反向代理到网关。
 * 当前 Nuxt/Nitro 运行时未稳定暴露 NITRO_UNIX_SOCKET，故用此包装。
 * better-sqlite3@13+ 通过包内 prebuilds/ 按 platform+arch 自动加载（胖包双架构）。
 */
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createConnection } from 'node:net'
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

function corruptStateError(raw, message = '生命周期状态文件损坏，按陈旧残留处理') {
  const error = new Error(message)
  error.corruptState = true
  error.raw = raw
  return error
}

function readState() {
  if (!STATE_FILE || !existsSync(STATE_FILE)) return null
  const raw = readFileSync(STATE_FILE, 'utf8')
  if (!raw.trim()) throw corruptStateError(raw)
  const lines = raw.trimEnd().split('\n')
  // 0.5.4 及更早的 main 只写一行 PID；单行合法 PID 标记为旧格式，交由 control 单独核验。
  if (lines.length === 1 && /^[1-9]\d*$/.test(lines[0].trim())) {
    const legacyPid = Number(lines[0].trim())
    if (Number.isSafeInteger(legacyPid)) return { legacyPid, raw }
  }
  const state = {}
  for (const line of lines.slice(1)) {
    const at = line.indexOf('=')
    const key = line.slice(0, at)
    if (at < 1 || !STATE_KEYS.includes(key) || key in state) throw corruptStateError(raw)
    state[key] = line.slice(at + 1)
  }
  // 行数或字段缺失通常是写入中断/截断产生的残缺文件，按损坏残留处理，不据此向任何进程发信号。
  if (lines.length !== STATE_KEYS.length + 1 || STATE_KEYS.some((key) => !(key in state))) throw corruptStateError(raw)
  // 字段值/身份不一致仍按原策略拒绝，防止篡改状态后终止无关进程。
  if (state.version !== '1' || lines[0] !== state.supervisorPid
    || !['supervisorPid', 'nitroPid', 'nitroPgid'].every((key) => /^[1-9]\d*$/.test(state[key]) && Number.isSafeInteger(Number(state[key])))
    || state.nitroPid !== state.nitroPgid || !/^[a-f0-9]{32}$/.test(state.instanceId)
    || state.entry !== ENTRY || state.nitroEntry !== NITRO_ENTRY
    || process.platform !== 'linux' || !/^[a-f0-9-]+$/.test(state.bootId)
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

// 状态文件写入于上一次启动。重启后记录的进程不可能仍存活，可安全清理；
// 但若记录的身份仍与本机现存进程吻合（bootId 被篡改或自身不一致），继续拒绝。
function staleStateFromPreviousBoot(state) {
  if (state.bootId === bootId()) return false
  const supervisor = processInfo(Number(state.supervisorPid))
  if (supervisor && supervisor.start === state.supervisorStart) return false
  for (const member of groupMembers(Number(state.nitroPgid))) {
    if (member.start !== state.nitroStart) continue
    try {
      if (readFileSync(`/proc/${member.pid}/environ`, 'utf8').split('\0').includes(`MIYIN_INSTANCE_ID=${state.instanceId}`)) return false
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error
    }
  }
  return true
}

function readStateText() {
  if (!STATE_FILE || !existsSync(STATE_FILE)) return ''
  return readFileSync(STATE_FILE, 'utf8')
}

// 0.5.4 及更早由 main 在 server 目录执行 `node start.mjs`，app.pid 只写一行 PID。
// 只有 uid、命令、工作目录均能证明是本应用旧实例时才允许发信号。
function legacyMiyinProcess(pid) {
  try {
    if (lstatSync(`/proc/${pid}`).uid !== process.getuid()) return false
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
    if (args.length !== 3 || !/(^|\/)node$/.test(args[0]) || args[1] !== 'start.mjs') return false
    const cwd = readlinkSync(`/proc/${pid}/cwd`)
    const serverDir = dirname(ENTRY)
    return cwd === serverDir || cwd === `${serverDir} (deleted)`
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return false
    throw error
  }
}

async function stopLegacyProcess(pid) {
  try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
  if (!await waitUntil(() => !running(pid), GRACE_MS)) {
    try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
    if (!await waitUntil(() => !running(pid), REAP_MS)) throw new Error('旧版实例尚未退出，保留状态')
  }
}

function socketInUse(socketPath) {
  return new Promise((resolve) => {
    const connection = createConnection(socketPath)
    let settled = false
    const finish = (busy) => {
      if (settled) return
      settled = true
      connection.destroy()
      resolve(busy)
    }
    connection.setTimeout(300, () => finish(true))
    connection.once('connect', () => finish(true))
    connection.once('error', (error) => {
      finish(!['ECONNREFUSED', 'ENOENT', 'ENOTSOCK'].includes(error.code))
    })
  })
}

// 只清理确定无监听者的套接字文件；非套接字路径、仍在监听的占用一律保留。
async function removeDeadSocket(socketPath) {
  if (!socketPath) return 'absent'
  let info
  try {
    info = lstatSync(socketPath)
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent'
    throw error
  }
  if (!info.isSocket()) return 'unmanaged'
  if (await socketInUse(socketPath)) return 'busy'
  try { unlinkSync(socketPath) } catch (error) { if (error.code !== 'ENOENT') throw error }
  console.log(`[miyin] 已清理失效套接字 ${socketPath}`)
  return 'removed'
}

function unlinkStateIfRaw(raw) {
  if (!STATE_FILE || !existsSync(STATE_FILE) || readFileSync(STATE_FILE, 'utf8') !== raw) return false
  unlinkSync(STATE_FILE)
  return true
}

function portInUse(host, port) {
  return new Promise((resolve) => {
    const connection = createConnection({ host, port })
    let settled = false
    const finish = (busy) => {
      if (settled) return
      settled = true
      connection.destroy()
      resolve(busy)
    }
    connection.setTimeout(500, () => finish(false))
    connection.once('connect', () => finish(true))
    connection.once('error', () => finish(false))
  })
}

function processInstanceId(pid) {
  try {
    const environment = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    const entry = environment.find((item) => item.startsWith('MIYIN_INSTANCE_ID='))
    const value = entry ? entry.slice('MIYIN_INSTANCE_ID='.length) : ''
    return /^[a-f0-9]{32}$/.test(value) ? value : ''
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return ''
    throw error
  }
}

// 仅识别「同一安装目录 + 同 uid + 带本应用实例标记」的 Nitro 入口进程。
function orphanNitroInstance(pid) {
  try {
    if (lstatSync(`/proc/${pid}`).uid !== process.getuid()) return ''
    if (processEntry(pid) !== NITRO_ENTRY) return ''
    const cwd = readlinkSync(`/proc/${pid}/cwd`)
    if (cwd !== __dirname && cwd !== `${__dirname} (deleted)`) return ''
    return processInstanceId(pid)
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return ''
    throw error
  }
}

// 没有状态文件（例如用户按旧建议手工删过 app.pid）时仍可能残留上次的 Nitro 占着端口。
// 只有端口确实被占用、且占用进程能证明是本安装目录的 Nitro 整组实例时才回收，
// 其它占用者一律不碰，让原有启动失败路径继续生效。
async function reclaimOrphanNitro() {
  if (process.platform !== 'linux') return
  if (STATE_FILE && existsSync(STATE_FILE)) return
  if (!await portInUse(HOST, PORT)) return
  const groups = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === process.pid) continue
    const instanceId = orphanNitroInstance(pid)
    if (!instanceId) continue
    const members = groupMembers(pid)
    if (!members.length || members.some((member) => member.session !== pid || processInstanceId(member.pid) !== instanceId)) continue
    groups.push(pid)
  }
  if (!groups.length) return
  for (const pgid of groups) signalGroup(pgid, 'SIGTERM')
  const gone = () => groups.every((pgid) => !groupRunning(pgid))
  if (!await waitUntil(gone, GRACE_MS)) {
    for (const pgid of groups) if (groupRunning(pgid)) signalGroup(pgid, 'SIGKILL')
    if (!await waitUntil(gone, REAP_MS)) throw new Error('残留 Nitro 占用端口且未能回收')
  }
  console.log(`[miyin] 已回收无状态记录的残留实例: ${groups.join(',')}`)
}

// 重启会重建挂载点设备号，不能沿用 dev/ino 核验；且残留套接字已无监听者，可直接清理。
// 停止阶段只要确认已无本应用进程就必须清理状态元数据并成功退出，否则会阻断应用中心升级；
// 套接字路径上的未知占用（仍有监听者或并非套接字）保留现场，由下一次启动明确报错。
async function cleanupStaleState(state) {
  const latest = readState()
  if (!latest || latest.legacyPid || latest.raw !== state.raw || latest.instanceId !== state.instanceId) return false
  const socket = await removeDeadSocket(state.socketPath)
  if (!unlinkStateIfRaw(state.raw)) return false
  console.log('[miyin] 已清理上次启动遗留的生命周期状态')
  if (socket === 'busy' || socket === 'unmanaged') console.log(`[miyin] 套接字路径被未知占用，保留现场: ${state.socketPath}`)
  return true
}

// 损坏的状态文件无法证明任何进程归属：只隔离元数据，既不向进程发信号，也不删除未知文件。
function quarantineCorruptState(raw) {
  if (!STATE_FILE || !existsSync(STATE_FILE)) return true
  if (readFileSync(STATE_FILE, 'utf8') !== raw) return false
  const target = `${STATE_FILE}.corrupt.${Date.now()}`
  try {
    renameSync(STATE_FILE, target)
    console.log(`[miyin] 生命周期状态文件损坏，已隔离到 ${target}`)
    return true
  } catch (error) {
    console.error(`[miyin] 隔离损坏状态失败: ${error.message}`)
    return false
  }
}

async function control(action) {
  let state
  try {
    state = readState()
  } catch (error) {
    if (!error.corruptState) throw error
    if (action === '--status') return 1
    const socket = await removeDeadSocket(SOCKET_PATH)
    const quarantined = quarantineCorruptState(error.raw)
    if (socket === 'busy' || socket === 'unmanaged') console.log(`[miyin] 套接字路径被未知占用，保留现场: ${SOCKET_PATH}`)
    return quarantined ? 0 : 1
  }
  if (!state) return action === '--stop' ? 0 : 1
  if (state.legacyPid) {
    if (action === '--status') return running(state.legacyPid) && legacyMiyinProcess(state.legacyPid) ? 0 : 1
    if (running(state.legacyPid)) {
      if (!legacyMiyinProcess(state.legacyPid)) throw new Error('旧版遗留 PID 文件身份无效，拒绝停止未知进程')
      await stopLegacyProcess(state.legacyPid)
    }
    const socket = await removeDeadSocket(SOCKET_PATH)
    unlinkStateIfRaw(state.raw)
    console.log('[miyin] 已清理旧版遗留的 PID 状态')
    if (socket === 'busy' || socket === 'unmanaged') console.log(`[miyin] 套接字路径被未知占用，保留现场: ${SOCKET_PATH}`)
    return 0
  }
  if (state.bootId !== bootId()) {
    if (!staleStateFromPreviousBoot(state)) throw new Error('生命周期状态身份无效，拒绝停止未知进程')
    if (action === '--status') return 1
    return await cleanupStaleState(state) ? 0 : 1
  }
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
    const gatewayPrefix = '/app/miyin'
    const hasPrefix = targetPath === gatewayPrefix || targetPath.startsWith(`${gatewayPrefix}/`)
      || targetPath.startsWith(`${gatewayPrefix}?`)
    if (targetPath === gatewayPrefix) targetPath = `${gatewayPrefix}/`
    else if (targetPath.startsWith(`${gatewayPrefix}?`)) targetPath = `${gatewayPrefix}/${targetPath.slice(gatewayPrefix.length)}`
    else if (!hasPrefix) targetPath = `${gatewayPrefix}${targetPath.startsWith('/') ? '' : '/'}${targetPath}`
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

// 0.5.5 的升级脚本曾用 --stop 误启动旧入口（后续版本若有同类误用同样适用）。
// 这些实例没有 app.pid，只识别同一用户、同一安装路径和已被升级替换的工作目录对应的完整父子链。
function legacyUpgradeProcess(pid) {
  try {
    const proc = `/proc/${pid}`
    if (lstatSync(proc).uid !== process.getuid()) return
    const info = processInfo(pid)
    if (!info || readFileSync(`${proc}/cmdline`, 'utf8') !== `node\0${ENTRY}\0--stop\0`) return
    if (readlinkSync(`${proc}/exe`) !== process.execPath) return
    const parent = readFileSync(`/proc/${info.ppid}/cmdline`, 'utf8').split('\0')
    if (parent.length !== 4 || !['bash', '/bin/bash'].includes(parent[0])
      || !/\/appcenter-downloads\/miyin-[^/]+-tpk\/cmd\/main$/.test(parent[1]) || parent[2] !== 'stop') return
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
  if (SOCKET_PATH) {
    const socket = await removeDeadSocket(SOCKET_PATH)
    if (socket === 'busy') throw new Error(`套接字已被其它进程占用: ${SOCKET_PATH}`)
  }
  await reclaimOrphanNitro()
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
