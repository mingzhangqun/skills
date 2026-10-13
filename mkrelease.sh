#!/usr/bin/env bash
# mkrelease.sh — 从开发版一键重建脱敏发布版 release/（幂等：重复执行结果一致）
# 用法: ./mkrelease.sh            # 重建 + 审计 + 语法检查 + git add（不自动 commit）
#       ./mkrelease.sh --commit   # 重建后直接 commit（信息自动带时间戳）
#
# 设计:
#   - 两个整文件重写的（release 根 README / release/.gitignore）
#     → 模板以 heredoc 内嵌在本脚本第 4 步（保证字节稳定；2026-10-12 从 tools/release/ 收编）
#   - 其余文件 → 从开发版拷贝后做文本替换（脱敏规则集中在下方 node 块）
#   - release/.git 保留（独立仓库），每次重建后 git add -A，变更可 diff 可回滚
set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"   # 本脚本位于仓库根
REL="$ROOT/release"
cd "$ROOT"

# 0) 自举: 目录/仓库不存在则建(发布版平时可不占位, 需要时一键重造)
mkdir -p "$REL"
[ -d "$REL/.git" ] || git -C "$REL" init -q

# 1) 清空 release（保留 .git）
find "$REL" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
# 2) 拷贝开发版
for d in rk-sensor-bringup rk-isp-tune webui; do
    cp -r "$ROOT/$d" "$REL/$d"
done
rm -rf "$REL/webui/js/node_modules"   # js 控制台 npm 依赖(含 sharp 原生二进制, 使用者自行 npm install)

# 3) 文本脱敏（规则变更在这改）
node <<'EOF'
'use strict';
const fs = require('fs');
const path = require('path');
const REL = 'release';
const TEXT_EXT = new Set(['.md', '.sh', '.json', '.html', '.js']);

// 定点替换(源文件若已改导致锚点失配 → 中止, 防脱敏静默失效)
function edit(rel, pairs) {
  const p = path.join(REL, rel);
  let s = fs.readFileSync(p, 'utf8');
  for (const [from, to] of pairs) {
    if (!s.includes(from)) {
      console.error(`!! 脱敏规则失配（源文件可能已改）: ${rel}: ${from.slice(0, 60)}`);
      process.exit(1);
    }
    s = s.split(from).join(to);
  }
  fs.writeFileSync(p, s);
}

edit('rk-sensor-bringup/SKILL.md', [
  ['- SDK 根（本机事实源，发布版自动替换为 `$SDK` 示例）：RK3588=`/home/mingzq/mnt/srv78/rk/rk3588/linux6.1-sdk`，RK3576=`/home/mingzq/mnt/srv78/rk/rk3576/Linux_Platform_SDK`。',
   '- SDK 根：文档统一用 `$SDK` 指代你的 Rockchip Linux SDK 根（如 `~/rk/rk3588/linux6.1-sdk`）。'],
]);
edit('rk-isp-tune/references/aiq-architecture.md', [
  ['- RK3588: `$SDK/external/camera_engine_rkaiq/`（`/home/mingzq/mnt/srv78/rk/rk3588/linux6.1-sdk/external/camera_engine_rkaiq`）',
   '- RK3588: `$SDK/external/camera_engine_rkaiq/`（如 `~/rk/rk3588/linux6.1-sdk/external/camera_engine_rkaiq`）'],
  ['- RK3576: 同上 + 独立调参树 `/home/mingzq/mnt/srv78/rk/rk3576/camera_engine_rkaiq`（branch `linux-6.1-stan-rkr6`，已有 build_test/ 配 ISP39/rk3576）',
   '- RK3576: 同上；若你有单独 clone 的 rkaiq 调参工作树也可直接用（配 `-DRKAIQ_TARGET_SOC=rk3576 -DISP_HW_V39`）'],
]);
edit('rk-isp-tune/references/rebuild.md', [
  ['独立树 `/home/mingzq/mnt/srv78/rk/rk3576/camera_engine_rkaiq`（remote 指 192.168.1.77 内网 gerrit，branch `linux-6.1-stan-rkr6`）：',
   '独立树（自行 clone 的 camera_engine_rkaiq，用于脱离 SDK 快速改 rkaiq）：'],
  ['cd /home/mingzq/mnt/srv78/rk/rk3576/camera_engine_rkaiq', 'cd <你的独立树路径>'],
  ['- srv78 是多用户构建服务器——**起后台构建前 `ps aux | grep make` 看有没有别人的构建**在跑同一棵树。',
   '- 共享构建服务器上**起后台构建前 `ps aux | grep make` 看有没有别人的构建**在跑同一棵树。'],
]);
edit('rk-isp-tune/references/tool-server-protocol.md', [
  ['板在 office LAN 后 → 两条路都经 ssh', '板不在直连网络（跳板/NAT 后）→ 两条路都经 ssh'],
]);

// 全库扫(排除 .git): 个人板名 → 占位名(含历史 industrial, 防止旧引用回流)
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (TEXT_EXT.has(path.extname(p))) {
      const s = fs.readFileSync(p, 'utf8');
      const t = s.split('devkit3588').join('myboard')
                .split('industrial').join('myboard')
                .split('~/mnt/srv78/rk/sdk/isp').join('<你的 RK 官方 ISP 文档库>');
      if (t !== s) fs.writeFileSync(p, t);
    }
  }
}
walk(REL);
console.log('脱敏替换完成');
EOF

