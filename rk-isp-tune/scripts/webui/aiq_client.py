#!/usr/bin/env python3
# aiq_client.py — rkaiq_tool_server (TCP 5543) 协议客户端
# 协议（源码逆向，见 references/tool-server-protocol.md）:
#   线包 = 24B 头 + payload(JSON) + 4B hash:
#     magic[4]='R',0xAA,0xFF,'K'  cmd_id int32(0=写,1=读)  cmd_ret int32
#     sequence uint32  payload_size uint32  packet_size(=payload_size) uint32
#   payload JSON: {"op":"replace","path":"/uapi/0/<模块>/<attr>","value":"{...}"}
#   写无回包（fire-and-forget），读返回完整 JSON。
# 连接: 经 ssh 隧道（-L 本地口→板 5543），任何 boards.json 连接方式都能用。
#
# CLI:
#   ./aiq_client.py --board devkit3588 get  /uapi/0/awb_uapi/mode
#   ./aiq_client.py --board devkit3588 set  /uapi/0/awb_uapi/mode '{"mode":"OP_MANUAL"}'
#   ./aiq_client.py --board devkit3588 panel awb.gainB 300      # 面板语义键
#   ./aiq_client.py --board devkit3588 paths                     # 列出常用路径
# 前置: 板上 rkaiq_3A_server 与 rkaiq_tool_server 都在跑（rk-aiq-runtime skill）。

import json, os, socket, struct, subprocess, sys, time

BOARDS_JSON = os.path.join(os.path.dirname(os.path.realpath(__file__)),
                           "..", "..", "..", "rk-cam-shared", "boards.json")

MAGIC = b"R\xaa\xffK"
# 线格式(小端, packed): magic[4] cmd_id(i32) cmd_ret(i32) sequence(u32)
#                       payload_size(u32) packet_size(u32) → 24B 头；payload 紧随；尾 4B hash
HEADER = struct.Struct("<4siiIII")

CMD_WRITE = 0
CMD_READ = 1

# ---------------- 面板语义键 → uapi 操作 ----------------
# 值单位换算注意: uapi 里 AE 增益=倍数(f32)、曝光=秒(f32)；
#   v4l2 ctrl 增益=×1024、WB 增益=×256 —— panel 键统一用 v4l2 口径，此处换算。
KEYMAP = {
    "ae.mode":       ("/uapi/0/ae_uapi/expsw_attr",
                      lambda v: {"AecOpType": "RK_AIQ_OP_MODE_MANUAL" if v == "manual"
                                 else "RK_AIQ_OP_MODE_AUTO"}),
    "ae.expTimeUs":  ("/uapi/0/ae_uapi/expsw_attr",
                      lambda v: {"stManual": {"LinearAE": {"ManualTimeEn": True,
                                                           "TimeValue": v / 1e6}}}),
    "ae.analogGain": ("/uapi/0/ae_uapi/expsw_attr",
                      lambda v: {"stManual": {"LinearAE": {"ManualGainEn": True,
                                                           "GainValue": v / 1024.0}}}),
    "awb.mode":      ("/uapi/0/awb_uapi/mode",
                      lambda v: {"mode": "OP_MANUAL" if v == "manual" else "OP_AUTO"}),
    "awb.gainR":     ("/uapi/0/awb_uapi/wbgain", lambda v: {"rgain": v / 256.0}),
    "awb.gainB":     ("/uapi/0/awb_uapi/wbgain", lambda v: {"bgain": v / 256.0}),
    "ccm.saturation": ("/uapi/0/cp_uapi/attr",
                       lambda v: {"stMan": {"sta": {"hw_cpT_sat_adjStrg": int(v)}}}),  # 128=中性
    # 以下模块的结构体字段名随 ISP 版本变化，v1 只切手动模式；改字段用 get→改→set
    "nr.strength2d":  ("/uapi/0/abayer2dnr_uapi/manual", lambda v: {"OPMode": "RK_AIQ_OP_MODE_MANUAL"}),
    "nr.strength3d":  ("/uapi/0/abayertnr_uapi/manual",  lambda v: {"OPMode": "RK_AIQ_OP_MODE_MANUAL"}),
    "sharp.strength": ("/uapi/0/asharp_uapi/manual",     lambda v: {"OPMode": "RK_AIQ_OP_MODE_MANUAL"}),
}

