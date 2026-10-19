'use strict';
// dist.js — 单文件构建: esbuild bundle(js/server.js + 5 模块) + index.html 内嵌 → ../rk-camera/script/rkcam-console.js
//   dev 态保持 js/ 6 个模块文件不变; 本脚本是发布产物生成器, 不参与日常开发。
//   运行: node dist.js  (cd webui)
//   产物依赖: npm i sharp ssh2 (原生二进制无法入包, 在 script/ 下装), node rk-camera/script/rkcam-console.js 即跑。
const fs = require('fs');
const path = require('path');
const esbuild = require('./js/node_modules/esbuild');

const ROOT = __dirname;
const html = fs.readFileSync(path.join(ROOT, 'js', 'public', 'index.html'), 'utf8');
const iqSchema = fs.readFileSync(path.join(ROOT, 'js', 'iq-schema.json'), 'utf8');

esbuild.build({
  entryPoints: [path.join(ROOT, 'js', 'server.js')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(ROOT, '..', 'rk-camera', 'script', 'rkcam-console.js'),
  external: ['sharp', 'ssh2'],          // 原生/重依赖: 留给使用者 npm install
  define: { __INDEX_HTML__: JSON.stringify(html), __IQ_SCHEMA__: iqSchema },
  minify: false,                         // 调试产物可读; 要压缩改 true
  banner: { js: '// rkcam-console — single-file build (bundle + embedded index.html)\n'
              + '// deps: npm i sharp ssh2 ; run: node rkcam-console.js [--port 8092]\n' },
}).then(() => {
  const kb = (fs.statSync(path.join(ROOT, '..', 'rk-camera', 'script', 'rkcam-console.js')).size / 1024).toFixed(1);
  console.log(`../rk-camera/script/rkcam-console.js ✓  ${kb} KB`);
});
