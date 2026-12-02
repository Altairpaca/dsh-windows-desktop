/**
 * JPEG 帧切分器：从一个连续的字节流里切出完整的 JPEG 帧。
 *
 * 为什么不用长度前缀：我们无法控制远端输出的头部——Pillow 直接写 stdout，
 * 加长度前缀需要再写一层包装，而 JPEG 自带 SOI/EOI 标记，切帧几乎零成本。
 *
 * 边界规则：
 *   - 帧以 FF D8 FF 开头（SOI 后紧跟一个标记，第三字节必为 FF）。
 *   - 帧以 FF D9 结尾（EOI）。
 *   - JPEG 内部的熵编码段可能包含 FF 00（字节填充）或 FF D0..D7（RST），
 *     这些都不是 EOI，所以只要精确匹配 FF D9 即可，不会误切。
 *
 * 与 dsh-android 的 PngFrameSplitter 是同一个思路，但实现更短：
 * PNG 需要遍历链式 chunk 才能知道帧长度，JPEG 直接扫两个标记。
 */

/** 单帧上限：4K JPEG 也不会超过这个数，超过说明我们应该重新找同步点。 */
const MAX_FRAME_BYTES = 16 * 1024 * 1024

/** 失步时最多保留这么多字节用来找下一个 SOI。 */
const MAX_UNSYNCED_BYTES = 1024 * 1024

/**
 * 从一个字节流里增量切出完整 JPEG 帧。
 *
 * 用法：每收到一段网络数据就 push 一次，返回这轮里切出来的所有完整帧。
 */
export class JpegFrameSplitter {
  #buffer = Buffer.alloc(0)

  /**
   * 喂入字节，返回本次切出的所有完整 JPEG 帧。
   * @param {Buffer} chunk
   * @returns {Buffer[]} 完整帧（可能为空数组）
   */
  push(chunk) {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
    const frames = []

    for (;;) {
      // 找帧头：FF D8 FF。第三个字节要求是 FF，避免把 FF D8 之后直接跟 EOI 的
      // 空图（理论上不会出现）当成完整帧。
      const start = this.#findSoi()
      if (start < 0) {
        // 整段都是垃圾：只留够一个 SOI 的长度，其余丢掉，防止缓冲区无限增长。
        if (this.#buffer.length > MAX_UNSYNCED_BYTES) {
          this.#buffer = this.#buffer.subarray(this.#buffer.length - 3)
        }
        return frames
      }
      if (start > 0) this.#buffer = this.#buffer.subarray(start)

      const end = this.#findEoi(2)
      if (end < 0) {
        // 半帧：等下一段数据。真撑到上限说明失步了，跳过一个字节重新找。
        if (this.#buffer.length > MAX_FRAME_BYTES) {
          this.#buffer = this.#buffer.subarray(1)
          continue
        }
        return frames
      }

      frames.push(this.#buffer.subarray(0, end))
      this.#buffer = this.#buffer.subarray(end)
    }
  }

  /** 当前缓冲区里是否有一帧已经完整就绪（不发新数据也能判断）。 */
  get hasFrame() {
    if (this.#findSoi() !== 0) return false
    return this.#findEoi(2) > 0
  }

  /** 丢掉所有缓冲。重连时用，避免把上一条连接的半帧拼进来。 */
  reset() {
    this.#buffer = Buffer.alloc(0)
  }

  /** 当前未消化的字节数（诊断用）。 */
  get pendingBytes() {
    return this.#buffer.length
  }

  #findSoi() {
    for (let i = 0; i + 2 < this.#buffer.length; i += 1) {
      if (this.#buffer[i] === 0xff && this.#buffer[i + 1] === 0xd8 && this.#buffer[i + 2] === 0xff) {
        return i
      }
    }
    return -1
  }

  #findEoi(from) {
    for (let i = from; i + 1 < this.#buffer.length; i += 1) {
      if (this.#buffer[i] === 0xff && this.#buffer[i + 1] === 0xd9) return i + 2
    }
    return -1
  }
}

export { MAX_FRAME_BYTES }
