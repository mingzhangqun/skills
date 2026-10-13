'use strict';
// server.js — raw-only 预览控制台: ssh2 拉流(rkcif RAW 直解) + sensor/VCM 直控 + MJPEG
// 用法: node server.js [--port 8092] [--size 1920x1080] [--quality 70]
const http = require('http');
const fs = require('fs');
const path = require('path');
const { connectBoard, connectDirect, execOnce, sleep, sshHosts, sshHostsAlive } = require('./util');
const { rg10uHalf } = require('./decode');
const { SshRawSource, ssh2Channel } = require('./ssh-source');
const { boardInfoOnce, boardInfoPoll } = require('./board-info');
const { enumVideoDevs, probeMedia, cifMedia, probeFormats,
        ensureUnpacked, probeBpl, probeModes, sensorEntityOf, enumSubdevCtrls, enumNodes } = require('./media');
const sharp = require('sharp');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const [W, H] = arg('--size', '1920x1080').toLowerCase().split('x').map(Number);
const AEC_SVC = 'rkaiq_3A';
const QUALITY = parseInt(arg('--quality', '70'));

// ============================================================================
// ① 基础设施: 日志 / 帧枢纽 / 状态展示
// ============================================================================

// 日志环: 最近 300 条, /api/log?since= 增量拉取(id 独立单调, clear 后游标不瞎)
const LOG = [];
let logSeq = 0;
function slog(s, lvl = 'info') {
  const line = { id: ++logSeq, lvl,
                 t: new Date().toTimeString().slice(0, 8), s: String(s) };
  LOG.push(line);
  if (LOG.length > 300) LOG.splice(0, LOG.length - 300);
  console.log(`[${line.t}] ${line.s}`);
}

// 最新帧枢纽(latest 语义: 只存最新一帧; 2s 窗口算 fps, 3s 无帧归零)
class Hub {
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
    if (Date.now() - st.last > 3000) st.fps = 0;
    return st;
  }
}

const session = { conn: null, src: null, hub: new Hub(),
                  state: { time: '--:--:--', cpu: '--', ram: '--', net: '--' },
                  host: null, formats: [], fmt: null, subdev: '/dev/v4l-subdev2', busy: false,
                  modes: [], sensorEntity: null, devs: [], nodeFmts: null,
                  notice: '', modeSize: null, media: null, vcmNode: null };

// 当前流尺寸(全幅, 无 crop)
const streamDims = () => {
  const f = session.fmt;
  return { w: f.w, h: f.h, l: 0, t: 0 };
};

// 状态栏格式行
const fmtLine = () => { if (!session.fmt) return '';
  const d = streamDims();
  return `${session.fmt.dev} · ${session.fmt.id} ${d.w}x${d.h}`; };

// ============================================================================
// ② 流通道: 拉流 → 解码 → JPEG → Hub
// ============================================================================

function startStream() {
  const f = session.fmt;
  const d = streamDims();
  const openChannel = ssh2Channel(session.conn, f.dev, d.w, d.h, f.id, d);
  session.src = new SshRawSource({ w: d.w, h: d.h, fmt: f.id, stride: f.bpl || 0, openChannel });
  const outW = d.w >> 1, outH = d.h >> 1;
  const out = Buffer.allocUnsafe(outW * outH * 3);
  const src = session.src;
  const zero = { n: 0 };
  (async () => {
    for await (const frame of src.frames(msg => slog(msg, msg.startsWith('[src]') ? 'warn' : 'info'))) {
      if (src !== session.src) return;
      rg10uHalf(frame, d.w, d.h, src.stride, out);
      let sum = 0, n = 0;
      for (let i = 0; i < out.length; i += 997) { sum += out[i]; n++; }
      const mean = sum / n;
      if (mean < 2) {                                   // 全黑帧 = DMA 无数据
        if (++zero.n === 60) {
          session.notice = `⚠ ${f.id} path zero output (no DMA data)`;
          slog(`[fmt] ${session.notice}`, 'warn');
        }
      } else zero.n = 0;
      session.hub.set(await sharp(out, { raw: { width: outW, height: outH, channels: 3 } })
        .jpeg({ quality: QUALITY }).toBuffer());
    }
  })().catch(e => slog(`[stream loop exit] ${e.message}`, 'err'));
}

// ============================================================================
// ③ 会话生命周期: 连接 → 图发现 → 安全前置 → 停 3A → 拉流; 断开全回收
// ============================================================================

// VCM 持握: 长驻 channel 按住节点保持供电(否则 v4l2-ctl 短命写 → close 即断电弹回)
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

