/**
 * 画面路由的凭证：HMAC-SHA256 capability token。
 *
 * 为什么凭证要放在 URL 路径里而不是 Authorization 头：
 * 浏览器里真正显示画面的那个元素是 `<img src="...">`，它发不出自定义请求头。
 * dsh-android 出于同样的原因也把 token 放进路径（`/stream/<token>`）。
 *
 * token 结构：`base64url(payloadJSON) + "." + base64url(hmac)`
 *   payload = { v: 1, kind: 'stream', exp: <ms>, nonce: <hex> }
 *   签名     = HMAC-SHA256(key, payloadB64)
 *
 * 密钥是 `<DSH_HOME>/cache/dsh-windows-desktop/stream.key`（0600，首次启动原子创建）。
 * 密钥不进 profile、不进日志、不进工具结果。
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const KEY_BYTES = 32
const TOKEN_VERSION = 1

/** 解析 DSH_HOME，与 DSH 自身保持一致的默认位置。 */
function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** 默认的密钥文件路径。 */
export function defaultKeyPath() {
  return join(dshHome(), 'cache', 'dsh-windows-desktop', 'stream.key')
}

/**
 * 读取或创建签名密钥。
 *
 * 用 `open(..., 'wx')` 做原子创建：两个进程同时首启时只有一个能成功，
 * 另一个读到已存在的文件，不会各自生成一把密钥导致 token 互相失效。
 *
 * @param {string} [keyPath]
 * @returns {Promise<Buffer>} 32 字节密钥
 */
export async function loadOrCreateKey(keyPath = defaultKeyPath()) {
  await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 })
  try {
    const existing = await readFile(keyPath)
    if (existing.length >= KEY_BYTES) return existing.subarray(0, KEY_BYTES)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const fresh = randomBytes(KEY_BYTES)
  try {
    const handle = await open(keyPath, 'wx', 0o600)
    try {
      await handle.writeFile(fresh)
    } finally {
      await handle.close()
    }
    return fresh
  } catch (error) {
    // 竞赛输了：别人刚创建，读它的。
    if (error.code === 'EEXIST') {
      const winner = await readFile(keyPath)
      return winner.subarray(0, KEY_BYTES)
    }
    throw error
  }
}

function b64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(padded + '='.repeat((4 - (padded.length % 4)) % 4), 'base64')
}

/**
 * 签发一枚画面 token。 * @param {Buffer} key
 * @param {{ttlSeconds:number, kind?:string}} options
 * @returns {{token: string, expiresAt: number}}
 */
export function signToken(key, { ttlSeconds, kind = 'stream' }) {
  const expiresAt = Date.now() + ttlSeconds * 1000
  const payload = { v: TOKEN_VERSION, kind, exp: expiresAt, nonce: randomBytes(8).toString('hex') }
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const mac = b64url(createHmac('sha256', key).update(body).digest())
  return { token: `${body}.${mac}`, expiresAt }
}

/**
 * 校验一枚画面 token。
 * 常量时间比较签名；过期、结构错误、kind 不符一律返回 reason 而不抛异常，
 * 让路由可以区分「过期的通知页面续期」与「伪造的拒绝」。
 *
 * @param {Buffer} key
 * @param {string} token
 * @param {string} [expectedKind]
 * @returns {{ok: true, expiresAt: number} | {ok: false, reason: string}}
 */
export function verifyToken(key, token, expectedKind = 'stream') {
  if (typeof token !== 'string' || token.length === 0 || token.length > 512) {
    return { ok: false, reason: 'malformed' }
  }
  const separator = token.indexOf('.')
  if (separator <= 0 || separator === token.length - 1) return { ok: false, reason: 'malformed' }

  const body = token.slice(0, separator)
  const providedMac = token.slice(separator + 1)
  const expectedMac = b64url(createHmac('sha256', key).update(body).digest())

  const provided = Buffer.from(providedMac, 'utf8')
  const expected = Buffer.from(expectedMac, 'utf8')
  if (provided.length !== expected.length) return { ok: false, reason: 'bad_signature' }
  if (!timingSafeEqual(provided, expected)) return { ok: false, reason: 'bad_signature' }

  let payload
  try {
    payload = JSON.parse(fromB64url(body).toString('utf8'))
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (payload?.v !== TOKEN_VERSION) return { ok: false, reason: 'malformed' }
  if (payload.kind !== expectedKind) return { ok: false, reason: 'wrong_kind' }
  if (typeof payload.exp !== 'number' || payload.exp <= Date.now()) {
    return { ok: false, reason: 'expired' }
  }
  return { ok: true, expiresAt: payload.exp }
}

// ── 帧服务器密钥 ──────────────────────────────────────────────────────────────
// 与画面 token 的签名密钥分开：一个保护「插件→帧服务器」这一段，
// 一个保护「浏览器→插件」这一段。两者泄露的后果不同，不该共用。

/**
 * 帧服务器鉴权 key 的默认路径。
 * 与签名密钥同目录，但不同文件。
 */
export function defaultFrameKeyPath() {
  return join(dshHome(), 'cache', 'dsh-windows-desktop', 'frame.key')
}

/**
 * 读取或创建帧服务器鉴权 key。
 *
 * 内容是一个 32 字符的 base64url 字符串（不是二进制），因为要传给
 * 被控机的 python 进程做字符串比较，也要能在 PowerShell 命令行里安全传递。
 *
 * @param {string} [keyPath]
 * @returns {Promise<string>}
 */
export async function loadFrameKey(keyPath = defaultFrameKeyPath()) {
  await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 })
  try {
    const existing = await readFile(keyPath, 'utf8')
    const trimmed = existing.trim()
    if (trimmed.length >= 16) return trimmed
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const fresh = randomBytes(24).toString('base64url')
  try {
    const handle = await open(keyPath, 'wx', 0o600)
    try {
      await handle.writeFile(fresh, 'utf8')
    } finally {
      await handle.close()
    }
    return fresh
  } catch (error) {
    if (error.code === 'EEXIST') {
      const winner = await readFile(keyPath, 'utf8')
      return winner.trim()
    }
    throw error
  }
}
