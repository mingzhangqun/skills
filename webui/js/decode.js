'use strict';
// decode.js — RAW/NV12 → RGB 解码(纯 typed array, 输出 buffer 调用方提供并复用免 GC 压力)

// bayer fourcc 表: [bpp, 移到 8bit 的右移, 排列码 0=RGGB 1=BGGR 2=GBRG 3=GRBG]
//   10/12bit 为 rkcif 紧凑位流(驱动默认布局, 全程不写 compact_test): LSB-first 连续
//   位流——样本 k 的 bit0 在行内 bit k*bpp, 高位向高地址排(10bit=1.25B/采样, 12bit=1.5B),
//   每行独立, 行尾 pad 至 BpL(驱动按 ALIGN(w*bpp/8,256) 上报, rk3576 实测 4608→5888/
//   1280→1792; 位序板测定论: LSB-first 同色相邻 diff/avg=0.06, MSB-first 反向=0.79 噪点);
//   8bit 1B/采样直读(无紧凑概念)。v4l2 名实倒挂注意: BA10=GRBG、BA81=BGGR。
const RAW_HALF = {
  RG10: [10, 2, 0], BG10: [10, 2, 1], GB10: [10, 2, 2], BA10: [10, 2, 3],
  RG12: [12, 4, 0], BG12: [12, 4, 1], GB12: [12, 4, 2], BA12: [12, 4, 3],
  RGGB: [8, 0, 0], BA81: [8, 0, 1], GBRG: [8, 0, 2], GRBG: [8, 0, 3],
};

// RAW 每行字节数期望(probeBpl 布局校验共用): 紧凑公式 = ALIGN(w*bpp/8, 256),
//   除法截断同驱动 C 语义(w 恒为 8 倍数, 10/12bit 实际无截断差异); NV12 非 RAW 返回 0
function rawRowBytes(id, w) {
  const f = RAW_HALF[id];
  return f ? Math.ceil(Math.floor(w * f[0] / 8) / 256) * 256 : 0;
}

// 半分辨率: 每 quad 出 1 像素(主预览路径)。10/12bit 紧凑: 样本 k 的 bit0 在行内 bit
// k*bpp(LSB-first), 3 字节小端窗右移提取——s+bpp 最高到 bit 16/18(10/12bit), 16bit 窗
// 不够; 末字节越界读 undefined→位运算按 0(数学无害: 该字节本就被 mask 掩掉或属行内有效字节)
function rawHalf(srcBuf, id, w, h, stride, out) {
  const F = RAW_HALF[id];
  if (!F) throw Error(`unsupported raw format ${id}`);
  const [bpp, sh, ord] = F;
  const qw = w >> 1, qh = h >> 1;
  let p = 0;
  if (bpp === 8) {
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
    return out;
  }
  const mask = (1 << bpp) - 1;
  for (let y = 0; y < qh; y++) {
    const r0 = (y * 2) * stride, r1 = r0 + stride;    // quad 上下两行(字节行基)
    for (let x = 0; x < qw; x++, p += 3) {
      const b0 = (x * 2) * bpp, b1 = b0 + bpp;        // 行内两样本的 bit 偏移
      const j0 = b0 >> 3, j1 = b1 >> 3, s0 = b0 & 7, s1 = b1 & 7;
      const c00 = ((srcBuf[r0 + j0] | srcBuf[r0 + j0 + 1] << 8 | srcBuf[r0 + j0 + 2] << 16) >> s0) & mask;
      const c01 = ((srcBuf[r0 + j1] | srcBuf[r0 + j1 + 1] << 8 | srcBuf[r0 + j1 + 2] << 16) >> s1) & mask;
      const c10 = ((srcBuf[r1 + j0] | srcBuf[r1 + j0 + 1] << 8 | srcBuf[r1 + j0 + 2] << 16) >> s0) & mask;
      const c11 = ((srcBuf[r1 + j1] | srcBuf[r1 + j1 + 1] << 8 | srcBuf[r1 + j1 + 2] << 16) >> s1) & mask;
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
  return out;
}

// 紧凑位序自检探针: 中间行抽相邻同色样本对(间隔 2), 同一对样本同时按 LSB(现实现)与
//   MSB(反向)两种位序解, 返回 {avg, diff, diffAlt}
//   判别是相对的: 正确位序 diff≪diffAlt(板实测 8.3 vs 295); 位序反了则倒挂。全黑/饱和帧
//   avg→0 不可判(调用方据 avg 放行)。8bit 无紧凑概念返回 null
function rawCompactProbe(srcBuf, id, w, h, stride) {
  const F = RAW_HALF[id];
  if (!F || F[0] === 8) return null;
  const bpp = F[0], mask = (1 << bpp) - 1, drop = 24 - bpp;   // drop: MSB 视角右移基
  const row = (h >> 1) * stride;                      // 中间行(字节基)
  const step = Math.max(2, ((w >> 1) / 256) | 0) * 2; // 抽 ≤256 对, 步长取偶保同色通道
  let s = 0, d = 0, dAlt = 0, c = 0;
  for (let k = 0; k + 2 < w; k += step) {
    const i0 = row + (k * bpp >> 3), i1 = row + ((k + 2) * bpp >> 3);
    const s0 = k * bpp & 7, s1 = (k + 2) * bpp & 7;
    const v0 = srcBuf[i0] | srcBuf[i0 + 1] << 8 | srcBuf[i0 + 2] << 16;
    const v1 = srcBuf[i1] | srcBuf[i1 + 1] << 8 | srcBuf[i1 + 2] << 16;
    const l0 = (v0 >> s0) & mask, l1 = (v1 >> s1) & mask;                 // LSB 位序(现实现)
    const m0 = (v0 >> (drop - s0)) & mask, m1 = (v1 >> (drop - s1)) & mask;  // MSB 反向
    s += l0; d += Math.abs(l1 - l0); dAlt += Math.abs(m1 - m0); c++;
  }
  return c ? { avg: s / c, diff: d / c, diffAlt: dAlt / c } : null;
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

module.exports = { rawHalf, rawRowBytes, rawCompactProbe, nv12ToRgb };
