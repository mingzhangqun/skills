'use strict';
// ssh-source.js — 对标 console.py SshRawSource(mode A), 语义逐条搬运:
//   frame_bytes = stride(256对齐)×h; 凑满一帧后丢旧留新(drain 追新, ssh 字节流不丢旧字节);
//   12s 凑不齐一帧 = 死流 → 销毁 channel 重建; 退避 1.5→10s, 健康帧到手复位 1.5;
//   pause/resume(手动冻结安全序列用)/stop(切板退役)。
// 传输差异: channel 工厂注入 —— ssh2(单 TCP 连接复用, 原生 ControlMaster 等价)
//           或 mock(本地合成流, 测帧组装不碰板)。背压由 Node stream 原生处理,
//           不再需要 python 版的 select+非阻塞 drain 手工体操。

const { sleep } = require('./util');

class SshRawSource {
  // openChannel: async () => Readable(板端裸字节流); 由调用方选 ssh2 或 mock
  constructor({ w, h, fmt = 'RG10U', stride = 0, openChannel }) {
    this.w = w; this.h = h; this.fmt = fmt; this.openChannel = openChannel;
    if (/^(RG|BA|GB|BG)10U?$/.test(fmt)) {
      const bytesPerPx = fmt.endsWith('U') ? 2 : 10 / 8;
      if (!fmt.endsWith('U') && w % 4) throw new Error('紧凑 RAW10 宽须为 4 的倍数(或用 RG10U)');
      this.stride = stride || Math.ceil((w * bytesPerPx) / 256) * 256;
      this.frameBytes = this.stride * h;
    } else if (fmt === 'NV12') { this.stride = 0; this.frameBytes = w * h * 3 / 2; }
    else if (fmt === 'YUYV')   { this.stride = 0; this.frameBytes = w * h * 2; }
    else throw new Error(`不支持的格式 ${fmt}`);
    this.paused = false; this.stopped = false; this._backoff = 1.5; this._chan = null;
    this.stats = { frames: 0, reconnects: 0 };
  }

  pause() { this.paused = true; this._closeChan(); }   // 停流不再自动重启(3A 安全序列用)
  resume() { this.paused = false; }
  stop()   { this.stopped = true; this._closeChan(); } // 会话退役
  _closeChan() { if (this._chan) { try { this._chan.destroy(); } catch {} this._chan = null; } }

  async *frames(log = () => {}) {
    while (!this.stopped) {
      while (this.paused && !this.stopped) { await sleep(300); this._closeChan(); }
      if (this.stopped) return;
      try {
        yield* this._session(log);
      } catch (e) { log(`[src] ${e.message}`); }
      if (this.stopped) return;
      this.stats.reconnects++;
      await sleep(this._backoff * 1000);            // 首退避 1.5s: 给板上 v4l2-ctl 自然退出
      this._backoff = Math.min(this._backoff * 2, 10);
    }
  }

  async *_session(log) {
    const chan = await this.openChannel();
    this._chan = chan;
    chan.stderr?.on?.('data', d => log(`[板端stderr] ${d.toString().trim().slice(-160)}`));
    let pending = null;
    let lastData = Date.now();
    // 死流看门狗: 12s 无新字节(即使 channel 未断) → 销毁重建(python 同款 12s 凑帧超时)
    const wd = setInterval(() => { if (Date.now() - lastData > 12000) chan.destroy(); }, 1000);
    chan.on?.('data', () => { lastData = Date.now(); });
    try {
      for await (const chunk of chan) {
        lastData = Date.now();
        pending = pending ? Buffer.concat([pending, chunk]) : chunk;
        while (pending.length >= this.frameBytes) {
          const n = Math.floor(pending.length / this.frameBytes);
          if (n > 1) pending = pending.subarray((n - 1) * this.frameBytes);  // 丢旧留新
          this._backoff = 1.5;                        // 健康帧到手: 退避复位(python 同款)
          this.stats.frames++;
          yield pending.subarray(0, this.frameBytes);  // 零拷贝视图(subarray 不复制)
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

// ssh2 channel 工厂: 板上 v4l2-ctl 裸流(连接复用, 免每次握手)
function ssh2Channel(conn, dev, w, h, fmt) {
  const fourcc = fmt.endsWith('U') ? fmt.slice(0, -1) : fmt;   // 板上 fourcc 仍是 RG10
  const cmd = `v4l2-ctl -d ${dev} --set-fmt-video=width=${w},height=${h},pixelformat=${fourcc}`
            + ` --stream-mmap=4 --stream-count=10000000 --stream-poll --stream-to=-`;
  return () => new Promise((resolve, reject) => {
    conn.exec(cmd, (err, chan) => err ? reject(err) : resolve(chan));
  });
}

// mock channel 工厂: 本地合成 RG10U 帧 @fps, 验证帧组装/追新/重连不碰板
function mockChannel(w, h, stride, fps = 20, dropEvery = 0) {
  const { Readable } = require('stream');
  const frameBytes = stride * h;
  let i = 0;
  return () => Promise.resolve(new Readable({
    read() {
      const f = Buffer.alloc(frameBytes, 0);
      f.writeUInt16LE((i * 173) & 0x3ff, 0);        // 帧序号伪像素, 供消费侧验证追新
      i++;
      setTimeout(() => {
        this.push(f);
        if (dropEvery && i % dropEvery === 0) this.push(Buffer.alloc(frameBytes, 0)); // 制造积压
        if (i > 1e9) this.push(null);
      }, 1000 / fps);
    },
  }));
}

module.exports = { SshRawSource, ssh2Channel, mockChannel };
