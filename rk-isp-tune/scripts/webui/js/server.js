'use strict';
// server.js — JS 版预览+调参控制台: ssh2 拉流 + 解码 + sharp JPEG + MJPEG
//   + 调参通道(aiq-client.js, unix 直连 3A 优先/tool_server tcp 兜底)。
// 面板驱动: ~/.ssh/config 主机或手动 ip/密码连接; 格式框枚举板上 video 节点
// 支持的格式(RAW 直解=rkcif / NV12=ISP mainpath)可切换。
// 用法: node server.js [--port 8092] [--size 1920x1080] [--quality 70]
//                    [--board <boards.json 名>](启动即连)
//                    [--aiq-transport auto|unix|tcp] [--aec-svc rkaiq_3A]
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { connectBoard, connectDirect, execOnce, sleep } = require('./util');
const { rg10uHalf, nv12Half } = require('./decode');
const { SshRawSource, ssh2Channel } = require('./ssh-source');
const { boardInfoOnce, boardInfoPoll } = require('./board-info');
const { enumVideoDevs, fourccList, probeMedia, cifMedia, probeFormats,
        ensureUnpacked, probeModes, sensorEntityOf, enumSubdevCtrls } = require('./media');
const { AiqClient } = require('./aiq-client');
const sharp = require('sharp');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const BOARDS = require('../../../../rk-cam-shared/boards.json').boards;   // 相对解析(symlink 安装走 realpath)
const [W, H] = arg('--size', '1920x1080').toLowerCase().split('x').map(Number);
const AEC_SVC = arg('--aec-svc', 'rkaiq_3A');            // 3A systemd 服务名(手动曝光安全序列用)
const AIQ_TRANSPORT = arg('--aiq-transport', 'auto');    // auto|unix|tcp, 语义见 aiq-client.js 头注

class Hub {                       // 最新帧枢纽(对标 python StreamHub 的 latest 语义)
  constructor() { this.jpeg = null; this.stats = { fps: 0, frames: 0, t0: Date.now(), last: 0 }; }
  set(jpeg) {
    this.jpeg = jpeg;
    const st = this.stats;
    st.frames++; st.last = Date.now();
    const dt = (st.last - st.t0) / 1000;
    if (dt > 2) { st.fps = st.frames / dt; st.frames = 0; st.t0 = st.last; }
  }
  status() {
    const st = { ...this.stats };
    if (Date.now() - st.last > 3000) st.fps = 0;   // 流停归零(python 版同款: >3s 无新帧)
    return st;
  }
}

// ---- 会话: 连接 → 探测格式 → 安全前置 → 拉流+调参通道; 断开全回收 ----
const session = { conn: null, src: null, hub: new Hub(),
                  state: { time: '--:--:--', cpu: '--', ram: '--', net: '--' },
                  host: null, formats: [], fmt: null, subdev: '/dev/v4l-subdev2', busy: false,
                  modes: [], sensorEntity: null, devs: [], nodeFmts: null,
                  notice: '', modeSize: null, media: null, vcmNode: null,   // notice=面板通告(零输出等); vcmNode=对焦马达 subdev
                  aiq: null, aiqErr: null, aecManual: false }; // aiq=调参通道(AiqClient); aecManual=手动冻结(3A 已停)

// VCM 持握: 驱动 open→resume 清 PD 供电, close→suspend 断电(镜片弹回)。v4l2-ctl 单次写
// 是短命 open/close, 写完即断电 = 白写。raw 阶段用长驻 channel 按住节点保持供电,
// 切 isp(rkaiq AF 自管)/断开时释放。
function vcmHold(on) {
  if (on && session.vcmNode && !session.vcmHoldChan && session.conn) {
    session.conn.exec(`exec 3< ${session.vcmNode}; sleep 100000`, (err, ch) => {
      if (!err) { session.vcmHoldChan = ch; slog(`[vcm] holding ${session.vcmNode} (chip kept powered)`, 'ok'); }
      else slog(`[vcm] hold failed: ${err.message}`, 'warn');
    });
  } else if (!on && session.vcmHoldChan) {
    try { session.vcmHoldChan.destroy(); } catch {}
    session.vcmHoldChan = null;
  }
}
function sessionDisconnect() {
  vcmHold(false);
  if (session.src) { session.src.stop(); session.src = null; }
  if (session.aiq) { session.aiq.close(); session.aiq = null; }
  if (session.conn) { try { session.conn.end(); } catch {} session.conn = null; }
  session.host = null; session.formats = []; session.fmt = null;
  session.modes = []; session.sensorEntity = null; session.devs = []; session.nodeFmts = null;
  session.notice = ''; session.modeSize = null; session.media = null; session.vcmNode = null;
  session.aiqErr = null; session.aecManual = false;
  session.hub = new Hub();
  session.state = { time: '--:--:--', cpu: '--', ram: '--', net: '--' };
}

