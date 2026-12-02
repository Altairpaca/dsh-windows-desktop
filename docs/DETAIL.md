# Windows desktop · 技术说明

## 它做什么

装一个插件，做两件事：

1. **把一台 Windows 电脑的画面实时接进 DSH** —— 侧栏里能看，浏览器里也能看；
2. **提供完整的原生 Windows 工具面** —— 29 个工具，覆盖键鼠、UIA、PowerShell、注册表、进程、文件、剪贴板。

被控机上只跑一个 agent 进程，同时提供 MCP 与帧服务。

## 工具清单

| 类别 | 工具 |
|---|---|
| 画面 | `screenshot`、`display_info` |
| UI 自动化 | `ui_tree`、`click_element`、`type_into` |
| 键鼠 | `click`、`move_mouse_to`、`scroll`、`drag`、`press_key`、`type_text` |
| 窗口 | `list_windows`、`activate_window`、`launch_app` |
| 命令 | `powershell` |
| 注册表 | `registry_read`、`registry_write` |
| 进程 | `list_processes`、`kill_process` |
| 文件 | `read_file`、`write_file`、`list_dir` |
| 剪贴板 | `clipboard_get`、`clipboard_set` |
| 等待 | `wait`、`wait_for` |
| 批量 | `multi_select`、`multi_edit` |
| 通知 | `notification` |

另有本插件自己的 2 个工具：`windows_desktop_status`、`windows_desktop_snapshot`。

## 数据流

```
DSH 主机 (Linux)                        被控机 (Windows, Session 1)
┌──────────────────────────┐            ┌────────────────────────────┐
│ 插件                      │  ssh -L    │ agent/server.py            │
│  FrameChannel ────────────┼───────────▶│  :8201  MJPEG 帧服务       │
│   拉 127.0.0.1:18201      │  18201     │  ImageGrab → JPEG          │
│                           │            │                            │
│  dsh-mcp-client ──────────┼───────────▶│  :8200  MCP streamable-http│
│   连 127.0.0.1:18200      │  18200     │  29 个工具                 │
└──────────────────────────┘            └────────────────────────────┘
```

画面用 `multipart/x-mixed-replace` 传给浏览器，播放全靠原生 MJPEG：
一个 `<img>` 标签，不需要 WebSocket、WebCodecs 或任何前端解码代码。

## 三个必须知道的约束

**① 抓屏必须在被控机的 Session 1 里。** 插件在 DSH 主机上，物理上看不到 Windows 屏幕；
经 SSH 拉起的进程在 Session 0，同样抓不到（`OSError: screen grab failed`）。
只有 `schtasks /it` 以交互身份拉起的进程在 Session 1。

**② 一切都走本机回环。** DSH 启动时装了全局代理，`no_proxy` 只含回环地址；
直连 tailnet IP 会被代理吞掉。

**③ 隧道的远端必须写 tailnet IP。** Windows 回环不跨会话共享：
agent 在 Session 1，`sshd` 在 Session 0，远端写 `127.0.0.1` 会连不上。

## 鉴权

两条链路各一把钥匙，都是同一个值（`auth.frameKey`）：

- **MCP**：客户端在 `Authorization: Bearer <key>` 里带
- **帧服务**：浏览器在 `X-Frame-Key` 头里带

tailnet **不是**信任边界，所以应用层这一道不能省。
浏览器发不出自定义头，所以画面走 URL 里的 HMAC token（10 分钟有效，自动续期）。

## 实测数据

2560×1600 的被控机：

| 项 | 数值 |
|---|---|
| 抓屏上限（ImageGrab） | 20 fps |
| 端到端 MJPEG | 8–13 fps / 约 950 KB/s |
| 单帧（1280×800, q70） | 70–95 KB |
| 首帧延迟 | < 1 秒 |

带宽是这套方案唯一的真实代价。需要更低时调 `stream.fps` 或 `stream.scale`。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` | `altairpaca` | ssh 别名 |
| `remoteHost` | 空 | 被控机 tailnet 地址 |
| `remoteMcpPort` / `remoteFramePort` | `8200` / `8201` | 被控机端口 |
| `localMcpPort` / `localFramePort` | `18200` / `18201` | 本机回环端口 |
| `stream.fps` | `8` | 帧率 1–60 |
| `stream.scale` | `0.5` | 缩放 0.1–1 |
| `stream.quality` | `70` | JPEG 质量 10–95 |
| `auth.frameKey` | 空 | 留空则自动生成，但两端必须一致 |

## 已知限制

- **单被控机。** 一条通道对应一个 `host`。多机需要多份 profile 条目。
- **页面只监看，不能点。** 操作走工具。
- **带宽。** 950 KB/s 是 MJPEG 的代价。
- **重启后需重跑安装**（若非管理员装的 `once` 任务）。

## 与 Windows-MCP 的关系

工具面对齐了它的 19 个能力项，并且：

- **不依赖它的代码**：UIA 走 PyPI 的 `uiautomation`（Apache-2.0），其余用系统 API；
- **不依赖它的运行时**：`-Standalone` 建独立 Python 环境；
- **多 3 类能力**：`registry_write`、`drag`、`multi_*`。

唯一不对应的是它的 `ControlStatus` —— 那是它「人工接管」状态机的概念，本插件没有这个模型。

## 许可

MIT。UIA 能力依赖 [uiautomation](https://pypi.org/project/uiautomation/)（Apache-2.0），不 vendor 其代码。
