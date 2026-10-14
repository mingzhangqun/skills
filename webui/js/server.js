'use strict';
// server.js — 预览控制台: ssh2 拉流(rkcif RAW 直解 / rkisp mainpath NV12 双源 radio 切换)
//   + sensor/VCM 直控 + MJPEG
// 用法: node server.js [--port 8092] [--size 1920x1080] [--quality 70]
const http = require('http');
const fs = require('fs');
const path = require('path');
const { connectBoard, connectDirect, execOnce, sleep, sshHosts } = require('./util');
const { rg10uHalf, nv12ToRgb } = require('./decode');
const { SshRawSource, ssh2Channel } = require('./ssh-source');
const { boardInfoOnce, boardInfoPoll } = require('./board-info');
const { enumVideoDevs, probeMedia, cifMedia, probeFormats, probeIspFmt,
        ensureUnpacked, probeBpl, probeModes, sensorEntityOf, enumSubdevCtrls } = require('./media');
const sharp = require('sharp');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const [W, H] = arg('--size', '1920x1080').toLowerCase().split('x').map(Number);  // 初始/兜底尺寸, 实际档位以 sensor 回读为准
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
    const st = this.stats;
    return { fps: (Date.now() - st.last > 3000) ? 0 : st.fps };
  }
}

const session = { conn: null, src: null, hub: new Hub(),
                  state: { time: '--:--:--', cpu: '--', ram: '--', net: '--' },
                  host: null, fmt: null, subdev: '/dev/v4l-subdev2', busy: false,
                  source: 'raw',                  // 预览源('raw'=video0 直解 / 'isp'=mainpath NV12), 跨断连保留
                  ispSize: null,                  // ISP 输出分辨率(null=档位全幅); ISP 缩放出流, 不动 sensor
                  decW: 0, decH: 0,               // 解码输出尺寸(raw=半分辨率, isp=全分辨率; snapshot 标注)
                  modes: [], sensorEntity: null,
                  modeSize: null, media: null, vcmNode: null };

// 预览源跨 server 重启持久化(/tmp): 重启后首连直连所选源, 免 raw 首连搅动管线
const SRC_FILE = '/tmp/rkcam-console-source';
try { const v = JSON.parse(fs.readFileSync(SRC_FILE, 'utf8'));
      if (v) { if (v.source === 'isp' || v.source === 'raw') session.source = v.source;
               if (/^\d+x\d+$/.test(v.ispSize || '')) session.ispSize = v.ispSize; } } catch {
  try { const v = fs.readFileSync(SRC_FILE, 'utf8').trim();      // 旧版纯文本兼容
        if (v === 'isp' || v === 'raw') session.source = v; } catch {} }
const saveSource = () => { try {
  fs.writeFileSync(SRC_FILE, JSON.stringify({ source: session.source, ispSize: session.ispSize }));
} catch {} };

// 状态栏格式行
const fmtLine = () => session.fmt
  ? `${session.fmt.dev} · ${session.fmt.id} ${session.fmt.w}x${session.fmt.h}` : '';

// ============================================================================
// ② 流通道: 拉流 → 解码 → JPEG → Hub
// ============================================================================

function startStream() {
  const f = session.fmt;
  const openChannel = ssh2Channel(session.conn, f.dev, f.w, f.h, f.id);
  session.src = new SshRawSource({ w: f.w, h: f.h, fmt: f.id, stride: f.bpl,
                                   frameBytes: f.frameBytes, openChannel });
  const isp = f.id === 'NV12';                       // ISP 源已成像=全分辨率; bayer 源=半分辨率
  const outW = isp ? f.w : f.w >> 1, outH = isp ? f.h : f.h >> 1;
  session.decW = outW; session.decH = outH;
  const out = Buffer.allocUnsafe(outW * outH * 3);
  const src = session.src;
  let blackChecked = false;                          // 首帧黑帧检测只跑一次
  (async () => {
    for await (const frame of src.frames(msg => slog(msg, msg.startsWith('[src]') ? 'warn' : 'info'))) {
      if (src !== session.src) return;
      if (isp) {
        nv12ToRgb(frame, f.w, f.h, src.stride, out);
        if (!blackChecked) {
          blackChecked = true;
          let s = 0, n = 0;
          for (let i = 0; i < out.length; i += 997) { s += out[i]; n++; }   // 抽样均值(跨通道)
          if (s / n < 2)
            slog('[isp] first frame is black (stale 3A/pipeline state) — reconnect, or reboot board', 'warn');
        }
      } else rg10uHalf(frame, f.w, f.h, src.stride, out);
      session.hub.set(await sharp(out, { raw: { width: outW, height: outH, channels: 3 } })
        .jpeg({ quality: QUALITY }).toBuffer());
    }
  })().catch(e => slog(`[stream loop exit] ${e.message}`, 'err'));
}

