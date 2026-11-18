'use strict';
// server.js — 预览控制台: ssh2 拉流(rkcif RAW 直解 / rkisp mainpath NV12 双源 radio 切换)
//   + sensor/VCM 直控 + MJPEG
// 用法: node server.js [--port 8092] [--size 1920x1080] [--quality 70] [--native|--ssh]
//   运行模式: 缺省自动识别(device-tree rockchip = 直跑在板上 → native, NativeConn 免 host ssh);
//   --native 强制本机 / --ssh 强制 ssh 面板(识别误判/板上 ssh 别板的逃生口)。
// 依赖预检: sharp 必装(原生二进制不入包); ssh2 仅 ssh 模式必装(native 板惰性加载可不装) —
//   缺失给中文引导而非裸 MODULE_NOT_FOUND(判定先于模块加载, 与下方 NATIVE 同源)
{
  const onDev = (() => { try { return /rockchip/.test(require('fs').readFileSync('/proc/device-tree/compatible', 'utf8')); } catch { return false; } })();
  for (const m of (onDev && !process.argv.includes('--ssh')) ? ['sharp'] : ['sharp', 'ssh2']) {
    try { require(m); } catch {
      console.error(`[rkcam-console] 缺少依赖 ${m}(原生二进制不入包)。请在本文件所在目录执行:\n    npm install\n然后重新运行。`);
      process.exit(1);
    }
  }
}
const http = require('http');
const fs = require('fs');
const path = require('path');
const { connectBoard, connectDirect, execOnce, sleep, sshHosts } = require('./util');
const { rawRowBytes } = require('./decode');
const { SshRawSource, ssh2Channel } = require('./ssh-source');
const { NativeConn } = require('./native-conn');
const { boardInfoOnce, boardInfoPoll } = require('./board-info');
const { probeIq, applyPatches, nodeAt, sftpWrite } = require('./iq');
// IQ 参数 schema(iq_parser_v2 头文件生成, js/iq-schema-gen.js): dist 内嵌 / dev 读文件, /api/iq-schema 供前端
const IQ_SCHEMA = (typeof __IQ_SCHEMA__ !== 'undefined' ? __IQ_SCHEMA__ : null)
               || (() => { try { return require('./iq-schema.json'); } catch { return null; } })();
const { enumVideoDevs, probeMedia, cifMedia, probeFormats, probeIspFmt,
        probeModes, probeBpl, sensorEntityOf, enumSubdevCtrls } = require('./media');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const [W, H] = arg('--size', '1920x1080').toLowerCase().split('x').map(Number);  // 初始/兜底尺寸, 实际档位以 sensor 回读为准
const CAM = parseInt(arg('--cam', '0'));   // 多 cam 选图序号(probeMedia 按图收集, 单 cam 板=0 即唯一图)
const QUALITY = parseInt(arg('--quality', '70'));
// rkaiq 引擎拆管静默期(已归零, 2026-11-18 翻案): 4.5s 等待建立在"停流后改 sensor 档=紫噪"的
//   旧归因上, 后续实验矩阵翻案——紫噪唯一根因是运行期写 compact_test(ensureUnpacked 已退役),
//   sensor 换档单独/与流切换组合均健康。常量留 0 而非删逻辑: 若再现紫噪可一键恢复验证。
const ISP_ENGINE_SETTLE_MS = 0;

// 运行模式(启动定死, /api/status 下发前端): native = 设备上原生运行, conn 装 NativeConn(spawn/fs/net)
const detectOnDevice = () => {                    // device-tree compatible 含 rockchip = 板上(host 无此文件)
  try { return /rockchip/.test(fs.readFileSync('/proc/device-tree/compatible', 'utf8')); }
  catch { return false; }
};
const NATIVE = process.argv.includes('--native')
            || (!process.argv.includes('--ssh') && detectOnDevice());

// ============================================================================
// ① 基础设施: 日志 / 帧枢纽 / 状态展示
// ============================================================================

// 日志环: 最近 300 条, /api/log?since= 增量拉取(id 独立单调, clear 后游标不瞎)
const LOG = [];
let logSeq = 0;
const nowHMS = () => new Date().toTimeString().slice(0, 8);   // "HH:MM:SS"(日志行/快照名共用)
const base = p => p.split('/').pop();                          // basename(iq 备份/文件简名共用)
function slog(s, lvl = 'info') {
  const line = { id: ++logSeq, lvl, t: nowHMS(), s: String(s) };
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
                  modeSize: null, media: null, devs: null, vcmNode: null, cid: 0,
                  ispStoppedAt: 0, switching: false, rawProbed: false,   // ISP 停流时刻(引擎静默计时锚, 跨断连保留) + 换流互斥 + raw 位序自检旗
                  iqJson: null, iqLoaded: null, iqRoots: null,   // IQ 编辑留驻(/api/iq 探测时建, save 消费)
                  iqHot: new Map(),               // 引擎热值覆盖层(apply 记账, pull 叠加显示+收敛清理)
                  iqBusy: false, iqPktSeq: 0 };  // 防重入 + socket 包序号(热应用)

// 预览源跨 server 重启持久化(/tmp): 重启后首连直连所选源, 免 raw 首连搅动管线
const SRC_FILE = '/tmp/rkcam-console-source';
try { const v = JSON.parse(fs.readFileSync(SRC_FILE, 'utf8'));
      if (v) { if (v.source === 'isp' || v.source === 'raw') session.source = v.source;
               if (/^\d+x\d+$/.test(v.ispSize || '')) session.ispSize = v.ispSize; } } catch {}
const saveSource = () => { try {
  fs.writeFileSync(SRC_FILE, JSON.stringify({ source: session.source, ispSize: session.ispSize }));
} catch {} };

