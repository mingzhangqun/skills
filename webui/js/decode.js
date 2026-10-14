'use strict';
// decode.js — RAW/NV12 → RGB 解码(纯 typed array, 输出 buffer 调用方复用免 GC 压力)

// 半分辨率: 每 quad 出 1 像素(主预览路径); out 由调用方提供并复用
function rg10uHalf(srcBuf, w, h, stride, out) {
  const qw = w >> 1, qh = h >> 1;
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

// NV12 全分辨率(BT.601 limited-range): 连续单 plane, Y 平面 stride×h + UV 交错平面紧随(行距同 stride)。
// 4:2:0 索引: 像素 (x,y) 取色度样本 (x>>1, y>>1)——UV 字节偏移 = (x>>1)×2(=x&~1), 不是 x×2!
// (2026-10-14 用户参考图逐像素对拍抓出的历史 bug: x×2 = 色度 2 倍速横扫, 右半幅读进下一行,
//  颜色系统错位; 分布类统计(均值/值域)对此盲, 只有逐像素对拍能抓)
// 范围: 数据实为 limited(Y16-235/C16-240), 节点 get-fmt 报 Full Range 是谎报(ffmpeg 对拍定论)
function nv12ToRgb(srcBuf, w, h, stride, out) {
  const uvOff = stride * h;
  let p = 0;
  for (let y = 0; y < h; y++) {
    const yRow = y * stride, uvRow = uvOff + (y >> 1) * stride;
    for (let x = 0; x < w; x++, p += 3) {
      const Y = (srcBuf[yRow + x] - 16) * 255 / 219;                    // limited→full
      const c0 = uvRow + ((x >> 1) << 1);                                // 色度样本 x>>1 的字节对
      const U = (srcBuf[c0] - 16) * 255 / 224 - 128;
      const V = (srcBuf[c0 + 1] - 16) * 255 / 224 - 128;
      let r = Y + 1.402 * V,
          g = Y - 0.344136 * U - 0.714136 * V,
          b = Y + 1.772 * U;
      out[p]     = r < 0 ? 0 : r > 255 ? 255 : r;
      out[p + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      out[p + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
  }
  return out;
}

module.exports = { rg10uHalf, nv12ToRgb };
