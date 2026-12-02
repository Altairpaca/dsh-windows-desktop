# 被控机部署（Windows）

一句话：`.\install.ps1 -Key <密钥> -Standalone`

本文说明它做了什么、以及出问题时怎么查。

## 为什么需要单独的 agent

抓屏和键鼠**必须发生在被控机的 Session 1**（有交互桌面的会话）：

- 插件跑在 DSH 主机（Linux）上，物理上看不到 Windows 屏幕；
- 经 SSH 拉起的进程在 Session 0，`ImageGrab.grab()` 抛 `OSError: screen grab failed`，
  `SendInput` 也点不到桌面；
- 只有计划任务用 `/it` 拉起的进程在 Session 1。

所以被控机上必须常驻一个 agent，由计划任务以交互身份拉起。

## 快速开始

```powershell
# 在被控机上，普通 PowerShell 窗口即可
cd <本目录>
.\install.ps1 -Key <密钥> -Standalone
```

`-Standalone` 用 uv 建独立 Python 环境（Python 3.13），**不依赖机器上任何已有安装** ——
连 Windows-MCP 的 Python 都不需要。

没有 uv 时去掉 `-Standalone`，用机器上已有的 Python（需有 fastmcp / uiautomation 等）。

## 密钥从哪来

三处必须是同一个值：

1. 被控机 `install.ps1 -Key <值>`
2. DSH 侧 profile 的 `cordis.patch.yml` → `windows-desktop.config.auth.frameKey`
3. DSH 凭据 `~/.dsh/.credentials.yaml` → `windows_desktop_key`（MCP 用它做 Bearer）

插件首次运行会自动生成一把并存在：
`~/.dsh/cache/dsh-windows-desktop/frame.key`

自己造也行：

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
```

## 脚本做什么

1. **依赖检查**：`-Standalone` 时建 venv 并装 fastmcp/uiautomation/pillow/psutil/pywin32/comtypes
2. **放置 server.py** 到 `-InstallDir`（默认 `%USERPROFILE%\dsh-windows-desktop`）
3. **清理旧实例**：删旧计划任务 + 杀所有指向本插件 server.py 的进程（三轮复查）
4. **注册计划任务**：优先 `onlogon`（开机自启，需管理员），失败降级为 `once`
5. **启动并自检**：过四关才报成功
   - 端口监听
   - 运行在 Session 1
   - 工作进程（真正监听的那个）存活
   - 已出帧（seq > 0 且有尺寸）

## 端口

默认 **8200（MCP）/ 8201（帧）**，刻意避开 Windows-MCP 的 8000/8001，
所以两者可以并存，迁移期不打架。

## 排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `ModuleNotFoundError: uiautomation` | 依赖没装 | 用 `-Standalone` 重跑 |
| `capture error: screen grab failed` | 跑在 Session 0 | 重建任务，确认带 `/it` |
| `schtasks: Access is denied` | 无管理员 | 脚本会自动降级为 `once`，可忽略 |
| 端口不监听 | 端口被占 | 改 `-McpPort`/`-FramePort`，同步改 DSH 侧配置 |
| DSH 侧 401 | key 不一致 | 核对三处 key |
| DSH 侧 403 | 帧服务 key 不一致 | 同上 |
| 画面黑屏 | 锁屏或显示器休眠 | 需解锁；Windows 的限制 |
| 重启后失效 | 装成了 `once` 任务 | 用管理员重跑，或用 `onlogon` |

查看日志：

```powershell
schtasks /query /tn dsh_wd_agent /v /fo list
```

## 卸载

```powershell
schtasks /delete /tn dsh_wd_agent /f
Get-Process python* | Where-Object {
  $c = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)").CommandLine
  $c -like "*dsh-windows-desktop*server.py*"
} | Stop-Process -Force
Remove-Item -Recurse -Force <InstallDir>
```
