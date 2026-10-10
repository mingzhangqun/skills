'use strict';
// server.js — JS 版预览控制台(原型): ssh2 拉流 + 解码 + sharp JPEG + MJPEG。
// 面板驱动: ~/.ssh/config 主机或手动 ip/密码连接; 格式框枚举板上 video 节点
// 支持的格式(RAW 直解=rkcif / NV12=ISP mainpath)可切换。
// 按"先不管调参"裁剪: 无 5543/滑块/aec 安全序列(留在 python 版)。
// 用法: node server.js [--port 8092] [--size 1920x1080] [--quality 70]
//                    [--board <boards.json 名>](启动即连) | --mock
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { connectBoard, connectDirect, execOnce, sleep } = require('./util');
const { rg10uHalf, nv12Half } = require('./decode');
const { SshRawSource, ssh2Channel, mockChannel } = require('./ssh-source');
const { boardInfoOnce, boardInfoPoll } = require('./board-info');
const sharp = require('sharp');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const MOCK = process.argv.includes('--mock');
const BOARDS = require('../../../../rk-cam-shared/boards.json').boards;   // 相对解析(symlink 安装走 realpath)
const [W, H] = arg('--size', '1920x1080').toLowerCase().split('x').map(Number);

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

// ---- 会话: 连接 → 探测格式 → 安全前置 → 拉流; 断开全回收 ----
const session = { conn: null, src: null, hub: new Hub(),
                  state: { time: '--:--:--', cpu: '?%', ram: '?' },
                  host: null, formats: [], fmt: null, subdev: '/dev/v4l-subdev2', busy: false };

function sessionDisconnect() {
  if (session.src) { session.src.stop(); session.src = null; }
  if (session.conn) { try { session.conn.end(); } catch {} session.conn = null; }
  session.host = null; session.formats = []; session.fmt = null;
  session.hub = new Hub();
  session.state = { time: '--:--:--', cpu: '?%', ram: '?' };
}

// 枚举板上 video 节点与格式 → 可选格式清单(读板判断, 不硬编码):
//   RAW 直解: rkcif 首节点, 驱动报 RG10/BA10/... (拉流用非紧凑 RG10U)
//   ISP 出图: rkisp_mainpath 首节点, 驱动报 NV12
async function probeFormats(conn) {
  const out = [];
  const devs = await execOnce(conn, 'v4l2-ctl --list-devices');
  const sec = []; let cur = null;
  for (const ln of devs.split('\n').map(s => s.trim())) {
    if (!ln) continue;
    const n = ln.match(/^(\/dev\/video\d+):?$/);
    if (n) { if (cur) cur.nodes.push(n[1]); continue; }
    cur = { name: ln.replace(/:$/, ''), nodes: [] };
    sec.push(cur);
  }
  const find = async (re) => {
    const s = sec.find(x => re.test(x.name) && x.nodes.length);
    if (!s) return null;
    const fmts = await execOnce(conn, `v4l2-ctl -d ${s.nodes[0]} --list-formats`);
    return { dev: s.nodes[0], fmts };
  };
  const cif = await find(/rkcif/);
  if (cif) {
    const fourcc = (cif.fmts.match(/'((?:RG|BA|GB|BG)10)'/) || [])[1];  // 首个 bayer fourcc
    if (fourcc) out.push({ id: `${fourcc}U`, kind: 'raw', dev: cif.dev, w: W, h: H,
                           label: `${fourcc}U · RAW 直解 ${cif.dev}` });
  }
  const mp = await find(/mainpath/);
  if (mp && /'NV12'/.test(mp.fmts)) {
    out.push({ id: 'NV12', kind: 'nv12', dev: mp.dev, w: W, h: H,
               label: `NV12 · ISP ${mp.dev}` });
  }
  return out;
}

// RAW 非紧凑布局: rkcif 调试用 sysfs(幂等; 重启后需重设, 否则解出来是 compact 错位流)
async function ensureUnpacked(conn) {
  await execOnce(conn,
    'P=$(ls /sys/devices/platform/*/compact_test 2>/dev/null | head -1); '
    + '[ -n "$P" ] && echo 0 0 0 0 > $P || true');
}

