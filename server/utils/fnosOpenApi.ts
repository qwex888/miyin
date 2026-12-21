import { request as httpRequest } from 'node:http'
import { randomUUID } from 'node:crypto'

const OPEN_API_SOCKET = '/var/run/trim_open_gateway_apiscope.socket'

export type FnOsOpenApiResult<T = unknown> = {
  reqId?: string
  code: number
  msg: string
  data: T
}

function getToken() {
  return String(process.env.TRIM_API_TOKEN || '').trim()
}

export function canCallFnOsOpenApi() {
  return Boolean(getToken())
}

/**
 * 经飞牛开放 API Unix Socket 调用 trimapp。
 * 文档：https://developer.fnnas.com/api/calling/
 */
export function callFnOsOpenApi<T = unknown>(req: string, data: Record<string, unknown> = {}): Promise<FnOsOpenApiResult<T>> {
  const token = getToken()
  if (!token) {
    return Promise.reject(createError({ statusCode: 503, statusMessage: '缺少 TRIM_API_TOKEN，无法调用飞牛开放 API' }))
  }

  const appName = String(process.env.TRIM_APPNAME || 'miyin').trim() || 'miyin'
  const body = JSON.stringify({
    reqId: randomUUID(),
    req,
    appName,
    data,
  })

  return new Promise((resolve, reject) => {
    const reqHttp = httpRequest(
      {
        socketPath: OPEN_API_SOCKET,
        path: '/api/v1/trimapp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          try {
            const json = JSON.parse(raw) as FnOsOpenApiResult<T>
            resolve(json)
          } catch {
            reject(
              createError({
                statusCode: 502,
                statusMessage: `飞牛开放 API 响应无法解析: ${raw.slice(0, 200)}`,
              }),
            )
          }
        })
      },
    )
    reqHttp.on('error', (err) => {
      reject(
        createError({
          statusCode: 502,
          statusMessage: `飞牛开放 API 调用失败: ${err?.message || err}`,
        }),
      )
    })
    reqHttp.setTimeout(15000, () => {
      reqHttp.destroy()
      reject(createError({ statusCode: 504, statusMessage: '飞牛开放 API 超时' }))
    })
    reqHttp.write(body)
    reqHttp.end()
  })
}

// 官方错误码：https://developer.fnnas.com/api/error-codes/
export function fnOsOpenApiFailureMessage(res: Pick<FnOsOpenApiResult<unknown>, 'code' | 'msg'>): string {
  const msg = String(res.msg || '').trim()
  switch (res.code) {
    case 200004:
      return '飞牛授权凭据无效或已过期，请从应用中心重启应用后重试'
    case 200003:
      return '应用缺少飞牛共享目录授权权限（trim.file.sharedAccess），请确认应用包完整并重启应用'
    case 200005:
      return '当前飞牛系统不支持查询共享授权目录，请升级系统到 1.2.0401 及以上'
    case 200001:
      return `飞牛开放 API 请求参数不合法${msg ? `：${msg}` : ''}`
    case 200006:
      return `飞牛开放 API 内部错误${msg ? `：${msg}` : ''}`
    default:
      return msg || `查询共享授权目录失败 (code=${res.code})`
  }
}

export async function getSharedAccessibleFolders(): Promise<string[]> {
  const res = await callFnOsOpenApi<{ paths?: string[] }>('trim.file.getSharedAccessibleFolders', {})
  if (res.code !== 0) {
    throw createError({
      statusCode: 502,
      statusMessage: fnOsOpenApiFailureMessage(res),
    })
  }
  return Array.isArray(res.data?.paths) ? res.data.paths.filter((p) => typeof p === 'string' && p) : []
}
