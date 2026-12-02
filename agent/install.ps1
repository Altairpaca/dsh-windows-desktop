# dsh-windows-desktop —— 被控机一键部署
#
# 用法（在被控机上，普通 PowerShell 窗口即可，不需要管理员）：
#   .\install.ps1 -Key <插件侧密钥> -Host <本机tailnet地址>
#
# 做四件事：
#   1. 检查/安装 Python 依赖（fastmcp、uiautomation 等）
#   2. 把 server.py 放到固定目录
#   3. 注册计划任务（必须 /it，否则跑在 Session 0 抓不到屏）
#   4. 启动并自检，报告是否真的在 Session 1 出帧
#
# 幂等：重复运行会先停掉旧任务与进程，再重建。

param(
    [Parameter(Mandatory = $true)]
    [string]$Key,

    [string]$HostAddress = "",
    [string]$PythonPath = "",
    [string]$InstallDir = "$env:USERPROFILE\dsh-windows-desktop",
    [int]$McpPort = 8200,
    [int]$FramePort = 8201,
    [int]$Fps = 8,
    [double]$Scale = 0.5,
    [int]$Quality = 70,
    [string]$TaskName = "dsh_wd_agent"
)

$ErrorActionPreference = "Stop"
function Say($msg, $color = "Gray") { Write-Host $msg -ForegroundColor $color }

Say "==============================================" Cyan
Say " dsh-windows-desktop  被控机部署" Cyan
Say "==============================================" Cyan

# ── 1. 定位 Python ────────────────────────────────────────────────────────────
if ($PythonPath -ne "") {
    if (-not (Test-Path $PythonPath)) { Say "✗ 指定的 Python 不存在: $PythonPath" Red; exit 1 }
} else {
    # 优先用 Windows-MCP 的 python（依赖最全），其次找任意 python
    $candidates = @(
        "$env:USERPROFILE\AppData\Roaming\uv\tools\windows-mcp\Scripts\python.exe",
        "F:\Tools\dsh-windows-desktop\python.exe"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { $PythonPath = $c; break }
    }
    if ($PythonPath -eq "") {
        $found = Get-Command python -ErrorAction SilentlyContinue
        if ($found) { $PythonPath = $found.Source }
    }
    if ($PythonPath -eq "") { Say "✗ 找不到 Python。用 -PythonPath 指定绝对路径。" Red; exit 1 }
}
Say "✓ Python: $PythonPath" Green

# ── 2. 检查依赖 ───────────────────────────────────────────────────────────────
Say "`n检查依赖..." Gray
$deps = @("fastmcp", "uiautomation", "psutil", "win32clipboard", "PIL")
$missing = @()
foreach ($d in $deps) {
    $ok = & $PythonPath -c "import $d" 2>&1
    if ($LASTEXITCODE -ne 0) { $missing += $d; Say "  ✗ $d" DarkYellow }
    else { Say "  ✓ $d" DarkGray }
}
if ($missing.Count -gt 0) {
    Say "`n安装缺失依赖: $($missing -join ', ')" Yellow
    $uv = Get-Command uv -ErrorAction SilentlyContinue
    if ($uv) {
        $map = @{ "win32clipboard" = "pywin32"; "PIL" = "pillow"; "psutil" = "psutil"
                  "fastmcp" = "fastmcp"; "uiautomation" = "uiautomation" }
        $pkgs = $missing | ForEach-Object { $map[$_] }
        & uv pip install --python "$PythonPath" @pkgs 2>&1 | Select-Object -Last 5
    } else {
        # uv 不可用时用 ensurepip 引导 pip
        & $PythonPath -m ensurepip --quiet 2>&1 | Out-Null
        $map = @{ "win32clipboard" = "pywin32"; "PIL" = "pillow"; "psutil" = "psutil"
                  "fastmcp" = "fastmcp"; "uiautomation" = "uiautomation" }
        $pkgs = $missing | ForEach-Object { $map[$_] }
        & $PythonPath -m pip install @pkgs 2>&1 | Select-Object -Last 5
    }
    # 复查
    foreach ($d in $missing) {
        & $PythonPath -c "import $d" 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { Say "✗ $d 仍不可用，请手工排查" Red; exit 1 }
    }
    Say "✓ 依赖已补齐" Green
} else {
    Say "✓ 依赖齐全" Green
}

# ── 3. 确定本机地址 ───────────────────────────────────────────────────────────
if ($HostAddress -eq "") {
    $ts = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($ts) {
        $HostAddress = (& tailscale ip -4 2>$null | Select-Object -First 1)
    }
    if ([string]::IsNullOrWhiteSpace($HostAddress)) {
        $HostAddress = "127.0.0.1"
        Say "⚠ 未检测到 tailnet，绑定 127.0.0.1（只能本机访问）" Yellow
    }
}
Say "✓ 监听地址: $HostAddress" Green

# ── 4. 放置 server.py ─────────────────────────────────────────────────────────
New-Item -ItemType Directory -Force $InstallDir | Out-Null
$serverPath = Join-Path $InstallDir "server.py"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$source = Join-Path $scriptDir "server.py"
if (-not (Test-Path $source)) {
    Say "✗ 找不到 server.py（应与 install.ps1 同目录）: $source" Red
    exit 1
}
# 源与目标同路径时 Copy-Item 会报 "cannot overwrite with itself"，
# 这恰恰是最常见的情况（就地部署），所以先判断。
if ([IO.Path]::GetFullPath($source) -ne [IO.Path]::GetFullPath($serverPath)) {
    Copy-Item $source $serverPath -Force
    Say "✓ server.py -> $serverPath" Green
} else {
    Say "✓ server.py 已就位: $serverPath" Green
}

