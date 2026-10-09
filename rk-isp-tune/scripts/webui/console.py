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

import argparse, io, json, os, re, subprocess, sys, threading, time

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

# 手动曝光模式标志: set=3A 已停(手动冻结), 看门狗停写、滑块直写生效
AEC_MANUAL = threading.Event()

# 板端状态缓存(时间/CPU/RAM), board_info_poll 线程 5s 刷新, /api/status 直接读
BOARD_INFO = {"time": "--:--:--", "cpu": "?%", "ram": "?"}


def board_info_poll(interval=1):
    """后台周期采集板端状态(时间/CPU%/RAM)。读 Handler.connect 动态跟随切板。
    CPU 用 /proc/stat 两次差值(比 top 单次采样准); RAM 用 MemTotal-MemAvailable。
    ControlMaster 复用 ssh 连接——1s 采集频率下免得每秒付 0.3s 建连开销。"""
    prev_cpu = None
    ssh_args = ["-o", "ControlMaster=auto", "-o", "ControlPath=/tmp/rkcam-ssh-%r@%h:%p",
                "-o", "ControlPersist=60s"]
    while True:
        try:
            args = Handler.connect.split()
            # connect 形如 'ssh -o A host' → ssh 选项后、目标主机前插入复用参数
            r = subprocess.run(
                args[:-1] + ssh_args + [args[-1]] +
                ["date '+%T'; grep 'cpu ' /proc/stat; "
                 "grep -E 'MemTotal|MemAvailable' /proc/meminfo"],
                capture_output=True, text=True, timeout=5)
            lines = r.stdout.strip().splitlines()
            t = cpu_line = ram_t = ram_a = None
            for ln in lines:
                if ":" in ln and len(ln) == 8 and ln.count(":") == 2:
                    t = ln
                elif ln.startswith("cpu "):
                    cpu_line = ln
                elif ln.startswith("MemTotal:"):
                    ram_t = int(ln.split()[1])          # kB
                elif ln.startswith("MemAvailable:"):
                    ram_a = int(ln.split()[1])
            if t:
                BOARD_INFO["time"] = t
            if ram_t and ram_a is not None:
                used = ram_t - ram_a
                BOARD_INFO["ram"] = f"{used/1048576:.1f}/{ram_t/1048576:.1f}G ({used*100//ram_t}%)"
            if cpu_line:
                v = [int(x) for x in cpu_line.split()[1:]]
                cur = (sum(v), v[3] + v[4])             # (total, idle)
                if prev_cpu:
                    dt, di = cur[0] - prev_cpu[0], cur[1] - prev_cpu[1]
                    if dt > 0:
                        BOARD_INFO["cpu"] = f"{(dt - di) * 100 // dt}%"
                prev_cpu = cur
        except Exception:
            pass
        time.sleep(interval)

BOARDS_JSON = os.path.join(os.path.dirname(os.path.realpath(__file__)),
                           "..", "..", "..", "rk-cam-shared", "boards.json")

# ---------------------------------------------------------------------------
# 帧源抽象
# ---------------------------------------------------------------------------

