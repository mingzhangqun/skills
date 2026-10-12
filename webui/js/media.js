'use strict';
// media.js — 板端 media/视频节点/subdev 探测层(无状态, 全部显式传参):
//   probeMedia     media 图发现(rkaiq_3A_server.cpp 枚举法): sensor/ISP/VCM 三元
//   cifMedia       cif 图的 media 设备(缺省回落 /dev/media0)
//   enumVideoDevs  --list-devices 解析
//   probeFormats   Sensor(RAW 直解)/ISP(NV12) 两条预览通路枚举
//   probeModes     sensor 模式表(最近邻梯子, v4l2-ctl framesizes 在 vendor 内核上是废的)
//   sensorEntityOf sensor 实体名(图发现优先, 拓扑扫描兜底)
//   ensureUnpacked rkcif 非紧凑布局 sysfs 设置
//   enumSubdevCtrls sensor/VCM subdev 控件枚举(v4l2-ctl -L 含菜单项)
// server.js 持有会话与安全策略; 这里只做"给连接问板子要事实"。
const { execOnce } = require('./util');

// 全量 video 节点枚举(--list-devices 解析): probeFormats 与 /api/nodes 共用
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

const fourccList = s => (s.match(/'([A-Z0-9]{4})'/g) || []).map(x => x.slice(1, -1));  // 节点全量 fourcc

// ---- media 图发现(参照 rkaiq_3A_server.cpp 枚举法, 不硬编码 /dev/mediaN) ----
// rkaiq 原生: 遍历 /dev/media0..15, 图内找齐 rkisp 实体集(mainpath/params/stats/isp-subdev)
// 才认有效 ISP 图, CIF-only 图跳过, sensor 由拓扑反查。JS 等价: 一次 shell 遍历各图
// -p 的实体/节点行 → 定位 sensor 图(含 m??_f_* sensor + rkcif)与 ISP 图(含 mainpath,
// 顺带取其 video 节点)。板上通常 media0=rkcif 图 / media1=rkisp 图, 但编号无保证。
// VCM: 同图内 m??_f_* 且非 sensor 本体、有 subdev 节点(sensor/VCM 同前缀, 以 pads
// 区分: sensor 有源极 pad, VCM 0 pad)。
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
  const res = { cif: null, isp: null, vcm: null };
  for (const g of Object.values(graphs)) {
    const sensor = g.entities.find(x => /^m\d{2}_[fb]_/.test(x) && g.pads[x] >= 1);
    if (sensor && g.entities.some(x => /^rkcif/.test(x)) && !res.cif) {
      res.cif = { media: Object.keys(graphs).find(k => graphs[k] === g), sensor,
                  sensorNode: g.nodes[sensor] || null };   // 实体→subdev 节点(直控面板用)
      const vcmEnt = g.entities.find(x => /^m\d{2}_f_/.test(x) && x !== sensor && g.nodes[x]);
      if (vcmEnt) res.vcm = { entity: vcmEnt, node: g.nodes[vcmEnt] };  // 对焦马达(独立 subdev)
    }
    if (g.nodes['rkisp_mainpath'] && !res.isp)
      res.isp = { media: Object.keys(graphs).find(k => graphs[k] === g),
                  mainpath: g.nodes['rkisp_mainpath'] };
  }
  return res;
}
const cifMedia = media => (media && media.cif && media.cif.media) || '/dev/media0';