// 断开: 停 VCM 持握 → 停流 → 断 ssh → 清状态
function sessionDisconnect() {
  vcmHold(false);
  if (session.src) { session.src.stop(); session.src = null; }
  if (session.conn) { try { session.conn.end(); } catch {} session.conn = null; }
  session.host = null; session.formats = []; session.fmt = null;
  session.modes = []; session.sensorEntity = null; session.devs = []; session.nodeFmts = null;
  session.notice = ''; session.modeSize = null; session.media = null; session.vcmNode = null;
  session.hub = new Hub();
  session.state = { time: '--:--:--', cpu: '--', ram: '--', net: '--' };
}

// 安全前置: 查当前档位, 超在线统计安全档拒绝(DDR panic 红线)
async function preflight() {
  const entity = session.media.cif && session.media.cif.sensor;
  if (!entity) return;
  const cur = await execOnce(session.conn,
    `media-ctl -d ${cifMedia(session.media)} --get-v4l2 '"${entity}":0[fmt]' 2>/dev/null`);
  const sz = cur.match(/fmt:(\S+)\/(\d+)x(\d+)/);
  if (sz && (+sz[2] > W || +sz[3] > H)) {
    const e = Error(`sensor at ${sz[2]}x${sz[3]} > ${W}x${H} (online-stats safe mode)`
      + ` — full-res streaming risks DDR panic; switch mode down first`);
    e.oversize = { entity, mbus: sz[1] };
    throw e;
  }
}

// 超档判定: /api/modes 标记与 /api/mode 守卫同一来源
const modeRisk = m => m.w > W || m.h > H;

// 连接: 图发现 → 安全前置(含超档自愈) → 停 3A → 拉流
async function sessionConnect(opts) {
  if (session.busy) throw Error('connect operation in progress');
  session.busy = true;
  try {
    const hadPrev = !!session.conn || !!session.src;
    sessionDisconnect();
    if (hadPrev) await sleep(1600);
    const conn = opts.alias ? await connectBoard(opts.alias)
                            : await connectDirect(opts);
    session.conn = conn;
    session.host = opts.alias || opts.host;
    session.connectOpts = opts;
    session.media = await probeMedia(conn);
    session.subdev = (session.media.cif && session.media.cif.sensorNode) || '/dev/v4l-subdev2';
    session.vcmNode = (session.media.vcm && session.media.vcm.node) || null;
    vcmHold(true);
    try {
      await preflight();
    } catch (e) {
      if (!e.oversize || !opts.downscale) throw e;
      slog(`[mode] oversized sensor (${e.oversize.entity}), auto-downscaling to ${W}x${H} + 3A re-prepare`, 'warn');
      const set = await execOnce(conn,
        `media-ctl -d ${cifMedia(session.media)} --set-v4l2 '"${e.oversize.entity}":0[fmt:${e.oversize.mbus}/${W}x${H}]' 2>&1`);
      if (/Invalid|failed/i.test(set)) throw Error(`downscale set failed: ${set.trim().slice(0, 80)}`);
      await execOnce(conn,
        'systemctl restart rkaiq_3A 2>/dev/null || /etc/init.d/S40rkaiq_3A restart; sleep 3', 60000);
      await preflight();
    }
    session.devs = await enumVideoDevs(conn);
    session.formats = await probeFormats(conn, session.devs, { w: W, h: H });
    if (!session.formats.length) throw Error('no rkcif bayer RAW format found on board');
    session.fmt = session.formats[0];
    await ensureUnpacked(conn);
    session.sensorEntity = (session.media.cif && session.media.cif.sensor)
        || await sensorEntityOf(conn, session.media);
    if (session.sensorEntity) {
      const cur = await execOnce(conn,
        `media-ctl -d ${cifMedia(session.media)} --get-v4l2 '"${session.sensorEntity}":0[fmt]' 2>/dev/null`);
      session.modeSize = (cur.match(/(\d+x\d+)/) || [])[1] || `${W}x${H}`;
      const msz = session.modeSize.match(/(\d+)x(\d+)/);
      if (msz) for (const fo of session.formats) { fo.w = +msz[1]; fo.h = +msz[2]; }
    }
    const dims0 = streamDims();
    const pr = await probeBpl(conn, session.fmt.dev, dims0.w, dims0.h,
                              session.fmt.id.replace(/U$/, ''));
    if (pr.w !== dims0.w)
      throw Error(`format negotiate failed: got ${pr.w} wide ≠ ${dims0.w} (video node busy?)`);
    session.fmt.bpl = pr.bpl;
    if (pr.bpl && pr.bpl !== dims0.w * 2)
      throw Error(`layout mismatch: BpL ${pr.bpl} ≠ unpacked ${dims0.w * 2}`
        + ` (compact_test sysfs write failed — stream would be garbled)`);
    boardInfoPoll(conn, session.state, 1).catch(() => {});
    await execOnce(conn, `systemctl stop ${AEC_SVC} 2>&1 || true`, 30000);
    slog('[3A] raw-only: 3A stopped (sensor direct control)');
    await execOnce(conn,
      `D=$(v4l2-ctl -d ${session.subdev} -l 2>/dev/null | grep vertical_blanking`
      + ` | grep -o 'default=[0-9]*' | cut -d= -f2); `
      + `[ -n "$D" ] && [ "$(v4l2-ctl -d ${session.subdev} --get-ctrl=vertical_blanking 2>/dev/null | grep -o '[0-9]*$')" != "$D" ] `
      + `&& v4l2-ctl -d ${session.subdev} -c vertical_blanking=$D 2>/dev/null; true`, 15000);
    startStream();
    const info = await boardInfoOnce(conn);
    return { host: session.host, fmt: fmtLine(),
             time: info.time || '--', ram: info.ram || '--' };
  } finally { session.busy = false; }
}