// ============================================================================
// ③ 会话生命周期: 连接 → 图发现 → 格式协商 → 拉流; 断开全回收
// ============================================================================

// VCM 持握: 长驻 channel 按住节点保持供电(v4l2-ctl 短命写 close 即断电弹回); 成功不记 log
function vcmHold(on) {
  if (on && session.vcmNode && !session.vcmHoldChan && session.conn) {
    const conn = session.conn;   // 回调竞态锚: exec 回调晚于断开到达时会话已换, 迟到句柄丢弃(残留会挡住下次 hold)
    session.conn.exec(`exec 3< ${session.vcmNode}; sleep 100000`, (err, ch) => {
      if (err) { slog(`[vcm] hold failed: ${err.message}`, 'warn'); return; }
      if (session.conn !== conn) { try { ch.destroy(); } catch {} return; }
      session.vcmHoldChan = ch;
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
  session.host = null; session.fmt = null;
  session.modes = []; session.sensorEntity = null;
  session.modeSize = null; session.media = null; session.vcmNode = null;
  session.hub = new Hub();
  session.state = { time: '--:--:--', cpu: '--', ram: '--', net: '--' };
}

// 源格式建立(连接/换源共用): 节点/格式发现 → 档位尺寸 → set-fmt 协商回读核验
async function setupStreamFmt(conn) {
  const devs = await enumVideoDevs(conn);
  const isp = session.source === 'isp';
  const f = isp ? await probeIspFmt(conn, devs)
                : await probeFormats(conn, devs, { w: W, h: H });
  if (!f) throw Error(isp ? 'no rkisp mainpath NV12 output found on board'
                          : 'no rkcif bayer RAW format found on board');
  const msz = (session.modeSize || '').match(/(\d+)x(\d+)/);
  if (msz) { f.w = +msz[1]; f.h = +msz[2]; }        // 档位回读真值优先; 缺省 --size 兜底
  else if (!f.w) { f.w = W; f.h = H; }
  if (isp) {                                       // ISP 输出分辨率档: mainpath 缩放出流, sensor 不动
    const isz = (session.ispSize || '').match(/(\d+)x(\d+)/);
    if (isz) { f.w = +isz[1]; f.h = +isz[2]; }
  }
  if (!isp) await ensureUnpacked(conn);             // compact_test 只作用于 rkcif raw 通路
  const pr = await probeBpl(conn, f.dev, f.w, f.h, f.id.replace(/U$/, ''), !isp);  // NV12 免 selection
  if (pr.w !== f.w) {
    if (!isp)
      throw Error(`format negotiate failed: got ${pr.w} wide ≠ ${f.w} (video node busy?)`);
    slog(`[isp] requested ${f.w}x${f.h} clamped to ${pr.w}x${pr.h}, adopting readback`, 'warn');
    f.w = pr.w; f.h = pr.h;                         // ISP stepwise 上限随档位变, 被压回即采纳回读
  }
  f.bpl = pr.bpl;
  if (isp) {
    if (!pr.bpl || !pr.sz)
      throw Error('NV12 negotiate failed: BpL/SizeImage unreadable');
    if (pr.sz !== pr.bpl * f.h * 3 / 2)             // 连续 NV12 布局核验(Y+UV 单 plane, 防静默花屏)
      throw Error(`NV12 layout mismatch: sizeimage ${pr.sz} ≠ ${pr.bpl * f.h * 3 / 2}`);
    f.frameBytes = pr.sz;
  } else {
    if (!pr.bpl)
      throw Error('BpL unreadable: get-fmt output missing "Bytes per Line"');
    if (pr.bpl !== f.w * 2)
      throw Error(`layout mismatch: BpL ${pr.bpl} ≠ unpacked ${f.w * 2}`
        + ` (compact_test sysfs write failed — stream would be garbled)`);
  }
  session.fmt = f;
}

// 3A 零操作: webui 对 rkaiq 不做任何 stop/start——任何 3A 侧操作都可能搅坏管线态(2026-10-14 板测)

// ISP 输出分辨率梯子: 当前档位的 1/8 1/4 1/2 1(最小 32, 奇数+1 保 NV12 偶对齐; 去重保序)
const ispSizeOptions = () => {
  const m = (session.modeSize || '').match(/(\d+)x(\d+)/);
  if (!m) return [];
  const [w, h] = [+m[1], +m[2]], seen = new Set(), out = [];
  for (const d of [8, 4, 2, 1]) {
    const sw = Math.max(32, Math.round(w / d)), sh = Math.max(32, Math.round(h / d));
    const size = `${sw + (sw & 1)}x${sh + (sh & 1)}`;
    if (!seen.has(size)) { seen.add(size); out.push(size); }
  }
  return out;
};

// 连接: 图发现 → 格式协商 → 拉流 (尺寸以 sensor 档位回读为准; 板重启回全幅直接连入再切小)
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
    session.sensorEntity = (session.media.cif && session.media.cif.sensor)
        || await sensorEntityOf(conn, session.media);
    if (session.sensorEntity) {                     // 档位回读先于格式建立(ISP 步进上限=档位尺寸)
      const cur = await execOnce(conn,
        `media-ctl -d ${cifMedia(session.media)} --get-v4l2 '"${session.sensorEntity}":0[fmt]' 2>/dev/null`);
      session.modeSize = (cur.match(/(\d+x\d+)/) || [])[1] || `${W}x${H}`;
    }
    if (session.source === 'isp') {                 // ISP 输出默认最小档: 高帧率低带宽(全幅 DMA 瓶颈 2.9fps→1/8 14fps);
      const opts = ispSizeOptions();                // 持久值不在当前梯子(换档后)也回落最小
      if (!opts.includes(session.ispSize)) { session.ispSize = opts[0] || null; saveSource(); }
    }
    await setupStreamFmt(conn);
    boardInfoPoll(conn, session.state, 1, () => session.conn === conn).catch(() => {});
    if (session.source === 'raw') {               // vblank 归位(raw 专用修复; isp 零额外干预)
      await execOnce(conn,
        `D=$(v4l2-ctl -d ${session.subdev} -l 2>/dev/null | grep vertical_blanking`
        + ` | grep -o 'default=[0-9]*' | cut -d= -f2); `
        + `[ -n "$D" ] && [ "$(v4l2-ctl -d ${session.subdev} --get-ctrl=vertical_blanking 2>/dev/null | grep -o '[0-9]*$')" != "$D" ] `
        + `&& v4l2-ctl -d ${session.subdev} -c vertical_blanking=$D 2>/dev/null; true`, 15000);
    }
    ensureModes().catch(e =>            // 模式表预热(静默, 失败才留痕: 首 /api/modes 调用会重试)
      slog(`[modes] mode table probe failed: ${e.message}`, 'warn'));
    startStream();
    const info = await boardInfoOnce(conn);
    return { host: session.host, fmt: fmtLine(),
             time: info.time || '--', ram: info.ram || '--' };
  } finally { session.busy = false; }
}

// ============================================================================
// ④ HTTP API: route() 单入口 async 分发; 兜底在 createServer 入口唯一一处
// ============================================================================

const json = (res, obj, code = 200) => {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
};
const readBody = req => new Promise((r, j) => { let b = '';
  req.on('data', d => b += d); req.on('end', () => r(b)); req.on('error', j); });   // 客户端中断: 上抛而非悬死 route

// 模式表懒探(modes/mode 两路由共用)
async function ensureModes() {
  if (session.modes.length || !session.sensorEntity) return;
  session.modes = await probeModes(session.conn, session.media);
}

async function route(req, res) {
  const u = new URL(req.url, 'http://x');

  // ---- 页面/静态 ----
  if (u.pathname === '/') {
    const page = (typeof __INDEX_HTML__ !== 'undefined' ? __INDEX_HTML__ : null)
               || fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
                         'Content-Length': Buffer.byteLength(page) });   // no-store: 无此头浏览器启发式缓存, 旧标签页跨修复存活
    return res.end(page);
  }

  // ---- 主机/日志/状态 ----
  if (u.pathname === '/api/ssh-hosts') return json(res, sshHosts());
  if (u.pathname === '/api/log') {
    const since = parseInt(u.searchParams.get('since') || '0');
    const lines = LOG.filter(l => l.id > since).slice(-100);
    return json(res, { next: LOG.length ? LOG[LOG.length - 1].id : since, lines });
  }
  if (u.pathname === '/api/log/clear' && req.method === 'POST') {
    LOG.length = 0;
    return json(res, { ok: true });
  }
  if (u.pathname === '/api/status') {
    return json(res, { ...session.hub.status(), ...session.state,
                       host: session.host,
                       connected: !!session.conn && !session.busy,  // busy=连接序列进行中: conn 早已就位但会话未建成, 早报 true 会让前端连接沿提前触发
                       mode: session.modeSize,          // 当前档(前端 modeSel 回显/对齐)
                       ispsize: session.ispSize || session.modeSize,   // ISP 输出分辨率(梯子当前值)
                       ispopts: ispSizeOptions(),       // ISP 输出分辨率梯子(1/8..1)
                       source: session.source,          // 预览源(前端 radio 回显/对齐)
                       fmtline: fmtLine() });
  }

  // ---- 连接/断开 ----
  if (u.pathname === '/api/connect' && req.method === 'POST') {
    try {                                          // 失败日志带会话语境, 本地兜底(其余路由走入口兜底)
      const r = await sessionConnect(JSON.parse((await readBody(req)) || '{}'));
      slog(`[session] connected ${r.host} → ${r.fmt}`, 'ok');
      return json(res, { ok: true, ...r });
    } catch (e) {
      slog(`[session] connect failed: ${e.message}`, 'err');
      return json(res, { ok: false, error: e.message }, 502);
    }
  }
  if (u.pathname === '/api/disconnect' && req.method === 'POST') {
    sessionDisconnect();
    slog('[session] disconnected');
    return json(res, { ok: true });
  }

  // ---- 模式 ----
  if (u.pathname === '/api/modes') {
    if (!session.conn || session.busy)   // 半建成会话 sensorEntity 未定, ensureModes 会把空表当成功回 → 前端填 0 档且不再重试
      return json(res, { error: session.busy ? 'connecting' : 'not connected' }, 503);
    await ensureModes();
    return json(res, { sensor: session.sensorEntity, modes: session.modes });
  }

  // ---- 模式切换(全断→独立连接操作→重连) ----
  if (u.pathname === '/api/mode' && req.method === 'POST') return apiMode(req, res);

  // ---- 预览源切换(raw=rkcif 直解 / isp=mainpath NV12): 原地换流, 不重建会话 ----
  if (u.pathname === '/api/source' && req.method === 'POST') return apiSource(req, res);

  // ---- ISP 输出分辨率梯子(1/8..1, 缩放出流不动 sensor): 原地换流 ----
  if (u.pathname === '/api/ispsize' && req.method === 'POST') return apiIspSize(req, res);

  // ---- subdev 直控 ----
  if (u.pathname === '/api/subdev-ctrls') {
    if (!session.conn) return json(res, { error: 'not connected' }, 503);
    const out = { ctrls: await enumSubdevCtrls(session.conn, session.subdev), subdev: session.subdev };
    if (session.vcmNode)
      out.vcm = { node: session.vcmNode,
                  ctrls: await enumSubdevCtrls(session.conn, session.vcmNode).catch(() => []) };
    return json(res, out);
  }
  if (u.pathname === '/api/subdev-set' && req.method === 'POST') return apiSubdevSet(req, res);

  // ---- 快照/流 ----
  if (u.pathname === '/api/snapshot') {
    const j = session.hub.jpeg;
    if (!j) { slog('[snapshot] no frame yet', 'warn'); return json(res, { error: 'no frame yet' }, 503); }
    const name = `/tmp/rkcam_${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.jpg`;
    fs.writeFileSync(name, j);
    slog(`[snapshot] saved ${name} (${session.decW}x${session.decH})`, 'ok');
    return json(res, { saved: name });
  }
  if (u.pathname === '/stream') {                  // MJPEG 流式: 持续写 res, 不走 json
    if (!session.conn) return json(res, { error: 'not connected' }, 503);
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
}

