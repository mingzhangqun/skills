'use strict';
// iq.js — 板上 IQ 状态探测: 当前加载文件(3A 日志回溯) + /etc/iqfiles 清单 + json 六模块关键参数
//   数据源=文件本身(部署→重启 3A 后引擎内存≡文件; unix socket readiq 通道本板有 READ 崩溃前科, 不碰——3A 零操作)
//   /api/iq/save 编辑写回: patch 内存全量 json → sftp 原地覆盖(先 .bak-MMDD 备份); 重启 3A 才生效
const { execOnce } = require('./util');

// sftp 整文件写(覆盖路径须先备份)
const sftpWrite = (conn, path, data) => new Promise((res, rej) =>
  conn.sftp((e, sftp) => e ? rej(e)
    : sftp.writeFile(path, data, err => { try { sftp.end(); } catch {}
                                            err ? rej(err) : res(); })));

// 3A 加载记录回溯链: systemd journalctl(先人读格式后 unix 时间戳格式, unix 版胜出供比对) →
// dmesg → buildroot logread → /var/log/messages
//   命中行形如: ... rkaiq_3A_server[921]: XCORE:K:cid[0] rk_aiq_uapi_sysctl_init success. iq:/etc/iqfiles//xxx.json
//   short-unix 版首字段为加载时刻 epoch
const IQ_LOG_CMD =
  '{ journalctl -b 0 --no-pager 2>/dev/null; journalctl -b 0 --no-pager -o short-unix 2>/dev/null;' +
  '  dmesg 2>/dev/null; logread 2>/dev/null; tail -n 500 /var/log/messages 2>/dev/null; }' +
  ' | grep rk_aiq_uapi_sysctl_init | tail -1';

// 六模块关键参数提炼(亮度链 sensor_calib+AE, 颜色链 BLC/AWB/CCM/Gamma; 语义见
// rk-isp-tune/references/iq-json-key-params.md)。字段缺失一律静默降级(不同 sensor/代际 json 字段有出入)。
function iqDigest(j) {
  const sub = j.main_scene && j.main_scene[0] && j.main_scene[0].sub_scene && j.main_scene[0].sub_scene[0];
  const ispKey = sub && Object.keys(sub).find(k => /^scene_isp/.test(k));   // 代际键自动识别(30/39/…)
  const s = (sub && sub[ispKey]) || {};
  const sc = j.sensor_calib || {};
  const gs = sc.CISGainSet || {};
  const ae = s.ae_calib || {};
  const cc = ae.CommCtrl || {};
  const la = ae.LinearAeCtrl || {};
  const af = cc.AecAntiFlicker || {};
  const bd = ((s.ablc_calib || {}).BlcTuningPara || {}).BLC_Data || {};
  const blcEn = ((s.ablc_calib || {}).BlcTuningPara || {}).enable;
  const wb = s.wb_v21 || {};
  const mg = ((wb.manualPara || {}).cfg || {}).mwbGain;
  const ccm = s.ccm_calib || {};
  const g = (s.agamma_calib_v11 || s.agamma_calib_v12 || s.agamma_calib_v10 || {}).GammaTuningPara || {};
  const hs = sc.CISHdrSet || {};
  const eu = (sc.CISExpUpdate || {}).Linear || {};
  const rng = r => r && r.Min !== undefined ? `${r.Min}~${r.Max}x` : '';
  const tail = (v, p) => typeof v === 'string' ? v.replace(p, '') : '';
  return {
    chip: (j.product_info || {}).chip_name,
    scenes: (j.main_scene || []).map(x => `${x.name}/${(x.sub_scene || []).map(y => y.name).join('+')}`),
    sensor: {
      res: sc.resolution ? `${sc.resolution.width}x${sc.resolution.height}` : '',
      gainMode: tail((sc.Gain2Reg || {}).GainMode, 'EXPGAIN_MODE_'),
      again: rng(gs.CISAgainRange), dgain: rng(gs.CISDgainRange),
      delay: eu.time_update !== undefined ? `${eu.time_update}/${eu.gain_update}fr` : '',
      minFps: sc.CISMinFps,
      hdr: hs.hdr_en ? `${tail(hs.line_mode, 'RKAIQ_SENSOR_HDR_MODE_')} ${tail(hs.hdr_mode, 'RK_AIQ_ISP_HDR_MODE_')}` : 'off',
    },
    ae: {
      enable: cc.Enable, op: tail(cc.AecOpType, 'RK_AIQ_OP_MODE_'),
      flicker: af.enable ? (af.Frequency || '').match(/\d+HZ/)[0] + ' ' + tail(af.Mode, 'AECV2_ANTIFLICKER_') : 'off',
      damp: cc.AecSpeed ? `${cc.AecSpeed.DampOver}/${cc.AecSpeed.DampUnder}` : '',
      route: la.Route ? `t[${(la.Route.TimeDot || []).join(',')}] g[${(la.Route.GainDot || []).join(',')}]`
                      : (la.Route === null ? '' : ''),
      setpoint: la.DySetpoint ? `[${(la.DySetpoint.DySetpoint || []).join(',')}]@e[${(la.DySetpoint.ExpLevel || []).join(',')}]` : '',
      init: la.InitExp ? `${la.InitExp.InitTimeValue}s ${la.InitExp.InitGainValue}x` : '',
      tol: la.ToleranceIn !== undefined ? `${la.ToleranceIn}/${la.ToleranceOut}%` : '',
    },
    blc: {
      enable: blcEn,
      v: bd.R_Channel ? `R${bd.R_Channel[0]} Gr${bd.Gr_Channel[0]} Gb${bd.Gb_Channel[0]} B${bd.B_Channel[0]}(${(bd.ISO || []).length} ISO)` : '',
    },
    wb: { mode: tail((wb.control || {}).mode, 'CALIB_WB_MODE_'),
          manual: Array.isArray(mg) ? mg.map(x => +(+x).toFixed(2)).join('/') : '' },
    ccm: { enable: (ccm.control || {}).enable, n: (ccm.TuningPara || {}).matrixAll_len },
    gamma: { en: g.Gamma_en, offset: g.Gamma_out_offset,
             pts: Array.isArray(g.Gamma_curve) ? g.Gamma_curve.length : 0 },
    algosOff: ((j.sys_static_cfg || {}).algoSwitch || {}).disable_algos,
  };
}

