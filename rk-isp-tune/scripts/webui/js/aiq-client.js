'use strict';
// aiq-client.js — rkaiq 调参协议客户端(JS 版, 平移自 aiq_client.py, 2026-10-12)
// 协议(源码逆向, 全量文档 references/tool-server-protocol.md):
//   线包 = 24B 头 + payload(JSON) + 4B hash:
//     magic[4]='R',0xAA,0xFF,'K'  cmd_id int32(0=写,1=读)  cmd_ret int32
//     sequence uint32  payload_size uint32  packet_size(=payload_size) uint32
//   payload JSON: {"op":"replace","path":"/uapi/0/<模块>/<attr>","value":"{...}"}
//   写无回包(fire-and-forget); 3A 侧 SET 内部隐含 readback(协议§8)。
// 通道(transport):
//   unix(优先) 直连 3A server 的 /tmp/UNIX.domain0 —— 经 ssh2
//     openssh_forwardOutStreamLocal(direct-streamlocal@openssh.com, sshd≥6.7)。
//     零板上部署依赖(3A server 是引擎本体必然在跑); 3A 重启后可随时重连
//     (对比: tool_server 只在启动时连一次 unix, 3A 重启后变僵尸转发)。
//     ⚠ 与 rkaiq_tool_server 互斥: 3A 侧 ipc socket 是单客户端串行 accept
//     (socket_server.cpp:378 accept→阻塞服务→close→下一个)——tool_server 连着
//     时直连会挂进 backlog"假成功", 写全部静默丢。连前必须 pgrep 检查。
//   tcp  经 ssh2 forwardOut → 板上 rkaiq_tool_server(TCP 5543, 官方工具链
//     通道, 需板上部署; 还独家提供 CAPTURE/SendFile/OffRAW 等在线命令)。
//   auto  unix socket 在且 tool_server 没跑 → unix; 否则 tcp。
// 红线照搬(devkit3588 实测, 见 SKILL.md「板上安全红线」):
//   ① uapi READ(cmd_id=1) 会把 rkaiq_3A_server 打成 SEGV —— get() 默认拒绝;
//   ② KEYMAP 无 ae.* 键 —— 手动 AE 的 uapi 写会打死 rkaiq 进程且引发内核
//     subdev_close NULL Oops; 唯一安全路径 = sensor subdev 直写(console /api/exp)。

const { execOnce } = require('./util');

const MAGIC = Buffer.from([0x52, 0xaa, 0xff, 0x4b]);
const HSIZE = 24;                        // 24B 头(见上), 全小端 packed
const CMD_WRITE = 0, CMD_READ = 1;

// ---- 面板语义键 → uapi 操作 ----
// 值单位换算注意: uapi 里 AE 增益=倍数(f32)、曝光=秒(f32)、WB 增益=倍数(f32);
//   v4l2 ctrl 口径: 增益×1024、WB×256 —— panel 键统一用 v4l2 口径, 此处换算。
const KEYMAP = {
  // ⚠ ae.* 已禁用(2026-09-28 两次实锤): 手动 AE 的 uapi 写会打死 rkaiq 进程,
  //   进程退出清理 v4l2 subdev fd 时还会触发内核 subdev_close NULL Oops(第三次崩溃根因)。
  //   手动曝光请用 sensor 直写(安全, AEC 看门狗同款):
  //   v4l2-ctl -d <subdev> -c exposure=<行数>,analogue_gain=<×1024>
  'awb.mode':       ['/uapi/0/awb_uapi/mode',   v => ({ mode: v === 'manual' ? 'OP_MANUAL' : 'OP_AUTO' })],
  'awb.gainR':      ['/uapi/0/awb_uapi/wbgain', v => ({ rgain: v / 256.0 })],
  'awb.gainB':      ['/uapi/0/awb_uapi/wbgain', v => ({ bgain: v / 256.0 })],
  'ccm.saturation': ['/uapi/0/cp_uapi/attr',    v => ({ stMan: { sta: { hw_cpT_sat_adjStrg: Math.round(v) } } })],  // 128=中性
  // 以下模块的结构体字段名随 ISP 版本变化(manual_v4/manual_v34…), v1 只切手动模式(值不生效);
  // 改字段用 get→改→set(但本板 READ 禁用, 见红线①)
  'nr.strength2d':  ['/uapi/0/abayer2dnr_uapi/manual', () => ({ OPMode: 'RK_AIQ_OP_MODE_MANUAL' })],
  'nr.strength3d':  ['/uapi/0/abayertnr_uapi/manual',  () => ({ OPMode: 'RK_AIQ_OP_MODE_MANUAL' })],
  'sharp.strength': ['/uapi/0/asharp_uapi/manual',     () => ({ OPMode: 'RK_AIQ_OP_MODE_MANUAL' })],
};