class SshRawSource:
    """mode A: ssh 拉板上 v4l2 原始流（NV12/YUYV）"""
    BAYER = {"RG10": "rggb", "BA10": "grbg", "GB10": "gbrg", "BG10": "bggr",
             "RG10U": "rggb"}  # fourcc → bayer 序列; *U=非紧凑16bit(实测见 __init__)

    def __init__(self, board, dev, w, h, fmt, connect, stride=0, tone=False, half=False):
        self.board, self.dev, self.w, self.h, self.fmt = board, dev, w, h, fmt
        self.connect = connect
        self.tone = tone
        self.half = half                 # quad 合成半分辨率(RAW 模式提速/4, 保色)
        self.unpacked = fmt.endswith("U")   # 非紧凑 RAW10: rkcif sysfs 切 16bit/px 布局
        if fmt in self.BAYER:
            if self.unpacked:
                # 16bit/px 低 10 位有效(rkcif 实测 2026-10-08): compact 的 4px/5B 布局
                # 与 MIPI 标准假设不符(平坦区 std 55.9 vs 非紧凑 2.5), 弃用 compact
                self.stride = stride or ((w * 2 + 255) // 256) * 256
            else:
                if w % 4:
                    raise ValueError(f"紧凑 RAW10({fmt}) 5 字节装 4 像素, 宽须为 4 的倍数"
                                     f"(当前 {w})——改用非紧凑 RG10U 或修正 --size")
                self.stride = stride or ((w * 10 // 8 + 255) // 256) * 256
            self.frame_bytes = self.stride * h
        else:
            self.stride = 0
            self.frame_bytes = w * h * 3 // 2 if fmt == "NV12" else w * h * 2
        self.proc = None
        self.paused = False
        self.stopped = False         # 会话退役(切板): frames() 驻留循环据此退出, 线程收回

    def _start(self):
        if self.unpacked:
            # 切非紧凑布局(仅调试用 sysfs, 幂等): 每通道 0=非紧凑; 复位=echo 1 1 1 1
            subprocess.run(
                self.connect.split() +
                ["echo 0 0 0 0 > /sys/devices/platform/rkcif-mipi-lvds2/compact_test"],
                capture_output=True, timeout=15)
        fourcc = self.fmt[:-1] if self.unpacked else self.fmt   # 板上 fourcc 仍是 RG10
        # 注: 不做前置强杀(fuser -k/pkill 均试过)——SIGKILL 在 streaming 中强杀
        # v4l2-ctl 会让 rkcif 的 vb2 queue 不走正常释放路径, 下个实例持续 EBUSY
        # 恶性循环(实测 queue busy 37→68); pkill 则因 bash -c 命令行含目标字面量
        # 自杀。改为重连首退避 1.5s 给旧进程自然退出(SIGHUP→close→queue 释放)。
        cmd = (f"v4l2-ctl -d {self.dev} --set-fmt-video=width={self.w},height={self.h},"
               f"pixelformat={fourcc} --stream-mmap=4 --stream-count=10000000 "
               f"--stream-poll --stream-to=-")
        args = self.connect.split()
        # stderr 落临时文件: 断流重启时打印板端报错尾巴，避免黑盒
        # stderr 尾巴日志: 每实例独立(带 pid)——固定名会在不同终端环境(/tmp 视图
        # 隔离/多实例)下 Permission denied, 实测整条拉流循环死在这(2026-10-09);
        # 打开再失败则降级 devnull(丢诊断但不致死)
        self._errpath = os.environ.get("RKCAM_ERRLOG", f"/tmp/rkcam_src.{os.getpid()}.err")
        try:
            self._errf = open(self._errpath, "wb")
        except OSError:
            self._errpath = "/dev/null"
            self._errf = open(self._errpath, "wb")
        self.proc = subprocess.Popen(args + [cmd], stdout=subprocess.PIPE,
                                     stderr=self._errf, bufsize=0)
        return self.proc

    def pause(self):
        """停流且不再自动重启(手动曝光模式用)——3A 重启前必须先断流,
        否则 ISP stats ISR 读 3A 已释放的 DDR 统计区 → 内核 panic(第四次崩溃根因)。"""
        self.paused = True
        try: self.proc.kill()
        except Exception: pass

    def resume(self):
        self.paused = False

    def frames(self):
        """生成器: yield 已解码 RGB ndarray；断流自动重启。
        串行版(2026-10-08 回退): 曾试读/处理双线程流水线(28fps), 但与超时/退避/
        安全模式组合后出现"frames 0 + resyncs 0"互锁(reader 不产帧也不退出,
        消费侧 q.get 永阻塞)——复杂度不划算, 回退单线程串行(实测稳定 ~19.6fps)。
        读侧追新: 凑满一帧后非阻塞清空管道积压，丢弃旧帧只保留最新——
        避免消费到几秒前的陈旧帧（ssh 字节流不丢旧字节，必须主动丢）。"""
        import select
        while True:
            while getattr(self, "paused", False):
                if getattr(self, "stopped", False):
                    return              # 源随会话退役: 生成器退出, _loop 线程随之收回
                time.sleep(0.3)
                try: self.proc.kill()   # 保险: 暂停期间确保无流
                except Exception: pass
            self._start()
            fd = self.proc.stdout.fileno()
            os.set_blocking(fd, False)
            raw = b""
            try:
                while True:
                    need = self.frame_bytes - len(raw)
                    # 12s 凑不齐一帧=死流 → EOF 路径重建
                    chunk = self._read_exact(fd, need, timeout=12)
                    if chunk is None:
                        break                                # EOF/死流
                    raw += chunk
                    if len(raw) < self.frame_bytes:
                        continue
                    self._backoff = 1.5   # 健康帧到手: 退避复位——例行 recycle/断线恢复不吃累积退避
                    # 完整帧到手 → drain 管道积压, 丢旧留新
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
            # 首退避 1.5s: 板上旧 v4l2-ctl 收 SIGHUP→close 释放 vb2 queue 需 ~1s,
            # 抢跑会 set-fmt EBUSY(queue busy) 进重连循环(2026-10-08 实证)
            time.sleep(min(getattr(self, "_backoff", 1.5), 10.0))
            self._backoff = min(getattr(self, "_backoff", 1.5) * 2, 10.0)

    def _read_exact(self, fd, need, timeout=None):
        """select 等待可读后读 need 字节（fd 已设非阻塞）；EOF 返回 None；
        timeout 秒内凑不齐也返回 None(死流检测, 部分数据放弃)"""
        import select as _sel
        buf = b""
        t0 = time.time()
        while len(buf) < need:
            _sel.select([fd], [], [], 0.5)
            if timeout is not None and time.time() - t0 > timeout:
                return None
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
            if self.unpacked:
                # 非紧凑: 16bit/px 低10位有效。整数快速路径(2026-10-08 profile: 解包占
                # _decode 30.5ms 的一半, 罪在 float32 临时数组链)——u16>>2 一步到 uint8,
                # demosaic 全程 uint8 域; tone 开启时才转 float。
                u16 = np.frombuffer(raw, "<u2").reshape(self.h, self.stride // 2)[:, :self.w]
                px = (u16 >> 2).astype(np.uint8)          # 10bit→8bit, 值域 0-255
                u8 = True
            else:
                g = a.reshape(self.h, self.stride)[:, :self.w * 10 // 8]
                g = g.reshape(self.h, -1, 5)[:, : self.w // 4]
                lo = g[:, :, 4]
                px = np.empty((self.h, g.shape[1] * 4), np.uint16)
                for i in range(4):
                    px[:, i::4] = (g[:, :, i].astype(np.uint16) << 2) | ((lo >> (2 * i)) & 3)
                px = (px.astype(np.float32) / 1023)
                u8 = False
            _phase = {"rggb": ((0, 0), (1, 1)), "grbg": ((0, 1), (1, 0)),
                      "gbrg": ((1, 0), (0, 1)), "bggr": ((1, 1), (0, 0))}[self.BAYER[self.fmt]]
            (ry, rx), (by, bx) = _phase
            gyx = [p for p in ((0, 0), (0, 1), (1, 0), (1, 1)) if p not in _phase]
            if getattr(self, "half", False):
                # quad 合成半分辨率: 2x2 色组(R G G B)→1个RGB像素(binning式, 零插值)。
                # (不能用板端set-fmt缩小: rkcif缩放流会行混合破坏bayer, 见排障树坑①)
                Rp = px[ry::2, rx::2]; Bp = px[by::2, bx::2]
                if u8:
                    Gp = ((px[gyx[0][0]::2, gyx[0][1]::2].astype(np.uint16)
                           + px[gyx[1][0]::2, gyx[1][1]::2]) >> 1).astype(np.uint8)
                    img = np.dstack([Rp, Gp, Bp])
                    if not self.tone:
                        return img
                else:
                    Gp = (px[gyx[0][0]::2, gyx[0][1]::2] + px[gyx[1][0]::2, gyx[1][1]::2]) / 2
                    img = np.dstack([Rp, Gp, Bp])
                    if not self.tone:
                        return (np.clip(img, 0, 1) * 255).astype(np.uint8)
            else:
                # 轻量全分辨率 demosaic(#2): 三通道 quad 提取 + 2x2 复制上采样,
                # G 用 quad 内均值(原版 roll 四邻域插值是 8fps 瓶颈, 弃)。
                Rp = px[ry::2, rx::2]; Bp = px[by::2, bx::2]
                _up = lambda p: np.repeat(np.repeat(p, 2, 0), 2, 1)
                if u8:
                    Gp = ((px[gyx[0][0]::2, gyx[0][1]::2].astype(np.uint16)
                           + px[gyx[1][0]::2, gyx[1][1]::2]) >> 1).astype(np.uint8)
                    img = np.dstack([_up(Rp), _up(Gp), _up(Bp)])
                    if not self.tone:
                        return img           # 全 uint8, 无 float 临时数组
                else:
                    Gp = (px[gyx[0][0]::2, gyx[0][1]::2] + px[gyx[1][0]::2, gyx[1][1]::2]) / 2
                    img = np.dstack([_up(Rp), _up(Gp), _up(Bp)])
                    if not self.tone:
                        return (np.clip(img, 0, 1) * 255).astype(np.uint8)
            # --- tone 链(--tone 开启): AWB → 限幅 → γ ≈2 (2026-10-09 提速重写:
            # 全统计用 1/16 采样(np.mean/percentile 全图 float64 是旧版 tone 2.7fps 主因);
            # 列 FPN 抑制删除——那是 compact 布局时代的列噪声补偿, 非紧凑数据干净
            # (平坦区 std 2.5)无列噪声可抑; γ2.2 幂运算 → 平方近似(x*x, 视觉无差) ---
            img = img.astype(np.float32) / (255.0 if u8 else 1.0)
            s = img[::4, ::4]                                     # 1/16 采样统计
            mr, mg, mb = (float(s[:, :, i].mean()) for i in range(3))
            img = img * np.array([np.clip(mg / max(mr, 1e-6), 0.5, 2.0), 1.0,
                                  np.clip(mg / max(mb, 1e-6), 0.5, 2.0)], np.float32)
            lo_, hi_ = np.percentile(s, [0.5, 99.5])
            img = np.clip((img - lo_) / max(hi_ - lo_, 1e-6), 0, 1)
            return (np.sqrt(img) * 255).astype(np.uint8)          # γ2 提亮(sqrt=x^0.5, 方向别搞反: 是提亮不是平方)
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
    """帧枢纽: 单路拉流 → N 个订阅者（各自 latest 帧副本）。
    retired=True 后 _loop 自行退出(切板时整体退役旧 hub, 线程不空转堆积)。"""
    def __init__(self, source, quality, recycle=300):
        self.source, self.quality = source, quality
        self.recycle = recycle      # 周期性源回收秒数（漂移漏检兜底; 0=关）
        self.lock = threading.Lock()
        self.jpeg = None            # 最新已编码帧
        self.rgb = None             # 最新 RGB（调参/快照用）
        self.started = False
        self.retired = False        # 退役标志(切板重建时置位)
        self.stats = {"frames": 0, "fps": 0.0, "t0": time.time(), "resyncs": 0,
                      "last": 0.0}   # last=最后帧时刻, 供 /api/status 判流停归零

    def retire(self):
        """退役: 停止源 + 标记, _loop 在下一帧检查/EOF 后退出"""
        self.retired = True
        try: self.source.stopped = True    # frames() 驻留循环退出, _loop 线程收回
        except Exception: pass
        if hasattr(self.source, "pause"):
            self.source.pause()            # paused=True + kill → EOF 快速退出

    def start(self):
        with self.lock:
            if self.started:
                return
            self.started = True
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        errs = 0
        while not self.retired:
            t0 = time.time()
            try:
                for frame in self._healthy_frames():
                    if self.retired:
                        return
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
        # 平帧/漂移检测仅对 RAW 直解流有意义(裸字节流错位检测)。
        # NV12 走 ISP(mainpath) 时: 3A 降噪 + 静态场景下相邻帧可完全一致,
        # "平帧"是合法现象(2026-09-29 实测 1920 binning+NR 全同帧误报循环)。
        is_raw = getattr(self.source, "fmt", "") in getattr(self.source, "BAYER", {})
        for frame in self.source.frames():
            if isinstance(frame, bytes):   # mode B jpeg 帧: 无裸字节流漂移问题, 直通
                yield frame                # (此前 frame.ndim 对 bytes 属性错误 → 无限 resync)
                continue
            g = frame.mean(axis=2)
            col = g.mean(axis=0)                  # 列剖面（w 向量）
            if col.std() < 1:                     # 行内近常数
                flat_streak += 1
                # ⚠ 平帧不 raise、照常 yield(喂 hub/AEC 看门狗):
                # - AEC 死锁黑帧均值=黑电平(~16) 是预期态, 看门狗直写曝光解锁;
                #   曾用 flat_mean>=15 阈值判"垃圾平帧"→黑电平踩线误杀重建循环。
                # - 字节错位漂移由列剖面相关(连续2帧塌掉)+12s凑帧超时+300s周期回收
                #   三层兜底, 平帧分支不再担责。
            else:
                flat_streak = 0
            if prev_col is not None and col.std() > 2:
                # 帧间列剖面相关: 场景静止时 ≈1; 字节流水平错位后塌掉
                # ⚠ 阈值 4(2026-10-09): AEC 明暗突变分两步调 exposure+gain, 各产生
                # 1 帧半明半暗过渡帧 → 相关性连塌 2 帧——旧阈值 2 误判漂移杀流重建
                # (用户实测明暗切换即卡顿+dmesg size err)。真漂移持续塌, 4 帧必中
                c = np.corrcoef(col[::4], prev_col[::4])[0, 1]
                if c < 0.3:
                    bad_corr += 1
                    if bad_corr >= 4:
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
            self.stats["last"] = time.time()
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
    # HTTP/1.1 + 各响应显式 Connection/Content-Length(2026-10-08 实证: 默认 HTTP/1.0 的
    # multipart 响应浏览器收数据但不渲染——Size 挂着不涨; 1.1+close 彩条自测正常渲染)
    protocol_version = "HTTP/1.1"
    hub = None          # type: StreamHub
    board = None
    opts = None
    connect = None      # boards.json 的 ssh 连接命令(手动曝光直写用)
    subdev = "/dev/v4l-subdev2"

    def log_message(self, fmt, *args):
        pass  # 静默访问日志

    @staticmethod
    def _rsh(cmd, timeout=15):
        r = subprocess.run(Handler.connect.split() + [cmd], capture_output=True,
                           text=True, timeout=timeout)
        out = (r.stdout + r.stderr).strip()
        return r.returncode, out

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
        elif u.path == "/api/boards":
            boards = json.load(open(BOARDS_JSON))
            self._json([{"name": x["name"], "desc": (x.get("desc") or "")[:60]}
                        for x in boards["boards"]])
        elif u.path == "/api/status":
            st = dict(self.hub.stats)
            if time.time() - st.get("last", 0) > 3:
                st["fps"] = 0.0   # 流停后 _ingest 不再刷新窗口 → 按最后帧龄清零(断流/手动冻结如实显示)
            st["aiq"] = (AIQ.connected() if AIQ else
                         ("aiq_client 模块未安装" if not _HAS_AIQ else
                          (AIQ_ERR or "未连接 tool server")))
            st["board"] = self.board
            st["ae_mode"] = "manual" if AEC_MANUAL.is_set() else "auto"
            st["btime"] = BOARD_INFO["time"]
            st["bcpu"] = BOARD_INFO["cpu"]
            st["bram"] = BOARD_INFO["ram"]
            self._json(st)
        elif u.path == "/api/params":
            if not AIQ:
                self._json({"error": AIQ_ERR or "aiq_client 模块未安装（检查 webui/aiq_client.py）"}, 503)
            else:
                self._json(AIQ.get_all())
        else:
            self._json({"error": "not found", "path": u.path}, 404)

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        n = int(self.headers.get("Content-Length", 0))
        if u.path == "/api/connect":
            # 切板: 退役旧会话 → 按新板重建(拉流/看门狗/调参通道)
            try:
                req = json.loads(self.rfile.read(n) or b"{}")
                name = req.get("board") or ""
                if name == self.board:
                    self._json({"ok": True, "board": name, "note": "已是当前板"})
                    return
                _connect_session(name, self.opts, old_hub=self.hub)
                self._json({"ok": True, "board": name})
            except Exception as e:
                self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)
            return
        # ---- 手动曝光路由(不依赖 tool server, 经 ssh 直写 sensor) ----
        if u.path == "/api/aec_mode":
            # 安全序列(第四次 panic 教训): 3A 生命周期必须与流绑定——
            #   manual: 先停拉流 → 等 ISR 停 → 停 3A(期间预览暂停)
            #   auto:   起 3A → 等 3A 就绪 → 重启拉流
            # 直接 stop/start 3A 而流开着 → rkisp_stats_get_rawaelite_meas_ddr
            # 在 ISP 中断里读 3A 已释放的 DDR 统计区 → NULL deref → panic
            try:
                req = json.loads(self.rfile.read(n) or b"{}")
            except json.JSONDecodeError:
                self._json({"error": "bad json"}, 400); return
            src = getattr(self.hub, "source", None)
            if src is not None and not hasattr(src, "pause"):
                # mode B(板上 gst 持流)无断流手段: 流开着停/起 3A = 踩 stats DDR 释放
                # 竞态(第四次 panic 同款路径)。拒绝, 不冒险。
                self._json({"error": "mode B 帧源(tcp)无法断流, 停/起 3A 会触发内核 panic 路径"
                                     "——请用 mode A(默认 ssh 拉流)后再切手动"}, 409)
                return
            svc = self.opts.aec_svc if self.opts else "rkaiq_3A"
            if req.get("mode") == "manual":
                AEC_MANUAL.set()                      # 先停看门狗
                if src and hasattr(src, "pause"):
                    src.pause()                       # ① 断流(ISP 中断随之停止)
                    time.sleep(0.8)                   # ② 等在途 ISR 跑完
                rc, out = self._rsh(f"systemctl stop {svc}")        # ③ 停 3A
            else:
                AEC_MANUAL.clear()
                rc, out = self._rsh(f"systemctl start {svc}")       # ① 起 3A
                time.sleep(1.5)                       # ② 等引擎就绪
                if src and hasattr(src, "resume"):
                    src.resume()                      # ③ 重启拉流
            mode = "manual" if AEC_MANUAL.is_set() else "auto"
            self._json({"ok": rc == 0, "mode": mode,
                        "detail": out or ("服务无回显" if rc == 0 else f"rc={rc}")})
            return
        if u.path == "/api/exp":
            # 手动模式下滑块 → v4l2 直写 sensor(安全路径, 与 AEC 解锁看门狗同款)
            if not AEC_MANUAL.is_set():
                self._json({"error": "请先切到手动模式(停 3A), 否则 AEC 会覆盖写入"}, 409)
                return
            try:
                req = json.loads(self.rfile.read(n) or b"{}")
                exp = int(req.get("exposure", 0))
                gain = int(req.get("gain", 0))
                if exp < 0 or gain < 0 or (exp == 0 and gain == 0) \
                        or (exp and exp > 65535) or (gain and gain > 65535):
                    raise ValueError("范围")
            except (json.JSONDecodeError, ValueError, TypeError) as e:
                self._json({"error": f"bad params: {e}"}, 400); return
            sets = []
            if exp: sets.append(f"exposure={exp}")
            if gain: sets.append(f"analogue_gain={gain}")
            self._rsh(f"v4l2-ctl -d {self.subdev} -c {','.join(sets)}")
            # 板上 v4l2-ctl 对 subdev 打 CLIENT_CAP 警告且 rc≠0, 但写已生效——以读回值为准
            rc2, cur = self._rsh(
                f"v4l2-ctl -d {self.subdev} --get-ctrl=exposure,analogue_gain 2>/dev/null")
            ok = bool(cur)
            for key, want in (("exposure", exp), ("analogue_gain", gain)):
                if want:
                    mm = re.search(rf"{key}:\s*(\d+)", cur)
                    ok = ok and bool(mm) and int(mm.group(1)) == want
            self._json({"ok": ok, "current": cur.replace("\n", " ") or "读回失败"})
            return
        # ---- 以下路由依赖 tool server ----
        if not AIQ:
            self._json({"error": AIQ_ERR or "aiq_client 模块未安装（检查 webui/aiq_client.py）"}, 503); return
        if u.path == "/api/set":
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
        self.send_header("Connection", "close")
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

def _safe_sensor_downscale(connect, sensor_desc, sensor_fmt, aec_svc):
    """ISP 输入降档到在线统计安全模式(第 4/5 次 panic 的根治对策, 2026-09-29):
    sensor 全幅(如 4608x2592)超 ISP 在线统计上限 → stats 走 DDR readback 路径 →
    流起停循环与 3A/params 交互竞态 → rkisp_stats_get_rawaelite_meas_ddr 在
    ISP 中断里 NULL deref → 内核 panic。无人操作时 ssh 拉流断线重连同样触发。
    对策: sensor 切小分辨率(binning, 实测 1920x1080@67fps 在线统计) + 重启 3A
    让它按新尺寸重新 prepare 全链路(csi2/isp-subdev 被运行中的 3A 占用, 直接
    media-ctl set 会被拒)。--full-res 可跳过(自担 panic 风险)。"""
    m = re.search(r"(m\d{2}_[fb]_\S+ \d+-[0-9a-f]+)", sensor_desc)
    if not m:
        print(f"[安全模式] 未从 boards.json sensor 字段解析出实体名, 跳过: {sensor_desc!r}")
        return
    entity = m.group(1)
    code, wh = sensor_fmt.split("/")
    args = connect.split()
    def _rsh(cmd, t=30):
        return subprocess.run(args + [cmd], capture_output=True, text=True, timeout=t)
    # 已是目标模式则跳过(幂等): 读 sensor pad0 当前 fmt
    cur = _rsh(f"media-ctl -d /dev/media0 --get-v4l2 '\"{entity}\":0[fmt]' 2>/dev/null")
    if f"/{wh}" in cur.stdout:
        print(f"[安全模式] sensor 已在 {wh} (在线统计), 跳过")
        return
    r = _rsh(f"media-ctl -d /dev/media0 --set-v4l2 '\"{entity}\":0[fmt:{code}/{wh}]' 2>&1")
    if "Invalid" in (r.stdout + r.stderr):
        print(f"[安全模式] sensor 模式切换失败(驱动不支持 {wh}?): {(r.stdout+r.stderr).strip()[:80]}")
        return
    # 无流状态下重启 3A 令其按新尺寸 re-prepare(此时无流, 不触发 panic 路径);
    # 等 3s 引擎就绪——restart 返回≠ready, 抢跑拉流会 set-fmt EBUSY(实测 queue busy)
    _rsh(f"systemctl restart {aec_svc} && sleep 3", t=60)
    print(f"[安全模式] ISP 输入已降档 {wh}({code}) + {aec_svc} 重启 re-prepare "
          f"——绕开 DDR readback 统计 panic 路径")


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
        if getattr(hub, "retired", False):
            return             # 会话已切板退役: 看门狗随会话退出(否则每 30s 向旧板抢写曝光)
        if AEC_MANUAL.is_set():
            continue    # 手动冻结模式下用户在控曝光, 看门狗不许抢写
        rgb = hub.get_rgb()
        if rgb is None:
            continue
        # 阈值 25: AEC 死锁黑帧均值=黑电平(实测 16-17), 原 <15 差 1-2 点踩线永不触发
        if float(rgb.mean()) < 25 and time.time() - last_write > cooldown:
            try:
                sp.run(args + [cmd], capture_output=True, timeout=10)
                last_write = time.time()
                print("[AEC解锁] 近黑帧 → 直写 sensor 曝光 1000行/4x")
            except Exception as e:
                print(f"[AEC解锁] 失败: {e}", file=sys.stderr)


def _connect_session(board_name, args, old_hub=None):
    """按板重建整套会话(拉流源+hub+看门狗+调参通道)。切板(/api/connect)与启动共用。
    old_hub 非空时先退役(停流停线程)。返回 (hub, board_entry) 或抛异常。"""
    boards = json.load(open(BOARDS_JSON))
    b = next((x for x in boards["boards"] if x["name"] == board_name), None)
    if not b:
        raise ValueError(f"板 '{board_name}' 不在 boards.json: "
                         f"{[x['name'] for x in boards['boards']]}")
    if old_hub is not None:
        old_hub.retire()
        time.sleep(1.6)             # 等旧板上 v4l2-ctl 退出释放节点(退避同款)
    dev = args.dev if old_hub is None else None   # 切板不复用 --dev: 节点号属旧板拓扑, 必须重探
    if not dev:
        probe = subprocess.run(
            b["connect"].split() +
            ["for m in /dev/media*; do media-ctl -d $m -p 2>/dev/null | "
             "grep -A3 'entity.*mainpath' | grep -oE 'video[0-9]+'; done | head -1"],
            capture_output=True, text=True, timeout=30)
        dev = f"/dev/{probe.stdout.strip()}" if probe.stdout.strip() else None
        if not dev:
            raise RuntimeError(f"板 {board_name}: 自动探测 mainpath 失败")
    if not args.full_res:
        _safe_sensor_downscale(b["connect"], b.get("sensor") or "",
                               args.sensor_fmt, args.aec_svc)
    w, h = (int(x) for x in args.size.lower().split("x"))
    src = SshRawSource(board_name, dev, w, h, args.fmt, b["connect"],
                       args.stride, args.tone, args.half)
    m = re.search(r"subdev=([^\s)]+)", b.get("sensor") or "")
    subdev = m.group(1) if m else "/dev/v4l-subdev2"
    hub = StreamHub(src, args.quality, args.recycle)
    hub.start()
    if not args.no_aec_unlock:
        # 看门狗与 /api/exp 用同一 subdev(boards.json 解析值), 不让它写错 sensor
        threading.Thread(target=aec_unlock_watchdog,
                         args=(hub, b["connect"], subdev), daemon=True).start()
    global AIQ, AIQ_ERR
    try:
        AIQ.close() if AIQ else None
    except Exception:
        pass
    if _HAS_AIQ:
        try:
            AIQ = AiqClient(board_connect=b["connect"], probe_only=True)
            AIQ_ERR = None
        except Exception:
            AIQ = None
            AIQ_ERR = ("板上 rkaiq_tool_server 未运行（TCP 5543 不通）——调参不可用，预览不受影响。"
                       "部署方法见 rk-aiq-runtime skill（需 rkaiq_3A_server + rkaiq_tool_server）")
    Handler.hub, Handler.board = hub, board_name
    Handler.connect = b["connect"]
    Handler.subdev = subdev
    AEC_MANUAL.clear()              # 新会话从自动模式开始(与板上 3A 对齐再校准)
    try:
        rc, out = Handler._rsh(f"systemctl is-active {args.aec_svc}", timeout=10)
        if out.strip() != "active":
            AEC_MANUAL.set()
    except Exception:
        pass
    print(f"[会话] 已连接板 {board_name} → {dev} {w}x{h} {args.fmt}")
    return hub, b


def main():
    ap = argparse.ArgumentParser(description="RK camera web 控制台")
    ap.add_argument("--board", required=True, help="boards.json 里的板名")
    ap.add_argument("--dev", default=None, help="video 节点（默认从 --auto 扫 mainpath）")
    ap.add_argument("--size", default="640x480")
    ap.add_argument("--fmt", default="NV12", choices=["NV12", "YUYV", "RG10", "BA10", "GB10", "BG10", "RG10U"])
    ap.add_argument("--stride", type=int, default=0,
                    help="每行字节数(0=自动; RAW10 按 256 对齐推算, rkcif 的坑)")
    ap.add_argument("--src", default=None, help="tcp://IP:PORT（mode B，直连板上 gst mjpeg）")
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--quality", type=int, default=70)
    ap.add_argument("--tone", action="store_true", help="RAW 预览 tone 链(灰世界AWB+限幅+列FPN抑制+γ2.2); 默认纯 demosaic 线性输出")
    ap.add_argument("--half", action="store_true",
                    help="RAW 模式 quad 合成半分辨率(2x2色组→1像素, 无demosaic)——保色且host计算/4, 预览提速用")
    ap.add_argument("--no-aec-unlock", action="store_true",
                    help="关闭 AEC 冷死锁自动解锁(近黑帧→直写 sensor 曝光)")
    ap.add_argument("--recycle", type=int, default=300,
                    help="拉流源周期回收秒数（漂移兜底; 0=关闭）")
    ap.add_argument("--full-res", action="store_true",
                    help="跳过安全降档(默认把 ISP 输入降到 --sensor-fmt 尺寸避开 "
                         "DDR readback 统计 panic 路径; 全幅有内核崩溃风险)")
    ap.add_argument("--sensor-fmt", default="SRGGB10_1X10/1920x1080",
                    help="安全模式的 sensor mbus code/尺寸(须是驱动支持的 binning 模式)")
    ap.add_argument("--aec-svc", default="rkaiq_3A", help="3A systemd 服务名")
    args = ap.parse_args()

    boards = json.load(open(BOARDS_JSON))
    b = next((x for x in boards["boards"] if x["name"] == args.board), None)
    if not b:
        sys.exit(f"板 '{args.board}' 不在 boards.json: {[x['name'] for x in boards['boards']]}")

    if args.src:
        src = TcpMjpegSource(args.src)
        hub = StreamHub(src, args.quality, args.recycle)
        hub.start()
        Handler.hub, Handler.board = hub, args.board
        Handler.connect = b["connect"]   # 板端状态采集/_rsh 需要(手动曝光仍被 aec_mode 守卫拦)
    else:
        w, h = (int(x) for x in args.size.lower().split("x"))
        print(f"预览参数: {args.fmt} {w}x{h}"
              + ("（RAW 直解, 无 3A 颜色偏正常; 调参面板需板上 rkaiq）" if args.fmt in ("RG10", "RG10U", "BA10", "GB10", "BG10") else ""))
        try:
            hub, b = _connect_session(args.board, args)
        except Exception as e:
            sys.exit(f"连接板 {args.board} 失败: {e}")

    Handler.opts = args
    threading.Thread(target=board_info_poll, daemon=True).start()
    print(f"\n  ==> 浏览器打开 http://localhost:{args.port}  (板: {args.board})\n")
    try:
        ThreadingHTTPServer(("0.0.0.0", args.port), Handler).serve_forever()
    except KeyboardInterrupt:      # Ctrl+C 干净退出, 不打 traceback
        print("\nbye")


if __name__ == "__main__":
    main()
