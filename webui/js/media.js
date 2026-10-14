'use strict';
// media.js — 板端探测层(无状态, 显式传参): server.js 持会话与策略, 这里只"给连接问板子要事实"
//   ① 发现: enumVideoDevs / probeMedia / cifMedia / sensorEntityOf
//   ② 格式: probeFormats / probeModes / ensureUnpacked / probeBpl
//   ③ 控制: enumSubdevCtrls(3A server 全程不动——2026-10-14 demo 实锤: rkaiq 活着+最小干预
//      拉 video11 = 自适应画质可用; 任何 stop/start/重启 webui 侧 3A 操作都可能毒化管线态)
const { execOnce, sleep } = require('./util');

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
      const vcmEnt = g.entities.find(x => /^m\d{2}_f_/.test(x) && x !== sensor && g.nodes[x]);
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

// 预览通路: rkcif 首节点 + 首个 bayer 10bit fourcc(单通路, 无则 null)
async function probeFormats(conn, devs, size) {
  const s = devs.find(x => /rkcif/.test(x.name) && x.nodes.length);
  if (!s) return null;
  const fmts = await execOnce(conn, `v4l2-ctl -d ${s.nodes[0]} --list-formats`);
  const fourcc = (fmts.match(/'((?:RG|BA|GB|BG)10)'/) || [])[1];
  if (!fourcc) return null;
  return { id: `${fourcc}U`, dev: s.nodes[0], w: size.w, h: size.h };
}

// ISP 预览通路: rkisp mainpath 首节点 + NV12(2026-10-14 板测有效, 推翻旧"全零"论);
// 尺寸不在此定(=sensor 档位回读), 只发现节点/格式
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

// 协商后读回 {宽,高,BpL,SizeImage} 核验; 宽不符重试一次(防僵尸占用留陈旧格式)。
// h/sz 为 ISP 源(NV12)消费: sizeimage=帧长, 布局核验在 server 侧做。
// sel=false 跳过 set-selection(NV12 最小干预; raw 仍需全幅 crop 复位)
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
  let r = parse(await neg());
  if (r.w !== w) { await sleep(2500); r = parse(await neg()); }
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

// --- 3A: webui 零操作(见文件头③注) ---

// 停 3A 已退役(2026-10-14 demo 对照定论): 同一 boot 上 webui 的"停 3A+复位+流循环"全灭,
// 而"3A 原样不动+仅 set-fmt video11+单次拉流"出图——webui 对 rkaiq 零操作。

module.exports = { enumVideoDevs, probeMedia, cifMedia, sensorEntityOf,
                   probeFormats, probeIspFmt, probeModes, ensureUnpacked, probeBpl,
                   enumSubdevCtrls };
