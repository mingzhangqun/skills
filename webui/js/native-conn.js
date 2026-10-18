'use strict';
// native-conn.js — 设备本机(板上原生运行)连接适配: duck-type ssh2 Client 的 4 个被用能力(exec/sftp/streamlocal/end)
//   server.js 直跑在板上(--native/自动识别)时 session.conn 装它, execOnce/media/iq/board-info/ssh-source 调用点零改动。
//   exec = spawn /bin/sh -c(免 ssh 开销); sftp = fs; forwardOutStreamLocal = net 直连 unix socket。
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const fs = require('fs');
const net = require('net');

class NativeConn {
  // 对齐 conn.exec(cmd, cb): cb(err, chan); chan 语义对齐 ssh2 channel ——
  //   stdout 纯净进 chan(拉流帧不混 stderr); chan.stderr 单独挂(execOnce 收全量各取所需);
  //   'close' = 进程退+stdio 全关(child 'close', ≈ ssh2 close); close()/destroy() → kill
  //   注: 刻意经 /bin/sh — 上层命令串(media/iq/board-info)依赖管道/glob/$() 且须与 ssh2 exec
  //   语义逐字等价; 输入均服务端校验(数值/板端回读), 信任模型与 ssh 路径相同。
  exec(cmd, cb) {
    // detached+进程组: /bin/sh(dash) -c 会 fork 真负载(v4l2-ctl/sleep), 单杀 shell 会留孤儿
    //   占住 video 节点 — kill(-pid) 杀整组(leader=child.pid)
    const child = spawn('/bin/sh', ['-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    const chan = new PassThrough();
    chan.stderr = child.stderr;
    chan.close = killGroup;                                       // execOnce 超时路径
    chan.on('close', killGroup);                                  // destroy/正常关都兜底收尸(已退=幂等)
    child.stdout.pipe(chan, { end: false });                      // end 权归 child 'close': stdout EOF ≠ 进程退(否则 stderr 尾巴丢)
    child.on('close', () => chan.end());                          // 进程退+stdio 全关(≈ssh2 close) → chan end → 'close'
    child.on('error', e => cb(e));                                // spawn 失败(如 /bin/sh 缺): 同步早于任何数据
    cb(null, chan);
  }

  // 对齐 conn.sftp(cb): 本机文件直写(iq.js sftpWrite 唯一消费方)
  sftp(cb) {
    cb(null, {
      writeFile: (p, data, done) => fs.writeFile(p, data, e => done(e || null)),
      end() {},
    });
  }

  // 对齐 conn.openssh_forwardOutStreamLocal(sock, cb): 板上无需 ssh 转发, net 直连 unix socket
  openssh_forwardOutStreamLocal(sockPath, cb) {
    const s = net.connect({ path: sockPath });
    let done = false;                                             // connect 后的迟 error 不再二回调
    s.on('connect', () => { done = true; cb(null, s); });
    s.on('error', e => { try { s.destroy(); } catch {}
                         if (!done) { done = true; cb(Error(e.message)); } });
  }

  end() {}       // sessionDisconnect 收尾; 本机无连接可断(流通道各自 stop)
}

module.exports = { NativeConn };