// 模式切换: 全断→独立连接切档→重连(3A 零操作)
async function apiMode(req, res) {
  if (!session.conn || !session.sensorEntity) return json(res, { error: 'not connected' }, 503);
  let req2;
  try { req2 = JSON.parse((await readBody(req)) || '{}'); }
  catch (e) { throw Object.assign(e, { httpCode: 400 }); }  // 坏 JSON=客户端错(apiSubdevSet 同款)
  await ensureModes();                       // 会话先验再触板: 断开态不再空探
  const m = session.modes.find(x => x.size === req2.size);
  if (!m) return json(res, { error: `unknown mode ${req2.size}` }, 400);
  if (m.size === session.modeSize) return json(res, { ok: true, note: 'already current mode' });
  if (session.source === 'isp')                     // rkaiq 引擎只按 boot 档准备一次: 非_boot 档 ISP 流 0 帧
    return json(res, { error: 'mode switch requires Sensor source (ISP preview locks to boot-mode resolution;'
                           + ' switch Sensor to change mode, ISP recovers when switched back to boot mode)' }, 409);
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
      return json(res, { ok: false, error: `mode switch failed: ${setR.trim().slice(0, 80)}` });
    }
  } finally { try { mconn.end(); } catch {} }
  await sessionConnect(opts);
  slog(`[mode] sensor → ${m.size}, session rebuilt`);
  return json(res, { ok: true, mode: m.size, fmtline: fmtLine() });
}

