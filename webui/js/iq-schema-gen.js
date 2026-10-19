'use strict';
// iq-schema-gen.js — 从 rkaiq iq_parser_v2 头文件生成 iq-schema.json(六模块 路径→{r:范围, e:枚举, s:步进})
//   用法: node iq-schema-gen.js <rkaiq-include/iq_parser_v2 目录>   (或设 RKAIQ_IQ_PARSER_V2 环境变量)
//   产出: 同目录 iq-schema.json — webui /api/iq-schema 供前端按模块+路径查元数据(替代手写 IQ_ENUM/IQ_RANGE)
//   解析: typedef struct/enum 块(行扫描配大括号深度); 字段 = `// M4_*_DESC(...)` 注释行 + 下一声明行;
//         数组元素路径用 '#' 通配(前端把数字下标映射为 '#' 再查)。
const fs = require('fs');
const path = require('path');

const DIR = process.argv[2] || process.env.RKAIQ_IQ_PARSER_V2;
if (!DIR || !fs.existsSync(DIR)) {
  console.error('用法: node iq-schema-gen.js <rkaiq>/rkaiq/include/iq_parser_v2  (或 export RKAIQ_IQ_PARSER_V2=...)');
  process.exit(1);
}

// ---- ① 块提取: 按行扫大括号深度, 切出 typedef struct/enum 块 ----
function blocks(text) {
  const lines = text.split('\n');
  const out = [];
  let cur = null, depth = 0;
  for (const line of lines) {
    const st = line.match(/^typedef\s+(struct|enum)\b/);
    if (!cur && st) { cur = { kind: st[1], body: [] }; depth = (line.match(/\{/g) || []).length; continue; }
    if (!cur) continue;
    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
    const close = line.match(/^\}\s*(\w+)\s*;/);
    if (close && depth <= 0) { out.push({ kind: cur.kind, name: close[1], body: cur.body }); cur = null; continue; }
    cur.body.push(line);
  }
  return out;
}

// ---- ② 解析头文件: enum 成员表 + struct 字段表(类型/DESC) ----
const enumMembers = {};                            // C 类型名 → [成员...](去 INVALID/_MAX 边界)
const structs = {};                               // C 类型名 → [{name, ctype, desc}]
const ENUM_ALIAS = { RKAiqOPMode_t: 'rk_aiq_op_mode_t' };   // 头文件间类型别名(定义在 include/common)
const enumOf = t => enumMembers[t] || enumMembers[ENUM_ALIAS[t]];
const files = fs.readdirSync(DIR).filter(x => x.endsWith('.h')).map(x => path.join(DIR, x));
for (const extra of [path.resolve(DIR, '../common/rk_aiq_comm.h')])
  if (fs.existsSync(extra)) files.push(extra);
for (const fp of files) {
  const text = fs.readFileSync(fp, 'utf8');
  for (const b of blocks(text)) {
    if (b.kind === 'enum') {
      const ms = [];
      for (const l of b.body) { const m = l.match(/^\s*([A-Za-z_]\w*)\s*(?:=|,|$)/); if (m) ms.push(m[1]); }
      const real = ms.filter(x => !/INVALID|_MAX$/.test(x));
      if (real.length) enumMembers[b.name] = real;
    } else {
      const fields = [];
      let pend = null;
      for (const l of b.body) {
        const d = l.match(/\/\/\s*M4_(\w*?)DESC\((.*)\)\s*;?\s*$/);   // 部分头文件 DESC 注释带尾分号
        if (d) { pend = d[2]; continue; }
        const decl = l.match(/^\s*([\w]+)\s*\*?\s+(\w+)\s*(\[[^\]]*\])?\s*;/);   // 指针(Type* name)=动态列表
        if (decl && pend !== null) {
          fields.push({ name: decl[2], ctype: decl[1], desc: pend,
                        isArr: !!decl[3] || /\*/.test(l) });
          pend = null;
        }
      }
      if (fields.length) structs[b.name] = fields;
    }
  }
}

