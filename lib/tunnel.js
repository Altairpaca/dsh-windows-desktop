/**
 * SSH 隧道：把被控机帧服务器/Windows-MCP 的端口转到本机回环。
 *
 * ── 为什么必须有这一层 ────────────────────────────────────────────────────
 *   DSH 进程启动时会装全局 undici 代理（Clash），`no_proxy` 只含回环地址。
 *   任何对 tailnet IP 的直连都会被代理吞掉，表现为超时或 502。
 *   所以插件只认 `127.0.0.1:*`，由 `ssh -L` 负责把回环端口接到被控机。
 *
 * ── 为什么远端写 tailnet IP 而不是 127.0.0.1 ──────────────────────────────
 *   Windows 的回环不跨会话共享：被控机的服务跑在 Session 1，sshd 在 Session 0，
 *   远端写 `127.0.0.1` 会连不上自己的服务。必须写它自己的 tailnet 地址。
 *
 * ── 为什么自己管而不是依赖已有的 systemd 单元 ───────────────────────────────
 *   插件要能独立工作（别人 clone 下来装到自己的 DSH 上），
 *   不能假设用户已经手工配好了隧道。插件用 `-o ExitOnForwardFailure=yes`
 *   自己拉起，退出后由上层按退避重连。
 */

import { spawn } from 'node:child_process'

/** 隧道子进程退出后到下次重连的等待。 */
const RECONNECT_DELAY_MS = 5000

/** 本地端口被占用时，最多再尝试这么多个后续端口。 */
const PORT_SEARCH_SPAN = 8

/**
 * 本机端口占用探测（用于在冲突时换一个）。纯 Node，不依赖 ss/lsof。
 * @param {number} port
 * @returns {Promise<boolean>} true = 已占用
 */
function isPortBusy(port) {
  return new Promise((resolve) => {
    // 用 net 模块探测；错误里 EADDRINUSE 说明被占。
    import('node:net')
      .then(({ createConnection }) => {
        const socket = createConnection({ host: '127.0.0.1', port })
        socket.setTimeout(400)
        socket.once('connect', () => {
          socket.destroy()
          resolve(true)
        })
        socket.once('timeout', () => {
          socket.destroy()
          resolve(true)
        })
        socket.once('error', () => {
          socket.destroy()
          resolve(false)
        })
      })
      .catch(() => resolve(false))
  })
}

/**
 * 一条到被控机的 SSH 端口转发。
 *
 * 用 `-N`（不执行远程命令）+ `-L`（本地转发）+ `ExitOnForwardFailure`
 * （端口占用时立即失败而不是假装成功）。
 */
export class SshTunnel {
  /**
   * @param {object} options
   * @param {string} options.host        本机 ssh config 里的别名
   * @param {number} options.localPort   本机回环端口（被占用时会自动往后找）
   * @param {string} options.remoteHost  远端主机（tailnet IP 或域名）
   * @param {number} options.remotePort  远端端口
   * @param {object} [options.events]    { onReady, onExit }
   */
  constructor({ host, localPort, remoteHost, remotePort, events = {} }) {
    this.host = host
    this.requestedLocalPort = localPort
    this.localPort = localPort
    this.remoteHost = remoteHost
    this.remotePort = remotePort
    this.events = events
  }

  #child
  #stopped = false
  #restartTimer
  #errors = []

  /** 隧道当前是否在跑。 */
  get running() {
    const child = this.#child
    return child !== undefined && child.exitCode === null && child.signalCode === null
  }

  /** 实际生效的本机端口（可能因占用与请求值不同）。 */
  get boundPort() {
    return this.localPort
  }

  /** 最近错误。 */
  get errors() {
    return [...this.#errors]
  }

  /** 本机可用的转发地址。 */
  get localUrl() {
    return `http://127.0.0.1:${this.localPort}`
  }

  /**
   * 找到第一个可用端口并启动隧道。
   * @returns {Promise<void>} 端口确定、子进程起来后 resolve
   */
  async start() {
    if (this.running) return
    this.#stopped = false

    // 端口冲突时往后找。这在多份 profile 或手工隧道存在时很常见。
    let port = this.requestedLocalPort
    for (let i = 0; i < PORT_SEARCH_SPAN; i += 1) {
      if (!(await isPortBusy(port))) break
      port += 1
    }
    this.localPort = port

    const child = spawn(
      'ssh',
      [
        '-N',
        '-o',
        'BatchMode=yes',
        // 端口转发起不来就退出，不要假装成功。
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ServerAliveInterval=20',
        '-o',
        'ServerAliveCountMax=3',
        '-o',
        'ConnectTimeout=10',
        '-L',
        `127.0.0.1:${this.localPort}:${this.remoteHost}:${this.remotePort}`,
        this.host,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    )
    this.#child = child

    child.stderr?.on('data', (chunk) => this.#recordError(chunk.toString('utf8')))

    // ssh -N 成功时不会输出任何东西，所以用一个短暂的稳定期判定「起来了」。
    const readyTimer = setTimeout(() => {
      if (this.running) this.events.onReady?.(this.localPort)
    }, 800)
    readyTimer.unref?.()

    child.once('error', (error) => {
      this.#recordError(`spawn error: ${error.message}`)
    })
    child.once('close', (code, signal) => {
      clearTimeout(readyTimer)
      if (this.#child !== child) return
      this.#child = undefined
      if (this.#stopped) return
      const detail = signal !== null ? `killed by ${signal}` : `exit ${String(code)}`
      this.events.onExit?.(detail)
      this.#scheduleRestart()
    })
  }

  /** 停止隧道（不会再自动重连）。 */
  stop() {
    this.#stopped = true
    clearTimeout(this.#restartTimer)
    const child = this.#child
    this.#child = undefined
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
    }
  }

  #scheduleRestart() {
    clearTimeout(this.#restartTimer)
    this.#restartTimer = setTimeout(() => {
      if (this.#stopped || this.running) return
      void this.start().catch((error) => {
        this.#recordError(`restart failed: ${error?.message ?? error}`)
        this.#scheduleRestart()
      })
    }, RECONNECT_DELAY_MS)
    this.#restartTimer.unref?.()
  }

  #recordError(text) {
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      this.#errors.push(trimmed.slice(0, 240))
      if (this.#errors.length > 12) this.#errors.shift()
    }
  }
}

export { PORT_SEARCH_SPAN, RECONNECT_DELAY_MS }