// 预览源切换: 停旧流 → 源格式协商 → 起新流(会话/3A/VCM 全不动; 两节点异名无占用冲突)
async function apiSource(req, res) {
  if (!session.conn || session.busy)
    return json(res, { error: session.busy ? 'connecting' : 'not connected' }, 503);
  let req2;
  try { req2 = JSON.parse((await readBody(req)) || '{}'); }
  catch (e) { throw Object.assign(e, { httpCode: 400 }); }  // 坏 JSON=客户端错(同款约定)
  const s = req2.source;
  if (s !== 'raw' && s !== 'isp') return json(res, { error: `unknown source ${s}` }, 400);
  if (s === session.source) return json(res, { ok: true, note: `already ${s}` });
  const prev = session.source;
  session.source = s;
  if (session.src) { session.src.stop(); session.src = null; }
  session.hub = new Hub();                        // 换源帧清零: 旧源 JPEG 不再外流/混入 snapshot
  try {
    await sleep(600);                             // 旧板上 v4l2-ctl 退出留余裕(异节点本无冲突, 稳妥)
    await setupStreamFmt(session.conn);
    startStream();
    saveSource();
    slog(`[source] preview → ${s} (${session.fmt.dev} · ${session.fmt.id} ${session.fmt.w}x${session.fmt.h})`, 'ok');
    return json(res, { ok: true, source: s, fmtline: fmtLine() });
  } catch (e) {                                   // 换源失败: 回滚旧源尽力恢复预览
    slog(`[source] switch to ${s} failed: ${e.message}, rolling back to ${prev}`, 'err');
    session.source = prev;
    try {
      await setupStreamFmt(session.conn);
      startStream();
    } catch (e2) { slog(`[source] rollback to ${prev} failed too: ${e2.message}`, 'err'); }
    return json(res, { ok: false, error: e.message }, 502);
  }
}