// 状态栏格式行
const fmtLine = () => session.fmt
  ? `${session.fmt.dev} · ${session.fmt.id} ${session.fmt.w}x${session.fmt.h}` : '';

// ============================================================================
// ② 流通道: 拉流 → 解码 → JPEG → Hub
// ============================================================================

const { Worker } = require('worker_threads');

function startStream() {
  const f = session.fmt;
  const openChannel = ssh2Channel(session.conn, f.dev, f.w, f.h, f.id);
  session.src = new SshRawSource({ h: f.h, fmt: f.id, stride: f.bpl,
                                   frameBytes: f.frameBytes, openChannel });
  const isp = f.id === 'NV12';                       // ISP 源已成像=全分辨率; bayer 源=半分辨率
  const outW = isp ? f.w : f.w >> 1, outH = isp ? f.h : f.h >> 1;
  session.decW = outW; session.decH = outH;
  const src = session.src;

  // worker_threads: dec+enc offload, event loop 专注收帧
  const worker = new Worker(path.join(__dirname, 'decode-worker.js'));
  let inflight = 0;                                 // 在 worker 里处理的帧数(背压控制)
  worker.on('message', ({ jpeg, probeResult }) => {
    inflight--;
    session.hub.set(jpeg);
    if (probeResult && probeResult.avg > 64 && probeResult.diffAlt < probeResult.diff * 0.6)
      slog(`[raw] compact bit-order mismatch: diff ${probeResult.diff.toFixed(0)} vs reversed ${probeResult.diffAlt.toFixed(0)} (avg ${probeResult.avg.toFixed(0)})`, 'warn');
  });
  worker.on('error', e => slog(`[worker] ${e.message}`, 'err'));

  let blackGuard = true, blackUntil = 0;             // 黑帧防护: 首帧起 1s 判定窗, 一帧不黑即通过(AEC 暖机自愈), 窗尽仍全黑才报
  (async () => {
    for await (const frame of src.frames(msg => slog(msg, msg.startsWith('[src]') ? 'warn' : 'info'))) {
      if (src !== session.src) { worker.terminate(); return; }
      if (inflight >= 2) continue;                  // 背压: worker 积压 >2 帧则丢(保最新)
      // frame 是 SshRawSource 内部 buffer 的 subarray, transfer 会 detach 原 buffer——
      // 必须 copy 一份再 transfer, 否则源缓冲区被 detach 后后续帧出错
      const copy = Buffer.allocUnsafe(frame.length);
      frame.copy(copy);
      inflight++;
      worker.postMessage({ frame: copy, fmt: f.id, w: f.w, h: f.h, stride: src.stride,
                           quality: QUALITY, probe: !session.rawProbed && !isp }, [copy.buffer]);
      if (!session.rawProbed && !isp) session.rawProbed = true;   // probe 只做一次
      if (blackGuard) {
        if (!blackUntil) blackUntil = Date.now() + 1000;
        // 黑帧检测依赖解码后的 RGB, 但 worker 里没做——简化为只检查 ISP 首帧到达时间
        if (isp && Date.now() >= blackUntil) {
          blackGuard = false;
          if (!session.hub.jpeg)
            slog('[isp] preview black over 1s (stale 3A/pipeline state) — reconnect, or reboot board', 'warn');
        }
      }
    }
  })().catch(e => { slog(`[stream loop exit] ${e.message}`, 'err'); worker.terminate(); });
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
  if (session.src) {
    markIspStop();                                  // NV12 停流打点(引擎拆管计时锚, 见 sensorSetMode)
    session.src.stop(); session.src = null;
  }
  if (session.conn) { try { session.conn.end(); } catch {} session.conn = null; }
  session.host = null; session.fmt = null;
  session.modes = []; session.sensorEntity = null;
  session.modeSize = null; session.media = null; session.devs = null; session.vcmNode = null; session.cid = 0;
  session.iqJson = null; session.iqLoaded = null; session.iqRoots = null; session.iqHot.clear();
  session.hub = new Hub();
  session.state = { time: '--:--:--', cpu: '--', ram: '--', net: '--' };
}

// 源格式建立(连接/换源共用): 节点/格式发现 → 档位尺寸 → set-fmt 协商回读核验
async function setupStreamFmt(conn) {
  const devs = session.devs || (session.devs = await enumVideoDevs(conn));   // 节点分组随会话缓存(驱动重载=重连)
  const isp = session.source === 'isp';
  const f = isp ? await probeIspFmt(conn, devs, session.media && session.media.isp)
                : await probeFormats(conn, devs, session.media && session.media.cif && session.media.cif.videoNode);
  if (!f) throw Error(isp ? 'no rkisp mainpath NV12 output found on board'
                          : 'no rkcif bayer RAW format found on board');
  const msz = (session.modeSize || '').match(/(\d+)x(\d+)/);
  if (msz) { f.w = +msz[1]; f.h = +msz[2]; }        // 档位回读真值优先; 缺省 --size 兜底
  else { f.w = W; f.h = H; }
  if (isp) {                                       // ISP 输出分辨率档: mainpath 缩放出流, sensor 不动
    const isz = (session.ispSize || '').match(/(\d+)x(\d+)/);
    if (isz) { f.w = +isz[1]; f.h = +isz[2]; }
  }
  const pr = await probeBpl(conn, f.dev, f.w, f.h, f.id, !isp);  // NV12 免 selection; RAW 全程不写 compact_test(默认紧凑布局)
  if (!isp && pr.busy)                               // rkaiq fresh-boot 常驻持有 raw 节点
    throw Error(`${f.dev} busy (held by rkaiq_3A_server?) — mainpath 流跑一次即放开: 面板先切 ISP 源出图, 再切回 raw`);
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
    const expBpl = rawRowBytes(f.id, f.w);                    // 紧凑期望 = ALIGN(w*bpp/8,256)
    if (pr.bpl !== expBpl)
      throw Error(`layout mismatch: BpL ${pr.bpl} ≠ expected ${expBpl}`
        + ` (非紧凑布局? is_compact 被改过 — stream would be garbled)`);
  }
  session.fmt = f;
  session.rawProbed = false;                            // 新流重探位序(setupStreamFmt 全路径共用出口)
}

