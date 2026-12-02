/**
 * HTTP 层的小工具：请求/响应的公共处理。
 *
 * 这里刻意不做任何鉴权判断——鉴权在 token.js 与 index.js 里，
 * 这一层只负责「把 JSON 读写做对」「把错误变成可读的响应」。
 */

/** 单次请求体上限，防止有人往 POST 里塞大对象。 */
const MAX_BODY_BYTES = 64 * 1024

/**
 * 读一个 JSON 请求体。
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<unknown>}
 */
export async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      const error = new Error('request body too large')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (total === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new Error('request body is not valid JSON')
    error.status = 400
    throw error
  }
}

/**
 * 发一个 JSON 响应。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
export function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 发一个文本响应（用于 HTML 页面）。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} body
 * @param {Record<string,string>} [headers]
 */
export function sendText(res, status, body, headers = {}) {
  const buffer = Buffer.from(body, 'utf8')
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(buffer.length),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(buffer)
}

/**
 * 把一个 handler 里的异常转成 JSON 错误响应。
 * @param {import('node:http').ServerResponse} res
 * @param {unknown} error
 */
export function sendError(res, error) {
  const status = typeof error?.status === 'number' ? error.status : 500
  const message = error instanceof Error ? error.message : String(error)
  sendJson(res, status, { ok: false, error: message })
}

/** 要求请求方法是 POST，否则抛 405。 */
export function requirePost(req) {
  if (req.method !== 'POST') {
    const error = new Error('method not allowed')
    error.status = 405
    throw error
  }
}

/** 要求请求方法是 GET，否则抛 405。 */
export function requireGet(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const error = new Error('method not allowed')
    error.status = 405
    throw error
  }
}

/**
 * 从 URL 里取出路径的最后一段（用于 `/stream/<token>` 这种形态）。
 * @param {string} pathname
 * @param {string} prefix
 * @returns {string}
 */
export function tailAfter(pathname, prefix) {
  if (!pathname.startsWith(prefix)) return ''
  return pathname.slice(prefix.length).replace(/^\/+/, '')
}
