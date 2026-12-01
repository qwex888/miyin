// 用真实目录上传执行合成脚本；专属空库不读取或检测用户的真实音源。
import fs from 'node:fs'
import path from 'node:path'
import { sel, api } from '../selectors.mjs'
import { env } from '../lib/config.mjs'
import { findFreePort, makeRunRoot, startServer } from '../lib/server.mjs'

export const meta = {
  tag: 'source-isolation',
  title: '音源故障隔离',
  order: 65,
  profiles: ['pc', 'mobile'],
}

const names = { sync: '01-隔离测试同步循环', async: '02-隔离测试异步循环', good: '03-隔离测试正常源' }

function sourceScript(handler) {
  return `lx.on('request', ${handler});\nlx.send('inited', {sources: {wy: {qualitys: ['128k']}}});\n`
}

/** 连续发出真实健康请求，记录每个请求结果，避免只在故障结束后检查一次。 */
async function monitorHealth(base, samples, running) {
  while (running.value) {
    const started = Date.now()
    try {
      const response = await fetch(base + api.health, { signal: AbortSignal.timeout(750) })
      await response.text()
      samples.push({ status: response.status, ms: Date.now() - started })
    } catch (error) {
      samples.push({ status: String(error.message), ms: Date.now() - started })
    }
    await new Promise((resolve) => setTimeout(resolve, 75))
  }
}

export default async function run(t, ctx) {
  const { page } = ctx
  const previousUrl = page.url()
  const root = makeRunRoot(`source-isolation-${ctx.profile}`)
  let server
  let navigationPage
  const samples = []
  const running = { value: false }
  let healthTask
  let importFailure = ''
  let navigationFailure = ''
  const visited = []

  t.setPhase('/sources（独立空库故障隔离）')
  try {
    server = await startServer({
      port: await findFreePort(env.port + 40),
      root,
      seedFrom: null,
      disableWorker: true,
      logFile: path.join(root, 'server.log'),
      env: {
        MIYIN_SOURCE_SYNC_TIMEOUT_MS: '100',
        MIYIN_SOURCE_LOAD_TIMEOUT_MS: '500',
        MIYIN_SOURCE_CALL_TIMEOUT_MS: '2000',
        MIYIN_SOURCE_WORKER_STALL_MS: '1000',
        MIYIN_SOURCE_UPDATE_GRACE_MS: '0',
      },
    })
    const directory = path.join(root, 'synthetic-sources')
    fs.mkdirSync(directory)
    // 正常源放在坏源之后，验证坏源处理完仍能继续导入；返回地址不会被下载或访问。
    for (const [name, handler] of [
      [names.sync, '() => { while (true) {} }'],
      [names.async, 'async () => { await Promise.resolve(); while (true) {} }'],
      [names.good, "async () => 'https://example.invalid/e2e-full.mp3'"],
    ]) fs.writeFileSync(path.join(directory, name + '.js'), sourceScript(handler))

    await page.goto(server.base + '/sources', { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: '更多', exact: true }).click()
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('menuitem', { name: '批量导入目录（JS）', exact: true }).click()
    const fileChooser = await chooser
    // Chromium 对带文件的 multipart 不暴露 postDataBuffer；第二次请求才是实际导入。
    let uploadRequests = 0
    const uploaded = page.waitForRequest((request) =>
      request.url() === server.base + '/api/sources/upload' &&
      request.method() === 'POST' && ++uploadRequests === 2,
    { timeout: 5000 })
    running.value = true
    healthTask = monitorHealth(server.base, samples, running)
    await Promise.all([fileChooser.setFiles(directory), uploaded])

    // 第二个真实页面没有导入进度遮罩，可在音源故障处理中继续操作导航。
    const navigate = (async () => {
      try {
        // 目录选完后再开第二页，避免 Chromium 把后台页的目录选择卡在原生窗口。
        navigationPage = await page.context().newPage()
        navigationPage.setDefaultTimeout(2500)
        await navigationPage.goto(server.base + '/sources', { waitUntil: 'domcontentloaded', timeout: 2500 })
        for (const [label, route] of [['设置', '/settings'], ['队列', '/queue'], ['音源', '/sources']]) {
          await navigationPage.locator(sel.visibleNavLinks).filter({ hasText: label }).click()
          await navigationPage.waitForURL(server.base + route, { timeout: 2500 })
          if (route === '/settings') await navigationPage.locator(sel.settingsTabs).first().waitFor({ state: 'visible' })
          visited.push(route)
        }
      } catch (error) {
        navigationFailure = error.message
      }
    })()
    try {
      await page.locator(sel.sourceBatchConfirm).waitFor({ state: 'visible', timeout: 10000 })
      await page.bringToFront()
      await page.locator(sel.sourceBatchConfirm).click()
      await page.locator(sel.sourceBatchOverlay).waitFor({ state: 'hidden', timeout: 2500 })
    } catch (error) {
      importFailure = error.message
    }
    await navigate
    running.value = false
    await healthTask

    const checkRow = async (name, expectedStatus, errorPattern) => {
      if (importFailure) throw new Error(`期望目录导入完成，实际 ${importFailure}`)
      const row = page.locator(sel.sourceTable).filter({ has: page.locator(sel.sourceNameIn, { hasText: name }) })
      const status = (await row.locator(sel.sourceStatusIn).first().innerText()).trim()
      const errorElement = row.locator(sel.sourceErrorIn)
      const error = await errorElement.count() ? await errorElement.innerText() : ''
      if (status !== expectedStatus || (errorPattern && !errorPattern.test(error))) {
        throw new Error(`期望「${name}」为 ${expectedStatus}${errorPattern ? ' 且说明本地执行故障' : ''}，实际 ${status} / ${error || '无错误'}`)
      }
      return `${status}${error ? ' / ' + error : ''}`
    }

    await t.assert('E2E-SOURCE-ISOLATION-01', '同步死循环显示具体执行错误',
      () => checkRow(names.sync, 'dead', /同步执行超时/), { severity: 'P0' })
    await t.assert('E2E-SOURCE-ISOLATION-02', 'await 后死循环显示停滞错误',
      () => checkRow(names.async, 'dead', /运行时停滞|临时隔离/), { severity: 'P0' })
    await t.assert('E2E-SOURCE-ISOLATION-03', '坏源不阻止正常源导入',
      () => checkRow(names.good, 'ok'), { severity: 'P0', evidence: [await t.shot(page, 'source-isolation')] })
    await t.assert('E2E-SOURCE-ISOLATION-04', '故障处理期间服务与导航持续可用', async () => {
      const failed = samples.filter((sample) => sample.status !== 200)
      if (failed.length || samples.length < 3 || navigationFailure || visited.length !== 3) {
        throw new Error(`期望连续健康响应且三个导航可用，实际健康 ${samples.length - failed.length}/${samples.length}，导航 ${visited.length}/3；${failed[0]?.status || navigationFailure || '采样不足'}`)
      }
      return `${samples.length} 次健康响应，最大 ${Math.max(...samples.map((sample) => sample.ms))}ms；导航 ${visited.join(' → ')}`
    }, { severity: 'P0' })
  } catch (error) {
    await t.assert('E2E-SOURCE-ISOLATION-00', '完成独立实例与 UI 导入准备', async () => {
      throw new Error(`期望独立实例与目录上传可用，实际 ${error.message}`)
    }, { severity: 'P0' })
  } finally {
    running.value = false
    await healthTask
    await navigationPage?.close().catch(() => {})
    await page.goto(previousUrl).catch(() => {})
    await server?.stop()
    fs.rmSync(root, { recursive: true, force: true })
  }
}
