"""
dsh-windows-desktop agent —— 在被控机 Session 1 里运行，一个进程干两件事：

  1. MCP 服务（streamable-http）：完整的 Windows 工具面
     （截图、UIA 树、点击、输入、滚动、快捷键、PowerShell、
      注册表、进程、文件、剪贴板、窗口、显示）。
  2. MJPEG 帧服务：持续抓屏，供 DSH 插件拉流做实时画面。

为什么合在一个进程：两者都必须跑在 **Session 1**（有交互桌面）。
经 SSH 拉起的进程在 Session 0，既抓不到桌面也点不了鼠标；
只有计划任务（schtasks /it）拉起的进程在 Session 1。

依赖（被控机上，一次装好）：
    uv pip install --python <python> fastmcp uiautomation pillow psutil pywin32 comtypes
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import hmac
import io
import json
import os
import queue
import subprocess
import sys
import threading
import time
import winreg
from urllib.parse import unquote
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import psutil
import uiautomation as auto
from PIL import ImageGrab

BOUNDARY = "dsh-windows-desktop-frame"

# ──────────────────────────────────────────────────────────────────────────────
# 元素缓存：ui_tree 返回的 id → UIA 控件
# ──────────────────────────────────────────────────────────────────────────────

_ELEMENTS: dict = {}
_ELEMENT_ORDER: list = []
_ELEMENT_CAP = 800


def _remember(element_id: str, control) -> None:
    """记住一个控件，按 FIFO 淘汰，避免长会话把整棵树都攥住。"""
    _ELEMENTS[element_id] = control
    _ELEMENT_ORDER.append(element_id)
    while len(_ELEMENT_ORDER) > _ELEMENT_CAP:
        _ELEMENTS.pop(_ELEMENT_ORDER.pop(0), None)


# ──────────────────────────────────────────────────────────────────────────────
# 帧管道
# ──────────────────────────────────────────────────────────────────────────────

_latest: dict = {"jpeg": None, "seq": 0, "at": 0.0, "size": None}
_lock = threading.Lock()


def capture_loop(fps: float, scale: float, quality: int, all_screens: bool) -> None:
    """持续抓屏。抓屏失败不能让循环死掉——锁屏、切换用户时都会失败。"""
    interval = 1.0 / fps if fps > 0 else 0.125
    next_at = time.perf_counter()
    while True:
        try:
            kwargs = {"all_screens": True} if all_screens else {}
            image = ImageGrab.grab(**kwargs)
            if scale < 0.999:
                image = image.resize(
                    (max(1, int(image.width * scale)), max(1, int(image.height * scale))),
                    resample=1,
                )
            buffer = io.BytesIO()
            image.save(buffer, "JPEG", quality=quality, optimize=False)
            with _lock:
                _latest["jpeg"] = buffer.getvalue()
                _latest["seq"] += 1
                _latest["at"] = time.time()
                _latest["size"] = (image.width, image.height)
        except Exception as exc:
            sys.stderr.write("capture error: %s\n" % exc)
            sys.stderr.flush()
            time.sleep(0.5)
        next_at += interval
        delay = next_at - time.perf_counter()
        if delay > 0:
            time.sleep(delay)
        else:
            next_at = time.perf_counter()


class FrameHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    key = ""

    def log_message(self, fmt, *args):
        pass

    def log_error(self, fmt, *args):
        # 客户端中途断开属于正常情况，不写日志。
        text = fmt % args if args else fmt
        if "Connection" in text or "Broken pipe" in text:
            return
        super().log_error(fmt, *args)

    def _authorized(self) -> bool:
        return self.key == "" or self.headers.get("X-Frame-Key", "") == self.key

    def do_GET(self):
        if not self._authorized():
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._json({
                "ok": True,
                "seq": _latest["seq"],
                "hasFrame": _latest["jpeg"] is not None,
                "size": _latest["size"],
                "ageMs": int((time.time() - _latest["at"]) * 1000) if _latest["at"] else None,
            })
            return
        if path == "/snapshot":
            with _lock:
                jpeg = _latest["jpeg"]
            if jpeg is None:
                self.send_response(503)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(jpeg)))
            self.end_headers()
            self.wfile.write(jpeg)
            return
        if path == "/":
            self._stream()
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _json(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=%s" % BOUNDARY)
        self.send_header("Cache-Control", "no-cache, no-store")
        self.end_headers()
        last_seq = -1
        try:
            while True:
                with _lock:
                    jpeg = _latest["jpeg"]
                    seq = _latest["seq"]
                if jpeg is not None and seq != last_seq:
                    last_seq = seq
                    self.wfile.write(
                        ("--%s\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n"
                         % (BOUNDARY, len(jpeg))).encode()
                    )
                    self.wfile.write(jpeg)
                    self.wfile.write(b"\r\n")
                    self.wfile.flush()
                else:
                    time.sleep(0.01)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            # 观看者关页面/切网络时这些都会抛。它们是正常断连，不是错误，
            # 必须吞掉 —— 否则每次有人关掉画面，日志里就多一段 traceback。
            return


# ──────────────────────────────────────────────────────────────────────────────
# 输入控制：SendInput
# ──────────────────────────────────────────────────────────────────────────────

MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_HWHEEL = 0x1000
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004

ULONG_PTR = ctypes.POINTER(ctypes.c_ulong)


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", ctypes.c_long),
        ("dy", ctypes.c_long),
        ("mouseData", ctypes.c_ulong),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", ctypes.c_ushort),
        ("wScan", ctypes.c_ushort),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", ctypes.c_ulong),
        ("wParamL", ctypes.c_short),
        ("wParamH", ctypes.c_ushort),
    ]


class _INPUTunion(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", ctypes.c_ulong), ("union", _INPUTunion)]


_user32 = ctypes.windll.user32


# UIA（COM）要求调用它的线程先 CoInitialize。FastMCP 在线程池里执行同步工具，
# 每个线程都可能没初始化过 COM，所以每个需要 UIA 的工具入口都要先调一次。
def _ensure_com() -> None:
    """在当前线程初始化 COM（幂等）。UIA 的所有调用都依赖它。"""
    try:
        ctypes.windll.ole32.CoInitializeEx(None, 0x2)  # COINIT_APARTMENTTHREADED
    except Exception:
        pass


def _send(*inputs: INPUT) -> None:
    array = (INPUT * len(inputs))(*inputs)
    _user32.SendInput(len(inputs), ctypes.byref(array), ctypes.sizeof(INPUT))


def move_mouse(x: int, y: int) -> None:
    _user32.SetCursorPos(int(x), int(y))


def _mouse_button(button: str, down: bool) -> None:
    flags = {
        ("left", True): MOUSEEVENTF_LEFTDOWN,
        ("left", False): MOUSEEVENTF_LEFTUP,
        ("right", True): MOUSEEVENTF_RIGHTDOWN,
        ("right", False): MOUSEEVENTF_RIGHTUP,
        ("middle", True): MOUSEEVENTF_MIDDLEDOWN,
        ("middle", False): MOUSEEVENTF_MIDDLEUP,
    }[(button, down)]
    _send(INPUT(type=INPUT_MOUSE, union=_INPUTunion(mi=MOUSEINPUT(0, 0, 0, flags, 0, None))))


def click_at(x: int, y: int, button: str = "left", double: bool = False) -> None:
    move_mouse(x, y)
    time.sleep(0.02)
    for _ in range(2 if double else 1):
        _mouse_button(button, True)
        time.sleep(0.02)
        _mouse_button(button, False)
        if double:
            time.sleep(0.04)


def scroll_wheel(amount: int, horizontal: bool = False) -> None:
    flag = MOUSEEVENTF_HWHEEL if horizontal else MOUSEEVENTF_WHEEL
    _send(INPUT(type=INPUT_MOUSE, union=_INPUTunion(mi=MOUSEINPUT(0, 0, int(amount) * 120, flag, 0, None))))


def type_unicode(text: str) -> None:
    """逐字符用 KEYEVENTF_UNICODE 发送，绕过键盘布局——中文、emoji 都能进。"""
    for char in text:
        for flags in (KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP):
            _send(INPUT(type=INPUT_KEYBOARD, union=_INPUTunion(ki=KEYBDINPUT(0, ord(char), flags, 0, None))))
        time.sleep(0.002)


_VK = {
    "CTRL": 0x11, "ALT": 0x12, "SHIFT": 0x10, "WIN": 0x5B, "META": 0x5B,
    "ENTER": 0x0D, "ESC": 0x1B, "TAB": 0x09, "SPACE": 0x20, "BACKSPACE": 0x08,
    "DELETE": 0x2E, "HOME": 0x24, "END": 0x23, "PAGEUP": 0x21, "PAGEDOWN": 0x22,
    "UP": 0x26, "DOWN": 0x28, "LEFT": 0x25, "RIGHT": 0x27,
    "F1": 0x70, "F2": 0x71, "F3": 0x72, "F4": 0x73, "F5": 0x74, "F6": 0x75,
    "F7": 0x76, "F8": 0x77, "F9": 0x78, "F10": 0x79, "F11": 0x7A, "F12": 0x7B,
}


def _key_down(vk: int) -> None:
    _send(INPUT(type=INPUT_KEYBOARD, union=_INPUTunion(ki=KEYBDINPUT(vk, 0, 0, 0, None))))


def _key_up(vk: int) -> None:
    _send(INPUT(type=INPUT_KEYBOARD, union=_INPUTunion(ki=KEYBDINPUT(vk, 0, KEYEVENTF_KEYUP, 0, None))))

def _vk_for_char(char: str) -> int | None:
    """单字符 → 虚拟键码（当前键盘布局）。

    KEYEVENTF_UNICODE 注入的字符完全不看修饰键，所以 Ctrl/Alt/Shift + 字符必须走
    真实键码；字母数字直接取码，其余符号交给 VkKeyScanW 按布局解析。
    """
    if len(char) != 1:
        return None
    upper = char.upper()
    if "A" <= upper <= "Z" or "0" <= upper <= "9":
        return ord(upper)
    try:
        _user32.VkKeyScanW.restype = ctypes.c_short
        code = int(_user32.VkKeyScanW(ctypes.c_wchar(char)))
    except Exception:
        return None
    vk = code & 0xFF
    return vk if vk not in (0x00, 0xFF) else None


def send_key(key: str, modifiers: list | None = None) -> None:
    mods = [_VK[m.upper()] for m in (modifiers or [])]
    code = _VK.get(key.upper())
    if code is None:
        if len(key) != 1:
            raise ValueError("unknown key: %s" % key)
        # 没有修饰键时才退回 Unicode 注入：中文/emoji 都能进，但它不携带修饰键，
        # 所以 Ctrl+A / Ctrl+L 这类组合键必须用真实键码发送。
        if not mods:
            type_unicode(key)
            return
        code = _vk_for_char(key)
        if code is None:
            raise ValueError("no keycode for %r on the active layout" % key)
    for mod in mods:
        _key_down(mod)
    try:
        time.sleep(0.01)  # 修饰键先落地，避免目标应用只看字符键
        _key_down(code)
        _key_up(code)
    finally:
        for mod in reversed(mods):
            _key_up(mod)


# ──────────────────────────────────────────────────────────────────────────────
# MCP 工具面
# ──────────────────────────────────────────────────────────────────────────────

_HIVES = {
    "HKCU": winreg.HKEY_CURRENT_USER,
    "HKLM": winreg.HKEY_LOCAL_MACHINE,
    "HKCR": winreg.HKEY_CLASSES_ROOT,
    "HKU": winreg.HKEY_USERS,
    "HKCC": winreg.HKEY_CURRENT_CONFIG,
}


def _decode_console(raw: bytes) -> str:
    """解码子进程输出：先 UTF-8，失败再 GBK，最后宽松替换。"""
    for encoding in ("utf-8", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")



def _ps_quote(text: str) -> str:
    """把字符串包成 PowerShell 单引号字面量（单引号内加倍转义）。"""
    return "'" + str(text).replace("'", "''") + "'"


def _bounds_of(control) -> list | None:
    """读控件的屏幕矩形，失败返回 None。"""
    try:
        rect = control.BoundingRectangle
        return [rect.left, rect.top, rect.right, rect.bottom]
    except Exception:
        return None


def _find_control(scope, needle: str, want_enabled: bool = False, max_nodes: int = 1200):
    """在 UIA 子树里找第一个名字匹配的控件；depth-first，有节点上限。"""
    stack = [scope]
    seen = 0
    while stack and seen < max_nodes:
        node = stack.pop()
        seen += 1
        try:
            name = (node.Name or "").lower()
            if needle == "" or needle in name:
                if not want_enabled or node.IsEnabled:
                    return node
        except Exception:
            pass
        try:
            stack.extend(node.GetChildren())
        except Exception:
            continue
    return None


def _split_hive(key_path: str):
    hive_name, _, sub = key_path.partition("\\")
    return _HIVES.get(hive_name.upper()), sub


# ──────────────────────────────────────────────────────────────────────────────
# 浏览器桥：Chrome 扩展 ↔ agent（回环 WebSocket）
#
# 为什么不用 --remote-debugging-port：Chrome 136+ 一旦用默认 profile 启动就忽略
# 这个开关（stderr: DevTools remote debugging requires a non-default data directory），
# 而用户要的恰恰是「带登录态的那个 Chrome」。扩展本来就跑在 profile 内部，
# 用 chrome.scripting / chrome.tabs 就能点、能读、能截图，不受那条限制。
#
# 拓扑：扩展 → ws://127.0.0.1:<bridge-port>?token=<key>（只绑回环）
#       本进程 ←→ 扩展用 {id, cmd, params} / {id, ok, result} 一问一答。
# ──────────────────────────────────────────────────────────────────────────────

_BRIDGE: dict = {
    "conn": None,
    "out": queue.Queue(),
    "pending": {},
    "seq": 0,
    "lock": threading.Lock(),
    "info": {},
    "started_at": None,
    "last_seen": None,
}


def _bridge_log(line: str) -> None:
    try:
        path = os.path.join(os.environ.get("TEMP", "."), "dsh-browser-bridge.log")
        if os.path.exists(path) and os.path.getsize(path) > 512 * 1024:
            os.replace(path, path + ".1")
        with open(path, "a", encoding="utf-8") as fh:
            fh.write("%s %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), line))
    except Exception:
        pass


def _bridge_probe_path(conn) -> str:
    for attr in ("request", "handshake_request"):
        req = getattr(conn, attr, None)
        if req is None:
            continue
        path = getattr(req, "path", None)
        if isinstance(path, str):
            return path
    return ""


def _bridge_authorized(conn, token: str) -> bool:
    if not token:
        return True
    path = _bridge_probe_path(conn)
    query = path.split("?", 1)[1] if "?" in path else ""
    got = ""
    for part in query.split("&"):
        if part.startswith("token="):
            got = unquote(part[6:])
    if got and hmac.compare_digest(got, token):
        return True
    # URL 里没带或带错时，再给一次机会：扩展连上后会先发 hello {token}
    try:
        first = conn.recv(timeout=8)
    except Exception:
        return False
    try:
        msg = json.loads(first)
    except Exception:
        return False
    if msg.get("type") != "hello":
        return False
    return hmac.compare_digest(str(msg.get("token", "")), token)


def _bridge_reader(conn) -> None:
    for raw in conn:
        try:
            msg = json.loads(raw)
        except Exception:
            continue
        if msg.get("type") == "ping":
            _BRIDGE["last_seen"] = time.time()
            continue
        cid = msg.get("id")
        if cid is None or "ok" not in msg:
            continue
        with _BRIDGE["lock"]:
            box = _BRIDGE["pending"].pop(cid, None)
        if box is not None:
            box["reply"] = msg
            box["event"].set()


def _bridge_writer(conn) -> None:
    while True:
        payload = _BRIDGE["out"].get()
        if payload is None:
            return
        try:
            conn.send(payload)
        except Exception:
            return


def _bridge_handler(conn) -> None:
    global _bridge_token
    if not _bridge_authorized(conn, _bridge_token):
        _bridge_log("auth rejected (path=%r)" % _bridge_probe_path(conn))
        try:
            conn.close(code=4401, reason="bad token")
        except Exception:
            pass
        return
    _bridge_log("extension connected")
    with _BRIDGE["lock"]:
        _BRIDGE["conn"] = conn
        _BRIDGE["pending"].clear()
        while not _BRIDGE["out"].empty():
            try:
                _BRIDGE["out"].get_nowait()
            except Exception:
                break
        _BRIDGE["info"] = {}
    threading.Thread(target=_bridge_writer, args=(conn,), daemon=True).start()
    try:
        _bridge_reader(conn)
    finally:
        _BRIDGE["out"].put(None)
        with _BRIDGE["lock"]:
            if _BRIDGE["conn"] is conn:
                _BRIDGE["conn"] = None
                pending, _BRIDGE["pending"] = _BRIDGE["pending"], {}
        for box in pending.values():
            box["reply"] = {"ok": False, "error": "extension disconnected"}
            box["event"].set()


_bridge_token = ""


def bridge_start(port: int, token: str) -> None:
    """在被控端回环起 WS 服务（扩展会主动连上来）。"""
    global _bridge_token
    _bridge_token = token
    try:
        from websockets.sync.server import serve as _ws_serve
    except Exception as exc:  # 没装 websockets 就只报错，不影响其它工具
        sys.stderr.write("BRIDGE_UNAVAILABLE %s\n" % exc)
        return

    def _run():
        try:
            with _ws_serve(_bridge_handler, "127.0.0.1", port, ping_interval=20, ping_timeout=60) as server:
                _BRIDGE["started_at"] = time.time()
                sys.stderr.write("BRIDGE_READY 127.0.0.1:%d\n" % port)
                sys.stderr.flush()
                server.serve_forever()
        except Exception as exc:
            sys.stderr.write("BRIDGE_ERROR %s\n" % exc)
            sys.stderr.flush()

    threading.Thread(target=_run, daemon=True).start()


def bridge_call(cmd: str, params: dict | None = None, timeout: float = 40.0):
    with _BRIDGE["lock"]:
        conn = _BRIDGE["conn"]
        if conn is None:
            raise RuntimeError(
                "浏览器扩展没连上：在 Chrome 里加载/启用 dsh-chrome-bridge 扩展，"
                "并把桥地址填成 ws://127.0.0.1:<bridge-port>"
            )
        _BRIDGE["seq"] += 1
        cid = "c%d" % _BRIDGE["seq"]
        box = {"event": threading.Event(), "reply": None}
        _BRIDGE["pending"][cid] = box
        _BRIDGE["out"].put(json.dumps({"id": cid, "cmd": cmd, "params": params or {}}))
    try:
        if not box["event"].wait(timeout):
            raise TimeoutError("扩展 %.0fs 内没回应 %s" % (timeout, cmd))
        reply = box["reply"] or {}
    finally:
        with _BRIDGE["lock"]:
            _BRIDGE["pending"].pop(cid, None)
    if not reply.get("ok"):
        raise RuntimeError(reply.get("error") or "扩展返回失败")
    return reply.get("result")


def _browser(fn, *args, **kwargs):
    """把扩展异常收敛成 {ok:false, error}，避免 MCP 调用直接炸。"""
    try:
        result = fn(*args, **kwargs)
        if isinstance(result, dict):
            return {"ok": True, **result}
        return {"ok": True, "result": result}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def build_mcp():
    from fastmcp import FastMCP

    mcp = FastMCP(name="dsh-windows-desktop")

    # ── 截图 ────────────────────────────────────────────────────────────────

    @mcp.tool
    def screenshot(save_path: str = "", scale: float = 1.0) -> dict:
        """Capture the screen as a PNG file and return its absolute path.

        Args:
            save_path: absolute path for the PNG; omit to write into the system temp directory.
            scale: resize factor applied to the capture (0.1-1.0); 1.0 keeps native pixels.
        """
        import tempfile

        image = ImageGrab.grab(all_screens=True)
        if 0.1 <= scale < 0.999:
            image = image.resize(
                (max(1, int(image.width * scale)), max(1, int(image.height * scale))), resample=1
            )
        if save_path == "":
            save_path = os.path.join(tempfile.mkdtemp(prefix="dsh-win-"), "screen.png")
        image.save(save_path, "PNG")
        return {
            "path": save_path,
            "width": image.width,
            "height": image.height,
            "bytes": os.path.getsize(save_path),
        }

    # ── UIA 树 ──────────────────────────────────────────────────────────────

    @mcp.tool
    def ui_tree(window_name: str = "", max_depth: int = 6, max_nodes: int = 300, filter: str = "") -> dict:
        """Dump the UI Automation tree of the desktop or one window.

        Every node carries its control type, name, automation id, bounds and the
        element id that click_element / type_into accept.

        Args:
            window_name: substring of a top-level window title; omit for the whole desktop.
            max_depth: how many levels deep to walk.
            max_nodes: hard cap on returned nodes.
            filter: case-insensitive substring kept against name, automation id and control type.
        """
        _ensure_com()
        root = auto.GetRootControl()
        if window_name:
            target = None
            for window in root.GetChildren():
                if window_name.lower() in (window.Name or "").lower():
                    target = window
                    break
            if target is None:
                return {
                    "ok": False,
                    "error": "no window matching %r" % window_name,
                    "candidates": [w.Name for w in root.GetChildren() if w.Name],
                }
            root = target

        nodes: list = []
        counter = {"n": 0}
        needle = filter.lower()

        def walk(control, depth: int):
            if len(nodes) >= max_nodes or depth > max_depth:
                return
            counter["n"] += 1
            element_id = "e%d" % counter["n"]
            _remember(element_id, control)
            try:
                rect = control.BoundingRectangle
                bounds = [rect.left, rect.top, rect.right, rect.bottom]
            except Exception:
                bounds = None
            name = (control.Name or "")[:200]
            automation_id = getattr(control, "AutomationId", "") or ""
            control_type = control.ControlTypeName
            if (
                needle == ""
                or needle in name.lower()
                or needle in automation_id.lower()
                or needle in control_type.lower()
            ):
                nodes.append({
                    "id": element_id,
                    "type": control_type,
                    "name": name,
                    "automation_id": automation_id,
                    "class": getattr(control, "ClassName", "") or "",
                    "bounds": bounds,
                    "depth": depth,
                })
            try:
                children = control.GetChildren()
            except Exception:
                children = []
            for child in children:
                walk(child, depth + 1)
                if len(nodes) >= max_nodes:
                    return

        walk(root, 0)
        return {"ok": True, "count": len(nodes), "nodes": nodes}

    @mcp.tool
    def click_element(element_id: str, double: bool = False) -> dict:
        """Click the centre of a UIA element previously returned by ui_tree.

        Args:
            element_id: the element id from a recent ui_tree call.
            double: send a double click instead of a single click.
        """
        _ensure_com()
        control = _ELEMENTS.get(element_id)
        if control is None:
            return {"ok": False, "error": "unknown element id (call ui_tree again)"}
        try:
            rect = control.BoundingRectangle
            x = (rect.left + rect.right) // 2
            y = (rect.top + rect.bottom) // 2
        except Exception as exc:
            return {"ok": False, "error": "element has no bounds: %s" % exc}
        click_at(x, y, double=double)
        return {"ok": True, "x": x, "y": y, "name": control.Name or ""}

    @mcp.tool
    def type_into(element_id: str, text: str, clear: bool = True) -> dict:
        """Focus a UIA element, then type text into it.

        Args:
            element_id: the element id from a recent ui_tree call.
            text: the text to type; sent as Unicode so any language works.
            clear: select existing content first (Ctrl+A) before typing.
        """
        _ensure_com()
        control = _ELEMENTS.get(element_id)
        if control is None:
            return {"ok": False, "error": "unknown element id (call ui_tree again)"}
        try:
            control.SetFocus()
        except Exception:
            try:
                rect = control.BoundingRectangle
                click_at((rect.left + rect.right) // 2, (rect.top + rect.bottom) // 2)
            except Exception as exc:
                return {"ok": False, "error": "cannot focus element: %s" % exc}
        time.sleep(0.1)
        if clear:
            send_key("A", ["CTRL"])
            time.sleep(0.05)
        type_unicode(text)
        return {"ok": True, "typed": len(text)}

    # ── 键鼠 ────────────────────────────────────────────────────────────────

    @mcp.tool
    def click(x: int, y: int, button: str = "left", double: bool = False) -> dict:
        """Click at absolute screen coordinates.

        Args:
            x: screen x in pixels.
            y: screen y in pixels.
            button: left, right or middle.
            double: send a double click.
        """
        click_at(int(x), int(y), button=button, double=double)
        return {"ok": True, "x": x, "y": y}

    @mcp.tool
    def move_mouse_to(x: int, y: int) -> dict:
        """Move the pointer to absolute screen coordinates without clicking."""
        move_mouse(int(x), int(y))
        return {"ok": True, "x": x, "y": y}

    @mcp.tool
    def scroll(amount: int, horizontal: bool = False) -> dict:
        """Scroll the mouse wheel.

        Args:
            amount: wheel notches; positive scrolls up (or right), negative down (or left).
            horizontal: scroll horizontally instead of vertically.
        """
        scroll_wheel(int(amount), horizontal=horizontal)
        return {"ok": True}

    @mcp.tool
    def drag(from_x: int, from_y: int, to_x: int, to_y: int, duration_ms: int = 300) -> dict:
        """Press the left button at one point, drag to another, then release."""
        move_mouse(int(from_x), int(from_y))
        time.sleep(0.05)
        _mouse_button("left", True)
        steps = max(2, int(duration_ms) // 20)
        for index in range(1, steps + 1):
            ratio = index / steps
            move_mouse(int(from_x + (to_x - from_x) * ratio), int(from_y + (to_y - from_y) * ratio))
            time.sleep(duration_ms / steps / 1000)
        _mouse_button("left", False)
        return {"ok": True}

    @mcp.tool
    def press_key(key: str, modifiers: list | None = None) -> dict:
        """Press one key, optionally with modifiers held down.

        Args:
            key: a name such as ENTER, ESC, TAB, F5, UP, or a single character.
            modifiers: any of CTRL, ALT, SHIFT, WIN.
        """
        send_key(key, modifiers or [])
        return {"ok": True}

    @mcp.tool
    def type_text(text: str) -> dict:
        """Type text at the current focus as Unicode, so any language works."""
        type_unicode(text)
        return {"ok": True, "length": len(text)}

    # ── 窗口 / 应用 ──────────────────────────────────────────────────────────

    @mcp.tool
    def list_windows() -> dict:
        """List the visible top-level windows with title, class and bounds."""
        _ensure_com()
        windows = []
        for window in auto.GetRootControl().GetChildren():
            try:
                rect = window.BoundingRectangle
                windows.append({
                    "title": window.Name or "",
                    "class": window.ClassName or "",
                    "handle": window.NativeWindowHandle,
                    "bounds": [rect.left, rect.top, rect.right, rect.bottom],
                })
            except Exception:
                continue
        return {"ok": True, "count": len(windows), "windows": windows}

    @mcp.tool
    def activate_window(title: str) -> dict:
        """Bring the first window whose title contains the substring to the foreground.

        Args:
            title: case-insensitive substring of the window title.
        """
        _ensure_com()
        for window in auto.GetRootControl().GetChildren():
            if title.lower() in (window.Name or "").lower():
                try:
                    window.SetActive()
                    window.SetFocus()
                    return {"ok": True, "title": window.Name}
                except Exception as exc:
                    return {"ok": False, "error": str(exc)}
        return {"ok": False, "error": "no window matching %r" % title}

    @mcp.tool
    def launch_app(command: str, args: list | None = None, wait: bool = False) -> dict:
        """Start an executable or open a document/URL through the Windows shell.

        Args:
            command: an executable path, a document path, or an http(s) URL.
            args: optional argument list.
            wait: block until the process exits (bounded to 30 seconds).
        """
        if command.startswith(("http://", "https://")):
            os.startfile(command)
            return {"ok": True, "opened": command}
        process = subprocess.Popen([command, *(args or [])])
        if wait:
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                return {"ok": True, "pid": process.pid, "note": "still running after 30s"}
        return {"ok": True, "pid": process.pid}

    # ── PowerShell ───────────────────────────────────────────────────────────

    @mcp.tool
    def powershell(command: str, timeout_seconds: int = 60) -> dict:
        """Run a PowerShell command and return its stdout, stderr and exit code.

        Args:
            command: the PowerShell script to run.
            timeout_seconds: kill the process after this many seconds (1-600).
        """
        timeout = max(1, min(600, int(timeout_seconds)))
        try:
            completed = subprocess.run(
                [
                    "powershell.exe", "-NoProfile", "-NonInteractive",
                    "-ExecutionPolicy", "Bypass",
                    # 强制 UTF-8 输出，否则中文 Windows 默认按 GBK 写管道，
                    # 到这边按 UTF-8 解码就是一堆问号。
                    "-Command", "$OutputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " + command,
                ],
                capture_output=True,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            return {"ok": False, "error": "timed out after %ds" % timeout}
        return {
            "ok": completed.returncode == 0,
            "exitCode": completed.returncode,
            "stdout": _decode_console(completed.stdout)[-20000:],
            "stderr": _decode_console(completed.stderr)[-8000:],
        }

    # ── 注册表 ───────────────────────────────────────────────────────────────

    @mcp.tool
    def registry_read(key_path: str, value_name: str = "") -> dict:
        """Read a registry key, or one value inside it.

        Args:
            key_path: full path such as HKCU\\\\Software\\\\Microsoft\\\\Windows.
            value_name: omit to list the key's values and sub-keys.
        """
        hive, sub = _split_hive(key_path)
        if hive is None:
            return {"ok": False, "error": "unknown hive in %r" % key_path}
        with winreg.OpenKey(hive, sub) as key:
            if value_name:
                value, kind = winreg.QueryValueEx(key, value_name)
                # 二进制值不能直接塞进 JSON，转 base64 并标明类型。
                if isinstance(value, bytes):
                    import base64 as b64_module

                    return {
                        "ok": True,
                        "name": value_name,
                        "value": b64_module.b64encode(value).decode("ascii"),
                        "valueEncoding": "base64",
                        "type": kind,
                    }
                return {"ok": True, "name": value_name, "value": value, "type": kind}
            values = []
            index = 0
            while True:
                try:
                    name, data, kind = winreg.EnumValue(key, index)
                except OSError:
                    break
                if isinstance(data, bytes):
                    import base64 as b64_module

                    data = {"base64": b64_module.b64encode(data).decode("ascii")}
                values.append({"name": name, "value": data, "type": kind})
                index += 1
            subkeys = []
            index = 0
            while True:
                try:
                    subkeys.append(winreg.EnumKey(key, index))
                except OSError:
                    break
                index += 1
            return {"ok": True, "values": values, "subkeys": subkeys}

    @mcp.tool
    def registry_write(key_path: str, value_name: str, value: str, value_type: str = "string") -> dict:
        """Create or update one registry value.

        Args:
            key_path: full path such as HKCU\\\\Software\\\\MyApp.
            value_name: the value to write.
            value: the data as a string; numeric types are converted.
            value_type: string, dword, qword or expand_string.
        """
        hive, sub = _split_hive(key_path)
        if hive is None:
            return {"ok": False, "error": "unknown hive in %r" % key_path}
        kinds = {
            "string": winreg.REG_SZ,
            "dword": winreg.REG_DWORD,
            "qword": winreg.REG_QWORD,
            "expand_string": winreg.REG_EXPAND_SZ,
        }
        kind = kinds.get(value_type.lower())
        if kind is None:
            return {"ok": False, "error": "unknown type: %s" % value_type}
        data = int(value) if kind in (winreg.REG_DWORD, winreg.REG_QWORD) else value
        with winreg.CreateKeyEx(hive, sub, 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, value_name, 0, kind, data)
        return {"ok": True}

    # ── 进程 ─────────────────────────────────────────────────────────────────

    @mcp.tool
    def list_processes(filter: str = "", limit: int = 40, sort_by: str = "cpu") -> dict:
        """List running processes.

        Args:
            filter: case-insensitive substring matched against the process name.
            limit: how many rows to return (1-500).
            sort_by: cpu, memory or name.
        """
        rows = []
        for process in psutil.process_iter(["pid", "name", "cpu_percent", "memory_info", "status"]):
            try:
                name = process.info["name"] or ""
                if filter and filter.lower() not in name.lower():
                    continue
                memory = process.info["memory_info"]
                rows.append({
                    "pid": process.info["pid"],
                    "name": name,
                    "cpu": process.info["cpu_percent"],
                    "memory_mb": round((memory.rss if memory else 0) / 1048576, 1),
                    "status": process.info["status"],
                })
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
        key = {"cpu": "cpu", "memory": "memory_mb", "name": "name"}.get(sort_by, "cpu")
        rows.sort(key=lambda row: row[key], reverse=key != "name")
        return {"ok": True, "count": len(rows), "processes": rows[: max(1, min(500, limit))]}

    @mcp.tool
    def kill_process(pid: int = 0, name: str = "", force: bool = False) -> dict:
        """Terminate a process by pid or by exact name.

        Args:
            pid: the process id; takes priority over name.
            name: exact process name such as notepad.exe.
            force: kill without allowing a clean shutdown.
        """
        killed = []
        if pid:
            process = psutil.Process(int(pid))
            process.kill() if force else process.terminate()
            killed.append(int(pid))
        elif name:
            for process in psutil.process_iter(["pid", "name"]):
                if (process.info["name"] or "").lower() == name.lower():
                    process.kill() if force else process.terminate()
                    killed.append(process.info["pid"])
        else:
            return {"ok": False, "error": "give pid or name"}
        return {"ok": True, "killed": killed}

    # ── 文件系统 ─────────────────────────────────────────────────────────────

    @mcp.tool
    def read_file(path: str, offset: int = 0, limit: int = 2000) -> dict:
        """Read a UTF-8 text file.

        Args:
            path: absolute path.
            offset: 0-based line to start from.
            limit: how many lines to return.
        """
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            lines = handle.readlines()
        selected = lines[int(offset) : int(offset) + int(limit)]
        return {
            "ok": True,
            "path": path,
            "totalLines": len(lines),
            "offset": int(offset),
            "lines": [
                {"number": int(offset) + index + 1, "text": line.rstrip("\n")}
                for index, line in enumerate(selected)
            ],
        }

    @mcp.tool
    def write_file(path: str, content: str, append: bool = False) -> dict:
        """Write UTF-8 text to a file, creating parent directories as needed.

        Args:
            path: absolute path.
            content: the text to write.
            append: append instead of replacing the file.
        """
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "a" if append else "w", encoding="utf-8") as handle:
            handle.write(content)
        return {"ok": True, "path": path, "bytes": os.path.getsize(path)}

    @mcp.tool
    def list_dir(path: str, pattern: str = "") -> dict:
        """List a directory.

        Args:
            path: absolute directory path.
            pattern: optional glob such as *.log.
        """
        import glob as glob_module

        target = os.path.join(path, pattern) if pattern else path
        entries = []
        for item in glob_module.glob(target):
            try:
                stat = os.stat(item)
                entries.append({
                    "path": item,
                    "name": os.path.basename(item),
                    "is_dir": os.path.isdir(item),
                    "size": stat.st_size,
                    "modified": int(stat.st_mtime),
                })
            except OSError:
                continue
        return {"ok": True, "count": len(entries), "entries": entries[:1000]}

    # ── 剪贴板 ───────────────────────────────────────────────────────────────

    @mcp.tool
    def clipboard_get() -> dict:
        """Read the text currently on the clipboard."""
        import win32clipboard

        win32clipboard.OpenClipboard()
        try:
            if win32clipboard.IsClipboardFormatAvailable(win32clipboard.CF_UNICODETEXT):
                return {"ok": True, "text": win32clipboard.GetClipboardData(win32clipboard.CF_UNICODETEXT)}
            return {"ok": True, "text": ""}
        finally:
            win32clipboard.CloseClipboard()

    @mcp.tool
    def clipboard_set(text: str) -> dict:
        """Replace the clipboard text.

        Args:
            text: the text to place on the clipboard.
        """
        import win32clipboard

        win32clipboard.OpenClipboard()
        try:
            win32clipboard.EmptyClipboard()
            win32clipboard.SetClipboardData(win32clipboard.CF_UNICODETEXT, text)
        finally:
            win32clipboard.CloseClipboard()
        return {"ok": True, "length": len(text)}

    # ── 显示 ─────────────────────────────────────────────────────────────────

    @mcp.tool
    def display_info() -> dict:
        """Report the screen size, virtual desktop rectangle and monitor count."""
        _user32.SetProcessDPIAware()
        return {
            "ok": True,
            "screen": {
                "width": _user32.GetSystemMetrics(0),
                "height": _user32.GetSystemMetrics(1),
                "virtual": {
                    "x": _user32.GetSystemMetrics(76),
                    "y": _user32.GetSystemMetrics(77),
                    "width": _user32.GetSystemMetrics(78),
                    "height": _user32.GetSystemMetrics(79),
                },
            },
            "monitors": _user32.GetSystemMetrics(80),
        }


    # ── 等待与条件轮询 ───────────────────────────────────────────────────────

    @mcp.tool
    def wait(seconds: float = 1.0) -> dict:
        """Pause execution for a specified duration in seconds.

        Use when waiting for: applications to launch/load, UI animations to
        complete, page content to render, dialogs to appear, or between rapid
        actions. Prefer wait_for when you know what you are waiting for.

        Args:
            seconds: how long to wait (0-60).
        """
        span = max(0.0, min(60.0, float(seconds)))
        time.sleep(span)
        return {"ok": True, "waitedSeconds": span}

    @mcp.tool
    def wait_for(
        text: str = "",
        condition: str = "text_exists",
        timeout_seconds: float = 10.0,
        window_name: str = "",
    ) -> dict:
        """Wait until a UI condition is satisfied, polling the accessibility tree.

        Conditions: text_exists, active_window, element_exists, element_enabled,
        focused_element. Provide text and/or window_name depending on the condition.

        Args:
            text: the name/text to look for (case-insensitive substring).
            condition: text_exists, active_window, or any of the element_* forms.
            timeout_seconds: how long to poll before giving up (0.5-60).
            window_name: restrict the search to one top-level window.
        """
        _ensure_com()
        deadline = time.time() + max(0.5, min(60.0, float(timeout_seconds)))
        interval = 0.25
        needle = text.lower()
        last_error = ""

        while time.time() < deadline:
            try:
                root = auto.GetRootControl()
                scope = root
                if window_name:
                    scope = None
                    for window in root.GetChildren():
                        if window_name.lower() in (window.Name or "").lower():
                            scope = window
                            break
                    if scope is None:
                        time.sleep(interval)
                        continue

                if condition == "active_window":
                    target = auto.GetForegroundControl()
                    name = (target.Name or "") if target else ""
                    if needle == "" or needle in name.lower():
                        return {"ok": True, "matched": True, "title": name}
                elif condition in ("element_enabled", "focused_element"):
                    found = _find_control(scope, needle, want_enabled=condition == "element_enabled")
                    if found is not None:
                        return {
                            "ok": True,
                            "matched": True,
                            "name": found.Name or "",
                            "bounds": _bounds_of(found),
                        }
                else:  # text_exists / element_exists
                    found = _find_control(scope, needle)
                    if found is not None:
                        return {
                            "ok": True,
                            "matched": True,
                            "name": found.Name or "",
                            "type": found.ControlTypeName,
                            "bounds": _bounds_of(found),
                        }
            except Exception as exc:
                last_error = str(exc)
            time.sleep(interval)

        return {
            "ok": True,
            "matched": False,
            "timedOut": True,
            "condition": condition,
            "text": text,
            "error": last_error or None,
        }

    # ── 批量操作 ─────────────────────────────────────────────────────────────

    @mcp.tool
    def multi_select(coords: list, press_ctrl: bool = True) -> dict:
        """Select several items in a row, optionally holding Ctrl.

        Args:
            coords: list of [x, y] pairs in absolute screen pixels.
            press_ctrl: hold Ctrl between clicks (multi-select) instead of plain clicks.
        """
        if not isinstance(coords, list) or not coords:
            return {"ok": False, "error": "coords must be a non-empty list of [x, y]"}
        points = [(int(pair[0]), int(pair[1])) for pair in coords if len(pair) >= 2]
        if press_ctrl:
            _key_down(_VK["CTRL"])
        try:
            for x, y in points:
                click_at(x, y)
                time.sleep(0.06)
        finally:
            if press_ctrl:
                _key_up(_VK["CTRL"])
        return {"ok": True, "clicked": len(points)}

    @mcp.tool
    def multi_edit(fields: list) -> dict:
        """Enter text into several input fields in order.

        Args:
            fields: list of {"x": int, "y": int, "text": str, "clear": bool?}
        """
        if not isinstance(fields, list) or not fields:
            return {"ok": False, "error": "fields must be a non-empty list"}
        written = 0
        for index, field in enumerate(fields):
            try:
                x, y = int(field["x"]), int(field["y"])
                text = str(field.get("text", ""))
            except (KeyError, TypeError, ValueError):
                return {"ok": False, "error": "field %d needs x, y and text" % index, "written": written}
            click_at(x, y)
            time.sleep(0.12)
            if field.get("clear", True):
                send_key("A", ["CTRL"])
                time.sleep(0.05)
            type_unicode(text)
            written += 1
        return {"ok": True, "written": written}

    # ── 通知 ─────────────────────────────────────────────────────────────────

    @mcp.tool
    def notification(title: str, message: str, app_id: str = "") -> dict:
        """Send a Windows toast notification.

        Args:
            title: the heading.
            message: the body text.
            app_id: a registered AppUserModelID. Defaults to PowerShell's,
                which renders reliably without registering anything.
        """
        # 用 PowerShell 的 AppID 做默认，避免手工注册 AppUserModelID。
        app = app_id or r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
        script = (
            "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null;"
            "$t=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent("
            "[Windows.UI.Notifications.ToastTemplateType]::ToastText02);"
            "$n=$t.GetElementsByTagName('text');"
            "$n.Item(0).AppendChild($t.CreateTextNode(%s)) | Out-Null;"
            "$n.Item(1).AppendChild($t.CreateTextNode(%s)) | Out-Null;"
            "$toast=[Windows.UI.Notifications.ToastNotification]::new($t);"
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(%s).Show($toast)"
        ) % (_ps_quote(title), _ps_quote(message), _ps_quote(app))
        completed = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            timeout=30,
        )
        return {
            "ok": completed.returncode == 0,
            "stderr": _decode_console(completed.stderr)[-1000:],
        }

    # ── 浏览器（Chrome 扩展桥，默认 profile 也能用）─────────────────────────

    @mcp.tool
    def browser_status() -> dict:
        """Check whether the browser extension is connected to this agent.

        Returns connected state, bridge port, how long it has been up, and the
        extension's own reported version when it answers a ping.
        """
        with _BRIDGE["lock"]:
            connected = _BRIDGE["conn"] is not None
            started = _BRIDGE["started_at"]
            last = _BRIDGE["last_seen"]
        out = {
            "ok": True,
            "connected": connected,
            "started_at": started,
            "last_seen": last,
            "pending": len(_BRIDGE["pending"]),
        }
        if connected:
            try:
                out["extension"] = bridge_call("ping", {}, timeout=10)
            except Exception as exc:
                out["ok"] = False
                out["error"] = str(exc)
        return out

    @mcp.tool
    def browser_tabs(all_windows: bool = False) -> dict:
        """List the browser's tabs (id, title, url, active, pinned).

        Args:
            all_windows: list every window's tabs instead of only the current one.
        """
        return _browser(lambda: {"tabs": bridge_call("tabs.list", {"all": bool(all_windows)})})

    @mcp.tool
    def browser_open(url: str, new_tab: bool = False, tab_id: int | None = None) -> dict:
        """Open a URL, either in a new tab or by navigating an existing one.

        Args:
            url: absolute URL to open.
            new_tab: true creates a tab and leaves the current page alone.
            tab_id: target tab for in-place navigation; defaults to the active tab.
        """
        if new_tab:
            return _browser(lambda: bridge_call("tab.create", {"url": url}))
        return _browser(lambda: bridge_call("nav.goto", {"url": url, "tabId": tab_id}))

    @mcp.tool
    def browser_tab(action: str, tab_id: int | None = None) -> dict:
        """Activate or close a tab.

        Args:
            action: "activate" or "close".
            tab_id: tab to act on; defaults to the active tab.
        """
        cmd = {"activate": "tab.activate", "close": "tab.close"}.get(action)
        if cmd is None:
            return {"ok": False, "error": "action must be activate or close"}
        return _browser(lambda: bridge_call(cmd, {"tabId": tab_id}))

    @mcp.tool
    def browser_read(
        tab_id: int | None = None,
        selector: str = "",
        links: bool = False,
        max_chars: int = 20000,
    ) -> dict:
        """Read the visible text of a page (optionally one element).

        Args:
            tab_id: tab to read; defaults to the active tab.
            selector: CSS selector limiting the read to one subtree.
            links: also return the subtree's links (text + href, deduped, max 200).
            max_chars: truncate the text at this many characters.
        """
        return _browser(
            lambda: bridge_call(
                "page.read",
                {
                    "tabId": tab_id,
                    "selector": selector or None,
                    "links": bool(links),
                    "maxChars": max(500, int(max_chars)),
                },
            )
        )

    @mcp.tool
    def browser_click(selector: str, tab_id: int | None = None) -> dict:
        """Click the first element matching a CSS selector (script-level click).

        Args:
            selector: CSS selector of the element to click.
            tab_id: tab to act on; defaults to the active tab.
        """
        return _browser(lambda: bridge_call("page.click", {"selector": selector, "tabId": tab_id}))

    @mcp.tool
    def browser_click_text(text: str, tab_id: int | None = None, nth: int = 0) -> dict:
        """Click the element whose visible text matches (exact first, then contains).

        Args:
            text: visible label to look for, e.g. a button caption.
            tab_id: tab to act on; defaults to the active tab.
            nth: pick the nth-best match when several elements carry the text.
        """
        return _browser(
            lambda: bridge_call("page.clickText", {"text": text, "tabId": tab_id, "nth": int(nth)})
        )

    @mcp.tool
    def browser_type(
        selector: str,
        text: str,
        submit: bool = False,
        tab_id: int | None = None,
    ) -> dict:
        """Type into an input/textarea: sets the value and fires input/change.

        Args:
            selector: CSS selector of the field.
            text: text to put in the field (replaces the current value).
            submit: press Enter / submit the form afterwards.
            tab_id: tab to act on; defaults to the active tab.
        """
        return _browser(
            lambda: bridge_call(
                "page.type",
                {"selector": selector, "text": text, "submit": bool(submit), "tabId": tab_id},
            )
        )

    @mcp.tool
    def browser_find(
        text: str = "",
        selector: str = "a,button,[role=button],input,textarea,[contenteditable=true]",
        tab_id: int | None = None,
    ) -> dict:
        """List interactive elements on the page, optionally filtered by label.

        Args:
            text: case-insensitive substring to keep; empty lists everything.
            selector: base selector for candidates.
            tab_id: tab to inspect; defaults to the active tab.
        """
        return _browser(
            lambda: bridge_call("page.find", {"text": text or None, "selector": selector, "tabId": tab_id})
        )

    @mcp.tool
    def browser_eval(code: str, tab_id: int | None = None, world: str = "main") -> dict:
        """Evaluate a JavaScript expression in the page and return its value.

        Args:
            code: expression (or statements) to run in the page context.
            tab_id: tab to run in; defaults to the active tab.
            world: "main" runs with the page's own JS context, "isolated" in the
                content-script world (does not see page globals).
        """
        return _browser(
            lambda: bridge_call("page.eval", {"code": code, "tabId": tab_id, "world": world}, timeout=60)
        )

    @mcp.tool
    def browser_wait(selector: str, tab_id: int | None = None, timeout_ms: int = 15000) -> dict:
        """Wait until a selector exists on the page.

        Args:
            selector: CSS selector to wait for.
            tab_id: tab to watch; defaults to the active tab.
            timeout_ms: give up after this many milliseconds.
        """
        return _browser(
            lambda: bridge_call("page.wait", {"selector": selector, "tabId": tab_id, "timeoutMs": int(timeout_ms)})
        )

    @mcp.tool
    def browser_scroll(delta_y: int = 600, tab_id: int | None = None) -> dict:
        """Scroll the page vertically.

        Args:
            delta_y: pixels to scroll; positive goes down.
            tab_id: tab to scroll; defaults to the active tab.
        """
        return _browser(lambda: bridge_call("page.scroll", {"deltaY": int(delta_y), "tabId": tab_id}))

    @mcp.tool
    def browser_screenshot(tab_id: int | None = None, save_path: str = "") -> dict:
        """Capture the visible area of a tab as a PNG file.

        Args:
            tab_id: tab to capture; defaults to the active tab (must be visible).
            save_path: absolute path for the PNG; omit to write into %TEMP%.
        """
        def _go():
            res = bridge_call("page.screenshot", {"tabId": tab_id}, timeout=60)
            data = (res or {}).get("dataUrl", "")
            if "," not in data:
                raise RuntimeError("扩展没返回图片数据")
            raw = base64.b64decode(data.split(",", 1)[1])
            target = save_path or os.path.join(
                os.environ.get("TEMP", "."), "dsh-browser-%d.png" % int(time.time() * 1000)
            )
            with open(target, "wb") as fh:
                fh.write(raw)
            return {"path": target, "bytes": len(raw), "tab_id": res.get("tabId")}

        return _browser(_go)

    return mcp


# ──────────────────────────────────────────────────────────────────────────────
# 入口
# ──────────────────────────────────────────────────────────────────────────────


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--mcp-port", type=int, default=8000)
    parser.add_argument("--frame-port", type=int, default=8001)
    parser.add_argument("--key", default="")
    parser.add_argument("--fps", type=float, default=8)
    parser.add_argument("--scale", type=float, default=0.5)
    parser.add_argument("--quality", type=int, default=70)
    parser.add_argument("--all-screens", action="store_true")
    parser.add_argument("--no-frames", action="store_true")
    parser.add_argument("--bridge-port", type=int, default=8202)
    parser.add_argument("--no-bridge", action="store_true")
    args = parser.parse_args()

    FrameHandler.key = args.key

    if not args.no_bridge:
        bridge_start(args.bridge_port, args.key)

    if not args.no_frames:
        threading.Thread(
            target=capture_loop,
            args=(args.fps, args.scale, args.quality, args.all_screens),
            daemon=True,
        ).start()
        frame_server = ThreadingHTTPServer((args.host, args.frame_port), FrameHandler)
        frame_server.daemon_threads = True
        threading.Thread(target=frame_server.serve_forever, daemon=True).start()
        sys.stderr.write("FRAME_SERVER_READY %s:%d\n" % (args.host, args.frame_port))
        sys.stderr.flush()

    mcp = build_mcp()
    sys.stderr.write("MCP_READY %s:%d\n" % (args.host, args.mcp_port))
    sys.stderr.flush()
    # MCP 端口同样要求密钥：它只绑 tailnet，但 tailnet 不是信任边界。
    # 用与帧服务同一个 key，客户端在 Authorization 头里带 Bearer <key>。
    middleware = []
    if args.key:
        from starlette.middleware import Middleware as _Middleware
        from starlette.middleware.base import BaseHTTPMiddleware

        class _KeyGuard(BaseHTTPMiddleware):
            async def dispatch(self, request, call_next):
                header = request.headers.get("authorization", "")
                if not header.startswith("Bearer ") or header[7:] != args.key:
                    from starlette.responses import JSONResponse

                    return JSONResponse({"error": "missing or invalid bearer token"}, status_code=401)
                return await call_next(request)

        middleware.append(_Middleware(_KeyGuard))

    mcp.run(
        transport="streamable-http",
        host=args.host,
        port=args.mcp_port,
        show_banner=False,
        middleware=middleware or None,
    )


if __name__ == "__main__":
    main()