// 安全前置(只读): boards.json 认识的主机 → 严格档位检查, 不在安全档拒绝;
// 陌生主机 → best-effort 探测 sensor 实体, 超大分辨率仅告警(用户主动指板的选择)。
async function preflight(conn, alias) {
  const b = BOARDS.find(x => x.connect.split(/\s+/).pop() === alias);
  if (b) {
    const m = (b.sensor || '').match(/(m\d{2}_[fb]_\S+ \d+-[0-9a-f]+)/);
    if (m) {
      const cur = await execOnce(conn,
        `media-ctl -d /dev/media0 --get-v4l2 '"${m[1]}":0[fmt]' 2>/dev/null`);
      if (!cur.includes(`/${W}x${H}`)) {
        throw Error(`sensor 在 ${(cur.match(/fmt:\S+/) || ['?'])[0]} ≠ ${W}x${H}(在线统计安全档)`
          + `——全幅拉流有 panic 风险, 先跑一次 python console 降档`);
      }
      return;
    }
  }
  try {
    const ent = await execOnce(conn,
      "media-ctl -d /dev/media0 -p 2>/dev/null | grep -oE 'm[0-9]{2}_f_[a-zA-Z0-9_]+ [0-9]+-[0-9a-f]+' | head -1");
    const e = ent.trim();
    if (e) {
      const cur = await execOnce(conn,
        `media-ctl -d /dev/media0 --get-v4l2 '"${e}":0[fmt]' 2>/dev/null`);
      const m = cur.match(/(\d+)x(\d+)/);
      if (m && +m[1] > W) console.error(`[安全告警] 陌生主机 sensor ${e} 在 ${m[0]},`
        + ` 大于 ${W}x${H} 在线统计档——拉流有 panic 风险, 继续是用户的选择`);
    }
  } catch { /* 探测失败不拦 */ }
}

async function sessionConnect(opts) {   // {alias} 或 {host, user, password}
  if (session.busy) throw Error('连接操作进行中');
  session.busy = true;
  try {
    const hadPrev = !!session.conn || !!session.src;
    sessionDisconnect();
    if (hadPrev) await sleep(1600);   // 旧板上 v4l2-ctl 自然退出(SIGHUP→close→queue 释放), 抢跑 EBUSY
    const conn = opts.alias ? await connectBoard(opts.alias)
                            : await connectDirect(opts);
    session.conn = conn;
    session.host = opts.alias || opts.host;
    // 看门狗直写用的 sensor subdev(boards.json 解析, 与 python 版一致)
    const b = BOARDS.find(x => x.connect.split(/\s+/).pop() === opts.alias);
    session.subdev = ((b || {}).sensor || '').match(/subdev=([^\s)]+)/)?.[1] || '/dev/v4l-subdev2';
    if (!MOCK) {
      await preflight(conn, opts.alias);
      session.formats = await probeFormats(conn);
      if (!session.formats.length) throw Error('板上未找到可用格式(rkcif RAW / mainpath NV12 均无)');
      session.fmt = session.formats.find(f => f.kind === 'raw') || session.formats[0];  // 默认 RAW
      if (session.fmt.kind === 'raw') await ensureUnpacked(conn);
      boardInfoPoll(conn, session.state, 1).catch(() => {});
    } else {
      session.formats = [{ id: 'RG10U', kind: 'raw', dev: '/dev/mock', w: W, h: H,
                           label: `RG10U · mock` }];
      session.fmt = session.formats[0];
    }
    startStream();
    const info = MOCK ? { time: 'mock' } : await boardInfoOnce(conn);
    return { host: session.host, fmt: fmtLine(),
             time: info.time || '--', ram: info.ram || '--' };
  } finally { session.busy = false; }
}

const fmtLine = () => session.fmt
  ? `${session.fmt.dev} · ${session.fmt.id} ${session.fmt.w}x${session.fmt.h}` : '';