// 3A 零被动操作: webui 不做任何环境性的 rkaiq stop/start——被动搅动会坏管线态。
//   唯一例外: /api/iq/save 显式带 restart(用户 confirm 过的 Push), 走 停流→重启→复流 序列

// ISP 输出分辨率梯子: 基准=模式表最大档(=boot 默认档=rkaiq 引擎准备档, 与当前 sensor 档无关)
// 的 1/8 1/4 1/2 1(最小 32, 奇数+1 保 NV12 偶对齐; 去重保序)
const ispSizeOptions = () => {
  const b = (session.modes.length ? session.modes[session.modes.length - 1].size
            : session.modeSize || '').match(/(\d+)x(\d+)/);
  if (!b) return [];
  const [w, h] = [+b[1], +b[2]], seen = new Set(), out = [];
  for (const d of [8, 4, 2, 1]) {
    const sw = Math.max(32, Math.round(w / d)), sh = Math.max(32, Math.round(h / d));
    const size = `${sw + (sw & 1)}x${sh + (sh & 1)}`;
    if (!seen.has(size)) { seen.add(size); out.push(size); }
  }
  return out;
};

// sensor pad 当前格式原始输出(mbus/尺寸两用: sensorSetMode 取 mbus, sessionConnect 取档位)
const sensorPadFmt = conn => execOnce(conn,
  `media-ctl -d ${cifMedia(session.media)} --get-v4l2 '"${session.sensorEntity}":0[fmt]' 2>/dev/null`);
// ISP 停流锚: 引擎拆管计时起点(sensorSetMode 静默期用, 跨断连保留)
const markIspStop = () => { if (session.fmt && session.fmt.id === 'NV12') session.ispStoppedAt = Date.now(); };

