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

// sysfs 枚举 video 节点 → 平铺清单 {node, entity, plat}
//   不用 v4l2-ctl --list-devices: 它走 media 图开全部 subdev → 触发 sensor s_power 上电,
//   imx219 冷启撞 regulator 使能延迟实测 +10.4s 且每次都付(rk3576 devkit 板测, 连接必超时);
//   sysfs 直读零功耗扰动。entity=sysfs name(实体名), plat=device 链接的平台名(rkcif-mipi-lvds)
async function enumVideoDevs(conn) {
  const out = await execOnce(conn,
    'for d in /sys/class/video4linux/video*; do '
    + 'echo "$(basename $d)|$(cat $d/name)|$(basename $(readlink -f $d/device))"; done');
  return out.split('\n').map(ln => {
    const m = ln.trim().match(/^(video\d+)\|(.+)\|(\S+)$/);
    return m ? { node: `/dev/${m[1]}`, entity: m[2], plat: m[3] } : null;
  }).filter(Boolean);
}

// 遍历 /dev/media* 拓扑: 收集全部 sensor 图(m??_[fb]_* + rkcif), 按 cam 序号选一颗;
//   顺带: VCM 节点 + cif→isp 配对(isp 图内含 cif 控制器 entity 名) → isp 媒体设备/mainpath/cid(IQ 对齐用)
//   devs=enumVideoDevs 结果(图内 entity 不含控制器名, 借组名"rkcif (platform:xxx)"反查平台名)
async function probeMedia(conn, cam = 0, devs = []) {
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
  const byMedia = Object.keys(graphs).sort((a, b) => +a.match(/\d+/)[0] - +b.match(/\d+/)[0]);
  const cifGraphs = byMedia.map(m => {
    const g = graphs[m];
    const sensor = g.entities.find(x => /^m\d{2}_[fb]_/.test(x) && g.pads[x] >= 1);
    if (!(sensor && g.entities.some(x => /^rkcif/.test(x)))) return null;
    return { media: m, sensor, sensorNode: g.nodes[sensor] || null, g };
  }).filter(Boolean);
  if (cam >= cifGraphs.length)
    throw Error(`camera index ${cam} out of range (board has ${cifGraphs.length} sensor graph(s))`);
  const sel = cifGraphs[cam];
  const res = { cif: { media: sel.media, sensor: sel.sensor, sensorNode: sel.sensorNode,
                       videoNode: sel.g.nodes['stream_cif_mipi_id0']
                                  || Object.values(sel.g.nodes).find(n => /\/video\d+$/.test(n)) || null },
                vcm: null, cams: cifGraphs.length, isp: null };
  // VCM 实体: [fb] 前缀均可(rk3576 devkit 实测有 m00_b_dw9800w); 0 pad 无链路, 靠 node+异于 sensor 识别
  const vcmEnt = sel.g.entities.find(x => /^m\d{2}_[fb]_/.test(x) && x !== sel.sensor && sel.g.nodes[x]);
  if (vcmEnt) res.vcm = { entity: vcmEnt, node: sel.g.nodes[vcmEnt] };
  // isp 配对: 平台名(cif video 节点的 device 链接) == 某 rkisp 图内的 rkcif entity 名
  const ispGraphs = byMedia.map(m => [m, graphs[m]])
    .filter(([, g]) => g.entities.some(x => /^rkisp/.test(x)));
  const plat = (devs.find(d => d.node === res.cif.videoNode) || {}).plat || '';
  res.cif.plat = plat || null;                        // 本图 rkcif 控制器 platform 名(compact_test 归属)
  const pair = plat && ispGraphs.find(([, g]) => g.entities.includes(plat));
  if (pair) res.isp = { media: pair[0], mainpath: pair[1].nodes['rkisp_mainpath'] || null,
                        cid: ispGraphs.findIndex(x => x[0] === pair[0]) };
  else if (ispGraphs.length)                        // 配对不上兜底: 首 rkisp 图(历史单图行为, cid=0)
    res.isp = { media: ispGraphs[0][0], mainpath: ispGraphs[0][1].nodes['rkisp_mainpath'] || null,
                cid: 0, fallback: true };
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
//   videoNode=本 cam 图的 video 节点(多 cam 选图; 缺省历史行为=首 rkcif 组首节点)
async function probeFormats(conn, devs, videoNode) {
  const dev = videoNode || (devs.find(d => /^rkcif/.test(d.plat)) || {}).node;
  if (!dev) return null;
  const fmts = await execOnce(conn, `v4l2-ctl -d ${dev} --list-formats`);
  // 10/12bit 走非紧凑(id 带 U 后缀, 2B/采样); 8bit 无紧凑概念(1B, 无 U)
  let fourcc = null;
  for (const re of [/'((?:RG|BA|GB|BG)12)'/, /'((?:RG|BA|GB|BG)10)'/, /'((?:RGGB|GRBG|GBRG|BA81))'/]) {
    const m = fmts.match(re);
    if (m) { fourcc = m[1]; break; }
  }
  if (!fourcc) return null;
  return { id: /(?:10|12)$/.test(fourcc) ? `${fourcc}U` : fourcc, dev, w: 0, h: 0 };
}

// ISP 通路: rkisp mainpath 首节点 + NV12(尺寸由档位回读定, 此处只发现节点/格式)
//   isp=probeMedia 配对结果(多 cam 各配各的 mainpath; 缺省历史行为=首 rkisp_mainpath 组)
async function probeIspFmt(conn, devs, isp) {
  const dev = (isp && isp.mainpath)
           || (devs.find(d => d.entity === 'rkisp_mainpath') || {}).node;
  if (!dev) return null;
  const fmts = await execOnce(conn, `v4l2-ctl -d ${dev} --list-formats`);
  return /'NV12'/.test(fmts) ? { id: 'NV12', dev, w: 0, h: 0 } : null;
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

// 非紧凑布局: 本 cam 图所在 rkcif 控制器 compact_test 写 0(幂等, 重启后需重设)
//   只写自己的控制器——流活跃中改写其他控制器会打断其流(rk3576 双实例并发实测);
//   plat 缺省兜底=首控制器(历史单 cam 行为)
async function ensureUnpacked(conn, plat) {
  await execOnce(conn, plat
    ? `echo 0 0 0 0 > /sys/devices/platform/${plat}/compact_test; true`
    : 'P=$(ls /sys/devices/platform/*/compact_test 2>/dev/null | head -1); '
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
