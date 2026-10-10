'use strict';
// board-info.js — 对标 console.py board_info_poll(解析逻辑逐行搬运)
// 差异: 跑在同一 ssh2 连接上开 channel —— python 版为此引入 ControlMaster/
// ControlPath 子进程选项 hack, ssh2 原生就是连接复用, 不需要任何 hack。
const { execOnce, sleep } = require('./util');

async function boardInfoOnce(conn) {
  const out = await execOnce(conn,
    "date '+%T'; grep 'cpu ' /proc/stat; grep -E 'MemTotal|MemAvailable' /proc/meminfo");
  const info = {};
  let cpuLine = null, ramT = 0, ramA = 0;
  for (const ln of out.split('\n').map(s => s.trim())) {
    if (/^\d{1,2}:\d{2}:\d{2}$/.test(ln)) info.time = ln;
    else if (ln.startsWith('cpu ')) cpuLine = ln;
    else if (ln.startsWith('MemTotal:')) ramT = parseInt(ln.split(/\s+/)[1]);
    else if (ln.startsWith('MemAvailable:')) ramA = parseInt(ln.split(/\s+/)[1]);
  }
  if (ramT && ramA) {
    const used = ramT - ramA;
    info.ram = `${(used / 1048576).toFixed(1)}/${(ramT / 1048576).toFixed(1)}G `
             + `(${Math.floor(used * 100 / ramT)}%)`;
  }
  if (cpuLine) info._cpu = cpuLine.trim().split(/\s+/).slice(1).map(Number);
  return info;
}

// 持续采集 → state 对象(等价 BOARD_INFO); CPU 用 /proc/stat 两次差值
async function boardInfoPoll(conn, state, interval = 1) {
  let prev = null;
  for (;;) {
    try {
      const info = await boardInfoOnce(conn);
      if (info.time) state.time = info.time;
      if (info.ram) state.ram = info.ram;
      if (info._cpu) {
        const cur = [info._cpu.reduce((a, b) => a + b, 0), info._cpu[3] + info._cpu[4]];
        if (prev) {
          const dt = cur[0] - prev[0], di = cur[1] - prev[1];
          if (dt > 0) state.cpu = `${Math.floor((dt - di) * 100 / dt)}%`;
        }
        prev = cur;
      }
    } catch (e) { /* 板端失联保持上次值(python 同款 except: pass) */ }
    await sleep(interval * 1000);
  }
}

module.exports = { boardInfoOnce, boardInfoPoll };