// ---- 日志环(前端 log 窗数据源): 最近 300 条, /api/log?since= 增量拉取 ----
// id 用独立单调序列(非 LOG.length 推导): /api/log/clear 清空数组后, 已开页面的增量
// 游标(持旧最大 id)仍能继续收新行, 不会因 id 重置而变瞎。
const LOG = [];
let logSeq = 0;
function slog(s, lvl = 'info') {      // lvl: ok(绿)/info(默认灰)/warn(黄)/err(红), 前端按此着色
  const line = { id: ++logSeq, lvl,
                 t: new Date().toTimeString().slice(0, 8), s: String(s) };
  LOG.push(line);
  if (LOG.length > 300) LOG.splice(0, LOG.length - 300);
  console.log(`[${line.t}] ${line.s}`);
}

// 安全前置(只读): boards.json 认识的主机 → 严格档位检查, 不在安全档拒绝;
// 陌生主机 → best-effort 探测 sensor 实体, 超大分辨率仅告警(用户主动指板的选择)。
async function preflight(conn, alias) {
  const b = BOARDS.find(x => x.connect.split(/\s+/).pop() === alias);
  if (b) {
    const m = (b.sensor || '').match(/(m\d{2}_[fb]_\S+ \d+-[0-9a-f]+)/);
    if (m) {
      const cur = await execOnce(conn,
        `media-ctl -d ${cifMedia(session.media)} --get-v4l2 '"${m[1]}":0[fmt]' 2>/dev/null`);
      const sz = cur.match(/fmt:\S+\/(\d+)x(\d+)/);
      if (sz && (+sz[1] > W || +sz[2] > H)) {       // 只拦超大档(DDR readback panic 红线)
        throw Error(`sensor at ${sz[1]}x${sz[2]} > ${W}x${H} (online-stats safe mode)`
          + ` — full-res streaming risks DDR panic; switch mode down first`);
      }
      return;
    }
  }
  try {
    const ent = await execOnce(conn,
      `media-ctl -d ${cifMedia(session.media)} -p 2>/dev/null | grep -oE 'm[0-9]{2}_f_[a-zA-Z0-9_]+ [0-9]+-[0-9a-f]+' | head -1`);
    const e = ent.trim();
    if (e) {
      const cur = await execOnce(conn,
        `media-ctl -d ${cifMedia(session.media)} --get-v4l2 '"${e}":0[fmt]' 2>/dev/null`);
      const m = cur.match(/(\d+)x(\d+)/);
      if (m && +m[1] > W) console.error(`[safety warn] unknown-host sensor ${e} at ${m[0]},`
        + ` above ${W}x${H} safe mode — streaming risks panic, continuing is user's choice`);
    }
  } catch { /* 探测失败不拦 */ }
}