function startStream() {
  const f = session.fmt;
  const openChannel = MOCK
    ? mockChannel(W, H, Math.ceil((W * 2) / 256) * 256, 25)
    : ssh2Channel(session.conn, f.dev, f.w, f.h, f.id);
  session.src = new SshRawSource({ w: f.w, h: f.h, fmt: f.id, openChannel });
  const out = Buffer.allocUnsafe((f.w >> 1) * (f.h >> 1) * 3);   // 输出复用, 防 GC 抖
  const src = session.src;          // 循环内持引用: 切流窗口 session.src 会被置 null(竞态实证)
  const unlock = { darks: 0, last: 0 };   // AEC 冷死锁自愈(python aec_unlock_watchdog 同款):
  //     3A 重启/流启动会把曝光清 0 → 全黑死循环; 直写 sensor 一点亮, AEC 随即自愈接管
  (async () => {
    for await (const frame of src.frames(msg => console.error(msg))) {
      if (src !== session.src) return;   // 已切到新会话/新格式, 旧循环退出
      // ⚠ rg10uHalf 是 (src,w,h,stride,out) 五参——漏传 stride 曾让解码写进被丢弃的
      // 临时 buffer, sharp 编码到未初始化内存 → 花屏/黑屏(2026-10-09 实证)
      if (f.kind === 'raw') rg10uHalf(frame, f.w, f.h, src.stride, out);
      else nv12Half(frame, f.w, f.h, out);
      let sum = 0, n = 0;                    // 稀疏采样亮度均值(看门狗用)
      for (let i = 0; i < out.length; i += 997) { sum += out[i]; n++; }
      if (sum / n >= 25) unlock.darks = 0;
      else if (++unlock.darks >= 2 && Date.now() - unlock.last > 30000 && session.conn) {
        unlock.last = Date.now(); unlock.darks = 0;
        console.log('[AEC解锁] 近黑帧 → 直写 sensor 曝光 1000行/4x');
        execOnce(session.conn,
          `v4l2-ctl -d ${session.subdev} -c exposure=1000,analogue_gain=4096 2>/dev/null`).catch(() => {});
      }
      session.hub.set(await sharp(out, { raw: { width: f.w >> 1, height: f.h >> 1, channels: 3 } })
        .jpeg({ quality: parseInt(arg('--quality', '70')) }).toBuffer());
    }
  })().catch(e => console.error('[流循环退出]', e.message));
}

// ~/.ssh/config 主机清单(供面板下拉; 排除通配)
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
  if (u.pathname === '/api/ssh-hosts') return json(sshHosts());
  if (u.pathname === '/api/status') {
    return json({ ...session.hub.status(), ...session.state,
                  host: session.host, connected: !!session.conn,
                  fmt: session.fmt && { ...session.fmt }, fmtline: fmtLine() });
  }
  if (u.pathname === '/api/formats') {
    if (!session.conn && !MOCK) return json({ error: '未连接' }, 503);
    return json({ formats: session.formats, current: session.fmt && session.fmt.id });
  }
  if (u.pathname === '/api/format' && req.method === 'POST') {
    return (async () => {
      try {
        const { id } = JSON.parse((await body()) || '{}');
        const f = session.formats.find(x => x.id === id);
        if (!session.conn && !MOCK) return json({ error: '未连接' }, 503);
        if (!f) return json({ error: `未知格式 ${id}` }, 400);
        if (session.src) { session.src.stop(); session.src = null; }
        await sleep(1600);             // 切格式=旧流刚停: 等节点释放再开(同 EBUSY 教训)
        session.fmt = f;
        if (!MOCK && f.kind === 'raw') await ensureUnpacked(session.conn);
        startStream();
        console.log(`[会话] 格式切换 → ${fmtLine()}`);
        return json({ ok: true, fmtline: fmtLine() });
      } catch (e) { return json({ ok: false, error: e.message }, 502); }
    })();
  }
  if (u.pathname === '/stream') {
    if (!session.conn && !MOCK) return json({ error: '未连接' }, 503);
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
        console.log(`[会话] 已连接 ${r.host} → ${r.fmt}`);
        return json({ ok: true, ...r });
      } catch (e) {
        console.error(`[会话] 连接失败: ${e.message}`);
        return json({ ok: false, error: e.message }, 502);
      }
    })();
  }
  if (u.pathname === '/api/disconnect' && req.method === 'POST') {
    sessionDisconnect();
    console.log('[会话] 已断开');
    return json({ ok: true });
  }
  res.writeHead(404); res.end('not found');
});

const port = parseInt(arg('--port', '8092'));   // 8090/8091 避开 python console
srv.listen(port, '0.0.0.0', async () => {
  console.log(`\n  ==> JS 预览(无调参): http://localhost:${port}`
              + `${MOCK ? ' [mock]' : ' — 左侧面板选板连接'}\n`);
  const name = arg('--board', null);           // 启动即连(可选)
  if (name) {
    const alias = (BOARDS.find(x => x.name === name) || {}).connect?.split(/\s+/).pop() || name;
    try { const r = await sessionConnect({ alias }); console.log(`[会话] 已连接 ${r.host} → ${r.fmt}`); }
    catch (e) { console.error(`[会话] 连接 ${name} 失败: ${e.message}`); }
  }
});
