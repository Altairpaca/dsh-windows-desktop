# 帧服务器部署（被控机 / Windows）

本插件在 DSH 主机上跑，但**抓屏必须发生在被控机的 Session 1 里**。
经 SSH 拉起的进程在 Session 0，`ImageGrab.grab()` 会抛 `OSError: screen grab failed`。
所以需要在被控机上常驻一个帧服务器，由计划任务以交互身份拉起。

## 前置

1. 已安装 [Windows-MCP](https://github.com/CursorTouch/Windows-MCP)，其 Python 解释器可用（自带 Pillow）；
2. 知道本机的 tailnet 地址（`tailscale ip -4`）；
3. 该地址上的 8001 端口能被子网内其它机器访问（Tailscale 默认允许）。

## 部署

把 `agent/frame_server.py` 传到被控机，例如 `F:\Tools\dsh-windows-desktop\frame_server.py`。

然后以管理员身份打开 PowerShell，**先手动跑一次**确认能抓屏：

```powershell
$py  = "$env:USERPROFILE\AppData\Roaming\uv\tools\windows-mcp\Scripts\python.exe"
$srv = "F:\Tools\dsh-windows-desktop\frame_server.py"

# 前台跑，看 stderr 是否打印 FRAME_SERVER_READY
& $py $srv --host 100.93.146.123 --port 8001 --key 换成你的key --fps 8 --scale 0.5 --quality 70
```

另一个窗口验证：

```powershell
Invoke-WebRequest "http://100.93.146.123:8001/health" -Headers @{"X-Frame-Key"="换成你的key"}
```

返回 `{"ok": true, "seq": ..., "hasFrame": true, "size": [1280, 800]}` 就说明通了。

## 注册为常驻服务

**关键是 `/it`**——没有它，任务会跑在 Session 0，抓不到屏。

```powershell
$py  = "$env:USERPROFILE\AppData\Roaming\uv\tools\windows-mcp\Scripts\python.exe"
$srv = "F:\Tools\dsh-windows-desktop\frame_server.py"
$key = "换成你的key"
$tailnet = "100.93.146.123"

$action = "`"$py`" `"$srv`" --host $tailnet --port 8001 --key $key --fps 8 --scale 0.5 --quality 70"

schtasks /create /tn dsh_frame_server /tr $action /sc onlogon /it /rl limited /f
schtasks /run /tn dsh_frame_server
```

验证：

```powershell
netstat -an | Select-String ":8001"
schtasks /query /tn dsh_frame_server /v /fo list
```

## 换 key

key 是帧服务器的唯一鉴权（`X-Frame-Key` 头）。生成一把：

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
```

把它填进**两边**：

- 被控机：上面的 `$key`
- DSH 主机：profile 的 `cordis.patch.yml` → `windows-desktop.config.auth.frameKey`

留空则插件会自己生成一把并存在 `~/.dsh/cache/dsh-windows-desktop/frame.key`，
但那样被控机就不知道 key 是什么——**生产环境必须显式配置成同一个值**。

## 排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `Invoke-WebRequest` 连不上 | 服务没起 / 绑错地址 | 看 `netstat`，确认绑的是 tailnet 地址不是 127.0.0.1 |
| 日志里 `capture error: screen grab failed` | 任务跑在 Session 0 | 删掉任务重建，确认带 `/it` |
| `403` | key 不匹配 | 两边核对同一个 key |
| 画面是黑的 | 被控机锁屏或显示器休眠 | 需要解锁；这是 Windows 的限制 |
| 从 DSH 主机连不上但本机 health 正常 | DSH 的全局代理吞了 tailnet | 这是预期行为——插件走 SSH 隧道，不直连 |

## 卸载

```powershell
schtasks /delete /tn dsh_frame_server /f
Remove-Item -Recurse -Force F:\Tools\dsh-windows-desktop
```
