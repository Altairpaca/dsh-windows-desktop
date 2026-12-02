# 贡献指南

## 开发环境

被控机（Windows）上需要 Python 3.11+，以及：

```
fastmcp uiautomation pillow psutil pywin32 comtypes
```

DSH 主机上只需要 Node 22+。

## 目录

| 路径 | 说明 |
|---|---|
| `index.js` | Host 半：帧通道、SSH 隧道、HTTP 路由、2 个工具 |
| `client.js` | 浏览器半：侧栏入口 + 整页 iframe |
| `lib/` | 帧切分、MJPEG writer、token、隧道、配置 |
| `agent/server.py` | 被控机 agent：29 个 MCP 工具 + MJPEG 帧服务 |
| `agent/install.ps1` | 一键部署脚本 |
| `cordis.patch.yml` | bundle 声明 |

## 改代码前必须知道的三件事

**① 抓屏和键鼠必须在被控机的 Session 1 里。**
插件跑在 DSH 主机（可能是 Linux），看不到 Windows 屏幕。
经 SSH 拉起的进程在 Session 0，`ImageGrab.grab()` 抛 `OSError: screen grab failed`，
`SendInput` 也点不到桌面。只有 `schtasks /it` 拉起的进程在 Session 1。

**② 隧道的远端要写 tailnet IP，不是 127.0.0.1。**
Windows 回环不跨会话共享：agent 在 Session 1，sshd 在 Session 0。

**③ DSH 主机一切走回环。**
DSH 启动时装了全局代理，`no_proxy` 只含回环地址，直连 tailnet IP 会被吞掉。

## 提交前

```bash
node --check index.js && node --check client.js
for f in lib/*.js; do node --check "$f"; done
python -m py_compile agent/server.py
npm pack --dry-run
```

CI 会跑同样的检查。

## 改 agent 工具时

- 用 `@mcp.tool` 装饰，参数带类型注解与 docstring（FastMCP 会转成 schema）
- 涉及 UIA 的工具，函数体第一行调 `_ensure_com()` —— 否则线程池里会报
  `WinError -2147221008 尚未调用 CoInitialize`
- 模块级函数不要与工具同名（Python 会把它当局部名，导致 `UnboundLocalError`）
- 返回 dict，失败时给 `{"ok": False, "error": "..."}` 而不是抛异常

## 报 issue 时带上

- 本机系统 + DSH 版本
- 被控机系统 + Python 版本
- `schtasks /query /tn dsh_wd_agent /v /fo list` 的输出
- `invoke-restmethod "http://<host>:8201/health" -Headers @{"X-Frame-Key"="<key>"}` 的结果
- 不要贴访问密码或 tailnet 全量拓扑
