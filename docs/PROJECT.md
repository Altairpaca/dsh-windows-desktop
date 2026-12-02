# 立项：dsh-windows-desktop

> 状态：骨架（Markdown 立项书，非最终文档）
> 立项日期：2026-12-02
> 作者：Altair Li + DSH agent-lead

## 一、要解决的问题

DSH 跑在 Linux 上，操纵 Windows 只能靠 [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 的 21 个工具，而它的交互模型是**纯请求/响应**：

- 每次 `Screenshot` 是最多 180 秒超时的一次性 RPC，返回一张静态图；
- 没有「现在屏幕上正在发生什么」的概念，Agent 点歪了人也不知道；
- 用户想接手只能自己去 Windows 前面坐下。

结果就是：**能干活，但不可监督。** 这是要补的第一个缺口。

第二个缺口是**接入成本**。现在装一套 Windows 远控要手工做很多事：被控机装 uv 工具、写 config.toml、建计划任务、本机配 SSH 隧道、systemd 单元、profile 里两条 MCP 条目、token 进凭据库。每台新机器重复一遍，且容易错（Host 校验、Session 隔离、代理绕过都是坑）。

**目标：一条 `dsh plugin add`，得到画面 + 工具。**

## 二、不做什么

明确划掉，避免范围膨胀：

| 不做 | 原因 |
|---|---|
| 重新实现键鼠 / shell / 文件工具 | Windows-MCP 已经做得很好，重写等于分叉上游 |
| 做远程桌面客户端（能远程操作的那类） | 那是 CrossDesk 的领域；我们要的是「Agent 干活时人能看到」，不是替代 RDP |
| 支持 macOS / Linux 被控 | 有需求再开，当前先把 Windows 一条做透 |
| 自动往被控机部署计划任务 | 需要写被控机系统状态，风险太高，留作显式文档步骤 |
| H.264 / WebRTC 编码 | 见第四节，MJPEG 在当前规模下是正确取舍 |

## 三、架构决策（含被实测推翻的两版）

这一节记录**为什么是现在这个架构**，因为前两版都被实测否掉了。

### 第 1 版（被否）：插件自己抓屏

最初的设想是插件在 DSH 主机上直接抓屏。**根本错误**：DSH 跑在 Linux 上，物理上看不到 Windows 屏幕。抓屏必须发生在被控机。

### 第 2 版（被否）：插件 over SSH 让被控机跑抓屏脚本

改成 `ssh <host> python -` 把抓屏脚本喂过去执行，stdout 就是帧流。看起来优雅，实测直接失败：

```
OSError: screen grab failed
```

原因：**sshd 跑在 Windows 的 Session 0，桌面在 Session 1。** Session 0 的进程没有交互桌面，任何抓屏 API 都拿不到像素。ffmpeg gdigrab 经 SSH 也是同样的错（`Failed to capture image (error 5)`）。

### 第 3 版（当前）：被控机常驻帧服务器 + 本机拉流

实测确认 `schtasks /it` 拉起的进程落在 **Session 1**，能正常抓到 `2560×1600`。于是：

- 被控机：`frame_server.py` 由计划任务以交互身份常驻，抓屏并以 MJPEG 提供；
- 本机：插件只管**拉流**，用 `ssh -L` 把回环端口接到被控机。

关键佐证：

| 实验 | 结果 |
|---|---|
| SSH 直启 python + `ImageGrab.grab()` | `OSError: screen grab failed` |
| SSH 直启 ffmpeg gdigrab | `Failed to capture image (error 5)` |
| `schtasks /it` 启 python + `ImageGrab.grab()` | `OK 2560×1600` |
| 帧服务器端到端 | 8.6 fps / 820 KB/s / 95 KB 每帧 |

### 为什么是 MJPEG 而不是 H.264

三个理由：

1. **前端零成本**：`<img src>` 直接播，不需要 WebSocket、WebCodecs 或任何解码代码；
2. **不受宿主策略影响**：CrossDesk 在 Codex 里就是被 `connect-src` 拦掉内环 WebSocket 才退化成 1 FPS 预览；
3. **画质够用**：8 fps / 95 KB 一帧，看 Agent 在做什么绰绰有余。

代价是带宽。820 KB/s 在 tailnet 上可以接受，但如果要 30 fps，H.264 会是必需——那时再说。

## 四、与现有方案的边界

**不替换现有的 Windows-MCP 接入，而是包一层：**

- 现有 profile 里的 `mcp-windows-desktop` / `mcp-home2-desktop` 两条条目继续可用；
- 本插件的 `cordis.patch.yml` 自带一条 `mcp-windows-desktop`，装了就同时得到工具和画面；
- 两者可以共存，但要避免同 `serverName` 冲突（插件用 `windows`，与现有条目同名，需要用户二选一或改名）。

**与 CrossDesk 的关系：** 不竞争。CrossDesk 是完整远程桌面产品（设备簿、中继、人工接管、多设备墙），本插件是「Agent 的可观测性 + 工具整合」。真要人机共驾且有桌面版 DSH，CrossDesk 更合适。

## 五、里程碑

### M0 · 骨架（当前）

- [x] git 仓库与目录结构
- [x] 配置解析（夹逼 + 默认值）
- [x] JPEG 切帧器（用真实流验证：42/42 帧）
- [x] MJPEG writer（latest-wins 背压）
- [x] HMAC token（画面凭证 + 帧服务器密钥分离）
- [x] SSH 隧道管理（端口冲突自动后移、断线重连）
- [x] FrameChannel（fetch 流式拉取 + 断线重连）
- [x] 抓屏页 HTML（自包含，可 iframe 可独立开）
- [x] 帧服务器（`agent/frame_server.py`，已在真机跑通）
- [x] 两条只读工具
- [x] 元数据（中英 locale、icon、DETAIL.md）

### M1 · 可安装

- [ ] 装进 profile，验证路由真的挂在 DSH webServer 上
- [ ] 浏览器里看到画面（`/viewer` 页）
- [ ] 验证 `windows_desktop_snapshot` 工具
- [ ] 被控机部署脚本（`agent/install.ps1`：注册计划任务、启动、自检）

### M2 · 好用

- [ ] 侧栏页面（`sidebar.panellist` + `main` 两个 slot，iframe 嵌 `/viewer`）
- [ ] 页面上加「暂停 / 重连 / 切换显示器」
- [ ] 多被控机支持（配置从单 `host` 变成数组）
- [ ] 断线时的用户可见提示（现在只有日志）

### M3 · 打磨

- [ ] 帧参数运行时可调（fps/quality 热改）
- [ ] 自动检测被控机是否部署了帧服务器，缺了就提示
- [ ] 打包与发布（npm publish，或 GitHub release tarball）
- [ ] 在没有画面时优雅降级（只显示 Windows-MCP 的工具面）

## 六、风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 上游 Windows-MCP 改接口 | 工具面失效 | 本插件不碰它的代码，只用标准 MCP 协议 |
| 被控机重启后帧服务器没起 | 画面消失但工具还在 | 计划任务 ONLOGON；插件提供 `/status` 明确报错 |
| 带宽被打满 | 影响其他网络使用 | 默认 8 fps / scale 0.5 已经很保守；可调 |
| Session 隔离在未来 Windows 版本变化 | 抓屏失效 | 有 `/status` 与明确错误信息，不会静默失败 |
| 多份 profile 端口冲突 | 隧道起不来 | `SshTunnel` 自带端口后移搜索 |

## 七、验收标准

M1 完成时，能同时满足：

1. 在一台干净的 DSH 上 `dsh plugin add` 本目录，不需要手工改 profile；
2. 打开侧栏能看到实时画面，帧率≥ 5 fps；
3. 同一个会话里，Agent 能调 `mcp__windows__Snapshot` 和 `windows_desktop_snapshot`；
4. 断开被控机后，插件不崩、页面显示明确错误，重连后自动恢复。
