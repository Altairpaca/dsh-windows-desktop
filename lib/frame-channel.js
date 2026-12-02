/**
 * 帧通道：从被控机的帧服务器拉 MJPEG 流，把最新一帧留在内存里。
 *
 * ── 为什么是这个架构（这是实测推翻过两版的地方）──────────────────────────
 *   1. 插件跑在 DSH 主机（Linux），抓不到 Windows 屏幕 —— 排除「插件自己抓」。
 *   2. 经 SSH 拉起的 python 抓屏抛 `OSError: screen grab failed` ——
 *      sshd 在 Session 0，桌面在 Session 1，Session 0 的进程没有交互桌面。
 *   3. `schtasks /it` 拉起的进程在 Session 1，实测 `ImageGrab.grab()` 返回
 *      `OK 2560x1600` —— 这是唯一可行的抓屏位置。
 *   因此：抓屏必须在**被控机 Session 1 的独立进程**里做（agent/frame_server.py），
 *   本插件只做一件事：用 HTTP 把那条 MJPEG 流拉过来。
 *
 * ── 为什么走 SSH 隧道的回环端口而不是直连 tailnet ─────────────────────────
 *   DSH 进程会装全局 undici 代理，no_proxy 只含回环地址；直连
 *   `100.93.146.123:8001` 会被 Clash 吞掉。所以帧服务器监听被控机的 tailnet
 *   地址，本机用 `ssh -L 127.0.0.1:18001:100.93.146.123:8001` 转过来，
 *   插件只认回环。这与现有 windows-mcp 的 18000 是同一套做法。
 *
 * ── 策略 ──────────────────────────────────────────────────────────────────
 *   latest-wins：只保留最新一帧，观看者慢了就丢，绝不排队。
 *   与 dsh-android 的 AdbFrameLoop 同一个思路，只是上游从 adb 换成了 HTTP。
 */

import { JpegFrameSplitter } from './jpeg-splitter.js'

/** 单行 stderr 最长保留字符数。 */
const STDERR_LINE_MAX_CHARS = 240

/** stderr 环形缓冲行数。 */
const STDERR_RING_LINES = 12

/** 首帧等待超时：这么久还没画面就认为通道有问题。 */
const FIRST_FRAME_TIMEOUT_MS = 15000

/**
 * 一条到被控机帧服务器的 MJPEG 通道。
 *
 * 生命周期：`start()` → 持续收帧 → `stop()`。异常退出后由上层（index.js）
 * 按 `restartDelayMs` 重连，本类不自己做重试策略。
 */
export class FrameChannel {
  /**
   * @param {object} options
   * @param {string} options.url        帧服务器地址（本机回环，如 http://127.0.0.1:18001/）
   * @param {string} options.key        帧服务器鉴权 key（X-Frame-Key 头）
   * @param {object} [options.events]   { onFrame, onStateChange, onExit }
   */
  constructor({ url, key, events = {} }) {
    this.url = url
    this.key = key
    this.events = events

    this.#splitter = new JpegFrameSplitter()
    this.#subscribers = new Set()
  }

  #controller
  #splitter
  #latest
  #sequence = 0
  #subscribers
  #stopped = false
  #ready = false
  #firstFrameTimer
  #errors = []

  /** 拉流请求是否在进行中。 */
  get running() {
    return this.#controller !== undefined && !this.#controller.signal.aborted
  }

  /** 是否已经收到过帧。 */
  get ready() {
    return this.#ready
  }

  /** 最新一帧（没有则为 undefined）。 */
  get latestFrame() {
    return this.#latest
  }

  /** 已产出的帧序号，供观看者判断是不是同一帧。 */
  get sequence() {
    return this.#sequence
  }

