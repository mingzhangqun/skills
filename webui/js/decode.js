'use strict';
// decode.js — 对标 console.py _decode 的 RG10U 快速路径(纯 JS typed array, 无 numpy)
// 非紧凑 RAW10: 16bit/px 低 10 位有效 → u16>>2 → 2x2 quad 合成半分辨率 RGB
// 要点: Uint16Array 视图直接索引(等价 np.frombuffer); 输出 buffer 由调用方复用,
//       避免 JS 每帧 ~3MB 分配的 GC 压力(python 无此忧, JS 必须管)。

function rg10uHalf(srcBuf, w, h, stride, out) {
  const qw = w >> 1, qh = h >> 1;
  if (!out) out = Buffer.allocUnsafe(qw * qh * 3);
  // stride 256 对齐 ⇒ 字节偶数, 可整体按 u16 视图索引
  const u16 = new Uint16Array(srcBuf.buffer, srcBuf.byteOffset, srcBuf.byteLength >> 1);
  const spw = stride >> 1;                      // 每行 u16 数
  let p = 0;
  for (let y = 0; y < qh; y++) {
    const r0 = (y * 2) * spw, r1 = r0 + spw;    // quad 上下两行(rggb)
    for (let x = 0; x < qw; x++, p += 3) {
      const c = x * 2;
      out[p]         = u16[r0 + c]       >> 2;  // R (0,0)
      out[p + 1]     = (u16[r0 + c + 1]  + u16[r1 + c]) >> 3;  // G 均值(10bit 和再移位)
      out[p + 2]     = u16[r1 + c + 1]   >> 2; // B (1,1)
    }
  }
  return out;
}

// NV12(Y 平面 + 交错 UV) → 半分辨率 RGB(2x2 求均值, BT.601 全范围)。
// out 由调用方复用; 手动 clamp(Uint8Array 赋值是回绕不是截断, 必须显式夹)。
function nv12Half(src, w, h, out) {
  const qw = w >> 1, qh = h >> 1, uv0 = w * h;
  let p = 0;
  for (let y = 0; y < qh; y++) {
    const yA = y * 2 * w, yB = yA + w, uvR = uv0 + y * w;
    for (let x = 0; x < qw; x++, p += 3) {
      const c = x * 2;
      const Y = (src[yA + c] + src[yA + c + 1] + src[yB + c] + src[yB + c + 1]) >> 2;
      const u = src[uvR + c] - 128, v = src[uvR + c + 1] - 128;
      let r = Y + 1.403 * v, g = Y - 0.344 * u - 0.714 * v, b = Y + 1.773 * u;
      out[p]         = r < 0 ? 0 : r > 255 ? 255 : r;
      out[p + 1]     = g < 0 ? 0 : g > 255 ? 255 : g;
      out[p + 2]     = b < 0 ? 0 : b > 255 ? 255 : b;
    }
  }
  return out;
}

// 同输入基准测试(与 python _decode 同参数对比用)
function bench(w = 1920, h = 1080, n = 100) {
  const stride = Math.ceil((w * 2) / 256) * 256;
  const src = Buffer.alloc(stride * h);
  for (let i = 0; i < src.length; i += 2) src.writeUInt16LE((i * 37) & 0x3ff, i); // 伪像素
  const out = Buffer.allocUnsafe((w >> 1) * (h >> 1) * 3);
  for (let i = 0; i < 10; i++) rg10uHalf(src, w, h, stride, out);   // 预热 JIT
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) rg10uHalf(src, w, h, stride, out);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / n;
  return { msPerFrame: ms, stride, frameBytes: stride * h };
}

module.exports = { rg10uHalf, nv12Half, bench };