async function sessionConnect(opts) {   // {alias} 或 {host, user, password}
  if (session.busy) throw Error('connect operation in progress');
  session.busy = true;
  try {
    const hadPrev = !!session.conn || !!session.src;
    sessionDisconnect();
    if (hadPrev) await sleep(1600);   // 旧板上 v4l2-ctl 自然退出(SIGHUP→close→queue 释放), 抢跑 EBUSY
    const conn = opts.alias ? await connectBoard(opts.alias)
                            : await connectDirect(opts);
    session.conn = conn;
    session.host = opts.alias || opts.host;
    session.connectOpts = opts;      // 模式切换等操作另开独立连接时复用连接参数
    // 看门狗直写/直控面板用的 sensor subdev: 图发现(实体→节点)优先, boards.json/静态默认兜底
    const b = BOARDS.find(x => x.connect.split(/\s+/).pop() === opts.alias);
    session.media = await probeMedia(conn);          // rkaiq 同款: 图发现先行, 供 cifMedia(session.media)/mainpath 用
    session.subdev = (session.media.cif && session.media.cif.sensorNode)
        || ((b || {}).sensor || '').match(/subdev=([^\s)]+)/)?.[1] || '/dev/v4l-subdev2';
    session.vcmNode = (session.media.vcm && session.media.vcm.node) || null;   // 对焦马达(图发现)
    vcmHold(true);   // raw 阶段持握 VCM 节点(否则 v4l2-ctl 短命写 → close 即断电弹回, 白写)
    await preflight(conn, opts.alias);
    session.devs = await enumVideoDevs(conn);
    session.formats = await probeFormats(conn, session.devs,
                                         session.media.isp && session.media.isp.mainpath,
                                         { w: W, h: H });
    if (!session.formats.length) throw Error('no usable formats on board (neither rkcif RAW nor mainpath NV12)');
    session.fmt = session.formats.find(f => f.kind === 'raw') || session.formats[0];  // 默认 RAW
    if (session.fmt.kind === 'raw') await ensureUnpacked(conn);
    // sensor 实体: 图发现优先(rkaiq 同款拓扑反查), boards.json/实体名扫描兜底
    session.sensorEntity = (session.media.cif && session.media.cif.sensor)
        || await sensorEntityOf(conn, session.media, (b || {}).sensor || '');
    session.modes = session.sensorEntity ? await probeModes(conn, session.media, session.sensorEntity) : [];
    if (session.sensorEntity) {                     // 当前档位(供模式框高亮 + 尺寸跟随)
      const cur = await execOnce(conn,
        `media-ctl -d ${cifMedia(session.media)} --get-v4l2 '"${session.sensorEntity}":0[fmt]' 2>/dev/null`);
      session.modeSize = (cur.match(/(\d+x\d+)/) || [])[1] || `${W}x${H}`;
      const msz = session.modeSize.match(/(\d+)x(\d+)/);
      if (msz) for (const fo of session.formats) { fo.w = +msz[1]; fo.h = +msz[2]; }
    }
    boardInfoPoll(conn, session.state, 1).catch(() => {});
    // 阶段模型: 连接即落 raw 阶段(bringup 先行)。此刻无我方流, 先停 3A 时序安全
    // (panic 红线是"我方流开着时动 3A"); 曝光冻结在 3A 最后写入值, 看门狗休眠(aecManual)。
    session.aiq = null; session.aecManual = true;
    session.aiqErr = 'raw phase (3A stopped) — switch to ISP for tuning';
    await execOnce(conn, `systemctl stop ${AEC_SVC} 2>&1 || true`, 30000);
    slog('[3A] raw phase: 3A stopped (sensor direct control ready, watchdog idle)');
    startStream();
    const info = await boardInfoOnce(conn);
    return { host: session.host, fmt: fmtLine(),
             time: info.time || '--', ram: info.ram || '--' };
  } finally { session.busy = false; }
}

const fmtLine = () => session.fmt
  ? `${session.fmt.dev} · ${session.fmt.id} ${session.fmt.w}x${session.fmt.h}` : '';