// sensor pad 换档(流须已停): 保 mbus 只换尺寸, Invalid/failed 隔 3s 重试 1 次
async function sensorSetMode(conn, size) {
  const settle = ISP_ENGINE_SETTLE_MS - (Date.now() - session.ispStoppedAt);   // 引擎拆管静默期(见常量注): 停 ISP 流后短窗内改档=紫噪死局
  if (settle > 0) { slog(`[sensor] engine quiesce ${Math.ceil(settle / 1000)}s (rkaiq teardown in flight)`, 'warn'); await sleep(settle); }
  const cifDev = cifMedia(session.media);
  const entity = session.sensorEntity;
  const code = await sensorPadFmt(conn);
  const mbus = (code.match(/fmt:([A-Z0-9_]+)\//) || [])[1] || 'SRGGB10_1X10';
  let setR = '';
  for (let i = 0; i < 2; i++) {
    setR = await execOnce(conn,
      `media-ctl -d ${cifDev} --set-v4l2 '"${entity}":0[fmt:${mbus}/${size}]' 2>&1`);
    if (!/Invalid|failed/i.test(setR)) return;
    await sleep(3000);
  }
  throw Error(`media-ctl set ${size} rejected: ${setR.trim().slice(0, 80)}`);
}

// ISP 基准档复位: 引擎只按 boot 档出流——sensor 不在基准档时 media-ctl 复位(流须已停)
async function ensureIspBase(conn) {
  const bm = ispSizeOptions().pop();          // 局部名避开 base()(basename helper)
  if (!bm || !session.sensorEntity || session.modeSize === bm) return;
  try { await sensorSetMode(conn, bm); }
  catch (e) { throw Error(`sensor restore to ${bm} failed (ISP requires base mode): ${e.message}`); }
  session.modeSize = bm;
  slog(`[isp] sensor restored to ${bm} (base mode for ISP)`, 'warn');
}

// sensor 换档+登记+vblank 归位(流须已停): apiSource(落最小档)/apiMode 回滚共用
// (apiMode 正向路径不用此函数: applied 标记须插在换档与 vblank 之间, 失败回滚语义见其 catch)
async function applySensorMode(conn, size, note) {
  await sensorSetMode(conn, size);
  session.modeSize = size;
  await vblankDefault(conn);                  // 换档复位寄存器 → vblank 归位
  if (note) slog(note, 'warn');
}

// vblank 归位: 换档/重连会复位 sensor 寄存器, 控件拉回驱动默认值(raw 专用修复; isp 零额外干预)
async function vblankDefault(conn) {
  await execOnce(conn,
    `D=$(v4l2-ctl -d ${session.subdev} -l 2>/dev/null | grep vertical_blanking`
    + ` | grep -o 'default=[0-9]*' | cut -d= -f2); `
    + `[ -n "$D" ] && [ "$(v4l2-ctl -d ${session.subdev} --get-ctrl=vertical_blanking 2>/dev/null | grep -o '[0-9]*$')" != "$D" ] `
    + `&& v4l2-ctl -d ${session.subdev} -c vertical_blanking=$D 2>/dev/null; true`, 15000);
}

// 连接: 图发现 → 格式协商 → 拉流 (尺寸以 sensor 档位回读为准; 板重启回全幅直接连入再切小)
async function sessionConnect(opts) {
  if (session.busy) throw Error('connect operation in progress');
  session.busy = true;
  try {
    const hadPrev = !!session.conn || !!session.src;
    sessionDisconnect();
    if (hadPrev) await sleep(1600);
    if (opts.native && !NATIVE) throw Error('native mode not enabled (run on device, or pass --native)');
    const conn = opts.native ? new NativeConn()                 // 设备原生运行: 本机适配器(spawn/fs/net)
                            : opts.alias ? await connectBoard(opts.alias)
                            : await connectDirect(opts);
    session.conn = conn;
    session.host = opts.native ? 'native' : (opts.alias || opts.host);
    session.devs = await enumVideoDevs(conn);      // 先于 probeMedia: cif→isp 配对要借组名反查平台名
    session.media = await probeMedia(conn, CAM, session.devs);
    session.subdev = (session.media.cif && session.media.cif.sensorNode) || '/dev/v4l-subdev2';
    session.vcmNode = (session.media.vcm && session.media.vcm.node) || null;
    session.cid = (session.media.isp && session.media.isp.cid) || 0;   // IQ 对齐维度(journal 行/domain socket)
    vcmHold(true);
    session.sensorEntity = (session.media.cif && session.media.cif.sensor)
        || await sensorEntityOf(conn, session.media);
    if (session.sensorEntity) {                     // 档位回读先于格式建立(ISP 步进上限=档位尺寸)
      const cur = await sensorPadFmt(conn);
      session.modeSize = (cur.match(/(\d+x\d+)/) || [])[1] || `${W}x${H}`;
    }
    await ensureModes().catch(e =>            // 模式表: 梯子基准要用(表最大档), 直等; 失败→梯子回落当前档
      slog(`[modes] mode table probe failed: ${e.message}`, 'warn'));
    if (session.source === 'isp') {           // ISP: 先复位基准档(引擎只认 boot 档), 再定输出分辨率
      await ensureIspBase(conn);              // (默认最小档: 全幅 DMA 瓶颈 2.9fps → 1/8 14fps; 失效值回落最小)
      const ladder = ispSizeOptions();        // 局部名: 勿叫 opts(遮蔽本函数参数)
      if (!ladder.includes(session.ispSize)) { session.ispSize = ladder[0] || null; saveSource(); }
    }
    await setupStreamFmt(conn);
    boardInfoPoll(conn, session.state, 1, () => session.conn === conn).catch(() => {});
    if (session.source === 'raw') await vblankDefault(conn);   // vblank 归位(raw 专用; isp 零额外干预)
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
const readJson = async req => {              // 坏 JSON=客户端错(400); 其余原样上抛走入口兜底
  try { return JSON.parse((await readBody(req)) || '{}'); }
  catch (e) { throw Object.assign(e, { httpCode: 400 }); }
};

// 模式表懒探(modes/mode 两路由共用)
async function ensureModes() {
  if (session.modes.length || !session.sensorEntity) return;
  session.modes = await probeModes(session.conn, session.media);
}

// 换流入口守卫(mode/source/ispsize 三路由共用): 未连(+extraBlock)/连接中/换流中 → 503 一处定义
function switchGate(res, extraBlock) {
  if (!session.conn || extraBlock) {
    json(res, { error: session.busy ? 'connecting' : session.switching ? 'switch in progress' : 'not connected' }, 503);
    return true;
  }
  return false;
}
// IQ 写路由守卫(apply/save/restore 共用): 未连 503 / 操作中 409 (各自的"无 IQ 数据"检查留在调用处)
function iqGate(res) {
  const e = !session.conn ? ['not connected', 503] : session.iqBusy ? ['IQ file operation in progress', 409] : null;
  if (e) { json(res, { error: e[0] }, e[1]); return true; }
  return false;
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
    return json(res, { next: lines.length ? lines[lines.length - 1].id : since, lines });
    //   ↑ next=已送达行的尾 id(非环尾): 爆发期一拍 >100 行时中间行下拍仍可补拉(环 300 内), 不静默丢
  }
  if (u.pathname === '/api/log/clear' && req.method === 'POST') {
    LOG.length = 0;
    return json(res, { ok: true });
  }
  if (u.pathname === '/api/status') {
    return json(res, { ...session.hub.status(), ...session.state,
                       host: session.host,
                       connected: !!session.conn && !!session.fmt && !session.busy,  // fmt=会话建成判据: 连接序列中途失败(conn 已就位但无流)不误报——native 模式 ↻ 重连按钮依赖此值
                       connecting: session.busy,        // 前端 ↻ 重连按钮防 boot 自连期闪烁
                       native: NATIVE,                  // 设备原生运行模式(前端隐藏 Connect/主机面板)
                       mode: session.modeSize,          // 当前档(前端 modeSel 回显/对齐)
                       ispsize: session.ispSize || session.modeSize,   // ISP 输出分辨率(梯子当前值)
                       ispopts: ispSizeOptions(),       // ISP 输出分辨率梯子(1/8..1)
                       source: session.source,          // 预览源(前端 radio 回显/对齐)
                       cam: CAM,                        // 本实例锁定的 sensor 图序号(多 cam 双实例区分)
                       fmtline: fmtLine() });
  }

  // ---- 连接/断开 ----
  if (u.pathname === '/api/connect' && req.method === 'POST') {
    try {                                          // 失败日志带会话语境, 本地兜底(其余路由走入口兜底)
      const r = await sessionConnect(await readJson(req));
      slog(`[session] connected ${r.host} → ${r.fmt}`, 'ok');
      return json(res, { ok: true, ...r });
    } catch (e) {
      slog(`[session] connect failed: ${e.message}`, 'err');
      return json(res, { ok: false, error: e.message }, e.httpCode || 502);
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

  // ---- 模式切换(停流→media-ctl 换档→重协商起流, 不重建会话) ----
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

  // ---- IQ 状态(六模块关键参数, 文件解析零接触 3A) ----
  if (u.pathname === '/api/iq-schema') return json(res, IQ_SCHEMA || {});
  if (u.pathname === '/api/iq') {
    if (!session.conn) return json(res, { error: 'not connected' }, 503);
    const r = await probeIq(session.conn, session.cid);   // 读板三跳只读探测(按 cid 选本 cam 加载行), 探测失败走入口兜底
    session.iqJson = r.full || null;                 // 编辑留驻(full 与 raw 同引用: 覆盖层改一处两边可见)
    session.iqLoaded = session.iqJson ? r.loaded : null;
    session.iqRoots = session.iqJson ? r.roots : null;
    let hotN = 0;                                    // 热值覆盖层: 引擎已持有而文件没有的值 → 盖到显示上
    if (session.iqJson && session.iqHot.size)
      for (const [k, it] of session.iqHot) {
        const node = nodeAt(session.iqJson, session.iqRoots, it.module, it.rel);
        const leaf = it.rel[it.rel.length - 1];
        if (!node || !(leaf in node) || JSON.stringify(node[leaf]) === JSON.stringify(it.value))
          { session.iqHot.delete(k); continue; }     // 结构变了(restore/换文件)或值已进文件(Push 后)= 作废/收敛
        node[leaf] = it.value; hotN++;
      }
    r.hotApplied = hotN;
    delete r.full; delete r.roots;
    return json(res, r);
  }

  // ---- IQ 热应用: iqEdits → unix socket calib patch(/tmp/UNIX.domainN), 引擎下一 prepare 周期生效 ----
  //   掉电即失(满意后 Push 固化); 老→新 逐项进 log; 仅热模块经 schema hot_prefixes 过滤(sensor_calib 特判放行)
  if (u.pathname === '/api/iq/apply' && req.method === 'POST') {
    if (iqGate(res)) return;
    if (!session.iqJson) return json(res, { error: 'no IQ probed (pull first)' }, 409);
    session.iqBusy = true;
    try {
      const HOT = (IQ_SCHEMA && IQ_SCHEMA._meta && IQ_SCHEMA._meta.hot_prefixes) || [];
      const isHot = m => m === 'sensor_calib' || HOT.some(p => m.startsWith(p));   // sensor_calib: 特判通知 AE
      const ts = (await execOnce(session.conn,
        "pgrep -f '[r]kaiq_tool_server' 2>/dev/null | head -1", 8000)).trim();   // [r] 防自匹配: sh -c 自身命令行含裸 pattern 会假阳性(板上实锤)

      if (ts) throw Error('tool_server is running and holds the single-client unix socket — stop it first');
      // 本 cam 的 domain socket(源码实锤 domainN↔cid N); 无 domainN 时回落首个(历史单 cam 板)
      const sock = (await execOnce(session.conn,
        `ls /tmp/UNIX.domain${session.cid} 2>/dev/null || ls -1 /tmp/UNIX.domain* 2>/dev/null | head -1`, 8000)).trim();
      if (!sock) throw Error('no /tmp/UNIX.domain* (3A server not running?)');
      const { patches } = await readJson(req);
      const items = [], skipped = [];
      for (const p of (patches || [])) {
        const mod = p.module.split('/').pop();           // 剥场景前缀(无 '/' 时原样)
        if (!isHot(mod)) { skipped.push(p.module + '/' + p.path.join('/')); continue; }
        items.push({ op: 'replace', path: '/' + mod + '/' + p.path.join('/'), value: p.value,
                     module: p.module, rel: p.path });
      }
      if (!items.length) throw Error('no hot-module patches (all skipped)');
      const payload = JSON.stringify(items.map(({ op, path, value }) => ({ op, path, value })));
      // 帧格式: 24B 头(magic R,0xAA,0xFF,K + cmd_id 0=WRITE + cmd_ret + seq + size×2, 小端) + payload + hash 0
      const pl = Buffer.from(payload, 'utf8');
      const head = Buffer.alloc(24);
      head.writeUInt8(0x52, 0); head.writeUInt8(0xAA, 1); head.writeUInt8(0xFF, 2); head.writeUInt8(0x4B, 3);
      head.writeInt32LE(0, 4); head.writeInt32LE(0, 8);
      head.writeUInt32LE(++session.iqPktSeq, 12);
      head.writeUInt32LE(pl.length, 16); head.writeUInt32LE(pl.length, 20);
      await new Promise((rs, rj) => session.conn.openssh_forwardOutStreamLocal(sock, (err, stream) => {
        if (err) return rj(Error('socket connect: ' + err.message));
        stream.on('error', e => rj(Error('socket: ' + e.message)));
        stream.write(Buffer.concat([head, pl, Buffer.alloc(4)]), () =>
          setTimeout(() => { try { stream.end(); } catch {} rs(); }, 400));   // WRITE 无回包, 写完留余裕
      }));
      const fmt = v => { const s = JSON.stringify(v);
        return s.length > 56 ? s.slice(0, 36) + '…' + s.slice(-6) : s; };     // 长数组截中
      let n = 0;
      for (const it of items) {                          // old→new 逐项 log + 镜像(后续 Push 固化热值)
        const node = nodeAt(session.iqJson, session.iqRoots, it.module, it.rel);
        const leaf = it.rel[it.rel.length - 1];
        if (JSON.stringify(node[leaf]) === JSON.stringify(it.value)) continue;   // 同值跳过: 重复提交/防抖终值=已应用值
        slog(`[apply] ${it.module}/${it.rel.join('/')}: ${fmt(node[leaf])} → ${fmt(it.value)}`, 'ok');
        session.iqHot.set(it.module + '|' + it.rel.join('/'), it); n++;   // 记入热值覆盖层(直写 session.iqJson 活不过下次探测)
      }
      if (skipped.length) slog(`[apply] skipped ${skipped.length} non-hot item(s) (use Push for those): ${skipped.slice(0, 3).join(' ')}${skipped.length > 3 ? '…' : ''}`, 'warn');
      return json(res, { ok: true, applied: n, skipped: skipped.length });
    } catch (e) {
      slog(`[iq] apply failed: ${e.message}`, 'err');
      return json(res, { ok: false, error: e.message }, 400);
    } finally { session.iqBusy = false; }
  }

  // ---- IQ 编辑写回: patch 应用 → 备份 → sftp 覆盖; 不碰 3A, 重启才生效 ----
  if (u.pathname === '/api/iq/save' && req.method === 'POST') {
    if (iqGate(res)) return;
    if (!session.iqJson) return json(res, { error: 'no IQ probed (pull first)' }, 409);
    session.iqBusy = true;                        // 防重入: 双击 Push/双标签页交错 cp+sftp
    try {
      const body = await readJson(req);
      applyPatches(session.iqJson, session.iqRoots, body.patches || []);
      const text = JSON.stringify(session.iqJson, null, 1);
      if (text.length < 1024) throw Error('serialized json suspiciously small, abort');   // 防半截写废文件
      const d = new Date();
      const bak = session.iqLoaded                                  // 全名+.bak-MMDD(不剥 .json, 与 restore glob/手工惯例一致)
        + `.bak-${d.getMonth() + 1}${String(d.getDate()).padStart(2, '0')}`;
      await execOnce(session.conn, `[ -f ${bak} ] || cp ${session.iqLoaded} ${bak}`, 10000);  // 首次 Push 定基线, 同日后续 Push 不覆盖
      await sftpWrite(session.conn, session.iqLoaded, text);
      try {                                    // 滚动清理: 仅删本逻辑命名的 .bak-MMDD(-N), 保留最新 3 份
        await execOnce(session.conn,           // (手工备份如 .bak-1014b 不匹配模式, 永不动); 失败不影响已成功的写回
          `ls -1 ${session.iqLoaded}.bak-* 2>/dev/null | grep -E "\\.bak-[0-9]{3,4}(-[0-9]+)?$"`
          + ` | sort -r | tail -n +4 | xargs -r rm -f`, 10000);
      } catch (e) { slog(`[iq] backup prune failed (non-fatal): ${e.message}`, 'warn'); }
      let restarted = false, verify = null;
      if (body.restart) {                       // 显式重启(用户 Push confirm 过): 新 IQ 即刻生效
        const restart3A = () => execOnce(session.conn,
          'systemctl restart rkaiq_3A 2>/dev/null || { killall rkaiq_3A_server 2>/dev/null;'
          + ' sleep 1; /etc/init.d/S40rkaiq_3A start; }', 20000);
        if (session.source === 'isp' && session.src)            // ISP 源: 停流→重启→复流(流开着重启会有黑帧/管线态残留前科)
          await rekeyStream(600, async () => { await restart3A(); await sleep(1500); });
        else { await restart3A(); await sleep(500); }           // raw 源(rkcif 直采)与 3A 无关, 直接重启
        restarted = true;
        verify = await verify3ARestart(session.conn, session.iqLoaded, session.cid);   // 硬校验: 新进程必须晚于写盘(写盘后重启未生效的前科)
        slog(verify.ok
          ? `[iq] 3A restart verified — pid started ${verify.after}s after write`
            + (verify.journalHit === null ? '' : verify.journalHit
              ? `, journal confirms ${base(session.iqLoaded)}` : ', journal shows DIFFERENT iq file!')
          : `[iq] 3A restart verify FAILED: ${verify.error} — manual: systemctl restart rkaiq_3A`,
          verify.ok ? 'ok' : 'err');
      }
      slog(`[iq] wrote ${session.iqLoaded} (${text.length}B, ${(body.patches || []).length} patches,`
         + ` backup ${base(bak)}${restarted ? `, 3A restarted${verify.ok ? ' (verified)' : ' (VERIFY FAILED)'}` : ' — restart 3A to apply: systemctl restart rkaiq_3A'})`,
         verify && !verify.ok ? 'err' : 'ok');
      return json(res, { ok: true, bytes: text.length, backup: base(bak), restarted,
                         verified: verify ? verify.ok : undefined,
                         verifyError: verify && !verify.ok ? verify.error : undefined });
    } catch (e) {
      slog(`[iq] save failed: ${e.message}`, 'err');
      return json(res, { ok: false, error: e.message }, 400);
    } finally { session.iqBusy = false; }
  }

  // ---- IQ 恢复备份: 最近 .bak-MMDD 覆盖现文件(纯文件操作, 重启 3A 生效; 之后 pull 刷新) ----
  if (u.pathname === '/api/iq/restore' && req.method === 'POST') {
    if (iqGate(res)) return;
    if (!session.iqLoaded) return json(res, { error: 'no IQ probed (pull first)' }, 409);
    session.iqBusy = true;
    try {
      const bak = (await execOnce(session.conn,
        `ls -1 ${session.iqLoaded}.bak-* 2>/dev/null | sort | tail -1`, 10000)).trim();
      if (!bak)
        return json(res, { ok: false, error: `no backup for ${base(session.iqLoaded)}` }, 404);
      await execOnce(session.conn, `cp ${bak} ${session.iqLoaded}`, 10000);
      slog(`[iq] restored ${base(session.iqLoaded)} ← ${base(bak)}`
         + ' — restart 3A to apply: systemctl restart rkaiq_3A', 'ok');
      session.iqJson = null; session.iqRoots = null; session.iqLoaded = null; session.iqHot.clear();   // 内存副本作废: 不 pull 就 Push 会把 restore 撤销; 热值层随引擎态一起清(restore 后引擎=备份值)
      return json(res, { ok: true, restored: base(bak) });
    } finally { session.iqBusy = false; }
  }

  // ---- 快照/流 ----
  if (u.pathname === '/api/snapshot') {
    const j = session.hub.jpeg;
    if (!j) { slog('[snapshot] no frame yet', 'warn'); return json(res, { error: 'no frame yet' }, 503); }
    const name = `/tmp/rkcam_c${CAM}_${nowHMS().replace(/:/g, '')}.jpg`;   // 带 cam 序号: 双实例同秒快照不互相覆盖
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

// 原地换流公共骨架: 停流 → 帧清零 → 余裕等待 → mid(换流前置) → 重协商 → 起流
// (mode/source/ispsize 三路共用; 会话/ssh/VCM/3A 全不动)
async function rekeyStream(waitMs, mid) {
  if (session.src) {
    markIspStop();                                  // NV12 停流打点(引擎拆管计时锚, 见 sensorSetMode)
    session.src.stop(); session.src = null;
  }
  session.hub = new Hub();                   // 帧清零: 旧流 JPEG 不再外流/混入 snapshot
  await sleep(waitMs);
  if (mid) await mid();
  await setupStreamFmt(session.conn);
  startStream();
}
// 尽力恢复预览(回滚态已写回 session, 重协商起流; 再失败仅留痕, 502 已带原因)
async function recoverStream(tag) {
  try { await setupStreamFmt(session.conn); startStream(); }
  catch (e) { slog(`${tag} stream restore failed: ${e.message}`, 'err'); }
}

// 3A 重启硬校验(不依赖板上日志 — journal 常 volatile, 历史随时被冲掉):
// /proc 推算新进程起点(now-uptime+starttime/CLK_TCK)必须晚于 IQ 文件 mtime —— 旧进程未换/重启没生效
// 在此现形; journal 有 "iq:" 行则顺手核对 3A 实际加载的文件名(无 journal 不判败, 时序才是硬门槛)。
async function verify3ARestart(conn, iqFile, cid = 0) {
  let last = 'no response';
  for (let i = 0; i < 2; i++) {                       // pgrep 可能抢在新进程落地前: 隔 1s 重试一次
    let out = '';
    try {
      out = await execOnce(conn,
        `F=$(stat -c %Y ${iqFile} 2>/dev/null); P=$(pgrep -n rkaiq_3A_server)`
        + ` && echo $F $(date +%s) $(awk '{print int($1)}' /proc/uptime)`
        + ` $(awk '{print $22}' /proc/$P/stat) $(getconf CLK_TCK 2>/dev/null || echo 100)`
        + `; journalctl -u rkaiq_3A --no-pager --since '-60 sec' 2>/dev/null`
        + ` | grep -F 'cid[${cid}]' | grep -o 'iq:[^ ]*'`,
        10000);
    } catch (e) { last = e.message; }
    const lines = out.trim().split('\n').filter(Boolean);
    const m = (lines[0] || '').match(/^(\d+) (\d+) (\d+) (\d+) (\d+)$/);
    if (!m) { await sleep(1000); continue; }          // 进程未起/stat 落空 → 重试
    const [fMtime, now, upSec, startTicks, clk] = m.slice(1).map(Number);
    const after = Math.round(now - upSec + startTicks / clk - fMtime);   // 新进程起点 - 写盘时刻(秒)
    if (after < 0)
      return { ok: false, error: `3A process started ${-after}s before file write — new IQ not live` };
    const iqLines = lines.slice(1).map(s => s.replace(/^iq:/, '').replace(/\/\//g, '/'));
    return { ok: true, after, journalHit: iqLines.length ? iqLines.includes(iqFile) : null };
  }
  return { ok: false, error: `rkaiq_3A_server not running after restart (${last})` };
}

// 模式切换: 停流 → media-ctl 原地换档 → 重协商起流(不重建会话, 3A 零操作); 失败回滚旧档
async function apiMode(req, res) {
  if (switchGate(res, !session.sensorEntity)) return;
  const req2 = await readJson(req);
  await ensureModes();                       // 会话先验再触板: 断开态不再空探
  const m = session.modes.find(x => x.size === req2.size);
  if (!m) return json(res, { error: `unknown mode ${req2.size}` }, 400);
  if (m.size === session.modeSize) return json(res, { ok: true, note: 'already current mode' });
  if (session.source === 'isp')                     // rkaiq 引擎只按 boot 档准备一次: 非_boot 档 ISP 流 0 帧
    return json(res, { error: 'mode switch requires Sensor source (ISP preview locks to boot-mode resolution;'
                           + ' switch Sensor to change mode, ISP recovers when switched back to boot mode)' }, 409);
  const prev = session.modeSize;
  let applied = false;                       // sensor 已落新档?(回滚判定)
  session.switching = true;                  // 换流互斥: 跨 tab/curl 并发换流=管线交叠(前端单 tab 已防)
  try {
    await rekeyStream(1200, async () => {    // 流停余裕: 换源 600ms 定型, 换档写寄存器加宽一档
      await sensorSetMode(session.conn, m.size);
      applied = true;
      session.modeSize = m.size;             // 先于协商: setupStreamFmt 以档位回读定尺寸
      await vblankDefault(session.conn);     // 换档复位寄存器 → vblank 归位(原 sessionConnect 顺带做对的事)
    });
    slog(`[mode] sensor → ${m.size}, stream re-keyed in place`);
    return json(res, { ok: true, mode: m.size, fmtline: fmtLine() });
  } catch (e) {                              // 失败回滚: 已落档先回旧档(vblank 再归位), 再恢复预览
    slog(`[mode] switch to ${m.size} failed: ${e.message}, rolling back to ${prev}`, 'err');
    session.modeSize = prev;
    if (applied && session.conn)
      await applySensorMode(session.conn, prev)
        .catch(e2 => slog(`[mode] rollback to ${prev}: ${e2.message}`, 'err'));
    await recoverStream('[mode]');
    return json(res, { ok: false, error: e.message }, 502);
  } finally { session.switching = false; }
}

// 预览源切换: 停旧流 → 源格式协商 → 起新流(会话/3A/VCM 全不动; 两节点异名无占用冲突)
// raw 落地默认最小档: 全幅直解低帧率, 同 ISP 默认最小档的帧率优先策略
async function apiSource(req, res) {
  if (switchGate(res)) return;
  const req2 = await readJson(req);
  const s = req2.source;
  if (s !== 'raw' && s !== 'isp') return json(res, { error: `unknown source ${s}` }, 400);
  if (s === session.source) return json(res, { ok: true, note: `already ${s}` });
  const prev = session.source;
  session.source = s;
  session.switching = true;                    // 换流互斥: 跨 tab/curl 并发换流=管线交叠(前端单 tab 已防)
  try {
    await rekeyStream(600, s === 'isp' ? async () => {    // 旧板上 v4l2-ctl 退出留余裕(异节点本无冲突, 稳妥)
      await ensureIspBase(session.conn);          // sensor 复位基准档(引擎只认 boot 档出流; 内含引擎静默等待)
      const opts = ispSizeOptions();              // 持久/遗留值不在梯子 → 回落最小
      if (!opts.includes(session.ispSize)) session.ispSize = opts[0] || null;
    } : async () => {                             // 回 raw: 进 ISP 时 sensor 被顶到基准档(全幅), 落回最小档
      try { if (!session.modes.length) await ensureModes(); } catch {}   // 表缺→保持当前档
      const small = session.modes[0];             // 模式表升序, 首个=最小
      if (small && session.sensorEntity && session.modeSize !== small.size)
        await applySensorMode(session.conn, small.size,
          `[source] sensor → ${small.size} (smallest mode, raw default)`);
    });
    saveSource();
    slog(`[source] preview → ${s} (${session.fmt.dev} · ${session.fmt.id} ${session.fmt.w}x${session.fmt.h})`, 'ok');
    return json(res, { ok: true, source: s, fmtline: fmtLine() });
  } catch (e) {                                   // 换源失败: 回滚旧源尽力恢复预览
    slog(`[source] switch to ${s} failed: ${e.message}, rolling back to ${prev}`, 'err');
    session.source = prev;
    await recoverStream('[source]');
    return json(res, { ok: false, error: e.message }, 502);
  } finally { session.switching = false; }
}

// ISP 输出分辨率切换: sensor 不动(boot 档), mainpath 缩放器换尺寸原地换流(不重建会话)
async function apiIspSize(req, res) {
  if (switchGate(res)) return;
  if (session.source !== 'isp')
    return json(res, { error: 'isp size applies to ISP source (radio) only' }, 409);
  const req2 = await readJson(req);
  const opts = ispSizeOptions();
  if (!opts.includes(req2.size))
    return json(res, { error: `size must be one of: ${opts.join(', ')}` }, 400);
  if (req2.size === session.ispSize)
    return json(res, { ok: true, note: 'already current size' });
  const prev = session.ispSize;
  session.ispSize = req2.size;
  session.switching = true;                    // 换流互斥: 跨 tab/curl 并发换流=管线交叠(前端单 tab 已防)
  try {
    await rekeyStream(600);                     // 旧 v4l2-ctl 退出留余裕
    saveSource();
    slog(`[ispsize] ISP output → ${session.fmt.w}x${session.fmt.h}`, 'ok');
    return json(res, { ok: true, size: `${session.fmt.w}x${session.fmt.h}`, fmtline: fmtLine() });
  } catch (e) {                                 // 失败回滚旧尺寸
    slog(`[ispsize] switch to ${req2.size} failed: ${e.message}, rolling back`, 'err');
    session.ispSize = prev;
    await recoverStream('[ispsize]');
    return json(res, { ok: false, error: e.message }, 502);
  } finally { session.switching = false; }
}

// subdev/VCM 控件写: 值校验 → 写 → 读回; grabbed 拒绝时借停流窗口重试
async function apiSubdevSet(req, res) {
  if (!session.conn) return json(res, { error: 'not connected' }, 503);
  const req2 = await readJson(req);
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
  const gotOf = s => (s.match(/:\s*(-?\d+)/) || [])[1];   // 读回值解析
  await writeOnce();
  let cur = await readOnce();
  let got = gotOf(cur);
  if ((got === undefined || +got !== v) && c.grabbed && session.src && !session.src.paused) {
    slog(`[subdev] ${name}=${v} rejected (grabbed), retrying in stream-pause window`, 'warn');
    session.src.pause();
    await sleep(1600);
    try {
      await writeOnce();
      cur = await readOnce();
      got = gotOf(cur);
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
  const how = process.argv.includes('--native') ? '--native forced'
            : process.argv.includes('--ssh') ? '--ssh forced (on-device but ssh panel)'
            : NATIVE ? 'on-device detected (rockchip device-tree)' : 'ssh (host)';
  slog(`[boot] mode: ${NATIVE ? 'native (running on device)' : 'ssh'} — ${how}${CAM ? `, camera index ${CAM}` : ''}`);
  console.log(`\n  ==> JS console (raw/ISP preview + sensor direct control): http://localhost:${port}`
            + `${NATIVE ? ' — native mode (on device), auto-connecting' : ' — pick a board in the left panel'}\n`);
  if (NATIVE)                                    // 设备原生运行: 启动即连(免 Connect); 失败页内 ↻ 重连
    sessionConnect({ native: true })
      .then(r => slog(`[session] auto-connected (native) → ${r.fmt}`, 'ok'))
      .catch(e => slog(`[session] native auto-connect failed: ${e.message} — retry via ↻ in page`, 'err'));
});
