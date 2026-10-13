'use strict';
// decode.js — RG10U 非紧凑 RAW10 → RGB 解码(纯 typed array, 输出 buffer 调用方复用免 GC 压力)
// 布局: 16bit/px 低 10 位有效, 2x2 RGGB quad; stride 偶数可整体按 u16 视图索引

// 半分辨率: 每 quad 出 1 像素(主预览路径)
function rg10uHalf(srcBuf, w, h, stride, out) {
  const qw = w >> 1, qh = h >> 1;
  if (!out) out = Buffer.allocUnsafe(qw * qh * 3);
  const u16 = new Uint16Array(srcBuf.buffer, srcBuf.byteOffset, srcBuf.byteLength >> 1);
  const spw = stride >> 1;                      // 每行 u16 数
  let p = 0;
  for (let y = 0; y < qh; y++) {
    const r0 = (y * 2) * spw, r1 = r0 + spw;    // quad 上下两行
    for (let x = 0; x < qw; x++, p += 3) {
      const c = x * 2;
      out[p]     = u16[r0 + c] >> 2;                             // R (0,0)
      out[p + 1] = (u16[r0 + c + 1] + u16[r1 + c]) >> 3;         // G = (Gr+GB)/2
      out[p + 2] = u16[r1 + c + 1] >> 2;                         // B (1,1)
    }
  }
  return out;
}

module.exports = { rg10uHalf };
