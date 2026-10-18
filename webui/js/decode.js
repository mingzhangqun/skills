'use strict';
// decode.js — RAW/NV12 → RGB 解码(纯 typed array, 输出 buffer 调用方提供并复用免 GC 压力)

// bayer fourcc 表: [每采样字节数, 移到 8bit 的右移, 排列码 0=RGGB 1=BGGR 2=GBRG 3=GRBG]
//   10/12bit 均为 rkcif 非紧凑布局(compact_test=0, 2B/采样, id 带 U 后缀);
//   8bit 无紧凑概念(1B/采样, 无 U)。v4l2 名实倒挂注意: BA10=GRBG、BA81=BGGR。
const RAW_HALF = {
  RG10: [2, 2, 0], BG10: [2, 2, 1], GB10: [2, 2, 2], BA10: [2, 2, 3],
  RG12: [2, 4, 0], BG12: [2, 4, 1], GB12: [2, 4, 2], BA12: [2, 4, 3],
  RGGB: [1, 0, 0], BA81: [1, 0, 1], GBRG: [1, 0, 2], GRBG: [1, 0, 3],
};

// RAW 每采样字节数(probeBpl 期望值/布局校验共用; id 容忍 U 后缀; NV12 非 RAW 返回 0)
function rawBytesPerSample(id) {
  const f = RAW_HALF[String(id).replace(/U$/, '')];
  return f ? f[0] : 0;
}

// 半分辨率: 每 quad 出 1 像素(主预览路径)。RG10 路径与旧 rg10uHalf 位级等价(G 先和后移)
function rawHalf(srcBuf, id, w, h, stride, out) {
  const F = RAW_HALF[String(id).replace(/U$/, '')];
  if (!F) throw Error(`unsupported raw format ${id}`);
  const [B, sh, ord] = F;
  const qw = w >> 1, qh = h >> 1;
  let p = 0;
  if (B === 2) {
    const u16 = new Uint16Array(srcBuf.buffer, srcBuf.byteOffset, srcBuf.byteLength >> 1);
    const spw = stride >> 1;                      // 每行 u16 数
    for (let y = 0; y < qh; y++) {
      const r0 = (y * 2) * spw, r1 = r0 + spw;    // quad 上下两行
      for (let x = 0; x < qw; x++, p += 3) {
        const c = x * 2;
        const c00 = u16[r0 + c], c01 = u16[r0 + c + 1], c10 = u16[r1 + c], c11 = u16[r1 + c + 1];
        let R, G, Bl;
        switch (ord) {
          case 0:  R = c00 >> sh; G = (c01 + c10) >> (sh + 1); Bl = c11 >> sh; break;  // RGGB
          case 1:  R = c11 >> sh; G = (c01 + c10) >> (sh + 1); Bl = c00 >> sh; break;  // BGGR
          case 2:  R = c10 >> sh; G = (c00 + c11) >> (sh + 1); Bl = c01 >> sh; break;  // GBRG
          default: R = c01 >> sh; G = (c00 + c11) >> (sh + 1); Bl = c10 >> sh;         // GRBG
        }
        out[p] = R; out[p + 1] = G; out[p + 2] = Bl;
      }
    }
  } else {
    for (let y = 0; y < qh; y++) {
      const r0 = (y * 2) * stride, r1 = r0 + stride;
      for (let x = 0; x < qw; x++, p += 3) {
        const c = x * 2;
        const c00 = srcBuf[r0 + c], c01 = srcBuf[r0 + c + 1], c10 = srcBuf[r1 + c], c11 = srcBuf[r1 + c + 1];
        let R, G, Bl;
        switch (ord) {
          case 0:  R = c00; G = (c01 + c10) >> 1; Bl = c11; break;
          case 1:  R = c11; G = (c01 + c10) >> 1; Bl = c00; break;
          case 2:  R = c10; G = (c00 + c11) >> 1; Bl = c01; break;
          default: R = c01; G = (c00 + c11) >> 1; Bl = c10;
        }
        out[p] = R; out[p + 1] = G; out[p + 2] = Bl;
      }
    }
  }
  return out;
}

// NV12 全分辨率(BT.601 limited-range, 连续单 plane): Y 平面 stride×h + UV 交错平面紧随(行距同 stride)。
// 4:2:0 索引: 像素 x 取色度样本 x>>1(字节对 (x>>1)<<1); 数据实为 limited(Y16-235),
// 节点 Full Range 上报不实(ffmpeg 对拍定论)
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

module.exports = { rawHalf, rawBytesPerSample, nv12ToRgb };