const COMMON_PATHS = [
  '/uapi/0/ae_uapi/expsw_attr', '/uapi/0/ae_uapi/expinfo', '/uapi/0/ae_uapi/queryExpInfo',
  '/uapi/0/awb_uapi/attr', '/uapi/0/awb_uapi/mode', '/uapi/0/awb_uapi/wbgain',
  '/uapi/0/accm_uapi/mode', '/uapi/0/accm_uapi/stManual',
  '/uapi/0/abayer2dnr_uapi/manual', '/uapi/0/abayertnr_uapi/manual',
  '/uapi/0/asharp_uapi/manual', '/uapi/0/agamma_uapi/stManual',
  '/uapi/0/adrc_uapi/stManual', '/uapi/0/adehaze_uapi/stManual',
  '/uapi/0/cp_uapi/attr', '/uapi/0/af_uapi/attr',
];

// ---- 板上探测 ----
// unix socket 版本兼容: /tmp/UNIX.domain(老) / domain0(单摄) / domainN(多摄, 取最小 N)
async function discoverUnixPath(conn) {
  try {
    const out = await execOnce(conn,
      'for p in /tmp/UNIX.domain0 /tmp/UNIX.domain; do [ -S "$p" ] && echo "$p" && exit 0; done; '
      + 'ls /tmp/UNIX.domain? 2>/dev/null | sort | head -1', 8000);
    const p = out.trim();
    return p.startsWith('/') ? p : null;
  } catch { return null; }
}

// [r] 括号技巧: 防远程 bash -c 自己的命令行命中 pgrep -f(自匹配, 板上实证)
async function toolServerRunning(conn) {
  try {
    const out = await execOnce(conn, 'pgrep -f "[r]kaiq_tool_server" >/dev/null && echo y || echo n', 8000);
    return out.trim() === 'y';
  } catch { return false; }
}

// ---- 通道 ----
function openStreamLocal(conn, path) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`unix channel setup timeout (${path})`)), 6000);
    conn.openssh_forwardOutStreamLocal(path, (err, chan) => {
      clearTimeout(t);
      err ? reject(new Error(`cannot connect ${path}: ${err.message}`)) : resolve(chan);
    });
  });
}
function openTcp5543(conn) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('tcp channel setup timeout')), 6000);
    conn.forwardOut('127.0.0.1', 0, '127.0.0.1', 5543, (err, chan) => {
      clearTimeout(t);
      err ? reject(new Error(`cannot connect board 5543: ${err.message}`)) : resolve(chan);
    });
  });
}

class AiqClient {
  // conn: 已就绪的 ssh2 Client(与拉流共用一条 TCP, ControlMaster 等价)
  constructor(conn, transport, desc, openChan) {
    this.conn = conn; this.transport = transport; this.desc = desc;
    this._openChan = openChan;                 // () => Promise<Channel>, 重连用
    this._chan = null; this._seq = 0;
  }

  static async open(conn, { transport = 'auto' } = {}) {
    const unixPath = await discoverUnixPath(conn);
    const tool = await toolServerRunning(conn);
    if (unixPath && !tool && (transport === 'unix' || transport === 'auto'))
      return new AiqClient(conn, 'unix', `unix ${unixPath} (direct to 3A)`,
                           () => openStreamLocal(conn, unixPath));
    if (transport === 'unix') {
      if (unixPath && tool)
        throw new Error('rkaiq_tool_server is running and holds the 3A unix socket (single-client mutex, '
          + 'direct writes would be silently dropped): systemctl stop rkaiq-tool (or disable --now), or use tcp transport');
      throw new Error('板上没有 /tmp/UNIX.domain* —— rkaiq_3A_server 没跑? (rk-aiq-runtime skill)');
    }
    try {   // auto 兜底 / 显式 tcp
      const chan = await openTcp5543(conn);
      return new AiqClient(conn, 'tcp', 'tcp 5543 (经 rkaiq_tool_server)',
                           () => openTcp5543(conn));
    } catch (e) {
      throw new Error(`${e.message}。检查: ① rkaiq_3A_server 在跑 ② rkaiq_tool_server `
        + (unixPath ? '在跑(占用 unix 互斥, 但 5543 不通?)' : '在跑且监听 5543(rkaiq-ctl.sh status, 见 rk-aiq-runtime skill)'));
    }
  }

