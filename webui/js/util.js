'use strict';
// util.js — ssh2 连接与 channel 执行的小工具
const { Client } = require('ssh2');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 用 `ssh -G <别名>` 解析 ~/.ssh/config(别名/跳板/端口/密钥), 免在 JS 里重实现 ssh 配置
function resolveAlias(alias) {
  const out = execFileSync('ssh', ['-G', alias], { encoding: 'utf8' });
  const cfg = {};
  for (const ln of out.split('\n')) {
    const [k, ...v] = ln.trim().split(' ');
    if (k && !cfg[k]) cfg[k] = v.join(' ');
  }
  return cfg;
}

// 底层建连(密钥或密码), 供别名/手动两条路径共用
function connectRaw(opts) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn.on('ready', () => resolve(conn))
        .on('error', reject)
        .connect({ ...opts, readyTimeout: 8000 });
  });
}

// 手动直连: {host, port=22, user, password}
function connectDirect({ host, port = 22, user, password }) {
  return connectRaw({ host, port: parseInt(port), username: user, password });
}

// 建一条 ssh2 连接(密钥认证)。返回 Client, ready 状态。
function connectBoard(alias) {
  const cfg = resolveAlias(alias);
  const keys = (cfg.identityfile || '~/.ssh/id_rsa')
    .replace(/^~/, os.homedir()).split(',')   // ssh -G 输出逗号分隔多个
    .map(p => p.replace(/^~/, os.homedir()))
    .filter(p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  const privateKey = keys.length ? fs.readFileSync(keys[0]) : undefined;
  return connectRaw({
    host: cfg.hostname || alias,
    port: parseInt(cfg.port || '22'),
    username: cfg.user || os.userInfo().username,
    privateKey,
  });
}

// 在已有连接上开 channel 执行命令(连接复用 = 原生 ControlMaster), 收全量 stdout
function execOnce(conn, cmd, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    conn.exec(cmd, (err, chan) => {
      if (err) return reject(err);
      let out = '';
      const t = setTimeout(() => { chan.close(); reject(new Error('exec 超时')); }, timeoutMs);
      chan.on('data', d => { out += d.toString(); });
      chan.on('close', () => { clearTimeout(t); resolve(out); });
      chan.stderr.on('data', d => { out += d.toString(); });
    });
  });
}

module.exports = { sleep, connectBoard, connectDirect, execOnce, sshHosts, sshHostsAlive };

// ---- ~/.ssh/config 主机清单(面板下拉数据源; 排除通配) ----
// sshHostsAlive 只留实测可连的: BatchMode 无密码握手探活(与面板连接路径同为密钥认证
// ——要密码的主机本来也连不上), 并行探测, 总耗时 ≈ 最慢死主机的 ConnectTimeout(~3s)。
function sshHosts() {
  const out = [];
  try {
    const txt = fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
    for (const ln of txt.split('\n')) {
      const m = ln.match(/^\s*Host\s+(.+)$/i);
      if (!m) continue;
      for (const h of m[1].split(/\s+/))
        if (!/[*?]/.test(h)) out.push(h);
    }
  } catch {}
  return [...new Set(out)].sort();
}
function sshHostsAlive() {          // → {alive, dead}: 面板用 alive, dead 供日志展示
  const probe = (h) => new Promise(res => execFile('ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=2', h, 'true'],
    { timeout: 2500 }, e => res(!e)));   // 2.5s 硬杀: 探活总耗时压到 ~2s(死主机不再拖满 3s)
  const hosts = sshHosts();
  return Promise.all(hosts.map(probe)).then(r => ({
    alive: hosts.filter((_, i) => r[i]),
    dead: hosts.filter((_, i) => !r[i]),
  }));
}
