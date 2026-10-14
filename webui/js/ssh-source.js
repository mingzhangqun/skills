'use strict';
// ssh-source.js — 裸流拉流源(rkcif RAW / rkisp NV12; channel 工厂注入, 默认 ssh2; 背压走 Node stream 原生)
//   凑满一帧丢旧留新(drain 追新); 12s 无字节 = 死流 → 毁 channel 重建; 退避 1.5→10s, 健康帧复位

const { sleep } = require('./util');

class SshRawSource {
  // openChannel: async () => Readable(板端裸字节流)
  constructor({ w, h, fmt = 'RG10U', stride, frameBytes, openChannel }) {
    this.w = w; this.h = h; this.fmt = fmt; this.openChannel = openChannel;
    if (!/^(?:(?:RG|BA|GB|BG)10U|NV12)$/.test(fmt)) throw new Error(`unsupported format ${fmt}`);
    // stride 必传 probeBpl 实测值: 无推算兜底(替补掩盖解析失败; 0 → frameBytes=0 热空转)
    if (!stride) throw new Error('stride required (probeBpl measured BpL)');
    this.stride = stride;
    // 帧长: 优先协商回读(NV12=sizeimage); 缺省按格式推算(RAW=stride×h, NV12=Y+UV=1.5×)
    this.frameBytes = frameBytes || (fmt === 'NV12' ? (stride * h * 3) >> 1 : stride * h);
    this.paused = false; this.stopped = false; this._backoff = 1.5; this._chan = null;
    this.frameCount = 0;
  }

  pause() { this.paused = true; this._closeChan(); }   // 主动停流(subdev 写的安全窗口), 不自动重启
  resume() { this.paused = false; }
  stop()   { this.stopped = true; this._closeChan(); } // 会话退役
  _closeChan() { if (this._chan) { try { this._chan.destroy(); } catch {} this._chan = null; } }

  async *frames(log = () => {}) {
    let zeroRuns = 0;                            // 连续 0 帧会话数(引擎级故障计数)
    while (!this.stopped) {
      while (this.paused && !this.stopped) { await sleep(300); this._closeChan(); }
      if (this.stopped) return;
      const before = this.frameCount;
      try {
        yield* this._session(log);
      } catch (e) { log(`[src] ${e.message}`); }
      if (this.stopped) return;
      // 死流重连必须留痕(2026-10-13 实证: fps=0 时 fuser 空 log 空, 全靠板上手测);
      // pause 窗口是主动停流不记。
      if (!this.paused) log(`[src] stream ended (${this.frameCount} frames so far), retry in ${this._backoff}s`);
      if (this.frameCount === before && !this.paused) {
        if (++zeroRuns >= 3) {                   // 起停循环搅动 rkaiq=panic 红线(史#5), 三振停手
          log(`[src] 3 consecutive 0-frame sessions — giving up (engine-level failure; reconnect or reboot board)`);
          return;
        }
      } else zeroRuns = 0;
      await sleep(this._backoff * 1000);            // 首退避 1.5s: 给板上 v4l2-ctl 自然退出
      this._backoff = Math.min(this._backoff * 2, 10);
    }
  }

  async *_session(log) {
    const chan = await this.openChannel();
    this._chan = chan;
    chan.stderr?.on?.('data', d => log(`[board stderr] ${d.toString().trim().slice(-160)}`));
    let pending = null;
    let lastData = Date.now();
    // 死流看门狗: 12s 无新字节(即使 channel 未断) → 销毁重建
    const wd = setInterval(() => { if (Date.now() - lastData > 12000) chan.destroy(); }, 1000);
    chan.on?.('data', () => { lastData = Date.now(); });
    try {
      for await (const chunk of chan) {
        lastData = Date.now();
        pending = pending ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= this.frameBytes) {
          const n = Math.floor(pending.length / this.frameBytes);
          if (n > 1) pending = pending.subarray((n - 1) * this.frameBytes);  // 丢旧留新
          this._backoff = 1.5;                        // 健康帧: 退避复位
          this.frameCount++;
          yield pending.subarray(0, this.frameBytes);  // 零拷贝视图
          pending = pending.subarray(this.frameBytes);
        }
        if (pending && pending.length > 64 << 20) pending = pending.subarray(-this.frameBytes); // 环形保险
      }
    } finally {
      clearInterval(wd);
      this._closeChan();
    }
  }
}

// ssh2 channel 工厂: 板上 v4l2-ctl 裸流(连接复用)。
// raw 协商永远显式 set-selection 全幅: set-fmt 只缩 crop 不放 crop——残留小 crop +
// 大 set-fmt = 矛盾态(get-fmt 报请求尺寸, BpL 按 crop 宽算, 2026-10-13 实证)。
// NV12 跳过 selection(demo 对齐最小干预, 2026-10-14 实锤可用)。
// 设置命令 stdout 全静默防污染裸流。
function ssh2Channel(conn, dev, w, h, fmt) {
  const isp = fmt === 'NV12';
  const fourcc = fmt.replace(/U$/, '');   // RG10U→板上 fourcc RG10(无 U 后缀); NV12 原样
  const cmd = `v4l2-ctl -d ${dev} --set-fmt-video=width=${w},height=${h},pixelformat=${fourcc} >/dev/null 2>&1`
    + (isp ? '' : `; v4l2-ctl -d ${dev} --set-selection=target=crop,left=0,top=0,width=${w},height=${h} >/dev/null 2>&1`)
    + `; exec v4l2-ctl -d ${dev} --stream-mmap=4 --stream-count=10000000 --stream-poll --stream-to=-`;
  return () => new Promise((resolve, reject) => {
    conn.exec(cmd, (err, chan) => err ? reject(err) : resolve(chan));
  });
}

module.exports = { SshRawSource, ssh2Channel };