  connected() { return !!this.conn; }

  close() {
    if (this._chan) { try { this._chan.close(); } catch {} this._chan = null; }
  }

  // ---- 协议 ----
  _pack(cmdId, payload) {             // payload: Buffer
    this._seq++;
    const head = Buffer.alloc(HSIZE);
    MAGIC.copy(head, 0);
    head.writeInt32LE(cmdId, 4);              // cmd_id: 0=写 1=读
    head.writeInt32LE(0, 8);                  // cmd_ret
    head.writeUInt32LE(this._seq, 12);        // sequence 自增
    head.writeUInt32LE(payload.length, 16);   // payload_size
    head.writeUInt32LE(payload.length, 20);   // packet_size(两值相同)
    return Buffer.concat([head, payload, Buffer.alloc(4)]);  // 尾 4B hash=0(服务端未启用校验)
  }

  async _ensureChan() {
    if (!this._chan) {
      this._chan = await this._openChan();
      this._chan.on('error', () => {});       // 吞异步错误, 失败在写回调/重开路径处理; 每通道只挂一次
    }
    return this._chan;
  }

  async _write(buf) {
    await this._ensureChan();
    await new Promise((res, rej) =>
      this._chan.write(buf, e => e ? rej(e) : res()));
  }

  // 写(fire-and-forget 无回包)。连接被 3A 重启甩死时自动重开通道重试一次。
  // ⚠ 语义继承自 python 版: tcp 通道下 tool_server 若成僵尸(3A 已重启), 写会
  //   "成功"但实际丢失——unix 通道无此问题(每次 _openChan 都连到新 3A 进程)。
  async set(path, value) {
    if (!path.startsWith('/uapi/0/')) path = `/uapi/0/${path.replace(/^\//, '')}`;
    const inner = typeof value === 'string' ? value : JSON.stringify(value);
    const payload = JSON.stringify({ op: 'replace', path, value: inner });
    const buf = this._pack(CMD_WRITE, Buffer.from(payload));
    for (let i = 0; i < 2; i++) {
      try { await this._write(buf); return true; }
      catch (e) {
        if (this._chan) { try { this._chan.destroy(); } catch {} this._chan = null; }
        if (i === 1) throw new Error(`写失败(${path}): ${e.message}`);
      }
    }
  }

