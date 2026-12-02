# 被控机部署（Windows）

本插件在 DSH 主机上跑，但**抓屏和键鼠必须发生在被控机的 Session 1 里**。
经 SSH 拉起的进程在 Session 0，`ImageGrab.grab()` 会抛 `OSError: screen grab failed`，
`SendInput` 也点不到桌面 —— 所以必须由计划任务以交互身份拉起。

## 一、装依赖

被控机上需要 `fastmcp`、`uiautomation`、`pillow`、`psutil`、`pywin32`、`comtypes`。
如果机器上已装过 Windows-MCP，前装依赖基本都在，只需补 `uiautomation`：

```powershell
$py = "$env:USERPROFILE\AppData\Roaming\uv\tools\windows-mcp\Scripts\python.exe"
uv pip install --python "$py" uiautomation
```

验证：

```powershell
& $py -c "import fastmcp, uiautomation, psutil, win32clipboard, PIL; print('OK')"
```

## 二、放文件

把 `agent/server.py` 传到被控机，例如 `F:\Tools\dsh-windows-desktop\server.py`。

## 三、取鉴权密钥

密钥要两边一致：被控机作为 `--key`，DSH 侧作为 `config.auth.frameKey`。

```bash
# 在 DSH 主机上
cat ~/.dsh/cache/dsh-windows-desktop/frame.key
```

如果文件不存在，先让插件跑一次（它会自动生成），或自己造一把：

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
```

## 四、注册为常驻服务

**关键是 `/it`** —— 没有它，任务跑在 Session 0，抓屏会失败。

```powershell
$py  = "$env:USERPROFILE\AppData\Roaming\uv\tools\windows-mcp\Scripts\python.exe"
$srv = "F:\Tools\dsh-windows-desktop\server.py"
$key = "把第三步拿到的密钥粘这里"
$host = "100.93.146.123"   # 本机 tailnet 地址，tailscale ip -4 查

$action = "`"$py`" `"$srv`" --host $host --mcp-port 8200 --frame-port 8201 --key $key --fps 8 --scale 0.5 --quality 70"
schtasks /create /tn dsh_wd_agent /tr $action /sc onlogon /it /rl limited /f
schtasks /run /tn dsh_wd_agent
```

验证：

```powershell
netstat -an | Select-String ":8200|:8201"       # 两个端口都应 LISTENING
Get-Process python | ForEach-Object { $_.SessionId }   # 应该是 1
```

## 五、确认是 Session 1

这是最容易踩的坑。用 MCP 调一次 `powershell` 工具，看它报告什么：

```powershell
(Get-Process -Id $PID).SessionId
```

返回 `1` 才对。返回 `0` 说明计划任务没带 `/it`，删掉重建。

## 端口说明

默认用 **8200（MCP）/ 8201（帧）**，刻意避开 Windows-MCP 的 8000/8001，
这样它可以和现有 Windows-MCP 并存，互不干扰。

## 排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `ModuleNotFoundError: uiautomation` | 依赖没装到该 Python | 用 `uv pip install --python <该python>` |
| `capture error: screen grab failed` | 跑在 Session 0 | 重建任务，确认带 `/it` |
| 端口不监听 | 端口被占 | 换 `--mcp-port`/`--frame-port`，同步改 DSH 侧配置 |
| DSH 侧 403 | 两边 key 不一致 | 核对 `--key` 与 `config.auth.frameKey` |
| 画面黑屏 | 锁屏或显示器休眠 | 需要解锁；这是 Windows 的限制 |
| `尚未调用 CoInitialize` | 线程没初始化 COM | 已在代码里 `_ensure_com()` 处理；若复现请报 issue |

## 卸载

```powershell
schtasks /delete /tn dsh_wd_agent /f
Get-Process python | ForEach-Object {
  $c = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)").CommandLine
  if ($c -like "*dsh-windows-desktop*") { Stop-Process -Id $_.Id -Force }
}
Remove-Item -Recurse -Force F:\Tools\dsh-windows-desktop
```