// ISP 输出分辨率切换: sensor 不动(boot 档), mainpath 缩放器换尺寸原地换流(不重建会话)
async function apiIspSize(req, res) {
  if (!session.conn || session.busy)
    return json(res, { error: session.busy ? 'connecting' : 'not connected' }, 503);
  if (session.source !== 'isp')
    return json(res, { error: 'isp size applies to ISP source (radio) only' }, 409);
  let req2;
  try { req2 = JSON.parse((await readBody(req)) || '{}'); }
  catch (e) { throw Object.assign(e, { httpCode: 400 }); }
  const opts = ispSizeOptions();
  if (!opts.includes(req2.size))
    return json(res, { error: `size must be one of: ${opts.join(', ')}` }, 400);
  if (req2.size === session.ispSize)
    return json(res, { ok: true, note: 'already current size' });
  const prev = session.ispSize;
  session.ispSize = req2.size;
  if (session.src) { session.src.stop(); session.src = null; }
  session.hub = new Hub();
  try {
    await sleep(600);                             // 旧 v4l2-ctl 退出留余裕
    await setupStreamFmt(session.conn);
    startStream();
    saveSource();
    slog(`[ispsize] ISP output → ${session.fmt.w}x${session.fmt.h}`, 'ok');
    return json(res, { ok: true, size: `${session.fmt.w}x${session.fmt.h}`, fmtline: fmtLine() });
  } catch (e) {                                   // 失败回滚旧尺寸
    slog(`[ispsize] switch to ${req2.size} failed: ${e.message}, rolling back`, 'err');
    session.ispSize = prev;
    try { await setupStreamFmt(session.conn); startStream(); }
    catch (e2) { slog(`[ispsize] rollback failed: ${e2.message}`, 'err'); }
    return json(res, { ok: false, error: e.message }, 502);
  }
}