// ---- ③ 字段 DESC → 元数据 ----
function fieldMeta(f) {
  const name = (f.desc.match(/^"(\w+)"/) || [])[1];
  if (!name || name !== f.name) return null;      // DESC 名与声明名不符(宏等)不收
  const em = f.desc.match(/^"\w+",\s*"([\w]+)"/); // ENUM: 次参=枚举类型名(STRUCT 的 normal_ui_style 查无 → 自然落空)
  if (em && enumOf(em[1])) return { e: enumOf(em[1]) };
  if (/^"\w+",\s*"[01]"$/.test(f.desc)) return { b: 1 };   // BOOL: 无范围但标记类型(B 阶段校验备料)
  const rm = f.desc.match(/M4_RANGE\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/);
  const dg = f.desc.match(/M4_DIGIT\((\d+)\)/);
  if (rm) { const m = { r: [+rm[1], +rm[2]] };
           if (dg) m.s = Math.pow(10, -+dg[1]);   // DIGIT(n)=n 位小数 → 步进 10^-n
           return m; }
  return null;
}

// ---- ④ 定位六模块根 struct(按内容特征), 打平成 路径→元数据 ----
// 热更新模块前缀(源: RkAiqCore.cpp mapModStrListToEnum——calibTuning 后按模块名前缀通知算法 IQParaUpdate,
// 即 unix socket patch /模块/... 后下一 prepare 周期生效的模块集合; sensor_calib 特判只通知 AE=半热)
const HOT_PREFIXES = ['ae_', 'wb_', 'ablc', 'lut3d', 'adegamma', 'agic_', 'debayer', 'demosaic',
  'amerge', 'merge', 'adrc', 'drc', 'agamma', 'gamma', 'adehaze', 'dehaze', 'adpcc', 'dpc',
  'aldch', 'ldch', 'cproc', 'cp', 'ie', 'lsc', 'bayernr', 'bayer2dnr', 'bayertnr', 'ynr', 'cnr',
  'sharp', 'cac', 'af_', 'gain_', 'csm', 'cgc', 'ccm_', 'yuvme_', 'argbir', 'rgbir', 'ldc'];
