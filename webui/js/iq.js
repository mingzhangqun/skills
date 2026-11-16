'use strict';
// iq.js — 板上 IQ 状态探测: 当前加载文件(3A 日志回溯) + /etc/iqfiles 清单 + 全量 json(严格结构镜像源)
//   数据源=文件本身(部署→重启 3A 后引擎内存≡文件; unix socket readiq 通道本板有 READ 崩溃前科, 不碰——3A 零操作)
//   /api/iq/save 编辑写回: patch 内存全量 json → sftp 原地覆盖(先 .bak-MMDD 备份); 重启 3A 才生效
const { execOnce } = require('./util');

// sftp 整文件写(覆盖路径须先备份)
const sftpWrite = (conn, path, data) => new Promise((res, rej) =>
  conn.sftp((e, sftp) => e ? rej(e)
    : sftp.writeFile(path, data, err => { try { sftp.end(); } catch {}
                                            err ? rej(err) : res(); })));

// 3A 加载记录回溯链: systemd journalctl → dmesg → buildroot logread → /var/log/messages
//   命中行形如: ... rkaiq_3A_server[921]: XCORE:K:cid[0] rk_aiq_uapi2_sysctl_init success. iq:/etc/iqfiles//xxx.json
//   uapi2\? 兼容 v1(uapi)/v2(uapi2) 命名; 取尾 8 行=多 cam 各 cid 一行, JS 侧按 cid 选(无 cid 标记的旧行回落末行)
const IQ_LOG_CMD =
  '{ journalctl -b 0 --no-pager 2>/dev/null; dmesg 2>/dev/null; logread 2>/dev/null;' +
  '  tail -n 500 /var/log/messages 2>/dev/null; }' +
  " | grep 'rk_aiq_uapi2\\?_sysctl_init' | tail -8";

// 探测入口: 日志回溯 + 目录清单 + 加载文件解析(读板三跳, 全只读; xml/bin 只报文件名)
async function probeIq(conn, cid = 0) {
  const out = { files: [], loaded: null, note: null };
  const [ls, log] = await Promise.all([
    execOnce(conn, 'ls -1 /etc/iqfiles/ 2>/dev/null', 10000),
    execOnce(conn, IQ_LOG_CMD, 20000),
  ]);
  const lines = log.split('\n').map(s => s.trim()).filter(Boolean);
  const line = lines.filter(l => l.includes(`cid[${cid}]`)).pop() || lines[lines.length - 1] || '';
  out.files = ls.split('\n').map(x => x.trim())
    .filter(x => x && !/\.bak/.test(x));               // 备份残留不计
  const m = line.match(/iq:\s*(\S+)/);
  if (!m) { out.note = 'no load record in 3A log (rotated?)'; return out; }
  out.loaded = m[1];
  if (!/\.json$/.test(out.loaded)) { out.note = 'not a json IQ file (xml/bin?), name only'; return out; }
  const raw = await execOnce(conn, `cat ${out.loaded}`, 30000);
  try {
    const j = JSON.parse(raw);
    // 编辑源=整个 json(严格结构镜像, 不做任何裁剪/投影; *_len/null/空数组由前端只读展示)
    out.raw = j;
    // 写回支撑(服务端留驻): full=全量 json; roots 键→json 路径——顶层件直挂, 场景内模块带场景前缀
    // (normal/ae_calib, hdr/ae_calib —— 避免跨场景同名模块在 patch 键上相撞)
    out.full = j;
    out.roots = { product_info: ['product_info'], module_calib: ['module_calib'],
                  sys_static_cfg: ['sys_static_cfg'], sensor_calib: ['sensor_calib'],
                  main_scene: ['main_scene'] };
    (j.main_scene || []).forEach((sc, i) => (sc.sub_scene || []).forEach((ss, k) => {
      const isp = Object.keys(ss).find(x => /^scene_isp/.test(x));
      if (!isp) return;
      for (const m of Object.keys(ss[isp] || {}))
        out.roots[`${sc.name}/${m}`] = ['main_scene', i, 'sub_scene', k, isp, m];
    }));
  }
  catch (e) { out.note = `json parse failed: ${e.message}`; }
  return out;
}

// 按模块根+叶路径导航到叶的父节点(applyPatches 与 /api/iq/apply 的老值读取共用)
function nodeAt(json, roots, module, path) {
  let node = json;
  for (const seg of roots[module]) node = node[seg];
  for (let i = 0; i < path.length - 1; i++) {
    node = node[path[i]];
    if (node === undefined || node === null) throw Error(`bad path ${path.join('.')}`);
  }
  return node;
}

// 补丁应用(编辑写回第一步): 按模块根路径+叶路径导航赋值; 类型/数组长度对不上=客户端错, 整单拒绝
function applyPatches(json, roots, patches) {
  for (const p of patches) {
    if (!roots[p.module]) throw Error(`unknown module ${p.module}`);
    const node = nodeAt(json, roots, p.module, p.path);
    const leaf = p.path[p.path.length - 1];
    const orig = node[leaf];
    if (orig === undefined) throw Error(`no field ${p.path.join('.')}`);
    let v = p.value;
    if (typeof orig === 'number' && typeof v !== 'number') v = +v;   // 数值从输入框来的是串
    if (typeof v === 'number' && Number.isNaN(v))
      throw Error(`not a number at ${p.path.join('.')}`);            // +'yes'=NaN 会序列化成 null 毁文件, 必须拦
    if (Array.isArray(orig) !== Array.isArray(v)
        || (!Array.isArray(orig) && typeof orig !== typeof v))
      throw Error(`type mismatch at ${p.path.join('.')}: want ${Array.isArray(orig) ? 'array' : typeof orig}`);
    if (Array.isArray(orig) && orig.length !== v.length)
      throw Error(`array length changed at ${p.path.join('.')}: ${orig.length} vs ${v.length}`);
    node[leaf] = v;
  }
}

module.exports = { probeIq, applyPatches, nodeAt, sftpWrite };