// subdev/VCM 控件写: 值校验 → 写 → 读回; grabbed 拒绝时借停流窗口重试
async function apiSubdevSet(req, res) {
  if (!session.conn) return json(res, { error: 'not connected' }, 503);
  let req2;
  try { req2 = JSON.parse((await readBody(req)) || '{}'); }
  catch (e) { throw Object.assign(e, { httpCode: 400 }); }  // 坏 JSON=客户端错; ssh 错走兜底 502
  const { name, value } = req2;
  const dev = req2.vcm ? session.vcmNode : session.subdev;
  if (req2.vcm && !dev) return json(res, { error: 'no VCM node (not found in media graph)' }, 400);
  const ctrls = await enumSubdevCtrls(session.conn, dev);
  const c = ctrls.find(x => x.name === name);
  if (!c) return json(res, { error: `unknown control ${name}` }, 400);
  if (c.ro) return json(res, { error: `${name} is read-only` }, 400);
  const v = parseInt(value, 10);
  if (!(v >= c.min && v <= c.max)) return json(res, { error: `${name} out of range ${c.min}..${c.max}` }, 400);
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
  return json(res, out);
}

const srv = http.createServer((req, res) => {
  res.on('error', () => {});                       // 客户端中断后的残余写无从补救, 吞掉防 unhandled 'error' 崩进程
  route(req, res).catch(e => {                     // 唯一兜底: 此前 /api/modes 无兜底, 抛错=崩进程
    slog(`[http] ${e.message}`, 'err');
    if (!res.headersSent) json(res, { ok: false, error: e.message }, e.httpCode || 502);
  });
});

const port = parseInt(arg('--port', '8092'));
srv.listen(port, '0.0.0.0', async () => {
  console.log(`\n  ==> JS console (raw/ISP preview + sensor direct control): http://localhost:${port} — pick a board in the left panel\n`);
});
