'use strict';
// decode-worker.js — worker_threads 解码+JPEG 编码(offload event loop)
// 主线程 postMessage({ frame, fmt, w, h, stride, quality }) → worker 回 { jpeg }
// frame 必须 transfer(零拷贝); 本 worker 只处理单帧, 无状态。

const { parentPort } = require('worker_threads');
const sharp = require('sharp');
const { rawHalf, nv12ToRgb, rawCompactProbe } = require('./decode');

let out = null, outW = 0, outH = 0;   // 复用输出 buffer

parentPort.on('message', async ({ frame, fmt, w, h, stride, quality, probe }) => {
  const isp = fmt === 'NV12';
  const ow = isp ? w : w >> 1, oh = isp ? h : h >> 1;
  if (!out || ow !== outW || oh !== outH) {
    out = Buffer.allocUnsafe(ow * oh * 3);
    outW = ow; outH = oh;
  }

  let probeResult = null;
  if (isp) {
    nv12ToRgb(frame, w, h, stride, out);
  } else {
    rawHalf(frame, fmt, w, h, stride, out);
    if (probe) probeResult = rawCompactProbe(frame, fmt, w, h, stride);
  }

  const jpeg = await sharp(out, { raw: { width: ow, height: oh, channels: 3 } })
    .jpeg({ quality }).toBuffer();

  // jpeg 是独立 buffer, 直接回传主线程
  // Node worker_threads 对 Buffer 的 transfer 支持不稳定(实测 DataCloneError),
  // 回退到 copy 语义——JPEG 本身不大(几十~几百 KB), copy 开销可接受。
  parentPort.postMessage({ jpeg, probeResult });
});