// 探测入口: 日志回溯 + 目录清单 + 加载文件解析(读板三跳, 全只读; xml/bin 只报文件名)
async function probeIq(conn) {
  const out = { files: [], loaded: null, line: null, digest: null, note: null };
  const [ls, line] = await Promise.all([
    execOnce(conn, 'ls -1 /etc/iqfiles/ 2>/dev/null', 10000),
    execOnce(conn, IQ_LOG_CMD, 20000),
  ]);
  out.files = ls.split('\n').map(x => x.trim())
    .filter(x => x && !/\.bak/.test(x));               // 备份残留不计
  out.line = line.trim();
  const m = line.match(/iq:\s*(\S+)/);
  if (!m) { out.note = 'no load record in 3A log (rotated?)'; return out; }
  out.loaded = m[1];
  // 生效判定素材: 加载时刻(short-unix 行首 epoch, 含小数部分) vs 文件 mtime → stale=文件比最近一次加载新(改了没重启)
  const mE = out.line.match(/^(\d{10})(?:\.\d+)?\s/);
  out.loadEpoch = mE ? +mE[1] : null;
  if (!/\.json$/.test(out.loaded)) { out.note = 'not a json IQ file (xml/bin?), name only'; return out; }
  const mtime = parseInt(await execOnce(conn, `stat -c %Y ${out.loaded} 2>/dev/null`, 10000));
  out.mtime = Number.isFinite(mtime) ? mtime : null;
  out.stale = out.loadEpoch && out.mtime ? out.mtime > out.loadEpoch + 2 : null;   // +2s 写入宽限
  const raw = await execOnce(conn, `cat ${out.loaded}`, 30000);
  try {
    const j = JSON.parse(raw);
    out.digest = iqDigest(j);
    // 分组原文(摘要行点开核对真值/真实路径用): 亮度链=sensor_calib+ae_calib, 颜色链=其余四模块
    const sub = j.main_scene && j.main_scene[0] && j.main_scene[0].sub_scene && j.main_scene[0].sub_scene[0];
    const ispKey = sub && Object.keys(sub).find(k => /^scene_isp/.test(k));
    const s = (sub && sub[ispKey]) || {};
    const agammaKey = Object.keys(s).find(k => /^agamma_calib/.test(k));
    out.raw = { sensor_calib: j.sensor_calib || {}, ae_calib: s.ae_calib || {},
                ablc_calib: s.ablc_calib || {}, wb_v21: s.wb_v21 || {}, ccm_calib: s.ccm_calib || {} };
    if (agammaKey) out.raw[agammaKey] = s[agammaKey];
    // 编辑写回支撑(服务端留驻, 不发给前端): full=全量 json, roots=模块名→json 根路径
    if (ispKey) {
      out.full = j;
      const sceneRoot = ['main_scene', 0, 'sub_scene', 0, ispKey];
      out.roots = { sensor_calib: ['sensor_calib'] };
      for (const m of ['ae_calib', 'ablc_calib', 'wb_v21', 'ccm_calib'])
        out.roots[m] = [...sceneRoot, m];
      if (agammaKey) out.roots[agammaKey] = [...sceneRoot, agammaKey];
    }
  }
  catch (e) { out.note = `json parse failed: ${e.message}`; }
  return out;
}

// 补丁应用(编辑写回第一步): 按模块根路径+叶路径导航赋值; 类型/数组长度对不上=客户端错, 整单拒绝
function applyPatches(json, roots, patches) {
  for (const p of patches) {
    const root = roots[p.module];
    if (!root) throw Error(`unknown module ${p.module}`);
    let node = json;
    for (const seg of root) node = node[seg];
    for (let i = 0; i < p.path.length - 1; i++) {
      node = node[p.path[i]];
      if (node === undefined || node === null) throw Error(`bad path ${p.path.join('.')}`);
    }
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

module.exports = { probeIq, iqDigest, applyPatches, sftpWrite };