// ============================================================================
// ④ HTTP API
// ============================================================================

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (obj, code = 200) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  const body = () => new Promise(r => { let b = ''; req.on('data', d => b += d); req.on('end', () => r(b)); });

  // ---- 页面/静态 ----
  if (u.pathname === '/') {
    const page = (typeof __INDEX_HTML__ !== 'undefined' ? __INDEX_HTML__ : null)
               || fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(page) });
    return res.end(page);
  }

  // ---- 主机/日志/状态 ----
  if (u.pathname === '/api/ssh-hosts') {
    const all = sshHosts();
    sshHostsAlive().then(({ alive, dead }) =>
      slog(`[hosts] ${all.length} in ssh config, ${alive.length} alive`
        + (dead.length ? ` — dead: ${dead.join(', ')}` : ' (all up)')))
      .catch(() => {});
    return json(all);
  }
  if (u.pathname === '/api/log') {
    const since = parseInt(u.searchParams.get('since') || '0');
    const lines = LOG.filter(l => l.id > since).slice(-100);
    return json({ next: LOG.length ? LOG[LOG.length - 1].id : since, lines });
  }
  if (u.pathname === '/api/log/clear' && req.method === 'POST') {
    LOG.length = 0;
    return json({ ok: true });
  }
  if (u.pathname === '/api/status') {
    return json({ ...session.hub.status(), ...session.state,
                  host: session.host, connected: !!session.conn,
                  fmt: session.fmt && { ...session.fmt }, fmtline: fmtLine(),
                  notice: session.notice, modeSize: session.modeSize });
  }

  // ---- 连接/断开 ----
  if (u.pathname === '/api/connect' && req.method === 'POST') {
    return (async () => {
      try {
        const r = await sessionConnect(JSON.parse((await body()) || '{}'));
        slog(`[session] connected ${r.host} → ${r.fmt}`, 'ok');
        return json({ ok: true, ...r });
      } catch (e) {
        const m = e.message;
        slog(`[session] connect failed: ${m}`, e.oversize ? 'warn' : 'err');
        return json({ ok: false, error: e.message }, 502);
      }
    })();
  }
  if (u.pathname === '/api/disconnect' && req.method === 'POST') {
    sessionDisconnect();
    slog('[session] disconnected');
    return json({ ok: true });
  }

  // ---- 格式/模式/节点 ----
  if (u.pathname === '/api/formats') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    return json({ formats: session.formats, current: session.fmt && session.fmt.id });
  }
  async function ensureModes() {
    if (session.modes.length || !session.sensorEntity) return;
    session.modes = await probeModes(session.conn, session.media);
  }
  if (u.pathname === '/api/modes') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    return (async () => { await ensureModes();
      return json({ sensor: session.sensorEntity,
                  modes: session.modes.map(m => ({ ...m, risk: modeRisk(m) })),
                  formats: session.formats }); })();
  }
  if (u.pathname === '/api/nodes') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    return (async () => {
      session.nodeFmts = session.nodeFmts || {};
      return json({ nodes: await enumNodes(session.conn, session.devs, session.nodeFmts) });
    })();
  }

  // ---- 模式切换(全断→独立连接操作→重连) ----
  if (u.pathname === '/api/mode' && req.method === 'POST') {
    return (async () => {
      try {
        const req2 = JSON.parse((await body()) || '{}');
        await ensureModes();
        const m = session.modes.find(x => x.size === req2.size);
        if (!session.conn || !session.sensorEntity) return json({ error: 'not connected' }, 503);
        if (!m) return json({ error: `unknown mode ${req2.size}` }, 400);
        if (m.size === session.modeSize) return json({ ok: true, note: 'already current mode' });
        if (modeRisk(m) && !req2.force)
          return json({ error: `${m.size} exceeds online-stats safe mode — full-res streaming`
            + ` risks DDR readback panic (pass force to override)` }, 403);
        session.notice = '';
        const opts = session.connectOpts;
        const entity = session.sensorEntity;
        const cifDev = cifMedia(session.media);
        sessionDisconnect();
        await sleep(2000);
        const mconn = opts.alias ? await connectBoard(opts.alias) : await connectDirect(opts);
        try {
          const code = await execOnce(mconn,
            `media-ctl -d ${cifDev} --get-v4l2 '"${entity}":0[fmt]' 2>/dev/null`);
          const mbus = (code.match(/fmt:([A-Z0-9_]+)\//) || [])[1] || 'SRGGB10_1X10';
          let setR = '';
          for (let i = 0; i < 2; i++) {
            setR = await execOnce(mconn,
              `media-ctl -d ${cifDev} --set-v4l2 '"${entity}":0[fmt:${mbus}/${m.size}]' 2>&1`);
            if (!/Invalid|failed/i.test(setR)) break;
            await sleep(3000);
          }
          if (/Invalid|failed/i.test(setR)) {
            await sessionConnect(opts).catch(() => {});
            return json({ ok: false, error: `mode switch failed: ${setR.trim().slice(0, 80)}` });
          }
          await execOnce(mconn,
            `systemctl is-active ${AEC_SVC} >/dev/null 2>&1 && { systemctl restart ${AEC_SVC}; sleep 3; } || echo 3a-inactive`, 60000);
        } finally { try { mconn.end(); } catch {} }
        await sessionConnect(opts);
        slog(`[mode] sensor → ${m.size}@${m.fps}fps, session rebuilt`);
        return json({ ok: true, mode: m.size, fmtline: fmtLine() });
      } catch (e) { return json({ ok: false, error: e.message }, 502); }
    })();
  }

  // ---- subdev 直控 ----
  if (u.pathname === '/api/subdev-ctrls') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
    return (async () => {
      try {
        const out = { ctrls: await enumSubdevCtrls(session.conn, session.subdev), subdev: session.subdev };
        if (session.vcmNode)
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
      try {
        const req2 = JSON.parse((await body()) || '{}');
        const { name, value } = req2;
        const dev = req2.vcm ? session.vcmNode : session.subdev;
        if (req2.vcm && !dev) return json({ error: 'no VCM node (not found in media graph)' }, 400);
        const ctrls = await enumSubdevCtrls(session.conn, dev);
        const c = ctrls.find(x => x.name === name);
        if (!c) return json({ error: `unknown control ${name}` }, 400);
        if (c.ro) return json({ error: `${name} is read-only` }, 400);
        const v = parseInt(value, 10);
        if (!(v >= c.min && v <= c.max)) return json({ error: `${name} out of range ${c.min}..${c.max}` }, 400);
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
          await sleep(1600);
          try {
            await writeOnce();
            cur = await readOnce();
            got = (cur.match(/:\s*(-?\d+)/) || [])[1];
          } finally { session.src.resume(); }
        }
        const out = { ok: got !== undefined && +got === v, current: clean(cur) || 'readback failed' };
        if (out.ok) slog(`[subdev] ${name}=${v} ✓`, 'ok');
        else slog(`[subdev] ${name}=${v} not applied, readback: ${out.current}`, 'err');
        if (name === 'vertical_blanking')
          out.ctrls = await enumSubdevCtrls(session.conn, session.subdev).catch(() => null);
        return json(out);
      } catch (e) { return json({ error: `bad params: ${e.message}` }, 400); }
    })();
  }

  // ---- 快照/流 ----
  if (u.pathname === '/api/snapshot') {
    const j = session.hub.jpeg;
    if (!j) { slog('[snapshot] no frame yet', 'warn'); return json({ error: 'no frame yet' }, 503); }
    const name = `/tmp/rkcam_${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.jpg`;
    fs.writeFileSync(name, j);
    const d = streamDims();
    slog(`[snapshot] saved ${name} (${d.w >> 1}x${d.h >> 1})`, 'ok');
    return json({ saved: name });
  }
  if (u.pathname === '/stream') {
    if (!session.conn) return json({ error: 'not connected' }, 503);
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

  res.writeHead(404); res.end('not found');
});

const port = parseInt(arg('--port', '8092'));
srv.listen(port, '0.0.0.0', async () => {
  console.log(`\n  ==> JS 控制台(raw 预览 + sensor 直控): http://localhost:${port} — 左侧面板选板连接\n`);
});
