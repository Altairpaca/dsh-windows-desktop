# dsh-windows-desktop

给 DeepSeek Harness 装上「一台 Windows 电脑」：实时画面 + 完整的 Windows 工具面，装一个插件就够。

## 它解决什么问题

DSH 跑在 Linux 上，Windows 那边什么也看不见。现有的 [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 提供了 21 个工具（键鼠、PowerShell、注册表、进程、文件），但它是纯请求/响应——每一步你只能等它返回一张静态截图，无法知道 Agent 现在到底在屏幕上做什么。

这个插件补上后半截：**把画面变成一条持续的流**，同时不重复实现工具面。

## 装什么 / 怎么看

```
dsh plugin --profile <profile> add <本目录>
```

装完后：

- **画面**：侧栏「Windows 桌面」页，或直接开 `<DSH>/plugins/dsh-windows-desktop/viewer`
- **工具**：`mcp__windows__*` 共 21 个，来自 Windows-MCP
- **本插件自己的工具**：`windows_desktop_status`（查通道状态）、`windows_desktop_snapshot`（取当前一帧存成本地 JPEG）

## 前置条件

被控机（Windows）需要：

1. 装好 [Windows-MCP](https://github.com/CursorTouch/Windows-MCP)，以 ONLOGON 计划任务常驻；
2. 部署本仓库的 `agent/frame_server.py`，同样用计划任务**以交互身份**拉起（`schtasks /it`）。这一步不能省——经 SSH 拉起的进程在 Session 0，抓不到桌面。

DSH 主机需要：

3. 在 `~/.ssh/config` 里配好到被控机的别名；
4. 在 profile 的 `cordis.patch.yml` 里填对 `host` 和 `remoteHost`。

## 为什么这么设计

三条实测结论决定了架构（细节见 [docs/DETAIL.md](docs/DETAIL.md)）：

- 抓屏**必须**在 Windows 的 Session 1 里，否则 `ImageGrab` 直接报 `screen grab failed`；
- 一切走本机回环，因为 DSH 的全局代理 `no_proxy` 只放行回环；
- 隧道远端必须写 tailnet IP，因为 Windows 回环不跨会话共享。

画面用原生 MJPEG，所以前端就是一张 `<img>`，没有解码代码、没有 WebSocket、不需要放行 CSP。

## 实测

2560×1600 的被控机：抓屏 20 fps，端到端 **8.6 fps / 约 820 KB/s**，每帧 95 KB。

## 状态

早期骨架。已经跑通的核心链路：隧道 → 帧服务器 → 拉流 → 切帧 → MJPEG 出给浏览器。UI（侧栏页面）与自动部署尚未完成。

## 许可

MIT。
