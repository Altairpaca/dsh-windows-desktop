# 立项：dsh-windows-desktop

> 状态：**目标达成** —— 可完整替代 Windows-MCP，且不依赖它
> 立项：2026-12-02

## 目标

把 Windows 远控做成**一个 DSH 插件**：装上去就有实时画面和完整工具面，不再依赖 CursorTouch/Windows-MCP。

## 进展

### ✅ M0 骨架

- git 仓库、配置解析、JPEG 切帧、MJPEG writer、HMAC token、SSH 隧道

### ✅ M1 可安装可用

**已交付并实测**：

- [x] 被控机 agent：24 个 MCP 工具 + MJPEG 帧服务，单进程
- [x] 装进 web profile，`application: applied`
- [x] 6 条 HTTP 路由挂到 DSH webServer
- [x] 浏览器可看到实时画面（8–13 fps，实测抓到真实桌面帧）
- [x] `mcp__win__*` 24 个工具进入工具面，实调通过
- [x] 双隧道（MCP 18200 + 帧 18201）各自看守与重连
- [x] 中文 PowerShell 输出、UIA 中文窗口标题正常

### ✅ M2 体验（部分）

- [x] 一键部署脚本 `agent/install.ps1`（含 -Standalone 独立环境）
- [x] 自助鉴权（MCP Bearer + 帧 X-Frame-Key）
- [ ] 侧栏页面自动打开（现在要点图标）
- [ ] 多被控机
- [ ] 帧参数热改

## 目标达成核查（2026-12-02）

| 目标条件 | 状态 | 证据 |
|---|---|---|
| 全套工具面 | ✅ | 29 个工具，12 类全覆盖 |
| 实时画面直播 | ✅ | 11–13 fps，帧龄 <200ms |
| 被控机只需一个 agent | ✅ | `agent/` 只有 server.py + install.ps1 |
| DSH 侧一条命令 | ✅ | `install_bundle` → applied |
| 不依赖 Windows-MCP | ✅ | agent 用自有 venv，`依赖 windows-mcp: False` |

**不再依赖的证据**：agent 的解释器是
`F:\Tools\dsh-windows-desktop\venv\Scripts\python.exe`，
不是 Windows-MCP 的 Python。

## 工具面对照 Windows-MCP（20 项）

覆盖 19 项，唯一不对应的是 `ControlStatus`（人工接管状态机，本插件无此模型）。
另有扩展：`registry_write`、`drag`、`multi_select`、`multi_edit`。

## 架构迭代记录

这个项目的第一版架构是错的，记录在这里防止重犯。

### 第 1 版（否）：插件自己抓屏
**根本错误**：插件在 Linux 上，物理看不到 Windows 屏幕。

### 第 2 版（否）：插件 over SSH 让被控机跑抓屏脚本
看似优雅，实测直接失败：

```
OSError: screen grab failed
```

原因：sshd 在 Session 0，桌面在 Session 1。ffmpeg gdigrab 经 SSH 同样失败。

### 第 3 版（采用）：被控机常驻 agent + 本机拉流

实测 `schtasks /it` 拉起的进程在 Session 1，能抓 `2560×1600`。

| 实验 | 结果 |
|---|---|
| SSH 直启 python + ImageGrab | `OSError: screen grab failed` |
| SSH 直启 ffmpeg gdigrab | `Failed to capture image (error 5)` |
| `schtasks /it` + ImageGrab | `OK 2560×1600` |

## 关键技术决策

**用 uiautomation 而不是 vendor Windows-MCP 的 UIA 代码。**
Windows-MCP 的 `uia/` 有 14k 行，看起来是自研，实际是从
[yinkaisheng/Python-UIAutomation-for-Windows](https://github.com/yinkaisheng/Python-UIAutomation-for-Windows)（Apache-2.0）
整体搬来的。直接 PyPI 依赖 `uiautomation` 2.0.29 即可，省 14k 行维护负担。

**用 MJPEG 而不是 H.264。**
前端零成本（`<img>` 直接播）、不受宿主 CSP 影响、8 fps 够看。
代价是 950 KB/s 带宽，可接受。

**端口避开 8000/8001。**
用 8200/8201，让本插件可以和现有 Windows-MCP 并存，迁移期不打架。

## 踩过的坑

1. `press_key` 函数名被 MCP 工具同名遮蔽 → Python 作用域问题，改名为 `send_key`
2. UIA 报 `尚未调用 CoInitialize` → 每个 UIA 工具入口要 `_ensure_com()`
3. `FrameChannel.start()` 把 `#stopped` 写进 return 条件 → `stop()` 过就永不起
4. MCP 隧道失败后无人重试 → 加 15 秒看守定时器
5. PowerShell 中文乱码 → 强制 UTF8 输出 + UTF-8/GBK 双解码
6. registry 二进制值塞进 JSON → 转 base64
7. SSH 上传大文件不可靠 → 改用 base64 内嵌 PowerShell 脚本

## 验收状态

| 验收项 | 状态 |
|---|---|
| 一条命令安装 | ✅ `install_bundle` applied |
| 侧栏看到画面 | ✅ 路由可达、画面 8–13 fps |
| Agent 能调工具 | ✅ `mcp__win__*` 24 个，实调通过 |
| 断开后不崩、自动恢复 | ✅ 看守定时器验证 |
| 中文正常 | ✅ |

## 风险

| 风险 | 缓解 |
|---|---|
| 上游 uiautomation 改接口 | 只用稳定的 GetRootControl/GetChildren/BoundingRectangle |
| Windows 未来改 Session 模型 | `/status` 会明确报错，不静默 |
| 带宽打满 | 默认已保守；可调 |
