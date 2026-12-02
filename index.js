/**
 * dsh-windows-desktop —— Windows 桌面（实时画面 + 完整工具面）的 host 半。
 *
 * ── 架构（被两次实测推翻后确定的版本）────────────────────────────────────
 *
 *   DSH 主机 (Linux)                      被控机 (Windows, Session 1)
 *   ┌────────────────────────┐            ┌──────────────────────────┐
 *   │ 本插件                 │  ssh -L    │ frame_server.py          │
 *   │  FrameChannel ─────────┼───────────▶│  监听 tailnet:8001       │
 *   │   拉 127.0.0.1:18001   │  18001     │  ImageGrab → JPEG        │
 *   │                        │            │                          │
 *   │  dsh-mcp-client ───────┼───────────▶│ agent MCP :8200          │
 *   │   连 127.0.0.1:18000   │  18000     │  （21 个工具）           │
 *   └────────────────────────┘            └──────────────────────────┘
 *
 *   抓屏为什么必须在被控机：插件在 Linux 上，物理上看不到 Windows 屏幕；
 *   而经 SSH 拉起的进程在 Session 0，也抓不到 Session 1 的桌面（实测
 *   `OSError: screen grab failed`）。只有 `schtasks /it` 拉起的进程在 Session 1。
 *
 *   为什么都走回环：DSH 装了全局 undici 代理，no_proxy 只含回环地址，
 *   直连 tailnet IP 会被 Clash 吞掉。
 *
 * ── 职责边界 ──────────────────────────────────────────────────────────────
 *   本插件：帧通道 + 隧道 + 画面路由 + 抓屏页 + 两个只读工具。
 *   工具面全部由被控机 agent 提供（29 个），由 cordis.patch.yml 里的
 *   mcp-windows-desktop 条目接入。
 */

import { FrameChannel } from './lib/frame-channel.js'
import { SshTunnel } from './lib/tunnel.js'
import { MultipartFrameWriter } from './lib/multipart-writer.js'
import { renderViewerHtml } from './lib/viewer-html.js'
import { defaultKeyPath, loadFrameKey, loadOrCreateKey, signToken, verifyToken } from './lib/token.js'
import { resolveConfig } from './lib/config.js'
import { readJsonBody, requirePost, sendError, sendJson, sendText, tailAfter } from './lib/http.js'

/** Cordis 插件名（日志与诊断用）。 */
export const name = 'windows-desktop'