# 4) 整文件模板覆盖（模板内嵌, heredoc 引号定界符防展开）
cat > release/README.md <<'TPL_RELEASE_README'
# RK Camera Skills

![整体架构](diagram/architecture.svg)

Rockchip sensor 开发 + ISP 调试技能集（Claude Code skills）。面向 RK3588 (ISP30) / RK3576 (ISP39) Linux SDK 架构，可扩展其他 ISP 代际。

| 目录 | skill | 覆盖 |
|---|---|---|
| `rk-sensor-bringup/` | sensor 点亮→出图 | 硬件/I2C 检查、驱动移植、camera DTS、media 拓扑验证、RAW 抓图解码 |
| `rk-isp-tune/` | rkaiq 运行时 + ISP 调参 | 3A server 启停/日志/IQ 文件链、调参协议逆向文档、IQ 静态调参 |
| `webui/` | raw 预览控制台（独立产品） | node 单运行时：MJPEG raw 预览 + sensor/VCM 直控 + 快照 + log 窗 |

## 安装

```bash
git clone <repo> ~/rk-camera-skills
# 三个目录都链接进 Claude skills 目录
for s in rk-sensor-bringup rk-isp-tune; do
  ln -sfn ~/rk-camera-skills/$s ~/.claude/skills/$s
done
```

新开 Claude Code 会话生效；触发词见各 SKILL.md 的 description（中文："sensor 不出图"、"点亮"、"3A server"、"IQ 文件"、"调参"、"实时预览"等）。

## 首次配置

1. **配 ssh 别名**：`~/.ssh/config` 里给你的板加免密条目（`Host myboard` / `HostName <ip>` / `User root`…）——文档与脚本统一 `ssh <别名>`，无板卡注册表。
2. **host 依赖**：node ≥18 + jq（web 控制台：`cd webui/js && npm install`，依赖 ssh2/sharp）。
3. **板上依赖**：ssh 可达（sshd ≥6.7）；`media-ctl`/`v4l2-ctl`。raw-only：连接即停 3A，sensor 直控不依赖 rkaiq。

## 快速上手

```bash
ssh <别名> 'uname -r; ls /dev/media*'         # 连通 + camera 栈在位
ssh <别名> 'pgrep -af rkaiq_3A_server; ls /tmp/UNIX.domain*'   # 3A 状态
cd webui/js && npm install        # 首次
node server.js                                # web raw 预览+sensor 直控 http://localhost:8092(面板连接)
```

## 核心技术点

- **调参协议**：`rk-isp-tune/references/tool-server-protocol.md` 是从 rkaiq 源码逆向的完整协议文档（帧格式 + JSON uapi 命令表 + 单位换算 + unix 直连通道）；实时调参客户端已随 raw-only 裁剪退役（协议知识保留，git 历史捡回）。
- **RAW 解码坑**：rkcif compact RAW10 的 stride 是 256 字节对齐（`bytesused/height` 一除便知；web 控制台经 rkcif compact_test 强制非紧凑避开）。
- **bring-up 方法论**：8 阶段分层验证 + 排障树 + 噪声日志清单（`rk-sensor-bringup/references/`）。
- **webui 架构详图**：`diagram/webui-console-flow/`（架构文档 + 全链路数据流图）。

## 局限

- web 控制台为 raw-only（MJPEG raw 预览 + sensor/VCM 直控）；ISP 阶段（NV12 预览 + uapi 调参）已裁剪，捡回路线见 `webui/js/README.md`。
TPL_RELEASE_README
cat > release/.gitignore <<'TPL_GITIGNORE'
node_modules/
TPL_GITIGNORE
# 架构图（源在 diagram/，随文档一起发布）
mkdir -p release/diagram release/diagram/webui-console-flow
cp diagram/rk-camera-skills-architecture/architecture.svg release/diagram/
cp diagram/rk-camera-skills-architecture/architecture@2x.png release/diagram/
cp diagram/webui-console-flow/architecture.md diagram/webui-console-flow/webui-console-flow.svg \
   diagram/webui-console-flow/webui-console-flow@2x.png release/diagram/webui-console-flow/

# 5) 审计（任何命中即失败，不污染 release 仓库）
if grep -rnE --exclude-dir=.git "mingzq|srv78|devkit3588|industrial|192\.168\.1\.77|w/notes|recomputer|-J pve" release/ \
   | grep -vE "^\s*$"; then
    echo "!! 审计发现敏感信息，中止（release 已重建但未提交，请检查）" >&2; exit 1
fi
echo "审计: 0 命中 ✅"

# 6) 语法检查
if command -v node >/dev/null; then   # js 控制台语法检查(node_modules 不需要)
    for f in release/webui/js/*.js; do
        node --check "$f" || { echo "!! js 语法失败: $f" >&2; exit 1; }
    done
fi
echo "语法检查: 全部 OK ✅"

# 7) 入库（staged，不自动 commit 除非 --commit）
git -C release add -A
if [ "${1:-}" = "--commit" ]; then
    git -C release -c user.name="$(git config user.name || echo mingzq)" \
        -c user.email="$(git config user.email || echo mingzq@local)" \
        commit -m "重建发布版 $(date +%Y-%m-%d)" -q
    echo "已提交: $(git -C release log --oneline -1)"
else
    echo "已暂存（review 后提交）: git -C release status --short"
    git -C release status --short | head -10
fi