// 非调参项路径前缀(模块/前缀 → 原因): 出自 rk-isp-tune iq-json-key-params.md 的分级——
// sensor_calib=datasheet 确认层("确认与 datasheet 一致"而非创意调参)/统计配置=管线配套/
// SyncTest·IrisCtrl=测试与无硬件路径/ccm matrixAll=标定产物("别手搓")。前端只读展示 key:value(不出编辑控件)。
// 产品决策项不在此列: CISMinFps(降帧下限)/CISFlip(装配方向)/AecGridWeight(测光权重)。
const FIXED = {
  'sensor_calib/resolution':            'mode resolution, must match sensor mode (datasheet)',
  'sensor_calib/Gain2Reg':              'vendor gain→register formula (datasheet; Sony = NONLINEAR_DB)',
  'sensor_calib/Time2Reg':              'time↔line-count conversion (generic default, vendor: rarely changed)',
  'sensor_calib/CISGainSet':            'again/dgain range (datasheet; wrong → wrong gain ceiling)',
  'sensor_calib/CISTimeSet':            'exposure line timing (datasheet; wrong → underflow at low exposure)',
  'sensor_calib/CISHdrSet':             'HDR frame mode = hardware capability (datasheet)',
  'sensor_calib/CISDcgSet':             'DCG support = hardware capability (datasheet)',
  'sensor_calib/CISExpUpdate':          'exposure update latency in frames (datasheet; wrong → exposure flicker)',
  'sensor_calib/CISHdrMultSet':         'HDR multi-frame gain register layer (datasheet)',
  'sensor_calib/iso_list':              'ISO step table (calibration companion)',
  'ae_calib/CommCtrl/HistStatsMode':    'histogram stats channel (pipeline companion)',
  'ae_calib/CommCtrl/RawStatsMode':     'RAW stats channel (pipeline companion)',
  'ae_calib/CommCtrl/YRangeMode':       'Y range full/limited (matches sensor bit depth)',
  'ae_calib/CommCtrl/AecWinScale':      'AE stats window (default full)',
  'ae_calib/CommCtrl/AecEnvLvCalib':    'EnvLv calibration coefficient (calibration product)',
  'ae_calib/SyncTest':                  'sync test path (not a product feature)',
  'ae_calib/IrisCtrl':                  'iris control (module has no iris hardware)',
  'wb_v21/autoPara/rgb2TcsPara':        'RGB→TCS colorspace matrix (fixed math)',
  'wb_v21/autoPara/rgb2RotationYuvMat': 'RGB→YUV rotation matrix (fixed math)',
  'wb_v21/autoPara/mainWindow':         'AWB stats window (default full)',
  'wb_v21/autoPara/downScaleMode':      'stats downscale mode (pipeline companion)',
  'wb_v21/autoPara/blkMeasureMode':     'block stats mode (pipeline companion)',
  'ccm_calib/TuningPara/matrixAll':     '3x3 color matrix = calibration product (vendor: don\'t hand-edit; for color cast check AWB/BLC first)',
  'agamma_calib_v11/GammaTuningPara/Gamma_out_segnum': 'curve interpolation type (structural choice)',
};
const ROOT_MARKERS = [
  ['sensor_calib', s => s.some(f => f.name === 'Gain2Reg' && s.some(g => g.name === 'CISGainSet'))],
  ['ae_calib', s => s.some(f => f.name === 'CommCtrl') && s.some(f => f.name === 'LinearAeCtrl')],
  ['ablc_calib', s => s.some(f => f.name === 'BlcTuningPara') && s.some(f => f.name === 'Blc1TuningPara')],
  ['wb_v21', s => s.some(f => f.name === 'manualPara') && s.some(f => f.name === 'autoExtPara')],
  ['ccm_calib', s => s.some(f => f.name === 'lumaCCM') && s.some(f => f.name === 'TuningPara')],
  ['agamma_calib_v11', s => s.some(f => f.name === 'GammaTuningPara')],
];
const out = {};
for (const [mod, test] of ROOT_MARKERS) {
  const cands = Object.keys(structs).filter(n => test(structs[n]));
  if (!cands.length) { console.error(`!! 未找到模块根: ${mod}`); continue; }
  const vsuf = (mod.match(/_v(\d+)/) || [])[1];          // 模块版本后缀 → 优先同版本 struct(wb V20/V21 同特征)
  const rootName = cands.find(n => n.includes(`_V${vsuf}`)) || cands[0];
  const flat = {};
  (function walk(type, prefix) {
    for (const f of structs[type] || []) {
      const meta = fieldMeta(f);
      const p = prefix.concat(f.name).join('/');
      if (meta) { flat[p] = meta; if (f.isArr) flat[p].a = true; }
      if (!meta || !f.isArr) {                    // 结构体字段递归(数组/指针列表: 保留字段名 + '#' 元素层)
        if (structs[f.ctype]) walk(f.ctype, f.isArr ? prefix.concat(f.name, '#') : prefix.concat(f.name));
      }
    }
  })(rootName, []);
  out[mod] = flat;
  console.log(`${mod} ← ${rootName}: ${Object.keys(flat).length} 条路径`);
}

const dest = path.join(__dirname, 'iq-schema.json');
fs.writeFileSync(dest, JSON.stringify({
  _meta: { generated: new Date().toISOString().slice(0, 10),
           source: 'rkaiq include/iq_parser_v2 headers',   // 不落本机路径(脱敏)
           hot_prefixes: HOT_PREFIXES,
           fixed: FIXED,
           enums: Object.keys(enumMembers).length, structs: Object.keys(structs).length },
  ...out,
}));
console.log(`✓ ${dest} (${(fs.statSync(dest).size / 1024).toFixed(1)} KB)`);