COMMON_PATHS = [
    "/uapi/0/ae_uapi/expsw_attr", "/uapi/0/ae_uapi/expinfo", "/uapi/0/ae_uapi/queryExpInfo",
    "/uapi/0/awb_uapi/attr", "/uapi/0/awb_uapi/mode", "/uapi/0/awb_uapi/wbgain",
    "/uapi/0/accm_uapi/mode", "/uapi/0/accm_uapi/stManual",
    "/uapi/0/abayer2dnr_uapi/manual", "/uapi/0/abayertnr_uapi/manual",
    "/uapi/0/asharp_uapi/manual", "/uapi/0/agamma_uapi/stManual",
    "/uapi/0/adrc_uapi/stManual", "/uapi/0/adehaze_uapi/stManual",
    "/uapi/0/cp_uapi/attr", "/uapi/0/af_uapi/attr",
]


class AiqClient:
    def __init__(self, board_connect=None, local_port=45543, board=None, timeout=5.0,
                 probe_only=False):
        self.timeout = timeout
        self._seq = 0
        self._ssh = None
        self._sock = None
        if board and not board_connect:
            boards = json.load(open(BOARDS_JSON))
            b = next((x for x in boards["boards"] if x["name"] == board), None)
            if not b:
                raise ValueError(f"板 '{board}' 不在 boards.json")
            board_connect = b["connect"]
        if not board_connect:
            raise ValueError("需要 board 或 board_connect")
        self._bc, self._lp = board_connect, local_port
        self._connect(board_connect, local_port)

    # ---- 连接管理 ----
    def _connect(self, board_connect, local_port):
        """board_connect 形如 'ssh -o A -o B [-J jump] root@ip' →
        追加 -N -L local_port:localhost:5543 建隧道，再连本地口。"""
        args = board_connect.split()
        dest = args[-1]                      # 目标主机（alias 或 user@ip）
        fwd = ["-N", "-L", f"{local_port}:127.0.0.1:5543"]
        self._ssh = subprocess.Popen(
            ["ssh"] + args[1:-1] + fwd + [dest],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        # 等隧道就绪
        for _ in range(30):
            try:
                s = socket.create_connection(("127.0.0.1", local_port), timeout=1)
                self._sock = s
                s.settimeout(self.timeout)
                return
            except OSError:
                time.sleep(0.2)
        raise ConnectionError(
            f"连不上板 5543（经 ssh 隧道）。检查: ① rkaiq_3A_server 在跑 ② "
            f"rkaiq_tool_server 在跑且监听 5543（rkaiq-ctl.sh status）")

    def connected(self):
        return self._sock is not None

    def close(self):
        if getattr(self, "_sock", None):
            try: self._sock.close()
            except OSError: pass
            self._sock = None
        if getattr(self, "_ssh", None):
            self._ssh.terminate()
            self._ssh = None

    # ---- 协议 ----
    def _pack(self, cmd_id, payload: bytes) -> bytes:
        self._seq += 1
        head = HEADER.pack(MAGIC, cmd_id, 0, self._seq, len(payload), len(payload))
        return head + payload + b"\x00\x00\x00\x00"   # hash 校验服务端未启用，填 0

    def _send(self, cmd_id, payload: bytes):
        if not self._sock:
            raise ConnectionError("未连接")
        self._sock.sendall(self._pack(cmd_id, payload))

    def _recv_pkt(self, timeout=3.0):
        """读一个完整回包: 找 magic → 读头 → 读 payload+4B hash。"""
        self._sock.settimeout(timeout)
        buf = b""
        while True:
            i = buf.find(MAGIC)
            if i >= 0 and len(buf) - i >= HEADER.size:
                _, cmd_id, cmd_ret, seq, psize, _ = HEADER.unpack_from(buf, i)
                total = i + HEADER.size + psize + 4
                if len(buf) >= total:
                    payload = buf[i + HEADER.size: i + HEADER.size + psize]
                    return {"cmd_id": cmd_id, "cmd_ret": cmd_ret, "seq": seq,
                            "payload": payload.decode(errors="replace")}
            chunk = self._sock.recv(65536)
            if not chunk:
                raise ConnectionError("连接被关闭（3A server/tool server 退出?）")
            buf += chunk
            if len(buf) > 4 * 1024 * 1024:
                buf = buf[-65536:]

    # ---- 高层 API ----
    def set(self, path, value):
        """写（fire-and-forget，无回包）。value 可为 dict/list/str/int。
        连接被 3A 服务重启甩死(Broken pipe/Reset)时自动重连并重试一次。"""
        if not path.startswith("/uapi/0/"):
            path = f"/uapi/0/{path.lstrip('/')}"
        inner = value if isinstance(value, str) else json.dumps(value)
        msg = {"op": "replace", "path": path, "value": inner}
        payload = json.dumps(msg).encode()
        for attempt in (1, 2):
            try:
                self._send(CMD_WRITE, payload)
                return True
            except (BrokenPipeError, ConnectionResetError, OSError):
                if attempt == 2:
                    raise
                print(f"[aiq] 连接已死({path}) → 重连重试", file=sys.stderr)
                self.close()
                self._connect(self._bc, self._lp)

    def get(self, path, timeout=3.0, force=False):
        """读，返回解析后的 JSON。
        ⚠ 实测(2026-09-28, seeed rkaiq): uapi READ 包会让 rkaiq_3A_server SEGV 崩溃
          （journalctl -u rkaiq_3A 的 core-dump 时间点与读命令对齐）。默认拒绝。"""
        if not force:
            raise RuntimeError("uapi READ 已禁用: 实测会把 rkaiq_3A_server 打成 SEGV; "
                               "确要读用 force=True（会崩 3A server）")
        if not path.startswith("/uapi/0/"):
            path = f"/uapi/0/{path.lstrip('/')}"
        # 读的 payload 也要 op/path；value 可空
        msg = {"op": "replace", "path": path, "value": ""}
        self._send(CMD_READ, json.dumps(msg).encode())
        pkt = self._recv_pkt(timeout)
        try:
            return json.loads(pkt["payload"])
        except json.JSONDecodeError:
            return pkt["payload"]

    # ---- 面板语义键 ----
    def panel_set(self, key, value):
        if key not in KEYMAP:
            raise KeyError(f"未知面板键 {key}；可用: {sorted(KEYMAP)}\n"
                           f"直接 uapi: aiq_client.py set <path> '<json>'")
        path, fn = KEYMAP[key]
        return self.set(path, fn(value))

    def get_all(self):
        """面板初值。⚠ READ 会 SEGV 3A server(实测)——不读板, 回静态提示。"""
        return {"awb.mode": "auto(未读)",
                "note": "读已禁用(READ 会崩 3A server)；滑块为纯写模式"}
        out = {}
        for probe in (("/uapi/0/awb_uapi/wbgain", ("awb.gainR", "awb.gainB")),
                      ("/uapi/0/awb_uapi/mode", ("awb.mode",)),
                      ("/uapi/0/cp_uapi/attr", ("ccm.saturation",))):
            try:
                v = self.get(probe[0], timeout=2.5)
                if isinstance(v, dict):
                    if probe[0].endswith("wbgain"):
                        out["awb.gainR"] = round(v.get("rgain", 1.0) * 256)
                        out["awb.gainB"] = round(v.get("bgain", 1.0) * 256)
                    elif probe[0].endswith("mode"):
                        out["awb.mode"] = "manual" if "MANUAL" in str(v.get("mode", "")) else "auto"
                    elif probe[0].endswith("attr"):
                        try:
                            out["ccm.saturation"] = v["stMan"]["sta"]["hw_cpT_sat_adjStrg"]
                        except (KeyError, TypeError):
                            pass
            except Exception:
                pass
        return out


def main():
    import argparse
    ap = argparse.ArgumentParser(description="rkaiq tool server 客户端 (TCP 5543)")
    ap.add_argument("--board", required=True)
    ap.add_argument("--port", type=int, default=45543)
    sub = ap.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("get"); g.add_argument("path")
    g.add_argument("--force", action="store_true", help="强制读(实测会崩 3A server, 慎用)")
    s = sub.add_parser("set"); s.add_argument("path"); s.add_argument("value")
    p = sub.add_parser("panel"); p.add_argument("key"); p.add_argument("value")
    sub.add_parser("paths")
    a = ap.parse_args()

    c = AiqClient(board=a.board, local_port=a.port)
    try:
        if a.cmd == "get":
            r = c.get(a.path, force=a.force)
            print(json.dumps(r, indent=2, ensure_ascii=False))
        elif a.cmd == "set":
            val = json.loads(a.value) if a.value.strip().startswith(("{", "[", '"')) else a.value
            c.set(a.path, val)
            print(f"OK（写无回包；get 验证: {a.path}）")
        elif a.cmd == "panel":
            v = a.value
            if not isinstance(v, str) or v.lstrip("-").isdigit():
                v = int(v)
            c.panel_set(a.key, v)
            print(f"OK {a.key} = {a.value}")
        elif a.cmd == "paths":
            print("\n".join(COMMON_PATHS))
    finally:
        c.close()


if __name__ == "__main__":
    main()
