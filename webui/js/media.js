'use strict';
// media.js — 板端探测层(无状态, 显式传参): server.js 持会话与策略, 这里只"给连接问板子要事实"
//   ① 发现: enumVideoDevs / probeMedia / cifMedia / sensorEntityOf
//   ② 格式: probeFormats / probeModes / ensureUnpacked / probeBpl
//   ③ 控制: enumSubdevCtrls(3A: webui 零操作, 任何 3A 侧操作都可能搅坏管线态)
const { execOnce, sleep } = require('./util');
const { rawBytesPerSample } = require('./decode');

// ============================================================================
// ① 发现: 设备/拓扑/实体
// ============================================================================

// v4l2-ctl --list-devices → video 节点分组清单
async function enumVideoDevs(conn) {
  const out = await execOnce(conn, 'v4l2-ctl --list-devices');
  const sec = []; let cur = null;
  for (const ln of out.split('\n').map(s => s.trim())) {
    if (!ln) continue;
    const n = ln.match(/^(\/dev\/video\d+):?$/);
    if (n) { if (cur) cur.nodes.push(n[1]); continue; }
    cur = { name: ln.replace(/:$/, ''), nodes: [] };
    sec.push(cur);
  }
  return sec.filter(s => s.nodes.length);
}

// 遍历 /dev/media* 拓扑, 定位 sensor 图(含 m??_[fb]_* + rkcif), 顺带取 VCM 节点
async function probeMedia(conn) {
  const out = await execOnce(conn,
    'for m in /dev/media*; do echo "== $m"; media-ctl -d $m -p 2>/dev/null '
    + '| grep -E "^- entity|device node name"; done', 20000);
  const graphs = {}; let cur = null;
  for (const ln of out.split('\n').map(s => s.trim())) {
    const h = ln.match(/^== (\/dev\/media\d+)$/);
    if (h) { cur = graphs[h[1]] = { last: '', entities: [], nodes: {}, pads: {} }; continue; }
    if (!cur) continue;
    const e = ln.match(/^- entity \d+: (.+?) \((\d+) pads?/);
    if (e) { cur.last = e[1]; cur.entities.push(e[1]); cur.pads[e[1]] = +e[2]; continue; }
    const n = ln.match(/^device node name (\/dev\/(?:video|v4l-subdev)\d+)$/);
    if (n && cur.last) cur.nodes[cur.last] = n[1];
  }
  const res = { cif: null, vcm: null };
  for (const g of Object.values(graphs)) {
    const sensor = g.entities.find(x => /^m\d{2}_[fb]_/.test(x) && g.pads[x] >= 1);
    if (sensor && g.entities.some(x => /^rkcif/.test(x)) && !res.cif) {
      res.cif = { media: Object.keys(graphs).find(k => graphs[k] === g), sensor,
                  sensorNode: g.nodes[sensor] || null };
      // VCM 实体: [fb] 前缀均可(rk3576 devkit 实测有 m00_b_dw9800w); 0 pad 无链路, 靠 node+异于 sensor 识别
      const vcmEnt = g.entities.find(x => /^m\d{2}_[fb]_/.test(x) && x !== sensor && g.nodes[x]);
      if (vcmEnt) res.vcm = { entity: vcmEnt, node: g.nodes[vcmEnt] };
    }
  }
  return res;
}

const cifMedia = media => (media && media.cif && media.cif.media) || '/dev/media0';

// sensor 实体名兜底来源(probeMedia 之外的第二通道)
async function sensorEntityOf(conn, media) {
  const ent = await execOnce(conn,
    `media-ctl -d ${cifMedia(media)} -p 2>/dev/null | grep -oE 'm[0-9]{2}_f_[a-zA-Z0-9_]+ [0-9]+-[0-9a-f]+' | head -1`);
  return ent.trim() || null;
}

// ============================================================================
// ② 格式: 通路/模式/布局
// ============================================================================

// 预览通路: rkcif 首节点 + 首个可用 bayer(12>10>8bit; 单通路, 无则 null; 尺寸由档位回读定, 与 probeIspFmt 对称)
async function probeFormats(conn, devs) {
  const s = devs.find(x => /rkcif/.test(x.name) && x.nodes.length);
  if (!s) return null;
  const fmts = await execOnce(conn, `v4l2-ctl -d ${s.nodes[0]} --list-formats`);
  // 10/12bit 走非紧凑(id 带 U 后缀, 2B/采样); 8bit 无紧凑概念(1B, 无 U)
  let fourcc = null;
  for (const re of [/'((?:RG|BA|GB|BG)12)'/, /'((?:RG|BA|GB|BG)10)'/, /'((?:RGGB|GRBG|GBRG|BA81))'/]) {
    const m = fmts.match(re);
    if (m) { fourcc = m[1]; break; }
  }
  if (!fourcc) return null;
  return { id: /(?:10|12)$/.test(fourcc) ? `${fourcc}U` : fourcc, dev: s.nodes[0], w: 0, h: 0 };
}

// ISP 通路: rkisp mainpath 首节点 + NV12(尺寸由档位回读定, 此处只发现节点/格式)
async function probeIspFmt(conn, devs) {
  const s = devs.find(x => /rkisp_mainpath/.test(x.name) && x.nodes.length);
  if (!s) return null;
  const fmts = await execOnce(conn, `v4l2-ctl -d ${s.nodes[0]} --list-formats`);
  return /'NV12'/.test(fmts) ? { id: 'NV12', dev: s.nodes[0], w: 0, h: 0 } : null;
}

// sensor 模式表: framesizes 枚举去重, 只取离散档(S_CLIENT_CAP 失败但数据可用; fps 不探)
// 同尺寸多模式(1080p 普通 66 + HDR 31)去重留首个——与 media-ctl set 按尺寸命中的首档一致
async function probeModes(conn, media) {
  const subdev = media?.cif?.sensorNode || '/dev/v4l-subdev2';
  const fsz = await execOnce(conn,
    `v4l2-ctl -d ${subdev} --list-subdev-framesizes=pad=0,code=0x300f 2>&1 | grep 'Size Range'`,
    15000);   // 空闲 ~0.1s, 但撞流起动拥塞窗口时小回包被大帧挤压, execOnce 5s 默认会误杀
  const seen = new Map();
  for (const ln of fsz.split('\n')) {
    const m = ln.match(/Size Range:\s*(\d+)x(\d+)\s*-\s*(\d+)x(\d+)/);
    if (!m || m[1] !== m[3] || m[2] !== m[4]) continue;
    const w = +m[1], h = +m[2], size = `${w}x${h}`;
    if (!seen.has(size)) seen.set(size, { size, w, h });
  }
  return [...seen.values()].sort((a, b) => a.w * a.h - b.w * b.h);
}

// 非紧凑布局: rkcif sysfs compact_test 写 0(幂等, 重启后需重设)
async function ensureUnpacked(conn) {
  await execOnce(conn,
    'P=$(ls /sys/devices/platform/*/compact_test 2>/dev/null | head -1); '
    + '[ -n "$P" ] && echo 0 0 0 0 > $P || true');
}

// 协商后读回 {宽,高,BpL,SizeImage}; 宽不符重试一次; sel=false 免 selection(NV12 最小干预)
async function probeBpl(conn, dev, w, h, fourcc, sel = true) {
  const neg = () => execOnce(conn,
    `v4l2-ctl -d ${dev} --set-fmt-video=width=${w},height=${h},pixelformat=${fourcc} >/dev/null 2>&1`
    + (sel ? `; v4l2-ctl -d ${dev} --set-selection=target=crop,left=0,top=0,width=${w},height=${h} >/dev/null 2>&1` : '')
    + `; v4l2-ctl -d ${dev} --get-fmt-video 2>/dev/null | grep -E "Width/Height|Bytes per Line|Size Image"`, 15000);
  const parse = s => ({
    w: +(s.match(/Width\/Height\s*:\s*(\d+)\//) || [])[1] || 0,
    h: +(s.match(/Width\/Height\s*:\s*\d+\/(\d+)/) || [])[1] || 0,
    bpl: +(s.match(/Bytes per Line\s*:\s*(\d+)/) || [])[1] || 0,
    sz: +(s.match(/Size Image\s*:\s*(\d+)/) || [])[1] || 0,
  });
  // 重试条件含 BpL 一致性: 换档后偶发"半应用格式态"(宽已新/stride 仍旧), 只查宽度会漏
  const expBpl = fourcc === 'NV12' ? w : w * rawBytesPerSample(fourcc);   // RAW: 8bit=1B/采样, 10/12bit 非紧凑=2B
  let r = parse(await neg());
  if (r.w !== w || r.bpl !== expBpl) { await sleep(2500); r = parse(await neg()); }
  return r;
}

// ============================================================================
// ③ 控制: 控件枚举
// ============================================================================

// subdev 控件枚举(-L 解析): 可写 int→滑块, menu→下拉, bool→勾选, 只读→底部行
async function enumSubdevCtrls(conn, dev) {
  const out = await execOnce(conn, `v4l2-ctl -d ${dev} -L 2>/dev/null`, 10000);
  const ctrls = [];
  let cur = null;
  for (const ln of out.split('\n')) {
    const mi = ln.match(/^\s+(\d+): (.+)$/);
    if (mi && cur && /menu/.test(cur.type)) {
      (cur.items = cur.items || []).push({ i: +mi[1], s: mi[2].trim() });
      continue;
    }
    const m = ln.match(/^\s*([a-zA-Z0-9_]+)\s+0x[0-9a-f]+ \((\w+)\)\s*:\s*(?:min=(-?\d+)\s+max=(-?\d+)(?:\s+step=(\d+))?\s+)?default=-?\d+\s+value=(-?\d+)(.*)$/);
    if (m) {
      cur = { name: m[1], type: m[2],
              min: m[3] !== undefined ? +m[3] : 0, max: m[4] !== undefined ? +m[4] : (m[2] === 'bool' ? 1 : 0),
              step: +(m[5] || 1), value: +m[6],
              ro: /read-only/.test(m[7]), grabbed: /grabbed/.test(m[7]) };
      ctrls.push(cur);
    }
  }
  return ctrls;
}

// --- 3A: webui 零操作(停 3A 函数已退役, 语义见文件头③注) ---

module.exports = { enumVideoDevs, probeMedia, cifMedia, sensorEntityOf,
                   probeFormats, probeIspFmt, probeModes, ensureUnpacked, probeBpl,
                   enumSubdevCtrls };
