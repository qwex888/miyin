// 使用搬移后的生产产物、空库和合成音源验证真实 HTTP 隔离。
import { mkdtempSync, cpSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { request } from 'node:http'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

const root = mkdtempSync(join(tmpdir(), 'miyin-worker-production-'))
let child
let logs = ''
async function stopChild() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((done) => child.once('exit', done))
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
  await exited
  clearTimeout(timer)
}
try {
  const output = join(root, 'relocated')
  cpSync(resolve('.output'), output, { recursive: true })
  mkdirSync(join(root, 'data'))
  const socket = createServer()
  await new Promise((done) => socket.listen(0, '127.0.0.1', done))
  const port = socket.address().port
  await new Promise((done) => socket.close(done))
  const base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [join(output, 'server/index.mjs')], {
    cwd: root,
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: join(root, 'data'), DOWNLOAD_DIR: join(root, 'downloads'),
      AUTH_TOKEN: '', SESSION_SECRET: '仅用于隔离构建检查', MIYIN_DISABLE_WORKER: '1', MIYIN_SOURCE_UPDATE_GRACE_MS: '0',
      MIYIN_SOURCE_SYNC_TIMEOUT_MS: '100', MIYIN_SOURCE_LOAD_TIMEOUT_MS: '500', MIYIN_SOURCE_WORKER_STALL_MS: '1000', MIYIN_SOURCE_CALL_TIMEOUT_MS: '3000',
    }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const capture = (data) => { logs = (logs + data.toString()).slice(-16000) }
  child.stdout.on('data', capture); child.stderr.on('data', capture)
  let ready = false
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) { ready = true; break } } catch { /* 等待启动。 */ }
    if (child.exitCode !== null) break
    await delay(100)
  }
  assert(ready, `期望生产实例就绪，实际未就绪\n${logs}`)
  let healthCount = 0
  const maxRss = []
  const upload = async (name, handler) => {
    let done = false
    const call = fetch(base + '/api/sources/upload', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ name, script: `lx.on('request',${handler});lx.send('inited',{sources:{wy:{qualitys:['128k']}}});` }),
    }).then(async (res) => { assert.equal(res.status, 200); return res.json() }).finally(() => { done = true })
    while (!done) {
      const res = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) })
      assert.equal(res.status, 200, '期望坏源执行期间健康接口持续响应')
      maxRss.push((await res.json()).memory.rssMb)
      healthCount++
      await delay(50)
    }
    return call
  }
  const good = await upload('生产检查正常源', "async()=> 'https://example.com/test.mp3'")
  assert.equal(good.status, 'ok', `期望搬移后的正常源可用，实际 ${JSON.stringify(good)}`)
  for (const [name, handler] of [
    ['同步', '()=>{while(true){}}'], ['异步', 'async()=>{await Promise.resolve();while(true){}}'],
  ]) {
    const bad = await upload('生产检查' + name, handler)
    assert.equal(bad.status, 'dead')
    assert.match(bad.last_error, /同步执行超时|运行时停滞|临时隔离/)
  }
  const after = await upload('生产检查恢复源', "async()=> 'https://example.com/after.mp3'")
  assert.equal(after.status, 'ok')
  await stopChild()
  // 同一生产产物再经 fnOS 真实入口启动，核验握手、网关转发和退出回收。
  cpSync(output, join(root, '.output'), { recursive: true })
  cpSync(resolve('packaging/fnos/server-entry.mjs'), join(root, 'start.mjs'))
  const socketPath = join(root, 'app.sock')
  const statePath = join(root, 'var/app.pid')
  child = spawn(process.execPath, [join(root, 'start.mjs')], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: join(root, 'data'), DOWNLOAD_DIR: join(root, 'downloads'),
      AUTH_TOKEN: '', SESSION_SECRET: '仅用于隔离构建检查', MIYIN_DISABLE_WORKER: '1',
      NUXT_APP_BASE_URL: '/app/miyin/', GATEWAY_PREFIX: '/app/miyin', SOCKET_PATH: socketPath, TRIM_PKGVAR: join(root, 'var'),
    }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', capture); child.stderr.on('data', capture)
  for (let i = 0; i < 100 && !existsSync(socketPath); i++) {
    if (child.exitCode !== null) break
    await delay(100)
  }
  assert(existsSync(socketPath), `期望 fnOS 实例握手后开放网关，实际未开放\n${logs}`)
  assert.match(readFileSync(statePath, 'utf8'), /\nready=1\n/)
  const gateway = await new Promise((resolve, reject) => {
    request({ socketPath, path: '/api/health', timeout: 2000 }, (response) => {
      let body = ''
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }))
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('网关请求超时')) }).end()
  })
  assert.equal(gateway.status, 200)
  assert.equal(gateway.body.service, 'miyin')
  await stopChild()
  assert.equal(child.exitCode, 0, `期望 fnOS 正常退出，实际 ${child.exitCode}\n${logs}`)
  assert(!existsSync(socketPath) && !existsSync(statePath), '期望 fnOS 停止后移除本实例 socket 和状态')
  console.log(JSON.stringify({ 结果: '通过', 健康请求: healthCount, 峰值RSS_MB: Math.max(...maxRss), 产物已搬移: true, fnOS入口与回收: true }))
} catch (error) {
  console.error(error)
  console.error(logs)
  process.exitCode = 1
} finally {
  await stopChild()
  rmSync(root, { recursive: true, force: true })
}