function startStream() {
  const f = session.fmt;
  const openChannel = ssh2Channel(session.conn, f.dev, f.w, f.h, f.id);
  session.src = new SshRawSource({ w: f.w, h: f.h, fmt: f.id, openChannel });
  const out = Buffer.allocUnsafe((f.w >> 1) * (f.h >> 1) * 3);   // 输出复用, 防 GC 抖
  const src = session.src;          // 循环内持引用: 切流窗口 session.src 会被置 null(竞态实证)
  const unlock = { darks: 0, last: 0 };   // AEC 冷死锁自愈(python aec_unlock_watchdog 同款):
  //     3A 重启/流启动会把曝光清 0 → 全黑死循环; 直写 sensor 一点亮, AEC 随即自愈接管
  const zero = { n: 0 };     // 零输出检测(板级缺陷): 帧率正常但内容全零
  (async () => {
    for await (const frame of src.frames(msg => slog(msg, msg.startsWith('[src]') ? 'warn' : 'info'))) {
      if (src !== session.src) return;   // 已切到新会话/新格式, 旧循环退出
      // ⚠ rg10uHalf 是 (src,w,h,stride,out) 五参——漏传 stride 曾让解码写进被丢弃的
      // 临时 buffer, sharp 编码到未初始化内存 → 花屏/黑屏(2026-10-09 实证)
      if (f.kind === 'raw') rg10uHalf(frame, f.w, f.h, src.stride, out);
      else nv12Half(frame, f.w, f.h, out);
      let sum = 0, n = 0;                    // 稀疏采样亮度均值(看门狗/零输出检测共用)
      for (let i = 0; i < out.length; i += 997) { sum += out[i]; n++; }
      const mean = sum / n;
      if (mean < 2) {
        // 零帧: 与 AEC 死锁黑帧区分(那是黑电平 4-16, 不是 0)——写曝光救不了零 DMA。
        // 连续 ~60 帧(≈2s)零输出 → 通告一次, 不自动回退: 阶段模型下连接恒落 raw、
        // isp 必为显式选择, 本板 mainpath 零输出是已知缺陷(§6), isp 阶段 aiq 调参仍可用。
        if (++zero.n === 60) {
          session.notice = `⚠ ${f.id} path zero output (${f.kind === 'raw' ? 'no DMA data' : 'board defect, see troubleshooting.md §6; tuning channel still usable'})`;
          slog(`[fmt] ${session.notice}`, 'warn');
        }
      } else {
        zero.n = 0;
        // 手动冻结模式: 用户在控曝光, 看门狗不许抢写(python 版 AEC_MANUAL 同款);
        // 且清零计数, 免得切回自动后拿陈旧暗帧立刻触发
        if (session.aecManual) unlock.darks = 0;
        else if (mean >= 25) unlock.darks = 0;
        else if (++unlock.darks >= 2 && Date.now() - unlock.last > 30000 && session.conn) {
          unlock.last = Date.now(); unlock.darks = 0;
          slog('[AEC unlock] near-black frames → direct sensor write exposure=1000 gain=4x', 'warn');
          execOnce(session.conn,
            `v4l2-ctl -d ${session.subdev} -c exposure=1000,analogue_gain=4096 2>/dev/null`).catch(() => {});
        }
      }
      session.hub.set(await sharp(out, { raw: { width: f.w >> 1, height: f.h >> 1, channels: 3 } })
        .jpeg({ quality: parseInt(arg('--quality', '70')) }).toBuffer());
    }
  })().catch(e => slog(`[stream loop exit] ${e.message}`, 'err'));
}

// ---- 阶段切换: raw=bringup / isp=tuning, 3A 生命周期与流绑定(第四次 panic 红线) ----
//   → raw: 停流 → 等 in-flight ISR → 停 3A → 节点释放(EBUSY 教训) → 非紧凑 → video0 拉流
//     (3A 停后直抓 video0 完全可行 = bringup 阶段 7 实证; 曝光保持 3A 最后写入值)
//   → isp: 停流 → 起 3A → 等引擎就绪 → mainpath 拉流 → 开 aiq 调参通道
//   序列方向与 console.py aec_mode 安全序列逐字对齐, 仅按目标阶段取向。
async function switchPhase(f) {
  if (session.src) { session.src.stop(); session.src = null; }
  if (f.kind === 'raw') {
    if (session.aiq) { session.aiq.close(); session.aiq = null; }
    session.aiqErr = 'raw phase (3A stopped) — switch to ISP for tuning';
    await sleep(800);                                  // 等 in-flight ISP ISR(来自 isp 阶段时)
    await execOnce(session.conn, `systemctl stop ${AEC_SVC} 2>&1 || true`, 30000);
    session.aecManual = true;
    await sleep(1600);                                 // 节点释放(EBUSY 教训)
    await ensureUnpacked(session.conn);
    vcmHold(true);                                     // raw 阶段: 持握 VCM(Focus 滑杆可用)
  } else {
    vcmHold(false);                                    // isp: AF 交还 rkaiq, 释放持握
    await sleep(1000);                                 // 我方 v4l2-ctl 先退出(流开着起 3A = panic)
    await execOnce(session.conn, `systemctl start ${AEC_SVC} 2>&1 || true`, 30000);
    session.aecManual = false;
    await sleep(1500);                                 // 引擎就绪
  }
  session.fmt = f;
  startStream();
  if (f.kind !== 'raw') {
    try {
      session.aiq = await AiqClient.open(session.conn, { transport: AIQ_TRANSPORT });
      slog(`[aiq] tuning channel ready: ${session.aiq.desc}`);
    } catch (e) { session.aiqErr = e.message; slog(`[aiq] tuning unavailable (preview unaffected): ${e.message}`, 'warn'); }
  }
}

