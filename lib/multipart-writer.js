/**
 * 把最新帧写成 multipart/x-mixed-replace 响应。
 *
 * 这是整个直播链路最省事的一环：浏览器原生的 MJPEG 播放器，
 * `<img src="/.../stream/<token>">` 收到一帧就重绘，不需要 JS、不需要 WebSocket、
 * 不需要 WebCodecs，也不需要 CSP 放行 ws:// 或 worker。
 *
 * 背压策略（与 dsh-android 一致）：**latest-wins**。
 * socket 饱和时不排队，直接丢帧——观看者看到的永远是新鲜画面，
 * 而不是一份越积越长的历史回放。
 */

/** multipart 分隔符。用固定字符串便于抓包和 curl 验证。 */
export const STREAM_BOUNDARY = 'dsh-windows-desktop-frame'

/**
 * 一个正在写出的 MJPEG 响应。
 *
 * 调用方负责在客户端断开时调用 `close()`。
 */
export class MultipartFrameWriter {
  #res
  #closed = false
  #congested = false
  #writtenFrames = 0
  #droppedFrames = 0

  /** @param {import('node:http').ServerResponse} res */
  constructor(res) {
    this.#res = res
    res.writeHead(200, {
      'content-type': `multipart/x-mixed-replace; boundary=${STREAM_BOUNDARY}`,
      'cache-control': 'no-cache, no-store, must-revalidate',
      pragma: 'no-cache',
      // 不要被浏览器的 MIME 嗅探拦住：我们声明的就是 image/jpeg 的 part。
      'x-content-type-options': 'nosniff',
      connection: 'keep-alive',
    })
    res.on('drain', () => {
      this.#congested = false
    })
  }

  get closed() {
    return this.#closed
  }

  /** 已写出的帧数与因背压丢掉的帧数（诊断用）。 */
  get stats() {
    return { written: this.#writtenFrames, dropped: this.#droppedFrames }
  }

  /**
   * 写一帧。socket 饱和时静默跳过。
   * @param {{jpeg: Buffer}} frame
   */
  writeFrame(frame) {
    if (this.#closed) return
    if (this.#congested) {
      this.#droppedFrames += 1
      return
    }

    const header =
      `--${STREAM_BOUNDARY}\r\n` +
      'Content-Type: image/jpeg\r\n' +
      `Content-Length: ${frame.jpeg.length}\r\n\r\n`

    try {
      this.#res.write(header)
      const flushed = this.#res.write(frame.jpeg)
      this.#res.write('\r\n')
      this.#writtenFrames += 1
      if (!flushed) this.#congested = true
    } catch {
      // 客户端已经断开，socket 写失败是正常路径。
      this.close()
    }
  }

  /** 结束响应。 */
  close() {
    if (this.#closed) return
    this.#closed = true
    try {
      this.#res.end()
    } catch {
      // socket 可能已经没了。
    }
  }
}
