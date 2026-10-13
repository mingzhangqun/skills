'use strict';
// util.js — ssh 小工具: 别名解析 / 建连 / 命令执行 / 主机清单探活
const { Client } = require('ssh2');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// `ssh -G <别名>` 展开 ~/.ssh/config 全量配置(跳板/端口/密钥), 免在 JS 里重实现
function resolveAlias(alias) {
  const out = execFileSync('ssh', ['-G', alias], { encoding: 'utf8' });
  const cfg = {};
  for (const ln of out.split('\n')) {
    const [k, ...v] = ln.trim().split(' ');
    if (k && !cfg[k]) cfg[k] = v.join(' ');
  }
  return cfg;
}

// 底层建连, 别名/手动两条路径共用
function connectRaw(opts) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn.on('ready', () => resolve(conn))
        .on('error', reject)
        .connect({ ...opts, readyTimeout: 8000 });
  });
}

// 按别名建连(密钥认证): ~/.ssh/config 条目
function connectBoard(alias) {
  const cfg = resolveAlias(alias);
  const keys = (cfg.identityfile || '~/.ssh/id_rsa')   // ssh -G 逗号分隔多个
    .split(',')
    .map(p => p.replace(/^~/, os.homedir()))
    .filter(p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  return connectRaw({
    host: cfg.hostname || alias,
    port: parseInt(cfg.port || '22'),
    username: cfg.user || os.userInfo().username,
    privateKey: keys.length ? fs.readFileSync(keys[0]) : undefined,
  });
}

// 手动直连: {host, port=22, user, password}
function connectDirect({ host, port = 22, user, password }) {
  return connectRaw({ host, port: parseInt(port), username: user, password });
}

// 复用已有连接执行一条命令, 收全量 stdout+stderr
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

// ~/.ssh/config 主机清单(面板下拉数据源; 排除通配)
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

// 并行探活 → {alive, dead}: BatchMode 无密码握手(与面板同为密钥认证, 要密码的本来也连不上);
// 2.5s 硬杀把总耗时压到 ~2s, 死主机不拖满 ConnectTimeout
function sshHostsAlive() {
  const probe = (h) => new Promise(res => execFile('ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=2', h, 'true'],
    { timeout: 2500 }, e => res(!e)));
  const hosts = sshHosts();
  return Promise.all(hosts.map(probe)).then(r => ({
    alive: hosts.filter((_, i) => r[i]),
    dead: hosts.filter((_, i) => !r[i]),
  }));
}

module.exports = { sleep, connectBoard, connectDirect, execOnce, sshHosts, sshHostsAlive };