// ~/.ssh/config 主机清单(供面板下拉; 排除通配), 只留实测可连的:
// BatchMode 无密码握手探活(与面板连接路径同为密钥认证——要密码的主机本来也连不上),
// 并行探测, 总耗时 ≈ 最慢死主机的 ConnectTimeout(~3s)。
const { execFile } = require('child_process');
async function sshHostsAlive() {
  const probe = (h) => new Promise(res => execFile('ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', h, 'true'],
    { timeout: 6000 }, e => res(!e)));
  const hosts = sshHosts();
  const alive = await Promise.all(hosts.map(probe));
  return hosts.filter((_, i) => alive[i]);
}
// ~/.ssh/config 原始清单(sshHostsAlive 的探活前集合)
function sshHosts() {
  const out = [];
  try {
    const txt = fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
    for (const ln of txt.split('\n')) {
      const m = ln.match(/^\s*Host\s+(.+)$/i);
      if (!m) continue;
      for (const h of m[1].split(/\s+/))
        if (!/[*?]/.test(h)) out.push(h);
    }
  } catch {}
  return [...new Set(out)].sort();
}

// ---- HTTP ----
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (obj, code = 200) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  const body = () => new Promise(r => { let b = ''; req.on('data', d => b += d); req.on('end', () => r(b)); });

  if (u.pathname === '/') {
    const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));  // 按请求读, 改前端免重启
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': page.length });
    return res.end(page);
  }
  if (u.pathname === '/api/ssh-hosts')
    return (async () => json(await sshHostsAlive()))();   // 探活过滤(~3s)
  if (u.pathname === '/api/log') {                      // 前端 log 窗: ?since= 增量拉取
    const since = parseInt(u.searchParams.get('since') || '0');
    const lines = LOG.filter(l => l.id > since).slice(-100);
    return json({ next: LOG.length ? LOG[LOG.length - 1].id : since, lines });
  }
  if (u.pathname === '/api/log/clear' && req.method === 'POST') {
    LOG.length = 0;                                     // 真清: 服务端环+刷新后也不再回放
    return json({ ok: true });
  }
  if (u.pathname === '/api/status') {
    return json({ ...session.hub.status(), ...session.state,
                  host: session.host, connected: !!session.conn,
                  fmt: session.fmt && { ...session.fmt }, fmtline: fmtLine(),
                  notice: session.notice, modeSize: session.modeSize,
                  aiq: session.aiq ? { ok: true, desc: session.aiq.desc }
                                   : { ok: false, err: session.aiqErr || 'not connected' } });
  }
  if (u.pathname === '/api/formats') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    return json({ formats: session.formats, current: session.fmt && session.fmt.id });
  }
  // sensor 支持的分辨率档位(modes)与各节点像素格式(formats.fourccs), 连接时探测缓存
  if (u.pathname === '/api/modes') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    return json({ sensor: session.sensorEntity,
                  modes: session.modes.map(m => ({ ...m, risk: m.w > W || m.h > H })),  // 超安全档=DDR readback panic 红线
                  formats: session.formats });
  }
  // 全量 video 节点清单 + 实时占用(holder): fourcc 懒探测缓存(首查 ~2s), fuser 只读查打开者。
  // 注意 rkaiq_3A_server 常驻打开多个节点属 prepare 常态(open≠streaming, 可共存);
  // 真正的 EBUSY 冲突 = 节点上有"别家的 v4l2-ctl"(cmd 一眼可辨)。
  if (u.pathname === '/api/nodes') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    return (async () => {
      if (!session.nodeFmts) {
        session.nodeFmts = {};
        for (const s of session.devs) for (const d of s.nodes) {
          try { session.nodeFmts[d] = fourccList(await execOnce(session.conn,
            `v4l2-ctl -d ${d} --list-formats 2>/dev/null`, 15000)); }
          catch { session.nodeFmts[d] = []; }
        }
      }
      let busyOut = '';
      try { busyOut = await execOnce(session.conn,
        'for d in /dev/video*; do p=$(fuser $d 2>/dev/null); [ -n "$p" ] && echo "$d $p"; done; true', 15000); } catch {}
      const holders = {};
      for (const ln of busyOut.split('\n').map(s => s.trim()).filter(Boolean)) {
        const [d, ...pids] = ln.split(/\s+/);
        if (d && pids.length) holders[d] = pids;
      }
      const pids = [...new Set(Object.values(holders).flat())];
      let psOut = '';
      if (pids.length) { try { psOut = await execOnce(session.conn,
        `ps -o pid=,comm= -p ${pids.join(',')} 2>/dev/null; true`); } catch {} }
      const cmdOf = {};
      for (const ln of psOut.split('\n').map(s => s.trim()).filter(Boolean)) {
        const m = ln.match(/^(\d+)\s+(.*)$/); if (m) cmdOf[m[1]] = m[2];
      }
      return json({ nodes: session.devs.flatMap(s => s.nodes.map(d => ({
        dev: d, group: s.name, fourccs: session.nodeFmts[d] || [],
        holders: (holders[d] || []).map(p => ({ pid: p, cmd: cmdOf[p] || '?' })) }))) });
    })();
  }
  // 阶段切换: raw=bringup(3A 停+sensor 直控) / isp=tuning(3A 起+aiq 通道)。
  // 3A 生命周期安全序列在 switchPhase(panic 红线), 不再是单纯的节点切换。
  if (u.pathname === '/api/format' && req.method === 'POST') {
    return (async () => {
      try {
        const { id, kind } = JSON.parse((await body()) || '{}');
        // 按 id 精确匹配, 或按 kind(raw/nv12)匹配(前端静态 radio 只有 kind)
        const f = session.formats.find(x => x.id === id || (!id && kind && x.kind === kind));
        if (!session.conn) return json({ error: 'not connected' }, 503);
        if (!f) return json({ error: `unknown format ${id || kind}` }, 400);
        if (session.fmt && session.fmt.id === f.id) return json({ ok: true, note: 'already current phase' });
        session.notice = '';
        await switchPhase(f);
        slog(`[phase] → ${f.kind === 'raw' ? 'raw (bringup: 3A stopped, sensor direct)' : 'ISP (tuning: 3A started, aiq channel)'}`);
        return json({ ok: true, fmtline: fmtLine(), kind: f.kind });
      } catch (e) { return json({ ok: false, error: e.message }, 502); }
    })();
  }
  // sensor 档位切换(模式表里点选): 安全序列 = python _safe_sensor_downscale 同款
  // (troubleshooting.md §5): 停流 → 节点释放 → 无流窗口 media-ctl set + 重启 3A
  // re-prepare → 等就绪 → 按新尺寸重开流。risk 档(超在线统计)默认拒绝。
  if (u.pathname === '/api/mode' && req.method === 'POST') {
    return (async () => {
      try {
        const req2 = JSON.parse((await body()) || '{}');
        const m = session.modes.find(x => x.size === req2.size);
        if (!session.conn || !session.sensorEntity) return json({ error: 'not connected' }, 503);
        if (!m) return json({ error: `unknown mode ${req2.size}` }, 400);
        if (m.size === session.modeSize) return json({ ok: true, note: 'already current mode' });
        if (m.risk && !req2.force)
          return json({ error: `${m.size} exceeds online-stats safe mode — DDR readback panic red line`
            + ` (same risk as python console --full-res, force required)` }, 403);
        session.notice = '';
        const opts = session.connectOpts;
        const entity = session.sensorEntity;        // sessionDisconnect 会清掉, 先存
        const cifDev = cifMedia(session.media);     // 同上(此前在断开后取, media 已空 → 静默回落 media0 硬编码)
        const wasIsp = !!(session.fmt && session.fmt.kind !== 'raw');   // 阶段跨切档保持
        // 实证(2026-10-12): 会话连接存在时(流刚停也算) media-ctl set 必 EINVAL;
        // 完全断开(conn.end)后独立连接 set 稳定成功 — 切档走"全断→独立连接操作→重连"
        sessionDisconnect();
        await sleep(2000);
        const mconn = opts.alias ? await connectBoard(opts.alias) : await connectDirect(opts);
        try {
          const code = await execOnce(mconn,
            `media-ctl -d ${cifDev} --get-v4l2 '"${entity}":0[fmt]' 2>/dev/null`);
          // ⚠ mbus 码提取必须限定字符集: \S+ 贪婪会连 "尺寸@间隔" 一起吞到下一个斜杠
          // (2026-10-12 实证: fmt:CODE/WxH@10000/660000 被捕成 "CODE/WxH@10000" → set EINVAL)
          const mbus = (code.match(/fmt:([A-Z0-9_]+)\//) || [])[1] || 'SRGGB10_1X10';
          let setR = '';
          for (let i = 0; i < 2; i++) {
            setR = await execOnce(mconn,
              `media-ctl -d ${cifDev} --set-v4l2 '"${entity}":0[fmt:${mbus}/${m.size}]' 2>&1`);
            if (!/Invalid|failed/i.test(setR)) break;
            await sleep(3000);
          }
          if (/Invalid|failed/i.test(setR)) {
            await sessionConnect(opts).catch(() => {});   // 恢复会话再报错
            return json({ ok: false, error: `mode switch failed: ${setR.trim().slice(0, 80)}` });
          }
          // 3A 活着才需要 restart re-prepare(§5); raw 阶段 3A 已停 → 跳过, 省一轮生命周期
          await execOnce(mconn,
            `systemctl is-active ${AEC_SVC} >/dev/null 2>&1 && { systemctl restart ${AEC_SVC}; sleep 3; } || echo 3a-inactive`, 60000);
        } finally { try { mconn.end(); } catch {} }
        await sessionConnect(opts);                 // 整会话重连(落 raw 阶段: 固定曝光, 无 AEC 死锁面)
        if (wasIsp) {                               // 保持原阶段: 重走 →isp 序列(起 3A + aiq + mainpath)
          const fi = session.formats.find(x => x.kind !== 'raw');
          if (fi) await switchPhase(fi);
        }
        slog(`[mode] sensor → ${m.size}@${m.fps}fps, session rebuilt`);
        return json({ ok: true, mode: m.size, fmtline: fmtLine() });
      } catch (e) { return json({ ok: false, error: e.message }, 502); }
    })();
  }
  // ---- 调参: 面板初值(读已禁 → 静态提示) / 滑块写 ----
  if (u.pathname === '/api/params') {
    if (!session.aiq) return json({ error: session.aiqErr || 'tuning channel not established' }, 503);
    return json(session.aiq.getParams());
  }
  if (u.pathname === '/api/set' && req.method === 'POST') {
    return (async () => {
      if (!session.aiq) return json({ error: session.aiqErr || 'tuning channel not established' }, 503);
      try {
        const { key, value } = JSON.parse((await body()) || '{}');
        await session.aiq.panelSet(key, value);        // KEYMAP 语义见 aiq-client.js(无 ae.* 红线)
        return json({ ok: true });
      } catch (e) { return json({ error: e.message }, 400); }
    })();
  }
  // ---- raw 阶段: sensor subdev 直控(枚举 + 直写; 3A 已停, 写入不会被 AEC 覆盖) ----
  // 手动曝光/手动冻结按钮已退役: 阶段模型里 raw 档本身就是"3A 停 + 直写"。
  if (u.pathname === '/api/subdev-ctrls') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    return (async () => {
      try {
        const out = { ctrls: await enumSubdevCtrls(session.conn, session.subdev), subdev: session.subdev };
        if (session.vcmNode)                     // 对焦马达(独立 subdev, 有则附带给前端)
          out.vcm = { node: session.vcmNode,
                      ctrls: await enumSubdevCtrls(session.conn, session.vcmNode).catch(() => []) };
        return json(out);
      }
      catch (e) { return json({ error: e.message }, 502); }
    })();
  }
  if (u.pathname === '/api/subdev-set' && req.method === 'POST') {
    return (async () => {
      if (!session.conn) return json({ error: 'not connected' }, 503);
      if (!session.fmt || session.fmt.kind !== 'raw')
        return json({ error: 'direct sensor/VCM writes only in raw phase (AEC would overwrite while 3A runs) — switch to raw first' }, 409);
      try {
        const req2 = JSON.parse((await body()) || '{}');
        const { name, value } = req2;
        const dev = req2.vcm ? session.vcmNode : session.subdev;   // vcm=true → 对焦马达节点
        if (req2.vcm && !dev) return json({ error: 'no VCM node (not found in media graph)' }, 400);
        const ctrls = await enumSubdevCtrls(session.conn, dev);       // 白名单: 只收枚举得出的控件名
        const c = ctrls.find(x => x.name === name);
        if (!c) return json({ error: `unknown control ${name}` }, 400);
        if (c.ro) return json({ error: `${name} is read-only` }, 400);
        const v = parseInt(value, 10);
        if (!(v >= c.min && v <= c.max)) return json({ error: `${name} out of range ${c.min}..${c.max}` }, 400);
        // 直写 + 读回(CLIENT_CAP 警告无妨, 以读回为准); grabbed 控件(flip 类, modify-layout)
        // 流开着被拒 → 停流窗口重写: pause → 板端 v4l2-ctl 退出/sensor 停流 → 写 → resume
        const writeOnce = () => execOnce(session.conn,
          `v4l2-ctl -d ${dev} -c ${name}=${v} 2>/dev/null`, 15000);
        const readOnce = () => execOnce(session.conn,
          `v4l2-ctl -d ${dev} --get-ctrl=${name} 2>/dev/null`, 10000);
        const clean = s => s.split('\n').map(x => x.trim()).filter(x => x && !/^VIDIOC_/.test(x)).join(' ');
        await writeOnce();
        let cur = await readOnce();
        let got = (cur.match(/:\s*(-?\d+)/) || [])[1];
        if ((got === undefined || +got !== v) && c.grabbed && session.src && !session.src.paused) {
          slog(`[subdev] ${name}=${v} rejected (grabbed), retrying in stream-pause window`, 'warn');
          session.src.pause();
          await sleep(1600);                           // 节点释放(EBUSY 教训同款宽限)
          try {
            await writeOnce();
            cur = await readOnce();
            got = (cur.match(/:\s*(-?\d+)/) || [])[1];
          } finally { session.src.resume(); }          // 流自愈重开(SshRawSource 退避)
        }
        const out = { ok: got !== undefined && +got === v, current: clean(cur) || 'readback failed' };
        // 滑杆写全量入 log 窗(防抖已把一次拖拽收敛成一次写, 不会刷屏)
        if (out.ok) slog(`[subdev] ${name}=${v} ✓`, 'ok');
        else slog(`[subdev] ${name}=${v} not applied, readback: ${out.current}`, 'err');
        if (name === 'vertical_blanking')               // vts 变 → 曝光上限变, 回传新表刷新滑块 max
          out.ctrls = await enumSubdevCtrls(session.conn, session.subdev).catch(() => null);
        return json(out);
      } catch (e) { return json({ error: `bad params: ${e.message}` }, 400); }
    })();
  }
  // 快照: 当前 JPEG 落 host /tmp; 结果 slog 进 log 窗(raw 阶段 tunebar 隐藏, 面板内提示看不见)
  if (u.pathname === '/api/snapshot') {
    const j = session.hub.jpeg;
    if (!j) { slog('[snapshot] no frame yet', 'warn'); return json({ error: 'no frame yet' }, 503); }
    const name = `/tmp/rkcam_${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.jpg`;
    fs.writeFileSync(name, j);
    const f = session.fmt;
    slog(`[snapshot] saved ${name}${f ? ` (${f.w >> 1}x${f.h >> 1})` : ''}`, 'ok');
    return json({ saved: name });
  }
  if (u.pathname === '/stream') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    // HTTP/1.1 multipart 必须 Connection: close(python 版 2026-10-08 实证)
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
                         'Connection': 'close' });
    let last = null;
    const iv = setInterval(() => {
      const j = session.hub.jpeg;
      if (j && j !== last) {
        last = j;
        res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${j.length}\r\n\r\n`);
        res.write(j);
        res.write('\r\n');
      }
    }, 30);
    req.on('close', () => clearInterval(iv));
    res.on('error', () => clearInterval(iv));
    return;
  }
  if (u.pathname === '/api/connect' && req.method === 'POST') {
    return (async () => {
      try {
        const r = await sessionConnect(JSON.parse((await body()) || '{}'));
        slog(`[session] connected ${r.host} → ${r.fmt}`, 'ok');
        return json({ ok: true, ...r });
      } catch (e) {
        const m = e.message; slog(`[session] connect failed: ${m}`, 'err');
        return json({ ok: false, error: e.message }, 502);
      }
    })();
  }
  if (u.pathname === '/api/disconnect' && req.method === 'POST') {
    sessionDisconnect();
    slog('[session] disconnected');
    return json({ ok: true });
  }
  res.writeHead(404); res.end('not found');
});

const port = parseInt(arg('--port', '8092'));
srv.listen(port, '0.0.0.0', async () => {
  console.log(`\n  ==> JS 控制台(预览+调参): http://localhost:${port} — 左侧面板选板连接\n`);
  const name = arg('--board', null);           // 启动即连(可选)
  if (name) {
    const alias = (BOARDS.find(x => x.name === name) || {}).connect?.split(/\s+/).pop() || name;
    try { const r = await sessionConnect({ alias }); console.log(`[session] connected ${r.host} → ${r.fmt}`); }
    catch (e) { console.error(`[会话] 连接 ${name} 失败: ${e.message}`); }
  }
});
