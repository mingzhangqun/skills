'use strict';
// demo.js — JS 可行性原型入口(非生产):
//   node demo.js --bench           解码基准(与 python _decode 同参数对比)
//   node demo.js --mock            本地合成流: 帧组装/追新/退避, 不碰板
//   node demo.js --live [--sec 6]  真板: board_info 采样 + RG10U 拉流解码统计
const { sleep, connectBoard, execOnce } = require('./util');
const { rg10uHalf, bench } = require('./decode');
const { SshRawSource, ssh2Channel, mockChannel } = require('./ssh-source');
const { boardInfoOnce, boardInfoPoll } = require('./board-info');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };

async function runBench() {
  const r = bench(1920, 1080, 100);
  console.log(`JS  rg10uHalf 1920x1080: ${r.msPerFrame.toFixed(2)} ms/帧 (stride=${r.stride}, 帧字节=${r.frameBytes})`);
  try {
    const sharp = require('sharp');
    const w = 960, h = 540;
    const rgb = Buffer.alloc(w * h * 3, 128);
    await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 70 }).toBuffer();
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 30; i++)
      await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 70 }).toBuffer();
    console.log(`JS  sharp jpeg 960x540 q70: ${(Number(process.hrtime.bigint() - t0) / 1e6 / 30).toFixed(2)} ms/帧`);
  } catch (e) { console.log('sharp 不可用, 跳过 JPEG 基准:', e.message); }
}

async function runMock() {
  const w = 1920, h = 1080;
  const src = new SshRawSource({
    w, h, fmt: 'RG10U',
    openChannel: mockChannel(w, h, Math.ceil((w * 2) / 256) * 256, 60, 5),
  });
  const out = Buffer.allocUnsafe((w >> 1) * (h >> 1) * 3);
  let n = 0, t0 = Date.now();
  setTimeout(() => src.pause(), 2000);          // 2s 后暂停(测 pause/追新)
  setTimeout(() => src.stop(), 2600);           // 再退役(测线程/生成器退出)
  for await (const frame of src.frames(m => console.log(m))) {
    rg10uHalf(frame, w, h, src.stride, out);
    if (++n % 30 === 0) console.log(`  mock 帧#${n} 首像素=${frame.readUInt16LE(0)} elapsed=${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
  console.log(`mock 结束: 消费 ${n} 帧 / 2.6s(60fps 源+每5帧加塞, 应只保最新) → 生成器随 stop 正常退出 ✓`);
}

async function runLive() {
  const sec = parseInt(arg('--sec', '6'));
  const boards = require('../../../../rk-cam-shared/boards.json').boards;
  const b = boards[0];
  const alias = b.connect.split(/\s+/).pop();
  console.log(`连接 ${alias} ...`);
  const conn = await connectBoard(alias);

  // board_info: 同连接 1s 采样 ×3(channel 复用, 无重复握手)
  const state = { time: '--:--:--', cpu: '?%', ram: '?' };
  const poll = boardInfoPoll(conn, state, 1);
  for (let i = 0; i < 3; i++) { await sleep(1000); console.log(`board_info: ⏱ ${state.time}  CPU ${state.cpu}  RAM ${state.ram}`); }

  // 找 rkcif video 节点(RAW 源; python 版由 --dev/mainpath 探测)
  const devs = await execOnce(conn, "v4l2-ctl --list-devices | grep -A5 rkcif | grep -oE '/dev/video[0-9]+' | head -1");
  const dev = devs.trim();
  if (!dev) { console.log('未找到 rkcif video 节点, 跳过拉流'); conn.end(); return; }
  console.log(`rkcif 节点: ${dev}`);

  const w = 1920, h = 1080;
  const src = new SshRawSource({ w, h, fmt: 'RG10U', openChannel: ssh2Channel(conn, dev, w, h, 'RG10U') });
  const out = Buffer.allocUnsafe((w >> 1) * (h >> 1) * 3);
  const jpeg = process.argv.includes('--jpeg') ? require('sharp') : null;
  if (jpeg) await jpeg(out, { raw: { width: w >> 1, height: h >> 1, channels: 3 } }).jpeg().toBuffer(); // 预热
  let n = 0, decMs = 0;
  const t0 = Date.now();
  const timer = setTimeout(() => src.stop(), sec * 1000);
  for await (const frame of src.frames(m => console.log(m))) {
    const t1 = process.hrtime.bigint();
    rg10uHalf(frame, w, h, src.stride, out);
    decMs += Number(process.hrtime.bigint() - t1) / 1e6;
    if (jpeg) await jpeg(out, { raw: { width: w >> 1, height: h >> 1, channels: 3 } }).jpeg({ quality: 70 }).toBuffer();
    n++;
  }
  clearTimeout(timer);
  const el = (Date.now() - t0) / 1000;
  console.log(`live RG10U ${w}x${h}: ${n} 帧 / ${el.toFixed(1)}s = ${(n / el).toFixed(1)} fps`
            + ` | 解码均值 ${(decMs / Math.max(n, 1)).toFixed(2)} ms/帧 | 重连 ${src.stats.reconnects}`);
  conn.end();
}

(async () => {
  const mode = process.argv[2] || '--bench';
  if (mode === '--bench') await runBench();
  else if (mode === '--mock') await runMock();
  else if (mode === '--live') await runLive();
  else console.log('用法: node demo.js --bench | --mock | --live [--sec N]');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
