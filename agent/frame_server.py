"""
帧服务器：在被控机 **Session 1** 里运行，把桌面画面以 MJPEG 推给控制端。

必须由计划任务（schtasks /it）以交互身份拉起 —— 经 SSH 直接启动的进程在
Session 0，ImageGrab 会抛 OSError: screen grab failed。

协议极简，因为对端是我们自己的插件：
  GET /            -> multipart/x-mixed-replace 的 JPEG 流
  GET /health      -> JSON 状态
  GET /snapshot    -> 单帧 JPEG
鉴权：请求头 X-Frame-Key 必须匹配启动参数里的 key。

用法：
  python frame_server.py --host 100.93.146.123 --port 8001 --key <token> \
      --fps 8 --scale 0.5 --quality 70
"""

import argparse
import io
import json
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import ImageGrab

BOUNDARY = "dsh-windows-desktop-frame"

# 最新一帧与它的元数据，所有观看者共享（latest-wins）。
_latest = {"jpeg": None, "seq": 0, "at": 0.0}
_lock = threading.Lock()


def capture_loop(fps, scale, quality, all_screens):
    interval = 1.0 / fps if fps > 0 else 0.125
    next_at = time.perf_counter()
    while True:
        try:
            kwargs = {"all_screens": True} if all_screens else {}
            image = ImageGrab.grab(**kwargs)
            if scale < 0.999:
                image = image.resize(
                    (max(1, int(image.width * scale)), max(1, int(image.height * scale))),
                    resample=1,  # BILINEAR
                )
            buffer = io.BytesIO()
            image.save(buffer, "JPEG", quality=quality, optimize=False)
            payload = buffer.getvalue()
            with _lock:
                _latest["jpeg"] = payload
                _latest["seq"] += 1
                _latest["at"] = time.time()
                _latest["size"] = (image.width, image.height)
        except Exception as exc:  # 抓屏失败不能让循环死掉
            sys.stderr.write("capture error: %s\n" % exc)
            sys.stderr.flush()
            time.sleep(0.5)
        next_at += interval
        delay = next_at - time.perf_counter()
        if delay > 0:
            time.sleep(delay)
        else:
            next_at = time.perf_counter()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    key = ""

    def log_message(self, fmt, *args):  # 静音默认日志
        pass

    def _authorized(self):
        return self.key == "" or self.headers.get("X-Frame-Key", "") == self.key

    def do_GET(self):
        if not self._authorized():
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        path = self.path.split("?", 1)[0]
        if path == "/health":
            with _lock:
                body = json.dumps(
                    {
                        "ok": True,
                        "seq": _latest["seq"],
                        "hasFrame": _latest["jpeg"] is not None,
                        "size": _latest.get("size"),
                        "ageMs": int((time.time() - _latest["at"]) * 1000) if _latest["at"] else None,
                    }
                ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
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
        except (BrokenPipeError, ConnectionResetError):
            return


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8001)
    parser.add_argument("--key", default="")
    parser.add_argument("--fps", type=float, default=8)
    parser.add_argument("--scale", type=float, default=0.5)
    parser.add_argument("--quality", type=int, default=70)
    parser.add_argument("--all-screens", action="store_true")
    args = parser.parse_args()

    Handler.key = args.key
    threading.Thread(
        target=capture_loop,
        args=(args.fps, args.scale, args.quality, args.all_screens),
        daemon=True,
    ).start()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    sys.stderr.write("FRAME_SERVER_READY %s:%d\n" % (args.host, args.port))
    sys.stderr.flush()
    server.serve_forever()


if __name__ == "__main__":
    main()
