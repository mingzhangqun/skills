#!/usr/bin/env python3
# console.py — RK ISP web 调参控制台（host 侧）
# 启动: ./console.py --board devkit3588 [--dev /dev/video8] [--size 640x480] [--fmt NV12]
#       [--port 8090] [--quality 70]
# 浏览器: http://localhost:8090
#
# 预览通路（默认 mode A，无需板上任何额外组件）:
#   host ←ssh← 板 v4l2-ctl --stream-to=- (RAW NV12/YUYV) → numpy 转 RGB → JPEG → multipart MJPEG
#   ⚠ 重要(实测): rkcif 缩放(如 4608→2304)会破坏 bayer 结构(行混合), 颜色全错——
#     必须用 sensor 原生尺寸流, host 端再做降采样; stride 是 256 字节对齐(自动推算)
# 备选 mode B（板上 gst，低 host CPU）:
#   板: gst-launch-1.0 v4l2src device=DEV ! video/x-raw,format=NV12 ! videoconvert ! \
#       jpegenc ! multipartmux ! tcpserversink port=5544
#   host: ./console.py --board devkit3588 --src tcp://板IP:5544
# 调参通路（需板上 rkaiq_tool_server，见 rk-aiq-runtime）:
#   页面滑块 → /api/set → aiq_client.py → ssh 隧道 → 板 TCP 5543

import argparse, io, json, os, subprocess, sys, threading, time

try:
    import numpy as np
    from PIL import Image
except ImportError:
    venv = os.path.expanduser("~/.venvs/rk-cam/bin/python")
    if os.path.exists(venv):
        os.execv(venv, [venv] + sys.argv)
    raise

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.parse

BOARDS_JSON = os.path.join(os.path.dirname(os.path.realpath(__file__)),
                           "..", "..", "..", "rk-cam-shared", "boards.json")

# ---------------------------------------------------------------------------
# 帧源抽象
# ---------------------------------------------------------------------------

