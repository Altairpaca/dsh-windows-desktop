# Windows desktop · 技术说明

## 它做什么

装一个插件，做两件事：

1. **把一台 Windows 电脑的画面实时接进 DSH** —— 侧栏里能看，浏览器里也能看；
2. **把 [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 的 21 个工具接进来** —— 键盘鼠标、PowerShell、注册表、进程、文件读写全都在。

键鼠操作不重复实现：那是 Windows-MCP 的职责，本插件只负责画面和把那套工具接上。

## 数据流

```
DSH 主机 (Linux)                          被控机 (Windows, Session 1)
┌──────────────────────────┐              ┌────────────────────────────┐
│ 本插件                    │  ssh -L      │ frame_server.py            │
│   FrameChannel ───────────┼──────────────▶ 监听 tailnet:8001          │
│     拉 127.0.0.1:18001    │   18001      │   ImageGrab → JPEG 循环    │
│                           │              │                            │
│  dsh-mcp-client ──────────┼──────────────▶ Windows-MCP :8000          │
│     连 127.0.0.1:18000    │   18000      │   （21 个工具）             │
└──────────────────────────┘              └────────────────────────────┘
```

画面用 `multipart/x-mixed-replace` 传给浏览器，所以播放全靠原生 MJPEG：一个 `<img>` 标签，不需要 WebSocket、WebCodecs 或任何前端解码代码。

## 三个必须知道的约束

这些是实测出来的，不是推测：

**① 抓屏必须在被控机的 Session 1 里。** 插件跑在 DSH 主机上，物理上看不到 Windows 屏幕。而经 SSH 拉起的进程在 Session 0，同样抓不到——实测直接抛 `OSError: screen grab failed`。只有 `schtasks /it` 以交互身份拉起的进程在 Session 1，能正常抓到 `2560×1600`。所以被控机上必须有一个常驻的 `frame_server.py`。

**② 一切都走本机回环。** DSH 启动时装了全局 undici 代理，`no_proxy` 只含回环地址。直连 tailnet IP 会被代理吞掉。插件只用 `127.0.0.1:1800x`，由 `ssh -L` 负责接到被控机。

**③ 隧道的远端必须写 tailnet IP。** Windows 的回环不跨会话共享：被控机的服务在 Session 1，`sshd` 在 Session 0，远端写 `127.0.0.1` 会连不上自己的服务。

## 实测数据

在 2560×1600 的被控机上测得：

| 项 | 数值 |
|---|---|
| 抓屏速度（ImageGrab，原始分辨率） | 20 fps |
| 单帧 JPEG q70 半分辨率（1280×800） | 5 ms 编码 / 95 KB |
| 端到端 MJPEG 流 | 8.6 fps / 约 820 KB/s |
| 首帧延迟 | < 1 秒 |

带宽是这套方案唯一的真实代价。需要更低时调 `stream.fps` 或 `stream.scale`。

## 配置

全部可调项在 profile 的 `cordis.patch.yml` 的 `config` 里：

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` | `altairpaca` | 本机 ssh config 里的别名 |
| `remoteHost` | 空 | 被控机自己的 tailnet 地址（隧道远端用） |
| `stream.fps` | `8` | 目标帧率，1–60 |
| `stream.scale` | `0.5` | 输出缩放，0.1–1 |
| `stream.quality` | `70` | JPEG 质量，10–95 |
| `auth.tokenTtlSeconds` | `600` | 画面 token 有效期 |
| `routes.prefix` | `/plugins/dsh-windows-desktop` | HTTP 路由前缀 |

## 已知限制

- **单被控机。** 一条帧通道对应一个 `host`。多机需要多份 profile 条目。
- **只能看，不能点。** 页面是纯监看。要操作走 Windows-MCP 的工具，或者在页面上看着 Agent 操作。
- **被控机需要一次性部署。** `frame_server.py` 和计划任务要装到被控机上，本插件不会自动部署（自动部署要动被控机的计划任务，风险太高，留作显式步骤）。
- **未在大量环境验证。** 目前只在 Windows 10 + Ubuntu 的组合上实测过。

## 许可

MIT。`agent/frame_server.py` 独立成文件，逻辑与 [Windows-MCP](https://github.com/CursorTouch/Windows-MCP)（MIT）的抓屏后端思路一致，但代码为本项目自行实现。