  // 读回复: 找 magic → 读头 → payload+4B(magic 可能不在缓冲开头, 协议§2)
  _recvPacket(timeoutMs) {
    return new Promise((resolve, reject) => {
      let buf = this._buf || Buffer.alloc(0); this._buf = null;
      const t = setTimeout(() => { cleanup(); reject(new Error('读超时')); }, timeoutMs);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const i = buf.indexOf(MAGIC);
        if (i >= 0 && buf.length - i >= HSIZE) {
          const psize = buf.readUInt32LE(i + 16);
          const total = i + HSIZE + psize + 4;
          if (buf.length >= total) {
            cleanup();
            this._buf = buf.subarray(total);   // 剩余字节留存(管道里可能有下一包)
            resolve({ payload: buf.subarray(i + HSIZE, i + HSIZE + psize).toString() });
          }
        }
        if (buf.length > 4 << 20) buf = buf.subarray(-65536);  // 环形保险(python 同款)
      };
      const onEnd = () => { cleanup(); reject(new Error('连接被关闭(3A/tool server 退出?)')); };
      const cleanup = () => {
        clearTimeout(t);
        this._chan?.removeListener('data', onData);
        this._chan?.removeListener('end', onEnd);
        this._chan?.removeListener('close', onEnd);
      };
      this._chan.on('data', onData);
      this._chan.on('end', onEnd);
      this._chan.on('close', onEnd);
    });
  }

  // 读, 返回解析后的 JSON。⚠ 红线①: READ 包实测把 rkaiq_3A_server 打成 SEGV
  //   (2026-09-28, journalctl core-dump 时间点与读命令对齐), 默认拒绝。
  async get(path, { force = false, timeout = 3000 } = {}) {
    if (!force)
      throw new Error('uapi READ 已禁用: 实测会把 rkaiq_3A_server 打成 SEGV; '
        + '确要读用 force(会崩 3A server)');
    if (!path.startsWith('/uapi/0/')) path = `/uapi/0/${path.replace(/^\//, '')}`;
    await this._ensureChan();
    const payload = JSON.stringify({ op: 'replace', path, value: '' });  // 读的 value 可空
    await this._write(this._pack(CMD_READ, Buffer.from(payload)));
    const pkt = await this._recvPacket(timeout);
    try { return JSON.parse(pkt.payload); } catch { return pkt.payload; }
  }

  // ---- 面板语义键 ----
  async panelSet(key, value) {
    const km = KEYMAP[key];
    if (!km)
      throw new Error(`未知面板键 ${key}; 可用: ${Object.keys(KEYMAP).sort().join(', ')}\n`
        + '直接 uapi: aiq-client.js set <path> \'<json>\'');
    return this.set(km[0], km[1](value));
  }

  // 面板初值。⚠ READ 会 SEGV 3A server(红线①)——不读板, 回静态提示(python 同款)。
  getParams() {
    return { 'awb.mode': 'auto(未读)',
             note: '读已禁用(READ 会崩 3A server); 滑块为纯写模式' };
  }
}

// ---- CLI(对标 python 版: skill agent 的调参入口) ----
//   node aiq-client.js --board devkit3588 [--transport auto|unix|tcp] \
//        set /uapi/0/awb_uapi/mode '{"mode":"OP_MANUAL"}'
//   node aiq-client.js --board devkit3588 panel awb.gainB 300
//   node aiq-client.js --board devkit3588 paths
//   node aiq-client.js --board devkit3588 get --force /uapi/0/awb_uapi/mode  # 会崩 3A!
async function main() {
  const argv = process.argv.slice(2);
  const flag = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv.splice(i, 2)[1] : d; };
  const board = flag('--board', null);
  const transport = flag('--transport', 'auto');
  const [cmd, ...rest] = argv;
  if (!board || !cmd || !['set', 'panel', 'paths', 'get'].includes(cmd)) {
    console.error('用法: node aiq-client.js --board <boards.json名> [--transport auto|unix|tcp]'
      + ' set <path> \'<json>\' | panel <key> <value> | paths | get [--force] <path>');
    process.exit(2);
  }
  const { connectBoard } = require('./util');
  const BOARDS = require('../../../../rk-cam-shared/boards.json').boards;   // 相对解析(symlink 兼容)
  const b = BOARDS.find(x => x.name === board);
  if (!b) throw new Error(`板 '${board}' 不在 boards.json`);
  const alias = b.connect.split(/\s+/).pop();
  const conn = await connectBoard(alias);
  try {
    const c = await AiqClient.open(conn, { transport });
    console.error(`[aiq] 通道: ${c.desc}`);     // 通道信息走 stderr, stdout 只留结果
    if (cmd === 'set') {
      const [path, value] = rest;
      const v = /^[[{"]/.test(value || '') ? JSON.parse(value) : value;
      await c.set(path, v);
      await sleep(150);                          // fire-and-forget: 等字节落 TCP 再断
      console.log(`OK(写无回包; 验证只能看画面/重连读)`);
    } else if (cmd === 'panel') {
      const [key, value] = rest;
      const v = /^[-\d]+$/.test(value || '') ? parseInt(value) : value;
      await c.panelSet(key, v);
      await sleep(150);
      console.log(`OK ${key} = ${value}`);
    } else if (cmd === 'paths') {
      console.log(COMMON_PATHS.join('\n'));
    } else if (cmd === 'get') {
      const force = rest[0] === '--force';
      const path = force ? rest[1] : rest[0];
      const r = await c.get(path, { force });
      console.log(JSON.stringify(r, null, 2));
    }
    c.close();
  } finally { conn.end(); }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

module.exports = { AiqClient, KEYMAP, COMMON_PATHS };

if (require.main === module) main().catch(e => { console.error(String(e.message || e)); process.exit(1); });