class SshRawSource:
    """mode A: ssh 拉板上 v4l2 原始流（NV12/YUYV）"""
    BAYER = {"RG10": "rggb", "BA10": "grbg", "GB10": "gbrg", "BG10": "bggr"}  # fourcc → bayer 序列

    def __init__(self, board, dev, w, h, fmt, connect, stride=0, tone=False):
        self.board, self.dev, self.w, self.h, self.fmt = board, dev, w, h, fmt
        self.connect = connect
        self.tone = tone
        if fmt in self.BAYER:                       # packed RAW10, 256 对齐 stride
            self.stride = stride or ((w * 10 // 8 + 255) // 256) * 256
            self.frame_bytes = self.stride * h
        else:
            self.stride = 0
            self.frame_bytes = w * h * 3 // 2 if fmt == "NV12" else w * h * 2
        self.proc = None

    def _start(self):
        cmd = (f"v4l2-ctl -d {self.dev} --set-fmt-video=width={self.w},height={self.h},"
               f"pixelformat={self.fmt} --stream-mmap=4 --stream-count=100000 "
               f"--stream-poll --stream-to=-")
        args = self.connect.split()
        # stderr 落临时文件: 断流重启时打印板端报错尾巴，避免黑盒
        self._errpath = os.environ.get("RKCAM_ERRLOG", "/tmp/rkcam_src.err")
        self._errf = open(self._errpath, "wb")
        self.proc = subprocess.Popen(args + [cmd], stdout=subprocess.PIPE,
                                     stderr=self._errf, bufsize=0)
        return self.proc

    def frames(self):
        """生成器: yield 已解码 RGB ndarray；断流自动重启。
        读侧追新: 凑满一帧后非阻塞清空管道积压，丢弃旧帧只保留最新——
        避免处理耗时导致消费到几秒前的陈旧帧（ssh 字节流不丢旧字节，必须主动丢）。"""
        import select
        while True:
            self._start()
            fd = self.proc.stdout.fileno()
            os.set_blocking(fd, False)
            raw = b""
            try:
                while True:
                    need = self.frame_bytes - len(raw)
                    chunk = self._read_exact(fd, need)      # select+read 等价阻塞读
                    if chunk is None:
                        break                                # EOF
                    raw += chunk
                    if len(raw) < self.frame_bytes:
                        continue
                    # 已有完整帧 → drain 管道现积压, 整帧丢弃, 只留最新
                    while True:
                        r, _, _ = select.select([fd], [], [], 0)
                        if not r:
                            break
                        more = os.read(fd, 1 << 20)
                        if not more:
                            break
                        raw += more
                    drop = (len(raw) // self.frame_bytes - 1) * self.frame_bytes
                    raw = raw[drop:] if drop > 0 else raw
                    yield self._decode(raw[:self.frame_bytes])
                    raw = raw[self.frame_bytes:]
            finally:
                try: self.proc.kill()
                except Exception: pass
                try:
                    self._errf.flush(); self._errf.close()
                    with open(self._errpath, "rb") as ef:
                        err = ef.read()[-400:].decode(errors="replace").strip()
                    if err:
                        print(f"[拉流断开重启] 板端 stderr 尾巴:\n{err}", file=sys.stderr)
                except Exception:
                    pass
            time.sleep(0.5)  # 断流后重启源

    def _read_exact(self, fd, need):
        """select 等待可读后读 need 字节（fd 已设非阻塞）；EOF 返回 None"""
        import select as _sel
        buf = b""
        while len(buf) < need:
            r, _, _ = _sel.select([fd], [], [])
            if not r:
                continue
            try:
                chunk = os.read(fd, need - len(buf))
            except BlockingIOError:
                continue
            if not chunk:
                return None if not buf else buf
            buf += chunk
        return buf

    def _decode(self, raw):
        a = np.frombuffer(raw, np.uint8)
        if self.fmt in self.BAYER:
            g = a.reshape(self.h, self.stride)[:, :self.w * 10 // 8]
            g = g.reshape(self.h, -1, 5)[:, : self.w // 4]
            lo = g[:, :, 4]
            px = np.empty((self.h, g.shape[1] * 4), np.uint16)
            for i in range(4):
                px[:, i::4] = (g[:, :, i].astype(np.uint16) << 2) | ((lo >> (2 * i)) & 3)
            px = (px.astype(np.float32) / 1023)
            # 全分辨率 demosaic（输出=sensor 原生尺寸; R/B 位点 2x2 复制, G 四邻域均值补缺）
            H, W = self.h, self.w
            order = {"rggb": ("r", "g", "g", "b"), "grbg": ("g", "r", "b", "g"),
                     "gbrg": ("g", "b", "r", "g"), "bggr": ("b", "g", "g", "r")}[self.BAYER[self.fmt]]
            R = np.zeros((H, W), np.float32); G = np.zeros((H, W), np.float32); B = np.zeros((H, W), np.float32)
            gmask = np.zeros((H, W), bool)
            for dy in (0, 1):
                for dx in (0, 1):
                    ch = order[dy * 2 + dx]
                    t = {"r": R, "g": G, "b": B}[ch]
                    t[dy::2, dx::2] = px[dy::2, dx::2]
                    if ch == "g":
                        gmask[dy::2, dx::2] = True
            pos = {}
            for dy in (0, 1):
                for dx in (0, 1):
                    pos.setdefault(order[dy * 2 + dx], (dy, dx))
            def nn(A, d):  # 单位点阵 2x2 复制
                return np.repeat(np.repeat(A[d[0]::2, d[1]::2], 2, 0), 2, 1)
            Rf, Bf = nn(R, pos["r"]), nn(B, pos["b"])
            Gv = np.where(gmask, G, np.nan)
            st = np.stack([np.roll(Gv, 1, 0), np.roll(Gv, -1, 0),
                           np.roll(Gv, 1, 1), np.roll(Gv, -1, 1)])
            with np.errstate(invalid="ignore"):
                Gf = np.where(gmask, G, np.nan_to_num(np.nanmean(st, axis=0, dtype=np.float32)))
            img = np.dstack([Rf, Gf, Bf])
            if not self.tone:
                # 纯 demosaic: 唯一处理 = 10bit 线性 → 8bit（暗是正常的，无 gamma）
                return (np.clip(img, 0, 1) * 255).astype(np.uint8)
            # --- 以下 tone 链默认关闭（--tone 开启）: AWB → 限幅 → 列FPN抑制 → γ2.2 ---
            mr, mg, mb = (float(img[:, :, i].mean()) for i in range(3))
            img = img * np.array([np.clip(mg / max(mr, 1e-6), 0.5, 2.0), 1.0,
                                  np.clip(mg / max(mb, 1e-6), 0.5, 2.0)])
            lo_, hi_ = np.percentile(img, [0.5, 99.5])
            img = np.clip((img - lo_) / max(hi_ - lo_, 1e-6), 0, 1)
            Hh, Ww = img.shape[:2]
            ph = np.pad(img, ((0, 0), (2, 2), (0, 0)), mode="edge")
            img = (ph[:, 0:Ww] + ph[:, 1:Ww+1] + ph[:, 2:Ww+2] + ph[:, 3:Ww+3] + ph[:, 4:Ww+4]) / 5.0
            pv = np.pad(img, ((1, 1), (0, 0), (0, 0)), mode="edge")
            img = (pv[0:Hh] + pv[1:Hh+1] + pv[2:Hh+2]) / 3.0
            return (np.clip(img, 0, 1) ** (1 / 2.2) * 255).astype(np.uint8)
        if self.fmt == "NV12":
            y = a[:self.w * self.h].reshape(self.h, self.w).astype(np.float32)
            uv = a[self.w * self.h:].reshape(self.h // 2, self.w // 2, 2)
            u = uv[:, :, 0].repeat(2, 0).repeat(2, 1).astype(np.float32)
            v = uv[:, :, 1].repeat(2, 0).repeat(2, 1).astype(np.float32)
            r = y + 1.403 * (v - 128)
            g = y - 0.344 * (u - 128) - 0.714 * (v - 128)
            b = y + 1.773 * (u - 128)
        elif self.fmt == "YUYV":
            a = a.reshape(self.h, self.w // 2 * 4)
            y0 = a[:, 0::4]; y1 = a[:, 2::4]; u = a[:, 1::4]; v = a[:, 3::4]
            y = np.empty((self.h, self.w), np.float32)
            y[:, 0::2] = y0; y[:, 1::2] = y1
            u = u.repeat(2, 1).astype(np.float32); v = v.repeat(2, 1).astype(np.float32)
            r = y + 1.403 * (v - 128)
            g = y - 0.344 * (u - 128) - 0.714 * (v - 128)
            b = y + 1.773 * (u - 128)
        else:
            raise ValueError(f"不支持的格式 {self.fmt}（用 NV12 或 YUYV）")
        rgb = np.clip(np.dstack([r, g, b]), 0, 255).astype(np.uint8)
        return rgb


class TcpMjpegSource:
    """mode B: 直连板上 gst tcpserversink 的 multipart mjpeg 流"""
    def __init__(self, url):
        host, port = url[len("tcp://"):].split(":")
        self.addr = (host, int(port))

    def frames(self):
        import socket
        while True:
            try:
                s = socket.create_connection(self.addr, timeout=5)
                f = s.makefile("rb")
                buf = b""
                while True:
                    line = f.readline()
                    if not line:
                        break
                    line = line.strip()
                    if line.startswith(b"Content-Type:") or line == b"":
                        continue
                    if line.startswith(b"--"):
                        # 边界 → 读本 part 的头和体
                        hdrs = {}
                        while True:
                            hl = f.readline()
                            if not hl or hl.strip() == b"":
                                break
                            k, _, v = hl.partition(b":")
                            hdrs[k.strip().lower()] = v.strip()
                        ln = hdrs.get(b"content-length")
                        body = f.read(int(ln)) if ln else b""
                        if body[:2] == b"\xff\xd8":  # SOI = jpeg
                            yield body
            except OSError:
                pass
            time.sleep(1)


class StreamHub:
    """帧枢纽: 单路拉流 → N 个订阅者（各自 latest 帧副本）"""
    def __init__(self, source, quality, recycle=300):
        self.source, self.quality = source, quality
        self.recycle = recycle      # 周期性源回收秒数（漂移漏检兜底; 0=关）
        self.lock = threading.Lock()
        self.jpeg = None            # 最新已编码帧
        self.rgb = None             # 最新 RGB（调参/快照用）
        self.subs = 0
        self.started = False
        self.stats = {"frames": 0, "fps": 0.0, "t0": time.time(), "resyncs": 0}
        self._recent = []           # 最近帧灰度均值（漂移检测基线）

    def start(self):
        with self.lock:
            if self.started:
                return
            self.started = True
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        errs = 0
        while True:
            t0 = time.time()
            try:
                for frame in self._healthy_frames():
                    self._ingest(frame)
                    if self.recycle and time.time() - t0 > self.recycle:
                        raise RuntimeError(f"周期性源回收（>{self.recycle}s 兜底防未检测漂移）")
            except Exception as e:
                errs += 1
                print(f"[流异常 x{errs}] {type(e).__name__}: {e} → 重建拉流源", file=sys.stderr)
                with self.lock:
                    self.stats["resyncs"] += 1
            time.sleep(0.5)

    def _healthy_frames(self):
        """包装源帧，检测字节流漂移特征:
        ① 连续平帧（行内近常数 = 填充字节/坏帧连续出现，漂移的典型表现）
        ② 均值跳变（帧边界错开时统计量突变）
        命中即抛异常 → 外层重建源（字节流重同步）。漏检由周期回收兜底。"""
        flat_streak = 0
        bad_corr = 0
        prev_col = None
        for frame in self.source.frames():
            g = frame.mean(axis=2) if frame.ndim == 3 else frame
            col = g.mean(axis=0)                  # 列剖面（w 向量）
            if col.std() < 1:                     # 行内近常数
                flat_streak += 1
                if flat_streak > 5:
                    raise RuntimeError(f"连续 {flat_streak} 平帧（字节流漂移特征）")
                continue                          # 个别平帧（源启动/坏帧）跳过不展示
            flat_streak = 0
            if prev_col is not None and col.std() > 2:
                # 帧间列剖面相关: 场景静止时 ≈1; 字节流水平错位后塌掉
                # ⚠ 连续 2 帧异常才判漂移——AEC 收敛/场景切换的单帧突变是合法的
                c = np.corrcoef(col[::4], prev_col[::4])[0, 1]
                if c < 0.3:
                    bad_corr += 1
                    if bad_corr >= 2:
                        raise RuntimeError(f"列剖面相关连续低 ({c:.2f})（帧边界漂移）")
                else:
                    bad_corr = 0
            prev_col = col
            yield frame

    def _ingest(self, frame):
            with self.lock:
                if isinstance(frame, bytes):          # mode B 已是 jpeg
                    self.jpeg = frame
                else:
                    img = Image.fromarray(frame)
                    buf = io.BytesIO()
                    img.save(buf, "JPEG", quality=self.quality)
                    self.jpeg = buf.getvalue()
                    self.rgb = frame
                self.stats["frames"] += 1
                dt = time.time() - self.stats["t0"]
                if dt > 2:
                    self.stats["fps"] = self.stats["frames"] / dt
                    self.stats["frames"] = 0
                    self.stats["t0"] = time.time()

    def get_jpeg(self):
        with self.lock:
            return self.jpeg

    def get_rgb(self):
        with self.lock:
            return self.rgb


# ---------------------------------------------------------------------------
# 调参客户端（Phase 4 接入；无 tool server 时优雅降级）
# ---------------------------------------------------------------------------
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
try:
    from aiq_client import AiqClient
    _HAS_AIQ = True
except Exception:
    _HAS_AIQ = False
AIQ = None  # 运行时实例（_HAS_AIQ 且连接成功才非 None）
AIQ_ERR = None  # 降级原因（面板/状态栏如实展示）

# ---------------------------------------------------------------------------
# HTTP 服务
# ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    hub = None          # type: StreamHub
    board = None
    opts = None

    def log_message(self, fmt, *args):
        pass  # 静默访问日志

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == "/" or u.path == "/index.html":
            fp = os.path.join(os.path.dirname(os.path.realpath(__file__)),
                              "static", "index.html")
            body = open(fp, "rb").read()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif u.path == "/stream":
            self._mjpeg()
        elif u.path == "/snapshot":
            jpg = self.hub.get_jpeg()
            if not jpg:
                self._json({"error": "no frame yet"}, 503); return
            rgb = self.hub.get_rgb()
            name = f"/tmp/rkcam_{time.strftime('%H%M%S')}.jpg"
            open(name, "wb").write(jpg)
            self._json({"saved": name, "w": rgb.shape[1] if rgb is not None else 0,
                        "h": rgb.shape[0] if rgb is not None else 0})
        elif u.path == "/api/status":
            st = dict(self.hub.stats)
            st["aiq"] = (AIQ.connected() if AIQ else
                         ("aiq_client 模块未安装" if not _HAS_AIQ else
                          (AIQ_ERR or "未连接 tool server")))
            st["board"] = self.board
            self._json(st)
        elif u.path == "/api/params":
            if not AIQ:
                self._json({"error": AIQ_ERR or "aiq_client 模块未安装（检查 webui/aiq_client.py）"}, 503)
            else:
                self._json(AIQ.get_all())
        else:
            self._json({"error": "not found", "path": u.path}, 404)

    def do_POST(self):
        if not AIQ:
            self._json({"error": AIQ_ERR or "aiq_client 模块未安装（检查 webui/aiq_client.py）"}, 503); return
        u = urllib.parse.urlparse(self.path)
        if u.path == "/api/set":
            n = int(self.headers.get("Content-Length", 0))
            try:
                req = json.loads(self.rfile.read(n) or b"{}")
                ok = AIQ.panel_set(req.get("key"), req.get("value"))
                self._json({"ok": ok})
            except Exception as e:
                self._json({"error": str(e)}, 400)
        else:
            self._json({"error": "not found"}, 404)

    def _mjpeg(self):
        self.send_response(200)
        self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
        self.end_headers()
        last = None
        try:
            while True:
                jpg = self.hub.get_jpeg()
                if jpg and jpg is not last:
                    last = jpg
                    hdr = (f"--frame\r\nContent-Type: image/jpeg\r\n"
                           f"Content-Length: {len(jpg)}\r\n\r\n").encode()
                    self.wfile.write(hdr + jpg + b"\r\n")
                    self.wfile.flush()
                time.sleep(0.03)
        except (BrokenPipeError, ConnectionResetError):
            pass


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

def aec_unlock_watchdog(hub, connect, sensor_subdev="/dev/v4l-subdev2", interval=5, cooldown=30):
    """AEC 冷死锁自愈(实测 2026-09-28, seeed rkaiq + imx708):
    每次流启动 rkaiq 引擎把 sensor 曝光清到近 0 → stats 全黑 → AEC 'InputExp==0' 报错死循环。
    破解: 检测到近黑帧时直接 v4l2 写 sensor 曝光/增益, 给 AEC 一点亮 → 它随即自愈接管。"""
    import subprocess as sp
    args = connect.split()
    cmd = f"v4l2-ctl -d {sensor_subdev} -c exposure=1000,analogue_gain=4096 2>/dev/null"
    last_write = 0.0
    while True:
        time.sleep(interval)
        rgb = hub.get_rgb()
        if rgb is None:
            continue
        if float(rgb.mean()) < 15 and time.time() - last_write > cooldown:
            try:
                sp.run(args + [cmd], capture_output=True, timeout=10)
                last_write = time.time()
                print("[AEC解锁] 近黑帧 → 直写 sensor 曝光 1000行/4x")
            except Exception as e:
                print(f"[AEC解锁] 失败: {e}", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(description="RK camera web 控制台")
    ap.add_argument("--board", required=True, help="boards.json 里的板名")
    ap.add_argument("--dev", default=None, help="video 节点（默认从 --auto 扫 mainpath）")
    ap.add_argument("--size", default="640x480")
    ap.add_argument("--fmt", default="NV12", choices=["NV12", "YUYV", "RG10", "BA10", "GB10", "BG10"])
    ap.add_argument("--stride", type=int, default=0,
                    help="每行字节数(0=自动; RAW10 按 256 对齐推算, rkcif 的坑)")
    ap.add_argument("--src", default=None, help="tcp://IP:PORT（mode B，直连板上 gst mjpeg）")
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--quality", type=int, default=70)
    ap.add_argument("--tone", action="store_true", help="RAW 预览 tone 链(灰世界AWB+限幅+列FPN抑制+γ2.2); 默认纯 demosaic 线性输出")
    ap.add_argument("--no-aec-unlock", action="store_true",
                    help="关闭 AEC 冷死锁自动解锁(近黑帧→直写 sensor 曝光)")
    ap.add_argument("--recycle", type=int, default=300,
                    help="拉流源周期回收秒数（漂移兜底; 0=关闭）")
    args = ap.parse_args()

    boards = json.load(open(BOARDS_JSON))
    b = next((x for x in boards["boards"] if x["name"] == args.board), None)
    if not b:
        sys.exit(f"板 '{args.board}' 不在 boards.json: {[x['name'] for x in boards['boards']]}")

    if args.src:
        src = TcpMjpegSource(args.src)
    else:
        dev = args.dev
        if not dev:
            # 自动探测: 板上 media-ctl 找 mainpath 对应 video 节点（找不到让用户 --dev 指定）
            probe = subprocess.run(
                b["connect"].split() +
                ["for m in /dev/media*; do media-ctl -d $m -p 2>/dev/null | "
                 "grep -B2 mainpath | grep -oE 'video[0-9]+'; done | head -1"],
                capture_output=True, text=True, timeout=30)
            dev = f"/dev/{probe.stdout.strip()}" if probe.stdout.strip() else None
            if not dev:
                sys.exit("自动探测 mainpath 失败——用 --dev /dev/videoN 显式指定")
        w, h = (int(x) for x in args.size.lower().split("x"))
        src = SshRawSource(args.board, dev, w, h, args.fmt, b["connect"], args.stride, args.tone)
        extra = f" stride={src.stride}" if src.stride else ""
        print(f"预览源: ssh → {dev} {w}x{h} {args.fmt}{extra}"
              + ("（RAW 直解, 无 3A 颜色偏正常; 调参面板需板上 rkaiq）" if args.fmt in src.BAYER else ""))

    hub = StreamHub(src, args.quality, args.recycle)
    hub.start()
    if not args.no_aec_unlock:
        threading.Thread(target=aec_unlock_watchdog, args=(hub, b["connect"]), daemon=True).start()

    global AIQ
    if _HAS_AIQ:
        try:
            # ⚠ 实测(2026-09-28): uapi READ 包会把 rkaiq_3A_server 打成 SEGV——
            #   探测只建 TCP 连接(不发包), 读一律禁用(aiq_client.py 有护栏)
            c = AiqClient(board_connect=b["connect"], probe_only=True)
            AIQ = c
            print("调参通道: TCP 已连 tool server（读已禁用——READ 会 SEGV 3A server）")
        except Exception as e:
            global AIQ_ERR
            AIQ_ERR = ("板上 rkaiq_tool_server 未运行（TCP 5543 不通）——调参不可用，预览不受影响。"
                       "部署方法见 rk-aiq-runtime skill（需 rkaiq_3A_server + rkaiq_tool_server）")
            print(f"调参通道不可用（预览不受影响）: {type(e).__name__}")
            AIQ = None

    Handler.hub, Handler.board, Handler.opts = hub, args.board, args
    print(f"\n  ==> 浏览器打开 http://localhost:{args.port}  (板: {args.board})\n")
    ThreadingHTTPServer(("0.0.0.0", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
