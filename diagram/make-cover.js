// CASE-STUDY 封面生成器：左侧标题文字区(SVG) + 右侧 raw/isp 双源实拍(sharp 合成)
// 用法: node make-cover.js   (依赖 webui/js/node_modules 的 sharp)
const sharp = require('../webui/js/node_modules/sharp');
const path = require('path');

const W = 1920, H = 640;
// 配色沿用 rk-camera-journey.svg：深底 slate + cyan/emerald/amber 强调
const C = {
  bg: '#0b1220', grid: '#1e293b', panel: '#0f172a', bar: '#16213a',
  border: '#334155', title: '#f8fafc', sub: '#cbd5e1', dim: '#94a3b8', faint: '#64748b',
  cyan: '#22d3ee', emerald: '#34d399', amber: '#fbbf24',
};
const ZH = "'Noto Sans CJK SC', 'WenQuanYi Micro Hei', sans-serif";

// 右侧截图卡：x / 标签 / 标签色
const CARDS = [
  { x: 760,  img: '../rk-camera/img/raw.png', label: 'Sensor 源 · RAW 直解',        color: C.cyan },
  { x: 1338, img: '../rk-camera/img/isp.png', label: 'ISP 源 · 引擎画面 + IQ 热调', color: C.emerald },
];
const CARD_Y = 88, CARD_W = 510, CARD_H = 460, SHOT_W = 490, SHOT_X_OFF = 10, SHOT_Y = 140;

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <defs>
    <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M 40 0 L 0 0 0 40" fill="none" stroke="${C.grid}" stroke-width="0.5" opacity="0.55"/>
    </pattern>
    <marker id="arrow-cyan" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="${C.cyan}"/>
    </marker>
  </defs>

  <rect width="${W}" height="${H}" fill="${C.bg}"/>
  <rect width="${W}" height="${H}" fill="url(#grid)"/>

  <!-- 左列：标签 pill -->
  <rect x="72" y="70" width="372" height="42" rx="21" fill="rgba(34,211,238,0.08)" stroke="${C.cyan}" stroke-opacity="0.7"/>
  <text x="258" y="98" text-anchor="middle" font-family="${ZH}" font-size="19" letter-spacing="2" fill="${C.cyan}">提效案例 · CLAUDE CODE SKILL</text>

  <!-- 标题 -->
  <text x="72" y="192" font-family="${ZH}" font-size="50" font-weight="700" fill="${C.title}">AI 驱动 Rockchip camera</text>
  <text x="72" y="258" font-family="${ZH}" font-size="50" font-weight="700" fill="${C.title}">点亮与 <tspan fill="${C.cyan}">ISP 图像调优</tspan></text>
  <rect x="72" y="286" width="150" height="5" rx="2" fill="${C.cyan}"/>
  <text x="72" y="338" font-family="${ZH}" font-size="27" fill="${C.sub}">点亮 → 出图 → 调优，板子不出门</text>

  <line x1="72" y1="384" x2="660" y2="384" stroke="${C.grid}"/>

  <!-- 实测数字 -->
  <g font-family="'Noto Sans Mono CJK SC', monospace" font-size="30" font-weight="700">
    <text x="72"  y="436" fill="${C.amber}">500 ms</text>
    <text x="72"  y="494" fill="${C.cyan}">27.5+ fps</text>
    <text x="72"  y="552" fill="${C.emerald}">周 → 分钟</text>
  </g>
  <g font-family="${ZH}" font-size="21" fill="${C.dim}">
    <text x="300" y="432">Live 改参即热生效，免重启</text>
    <text x="300" y="490">双源预览吞吐（1536 档，千兆线速）</text>
    <text x="300" y="548">单轮画质调优迭代周期（原以快递为单位）</text>
  </g>

  <text x="72" y="608" font-family="${ZH}" font-size="19" fill="${C.faint}">RK3588 devkit + imx708 · 实机实测数据</text>

  <!-- 右列：双源截图卡 -->
  ${CARDS.map(({x, label, color}) => `
  <rect x="${x}" y="${CARD_Y}" width="${CARD_W}" height="${CARD_H}" rx="14" fill="${C.panel}" stroke="${C.border}"/>
  <rect x="${x + SHOT_X_OFF}" y="${CARD_Y + 8}" width="${SHOT_W}" height="36" rx="8" fill="${C.bar}"/>
  <text x="${x + SHOT_X_OFF + SHOT_W / 2}" y="${CARD_Y + 33}" text-anchor="middle" font-family="${ZH}" font-size="20" font-weight="500" fill="${color}">${label}</text>`).join('')}

  <!-- 卡间箭头：sensor 层 → ISP 层 -->
  <line x1="1280" y1="318" x2="1324" y2="318" stroke="${C.cyan}" stroke-width="3" marker-end="url(#arrow-cyan)"/>

  <text x="1304" y="590" text-anchor="middle" font-family="${ZH}" font-size="19" fill="${C.faint}">webui 控制台双源预览 · 真实板卡实拍</text>
</svg>`;

(async () => {
  const shots = await Promise.all(CARDS.map(({img}) =>
    sharp(path.resolve(__dirname, img)).resize({ width: SHOT_W }).png().toBuffer()));
  await sharp(Buffer.from(svg))
    .composite(shots.map((input, i) => ({ input, left: CARDS[i].x + SHOT_X_OFF, top: SHOT_Y })))
    .png()
    .toFile(path.resolve(__dirname, 'case-study-cover.png'));
  console.log('done: diagram/case-study-cover.png');
})().catch((e) => { console.error(e); process.exit(1); });