# 语法检查
& $PythonPath -m py_compile $serverPath 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Say "✗ server.py 语法检查失败" Red; exit 1 }
Say "✓ 语法检查通过" Green

# ── 5. 停掉旧的 ───────────────────────────────────────────────────────────────
Say "`n清理旧实例..." Gray
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
schtasks /query /tn $TaskName > $null 2>&1
if ($LASTEXITCODE -eq 0) {
    schtasks /end /tn $TaskName > $null 2>&1
    schtasks /delete /tn $TaskName /f > $null 2>&1
    Say "  已删除旧计划任务" DarkGray
}
$ErrorActionPreference = $prevEap
Get-Process python -ErrorAction SilentlyContinue | ForEach-Object {
    $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)" -ErrorAction SilentlyContinue).CommandLine
    if ($cmd -like "*dsh-windows-desktop*server.py*") {
        Stop-Process -Id $_.Id -Force
        Say "  已停止旧进程 PID $($_.Id)" DarkGray
    }
}
Start-Sleep -Seconds 2

# ── 6. 注册计划任务（关键：/it）───────────────────────────────────────────────
Say "`n注册计划任务（/it = 在交互会话里运行）..." Gray
$argList = @(
    "`"$serverPath`"",
    "--host", $HostAddress,
    "--mcp-port", $McpPort,
    "--frame-port", $FramePort,
    "--key", $Key,
    "--fps", $Fps,
    "--scale", $Scale,
    "--quality", $Quality
) -join " "
$action = "`"$PythonPath`" $argList"

# 先试 onlogon（开机自启，需要管理员），失败则退到 once（本次会话可用）。
# 这样普通用户可以一次装好并立刻使用，管理员则可获得持久自启。
$prevEap2 = $ErrorActionPreference
$ErrorActionPreference = "Continue"
schtasks /create /tn $TaskName /tr $action /sc onlogon /it /rl limited /f > $null 2>&1
$persistent = ($LASTEXITCODE -eq 0)

if (-not $persistent) {
    Say "  ⚠ onlogon 需要管理员权限，改注册为一次性任务（本次登录有效）" Yellow
    schtasks /create /tn $TaskName /tr $action /sc once /st 23:59 /it /rl limited /f > $null 2>&1
    if ($LASTEXITCODE -ne 0) { $ErrorActionPreference = $prevEap2; Say "✗ 计划任务创建失败（需管理员？请用管理员 PowerShell 重跑）" Red; exit 1 }
}
$ErrorActionPreference = $prevEap2

if ($persistent) {
    Say "✓ 计划任务已创建（ONLOGON，开机自启）" Green
} else {
    Say "✓ 计划任务已创建（一次性；重启后需重跑本脚本或改用管理员）" Green
}

$prevEap3 = $ErrorActionPreference
$ErrorActionPreference = "Continue"
schtasks /run /tn $TaskName > $null 2>&1
$ErrorActionPreference = $prevEap3
Say "✓ 已启动，等待就绪..." Green

# ── 7. 自检 ───────────────────────────────────────────────────────────────────
Say "`n自检..." Gray
$ready = $false
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 800
    $listening = netstat -an | Select-String ":$FramePort\s"
    if ($listening) { $ready = $true; break }
}
if (-not $ready) {
    Say "✗ $FramePort 端口未监听，部署失败" Red
    Say "  排查：schtasks /query /tn $TaskName /v /fo list" Yellow
    exit 1
}
Say "✓ 帧端口 $FramePort 已监听" Green

# 确认在 Session 1
$procs = Get-Process python -ErrorAction SilentlyContinue | Where-Object {
    $c = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.Id)" -ErrorAction SilentlyContinue).CommandLine
    $c -like "*dsh-windows-desktop*server.py*"
}
if ($procs) {
    $sessions = $procs | ForEach-Object { $_.SessionId } | Select-Object -Unique
    if ($sessions -contains 0) {
        Say "✗ 进程跑在 Session 0，抓不到屏。计划任务必须带 /it" Red
        exit 1
    }
    Say "✓ 运行在 Session $($sessions -join ',')（有交互桌面）" Green
} else {
    Say "✗ 找不到 agent 进程" Red
    exit 1
}

# 实际拉一帧，确认真的能抓屏
try {
    $h = Invoke-RestMethod "http://${HostAddress}:${FramePort}/health" -Headers @{ "X-Frame-Key" = $Key } -TimeoutSec 8
    if ($h.hasFrame -and $h.seq -gt 0) {
        Say "✓ 已出帧：seq=$($h.seq) 尺寸=$($h.size -join 'x')" Green
    } else {
        Say "⚠ 端口通了但还没出帧（可能锁屏）" Yellow
    }
} catch {
    Say "⚠ health 探测失败：$($_.Exception.Message)" Yellow
}

Say "`n==============================================" Cyan
Say " 部署完成" Cyan
Say "==============================================" Cyan
Say "监听: $HostAddress  MCP=$McpPort  帧=$FramePort" White
if ($persistent) { Say "任务: $TaskName（ONLOGON，开机自启）" White }
else { Say "任务: $TaskName（一次性；重启后请重跑本脚本，或用管理员获得自启）" Yellow }
Say "目录: $InstallDir" White
Say ""
Say "接下来在 DSH 侧确认 config 里：" Yellow
Say "  host: <本机 ssh 别名>" Yellow
Say "  remoteHost: $HostAddress" Yellow
Say "  remoteMcpPort: $McpPort" Yellow
Say "  remoteFramePort: $FramePort" Yellow
Say "  auth.frameKey: $Key" Yellow
Say ""
Say "卸载: schtasks /delete /tn $TaskName /f" DarkGray