  /** 最近的错误记录，用于诊断。 */
  get stderrLines() {
    return [...this.#errors]
  }

  /**
   * 订阅帧。回调收到 Frame 对象。
   * @param {(frame: object) => void} handler
   * @returns {() => void} 退订
   */
  subscribe(handler) {
    this.#subscribers.add(handler)
    return () => this.#subscribers.delete(handler)
  }

  /** 启动拉流（在运行中调用是幂等的）。 */
  start() {
    // start() 是「明确要求运行」的语义，所以必须先清掉停止标志。
    // 早期版本把 `|| this.#stopped` 写在 return 条件里，导致一旦 stop() 过
    // 就永远起不来——/restart 路由点了没反应正是这个原因。
    if (this.running) return
    this.#stopped = false
    this.#ready = false
    this.#splitter.reset()

    const controller = new AbortController()
    this.#controller = controller

    // 首帧超时只用于「状态提示」，不主动杀连接：远端可能只是启动慢。
    clearTimeout(this.#firstFrameTimer)
    this.#firstFrameTimer = setTimeout(() => {
      if (this.#ready || controller.signal.aborted) return
      this.#recordError(`first frame timed out after ${FIRST_FRAME_TIMEOUT_MS} ms`)
      this.events.onStateChange?.('unready', this.stderrLines)
    }, FIRST_FRAME_TIMEOUT_MS)
    this.#firstFrameTimer.unref?.()

    void this.#pull(controller)
  }

  /** 停止拉流。 */
  stop() {
    this.#stopped = true
    this.#ready = false
    clearTimeout(this.#firstFrameTimer)
    this.#controller?.abort()
    this.#controller = undefined
  }

  /** 返回最近一次状态摘要（给 HTTP 路由与工具用）。 */
  status() {
    return {
      url: this.url,
      running: this.running,
      ready: this.#ready,
      sequence: this.#sequence,
      hasFrame: this.#latest !== undefined,
      frameAgeMs: this.#latest === undefined ? null : Date.now() - this.#latest.at,
      frameBytes: this.#latest === undefined ? null : this.#latest.jpeg.length,
      errors: this.stderrLines,
    }
  }

  /**
   * 真正拉流。用 fetch 的流式响应体：MJPEG 就是一个永不结束的响应。
   * @param {AbortController} controller
   */
  async #pull(controller) {
    try {
      const response = await fetch(this.url, {
        headers: { 'X-Frame-Key': this.key, Accept: 'multipart/x-mixed-replace, */*' },
        signal: controller.signal,
      })

      if (!response.ok) {
        this.#recordError(`frame server returned HTTP ${response.status}`)
        throw new Error(`frame server returned HTTP ${response.status}`)
      }
      if (response.body === null) {
        this.#recordError('frame server returned an empty body')
        throw new Error('frame server returned an empty body')
      }

      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined) continue
        for (const jpeg of this.#splitter.push(Buffer.from(value))) this.#acceptFrame(jpeg)
      }

      this.#recordError('frame stream ended')
      this.events.onExit?.('stream ended')
    } catch (error) {
      // abort 是我们自己停的，不是异常。
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      this.#recordError(message)
      this.events.onExit?.(message)
    } finally {
      if (this.#controller === controller) this.#controller = undefined
      this.#ready = false
    }
  }

  #acceptFrame(jpeg) {
    // 太小的帧多半是切错位，丢掉不当作画面。
    if (jpeg.length < 128) return

    this.#sequence += 1
    const frame = { jpeg, sequence: this.#sequence, at: Date.now() }
    this.#latest = frame

    if (!this.#ready) {
      this.#ready = true
      clearTimeout(this.#firstFrameTimer)
      this.events.onStateChange?.('ready', [])
    }

    for (const handler of this.#subscribers) {
      try {
        handler(frame)
      } catch {
        // 单个观看者出错不能影响生产循环。
      }
    }
  }

  #recordError(text) {
    const trimmed = text.trim()
    if (trimmed === '') return
    this.#errors.push(
      trimmed.length > STDERR_LINE_MAX_CHARS ? `${trimmed.slice(0, STDERR_LINE_MAX_CHARS)}…` : trimmed,
    )
    if (this.#errors.length > STDERR_RING_LINES) this.#errors.shift()
  }
}

export { FIRST_FRAME_TIMEOUT_MS }