/** 必需 service：工具注册表。webServer 是可选依赖，用 ctx.inject 按需挂载。 */
export const inject = ['tools']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} rawConfig profile 里的 config
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)

  if (!config.enabled) {
    ctx.logger?.info?.('[windows-desktop] 已禁用（enabled=false）')
    return
  }

  const prefix = config.routes.prefix
  const disposers = []
  let stopped = false

  // ── 帧服务器密钥 ──────────────────────────────────────────────────────────
  // 与画面 token 分开：一个用于插件↔帧服务器，一个用于浏览器↔插件。
  const frameKeyReady = (async () => {
    if (config.auth.frameKey !== '') return config.auth.frameKey
    return loadFrameKey()
  })().catch((error) => {
    ctx.logger?.error?.(`[windows-desktop] 读取帧服务器密钥失败：${error?.message ?? error}`)
    throw error
  })

  // ── 隧道 ──────────────────────────────────────────────────────────────────
  const tunnelLog = (label) => ({
    onReady: (port) => ctx.logger?.info?.(`[windows-desktop] ${label} 隧道就绪 127.0.0.1:${port}`),
    onExit: (detail) => ctx.logger?.warn?.(`[windows-desktop] ${label} 隧道退出：${detail}`),
  })

  // 帧隧道：插件拉流的通道。
  const frameTunnel = new SshTunnel({
    host: config.host,
    localPort: config.localFramePort,
    remoteHost: config.remoteHost,
    remotePort: config.remoteFramePort,
    events: tunnelLog('帧'),
  })

  // MCP 隧道：dsh-mcp-client 走这条去连被控机的工具面。
  // 单独一条是因为两个端口的存活策略不同——MCP 断了要重连，帧断了也要重连，
  // 但它们互不依赖，合成一条会让任一端的抖动拖垮另一端。
  const mcpTunnel = new SshTunnel({
    host: config.host,
    localPort: config.localMcpPort,
    remoteHost: config.remoteHost,
    remotePort: config.remoteMcpPort,
    events: tunnelLog('MCP'),
  })

  // ── 帧通道 ────────────────────────────────────────────────────────────────
  let channelRestartTimer
  let channel

  function makeChannel(frameKey) {
    return new FrameChannel({
      // 隧道可能因端口冲突换了端口，所以每次重建都问 tunnel 要实际端口。
      url: `http://127.0.0.1:${frameTunnel.boundPort}/`,
      key: frameKey,
      events: {
        onStateChange: (state, detail) => {
          if (state === 'ready') {
            ctx.logger?.info?.(`[windows-desktop] 画面通道就绪（${config.host}）`)
            return
          }
          ctx.logger?.warn?.(`[windows-desktop] 画面通道未就绪：${(detail ?? []).join(' / ')}`)
        },
        onExit: (detail) => {
          if (stopped) return
          ctx.logger?.warn?.(
            `[windows-desktop] 画面通道断开（${detail}），${config.stream.restartDelayMs} ms 后重连`,
          )
          scheduleChannelRestart()
        },
      },
    })
  }

  function scheduleChannelRestart() {
    clearTimeout(channelRestartTimer)
    channelRestartTimer = setTimeout(() => {
      if (stopped) return
      // 两条隧道各自独立看守：任何一条掉了都补起来，不因为另一条好着就不管。
      // SshTunnel.start() 在运行中调用是幂等的，所以可以无脑调用。
      void frameTunnel.start().catch(() => {})
      void mcpTunnel.start().catch(() => {})
      // 隧道可能换了端口，所以重建 channel 而不是复用旧的 URL。
      if (channel === undefined || !channel.running) {
        void frameKeyReady
          .then((frameKey) => {
            if (stopped) return
            if (channel === undefined) channel = makeChannel(frameKey)
            channel.start()
          })
          .catch(() => {})
      }
    }, config.stream.restartDelayMs)
    channelRestartTimer.unref?.()
  }

  /**
   * 隧道自己也会掉（网络抖动、被控机休眠）。给它们各挂一个看守定时器，
   * 避免出现「帧隧道活着、MCP 隧道死了但没人管」这种半死状态。
   */
  const tunnelWatchdog = setInterval(() => {
    if (stopped) return
    if (!frameTunnel.running) void frameTunnel.start().catch(() => {})
    if (!mcpTunnel.running) void mcpTunnel.start().catch(() => {})
    if (channel !== undefined && !channel.running) channel.start()
  }, 15000)
  tunnelWatchdog.unref?.()

  // 启动顺序：先隧道，再拉流。隧道失败也要让插件活着，只是画面显示错误。
  ctx.effect(() => {
    void (async () => {
      const frameKey = await frameKeyReady
      channel = makeChannel(frameKey)
      try {
        await Promise.all([frameTunnel.start(), mcpTunnel.start()])
      } catch (error) {
        ctx.logger?.warn?.(`[windows-desktop] 隧道启动失败：${error?.message ?? error}`)
      }
      channel.start()
    })()

    return () => {
      stopped = true
      clearTimeout(channelRestartTimer)
      clearInterval(tunnelWatchdog)
      channel?.stop()
      frameTunnel.stop()
      mcpTunnel.stop()
    }
  }, 'windows-desktop: frame channel')

  // ── 签名密钥（画面 token 用）──────────────────────────────────────────────
  const keyReady = loadOrCreateKey(defaultKeyPath()).catch((error) => {
    ctx.logger?.error?.(`[windows-desktop] 读取签名密钥失败：${error?.message ?? error}`)
    throw error
  })

  // ── 观看者管理 ────────────────────────────────────────────────────────────
  /** @type {Set<MultipartFrameWriter>} */
  const viewers = new Set()

  /**
   * 把 channel 接到一个 writer 上：先补一帧当前画面（避免首屏空白），
   * 之后逐帧推送。返回的 disposer 必须被调用，否则会泄漏订阅。
   */
  function attachViewer(writer) {
    viewers.add(writer)
    const latest = channel?.latestFrame
    if (latest !== undefined) writer.writeFrame(latest)

    const unsubscribe = channel?.subscribe((frame) => {
      if (writer.closed) return
      writer.writeFrame(frame)
    })

    return () => {
      unsubscribe?.()
      viewers.delete(writer)
    }
  }

  // ── 路由 ──────────────────────────────────────────────────────────────────
  ctx.inject(['webServer'], (scope) => {
    /**
     * 注册一条路由；注册与释放都包在 scope.effect 里，插件卸载时自动摘掉。
     * @param {'exact'|'prefix'} kind
     * @param {string} path
     * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>} handler
     */
    const register = (kind, path, handler) => {
      scope.effect(
        () =>
          scope.webServer.register({
            kind,
            path,
            handler: (req, res) => {
              Promise.resolve(handler(req, res)).catch((error) => {
                ctx.logger?.warn?.(`[windows-desktop] ${path} 处理失败：${error?.message ?? error}`)
                try {
                  sendError(res, error)
                } catch {
                  // 响应已经开始写出（例如 MJPEG 中途出错），只能放弃。
                }
              })
            },
          }),
        `windows-desktop: ${path}`,
      )
    }

    // 抓屏页：DSH 客户端 iframe 这个地址，普通浏览器也可以直接开。
    //
    // `?embed=1` 给 iframe 用：外层（client.js 的 DesktopShell）已经画了
    // 工具栏，页面只保留画面，否则会看到双层标题栏。
    register('exact', `${prefix}/viewer`, async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const embed = url.searchParams.get('embed') === '1'
      sendText(
        res,
        200,
        renderViewerHtml({
          prefix,
          refreshSeconds: config.ui.refreshSeconds,
          host: config.host,
          embed,
        }),
      )
    })

    // 签发一枚新的画面 token。
    register('exact', `${prefix}/grant`, async (req, res) => {
      requirePost(req)
      await readJsonBody(req)
      const key = await keyReady
      const { token, expiresAt } = signToken(key, { ttlSeconds: config.auth.tokenTtlSeconds })
      sendJson(res, 200, {
        ok: true,
        token,
        expiresAt,
        stream: { fps: config.stream.fps, scale: config.stream.scale, quality: config.stream.quality },
      })
    })

    // 画面本体：`/stream/<token>`。
    register('prefix', `${prefix}/stream`, async (req, res) => {
      const token = tailAfter(new URL(req.url ?? '/', 'http://localhost').pathname, `${prefix}/stream`)
      const key = await keyReady
      const verdict = verifyToken(key, token)
      if (!verdict.ok) {
        // 401 让前端知道该续期，而不是显示一个破损的图片。
        sendJson(res, verdict.reason === 'expired' ? 401 : 403, { ok: false, error: verdict.reason })
        return
      }

      const writer = new MultipartFrameWriter(res)
      const detach = attachViewer(writer)

      // 客户端断开 / 服务端主动关闭都要清理，否则订阅会一直挂着。
      req.on('close', () => {
        detach()
        writer.close()
      })
      res.on('close', () => {
        detach()
      })
    })

    // 状态：页面与工具共用。
    register('exact', `${prefix}/status`, async (req, res) => {
      sendJson(res, 200, {
        ok: true,
        ...(channel?.status() ?? { ready: false, hasFrame: false }),
        viewers: viewers.size,
        tunnel: {
          frame: { running: frameTunnel.running, port: frameTunnel.boundPort, errors: frameTunnel.errors },
          mcp: { running: mcpTunnel.running, port: mcpTunnel.boundPort, errors: mcpTunnel.errors },
        },
        limits: { ...config.stream },
      })
    })

    // 主动重启通道（页面上那个「重连」按钮）。
    register('exact', `${prefix}/restart`, async (req, res) => {
      requirePost(req)
      await readJsonBody(req)
      clearInterval(tunnelWatchdog)
      channel?.stop()
      frameTunnel.stop()
      mcpTunnel.stop()
      stopped = false
      scheduleChannelRestart()
      sendJson(res, 200, { ok: true })
    })

    // 取一张单帧快照（给 Agent 的工具用，也方便 curl 调试）。
    register('exact', `${prefix}/snapshot`, async (req, res) => {
      const frame = channel?.latestFrame
      if (frame === undefined) {
        sendJson(res, 503, { ok: false, error: 'no frame yet', status: channel?.status() ?? null })
        return
      }
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': String(frame.jpeg.length),
        'cache-control': 'no-store',
        'x-frame-sequence': String(frame.sequence),
        'x-frame-age-ms': String(Date.now() - frame.at),
      })
      res.end(frame.jpeg)
    })

    ctx.logger?.info?.(`[windows-desktop] 路由已挂载：${prefix}/{viewer,grant,stream,status,restart,snapshot}`)
  })

  // ── 工具 ──────────────────────────────────────────────────────────────────
  // 两个工具都只读，且不把图片塞进工具结果：Agent 需要看画面时用 snapshot
  // 拿到路径再 read_image，避免每步都往上下文里塞一张 JPEG。
  /** 把任意值渲染成一段文本，供工具卡片显示。 */
  const asText = (lines) => [{ type: 'text', text: lines.filter(Boolean).join('\n') }]

  const tools = [
    {
      name: 'windows_desktop_status',
      description:
        '检查到 Windows 被控机的实时画面通道状态：隧道是否连通、是否已收到帧、帧序号、帧龄、最近错误。用于确认画面流是否正常，不返回图片。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      timeoutMs: 10000,
      isConcurrencySafe: () => true,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) =>
          asText([
            `画面通道（${value.host ?? ''}）：${value.ready ? '已连' : '未连'}，`
              + `${value.hasFrame ? `帧 #${value.sequence}，${value.frameAgeMs} ms 前，${Math.round((value.frameBytes ?? 0) / 1024)} KB` : '尚无帧'}`,
            `隧道：帧 ${value.frameTunnel}；MCP ${value.mcpTunnel}`,
            `观看者：${value.viewers}`,
            value.errors?.length ? `最近错误：${value.errors.join(' / ')}` : '',
          ]),
      },
      async execute() {
        const status = channel?.status() ?? { ready: false, hasFrame: false }
        const errors = [
          ...(status.errors ?? []),
          ...(frameTunnel.errors ?? []).slice(-2),
          ...(mcpTunnel.errors ?? []).slice(-2),
        ]
        return {
          ok: status.ready === true && status.hasFrame === true,
          host: config.host,
          ready: status.ready ?? false,
          hasFrame: status.hasFrame ?? false,
          sequence: status.sequence ?? 0,
          frameAgeMs: status.frameAgeMs ?? null,
          frameBytes: status.frameBytes ?? null,
          viewers: viewers.size,
          frameTunnel: frameTunnel.running ? `通 127.0.0.1:${frameTunnel.boundPort}` : '未连',
          mcpTunnel: mcpTunnel.running ? `通 127.0.0.1:${mcpTunnel.boundPort}` : '未连',
          errors: errors.slice(-5),
          viewerUrl: `${prefix}/viewer`,
        }
      },
    },
    {
      name: 'windows_desktop_snapshot',
      description:
        '把当前远端桌面的最新一帧写成本地 JPEG 文件并返回绝对路径，供 read_image 查看。直接复用已经在跑的帧通道，不触发一次新的远端抓屏，所以比 screenshot 工具更快。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '可选的绝对保存路径。省略则写到系统临时目录。',
          },
        },
        additionalProperties: false,
      },
      timeoutMs: 15000,
      isConcurrencySafe: () => true,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) =>
          value.ok
            ? asText([
                `已保存最新一帧：${value.path}`,
                `尺寸 ${Math.round(value.bytes / 1024)} KB，帧 #${value.sequence}，${value.ageMs} ms 前`,
              ])
            : asText([`取帧失败：${value.error ?? 'unknown'}`]),
      },
      async execute(args) {
        const frame = channel?.latestFrame
        if (frame === undefined) {
          return { ok: false, error: 'no frame yet', status: channel?.status() ?? null }
        }
        const { writeFile, mkdtemp } = await import('node:fs/promises')
        const { tmpdir } = await import('node:os')
        const { join } = await import('node:path')

        const target =
          typeof args?.path === 'string' && args.path.startsWith('/')
            ? args.path
            : join(await mkdtemp(join(tmpdir(), 'dsh-windows-desktop-')), 'frame.jpg')

        await writeFile(target, frame.jpeg)
        return {
          ok: true,
          path: target,
          bytes: frame.jpeg.length,
          sequence: frame.sequence,
          ageMs: Date.now() - frame.at,
        }
      },
    },
  ]

  for (const tool of tools) {
    disposers.push(ctx.tools.register(tool))
  }

  ctx.effect(
    () => () => {
      for (const dispose of disposers.splice(0)) dispose()
      for (const writer of viewers) writer.close()
      viewers.clear()
    },
    'windows-desktop: cleanup',
  )

  ctx.logger?.info?.(
    `[windows-desktop] 已挂载（host=${config.host}, ${config.stream.fps} fps, scale=${config.stream.scale}）`,
  )
}