// 枚举可选格式(读板判断, 不硬编码):
//   RAW 直解: rkcif 首节点, 驱动报 RG10/BA10/... (拉流用非紧凑 RG10U)
//   ISP 出图: rkisp_mainpath 首节点, 驱动报 NV12
async function probeFormats(conn, devs, mainpathDev, size) {
  const out = [];
  const find = async (re) => {
    const s = devs.find(x => re.test(x.name) && x.nodes.length);
    if (!s) return null;
    const fmts = await execOnce(conn, `v4l2-ctl -d ${s.nodes[0]} --list-formats`);
    return { dev: s.nodes[0], fmts };
  };
  const cif = await find(/rkcif/);
  if (cif) {
    const fourcc = (cif.fmts.match(/'((?:RG|BA|GB|BG)10)'/) || [])[1];  // 首个 bayer fourcc
    if (fourcc) out.push({ id: `${fourcc}U`, kind: 'raw', dev: cif.dev,
                           w: size.w, h: size.h, label: 'Sensor', fourccs: fourccList(cif.fmts) });
  }
  // mainpath: 图发现(rkaiq 枚举法)优先, 回落 --list-devices 首节点
  const mpDev = mainpathDev || ((devs.find(x => /mainpath/.test(x.name) && x.nodes.length) || {}).nodes || [])[0];
  if (mpDev) {
    const fmts = await execOnce(conn, `v4l2-ctl -d ${mpDev} --list-formats`);
    if (/'NV12'/.test(fmts)) {
      out.push({ id: 'NV12', kind: 'nv12', dev: mpDev,
                 w: size.w, h: size.h, label: 'ISP', fourccs: fourccList(fmts) });
    }
  }
  return out;
}

// RAW 非紧凑布局: rkcif 调试用 sysfs(幂等; 重启后需重设, 否则解出来是 compact 错位流)
async function ensureUnpacked(conn) {
  await execOnce(conn,
    'P=$(ls /sys/devices/platform/*/compact_test 2>/dev/null | head -1); '
    + '[ -n "$P" ] && echo 0 0 0 0 > $P || true');
}

// ---- sensor 模式表探测(/api/modes 数据源) ----
// 常规枚举 v4l2-ctl --list-subdev-framesizes 在 v4l2-ctl 1.32(streams API 协商)×
// vendor 6.1 内核组合上是废的(实测)——改用最近邻梯子: 逐档 set→get 回读落点, 去重
// 即模式表(驱动按最近邻匹配, 实证: 请求 2304 落 1920)。仅在无流窗口(连接时)探测,
// 探完恢复原档。fps 取 pad interval(如 10000/1200000 → 120fps)。
const MODE_LADDER = ['640x360', '1280x720', '1536x864', '1920x1080', '2304x1296', '2560x1440',
                     '2880x1620', '3264x2448', '3840x2160', '4608x2592', '6144x4096'];
async function probeModes(conn, media, entity) {
  const dev = cifMedia(media);
  const wasLine = await execOnce(conn, `media-ctl -d ${dev} --get-v4l2 '"${entity}":0[fmt]' 2>/dev/null`);
  const was = wasLine.match(/fmt:(\S+)\/(\d+x\d+)/);
  const code = was ? was[1] : 'SRGGB10_1X10';
  const seen = new Map();
  for (const wh of MODE_LADDER) {
    await execOnce(conn, `media-ctl -d ${dev} --set-v4l2 '"${entity}":0[fmt:${code}/${wh}]' 2>/dev/null`);
    const cur = await execOnce(conn, `media-ctl -d ${dev} --get-v4l2 '"${entity}":0[fmt]' 2>/dev/null`);
    const m = cur.match(/(\d+)x(\d+)@(\d+)\/(\d+)/);
    if (!m) continue;
    const size = `${m[1]}x${m[2]}`;
    if (!seen.has(size)) seen.set(size, { size, w: +m[1], h: +m[2], fps: Math.round(m[4] / m[3]) });
  }
  if (was) await execOnce(conn, `media-ctl -d ${dev} --set-v4l2 '"${entity}":0[fmt:${code}/${was[2]}]' 2>/dev/null`);
  return [...seen.values()].sort((a, b) => a.w * a.h - b.w * b.h);
}

// sensor 实体名: media 拓扑扫描兜底(图发现 cif.sensor 之外时的第二来源)
async function sensorEntityOf(conn, media) {
  const ent = await execOnce(conn,
    `media-ctl -d ${cifMedia(media)} -p 2>/dev/null | grep -oE 'm[0-9]{2}_f_[a-zA-Z0-9_]+ [0-9]+-[0-9a-f]+' | head -1`);
  return ent.trim() || null;
}

// 全量 video 节点清单 + 实时占用: fourcc 懒探测(结果写回 fmtsCache 供下次直取),
// fuser 只读查打开者。注意 rkaiq_3A_server 常驻打开多个节点属 prepare 常态
// (open≠streaming, 可共存); 真正的 EBUSY 冲突 = 节点上有"别家的 v4l2-ctl"。
async function enumNodes(conn, devs, fmtsCache) {
  for (const s of devs) for (const d of s.nodes) {
    if (fmtsCache[d]) continue;
    try { fmtsCache[d] = fourccList(await execOnce(conn,
      `v4l2-ctl -d ${d} --list-formats 2>/dev/null`, 15000)); }
    catch { fmtsCache[d] = []; }
  }
  let busyOut = '';
  try { busyOut = await execOnce(conn,
    'for d in /dev/video*; do p=$(fuser $d 2>/dev/null); [ -n "$p" ] && echo "$d $p"; done; true', 15000); } catch {}
  const holders = {};
  for (const ln of busyOut.split('\n').map(x => x.trim()).filter(Boolean)) {
    const [d, ...pids] = ln.split(/\s+/);
    if (d && pids.length) holders[d] = pids;
  }
  const pids = [...new Set(Object.values(holders).flat())];
  let psOut = '';
  if (pids.length) { try { psOut = await execOnce(conn,
    `ps -o pid=,comm= -p ${pids.join(',')} 2>/dev/null; true`); } catch {} }
  const cmdOf = {};
  for (const ln of psOut.split('\n').map(x => x.trim()).filter(Boolean)) {
    const mm = ln.match(/^(\d+)\s+(.*)$/); if (mm) cmdOf[mm[1]] = mm[2];
  }
  return devs.flatMap(s => s.nodes.map(d => ({
    dev: d, group: s.name, fourccs: fmtsCache[d] || [],
    holders: (holders[d] || []).map(p => ({ pid: p, cmd: cmdOf[p] || '?' })) })));
}

// sensor/VCM subdev 控件枚举(v4l2-ctl -L, 含菜单项): 直控面板数据源。
// 可写 int → 滑块; 可写 menu(如 test_pattern) → 下拉; bool → 勾选; 只读 → 底部行。
// 范围段可选: flags=grabbed 的 bool 行(如 flip)没有 min/max/step。
async function enumSubdevCtrls(conn, dev) {
  const out = await execOnce(conn, `v4l2-ctl -d ${dev} -L 2>/dev/null`, 10000);
  const ctrls = [];
  let cur = null;
  for (const ln of out.split('\n')) {
    const mi = ln.match(/^\s+(\d+): (.+)$/);            // 菜单项行(缩进 "0: Disabled")
    if (mi && cur && /menu/.test(cur.type)) {
      (cur.items = cur.items || []).push({ i: +mi[1], s: mi[2].trim() });
      continue;
    }
    const m = ln.match(/^\s*([a-zA-Z0-9_]+)\s+0x[0-9a-f]+ \((\w+)\)\s*:\s*(?:min=(-?\d+)\s+max=(-?\d+)(?:\s+step=(\d+))?\s+)?default=(-?\d+)\s+value=(-?\d+)(.*)$/);
    if (m) {
      cur = { name: m[1], type: m[2],
              min: m[3] !== undefined ? +m[3] : 0, max: m[4] !== undefined ? +m[4] : (m[2] === 'bool' ? 1 : 0),
              step: +(m[5] || 1), def: +m[6], value: +m[7],
              ro: /read-only/.test(m[8]), grabbed: /grabbed/.test(m[8]) };
      ctrls.push(cur);
    }
  }
  return ctrls;
}

module.exports = { enumVideoDevs, fourccList, probeMedia, cifMedia, probeFormats,
                   ensureUnpacked, probeModes, sensorEntityOf, enumSubdevCtrls, enumNodes };
