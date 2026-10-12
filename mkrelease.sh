#!/usr/bin/env bash
# mkrelease.sh — 从开发版一键重建脱敏发布版 release/（幂等：重复执行结果一致）
# 用法: ./mkrelease.sh            # 重建 + 审计 + 语法检查 + git add（不自动 commit）
#       ./mkrelease.sh --commit   # 重建后直接 commit（信息自动带时间戳）
#
# 设计:
#   - 四个整文件重写的（release 根 README / rk-cam-shared README / boards.json 占位版 /
#     release/.gitignore）→ 模板以 heredoc 内嵌在本脚本第 4 步（保证字节稳定；
#     2026-10-12 从 tools/release/ 收编，该目录已删除）
#   - 其余文件 → 从开发版拷贝后做文本替换（脱敏规则集中在下方 python 块）
#   - release/.git 保留（独立仓库），每次重建后 git add -A，变更可 diff 可回滚
set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"   # 本脚本位于仓库根
REL="$ROOT/release"
cd "$ROOT"

# 1) 清空 release（保留 .git）
find "$REL" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
# 2) 拷贝开发版（排除 pyc 缓存）
for d in rk-sensor-bringup rk-aiq-runtime rk-isp-tune rk-cam-shared; do
    cp -r "$ROOT/$d" "$REL/$d"
done
find "$REL" -name __pycache__ -type d -exec rm -rf {} + 2>/dev/null || true
rm -rf "$REL/rk-isp-tune/scripts/webui/js/node_modules"   # js 控制台 npm 依赖(含 sharp 原生二进制, 使用者自行 npm install)

# 3) 文本脱敏（规则变更在这改）
python3 - <<'EOF'
import pathlib
REL = pathlib.Path("release")

def edit(rel, pairs):
    p = REL / rel
    s = p.read_text()
    for old, new in pairs:
        if old not in s:
            raise SystemExit(f"!! 脱敏规则失配（源文件可能已改）: {rel}: {old[:60]}")
        s = s.replace(old, new)
    p.write_text(s)

edit("rk-sensor-bringup/SKILL.md", [
    ("source /home/mingzq/w/skills/rk-cam-shared/lib.sh",
     "source ~/.claude/skills/rk-cam-shared/lib.sh   # 按实际安装位置调整；本 skill 目录的 ../rk-cam-shared/lib.sh"),
    ("- SDK 根：RK3588=`/home/mingzq/mnt/srv78/rk/rk3588/linux6.1-sdk`，RK3576=`/home/mingzq/mnt/srv78/rk/rk3576/Linux_Platform_SDK`。",
     "- SDK 根：文档统一用 `$SDK` 指代你的 Rockchip Linux SDK 根（如 `~/rk/rk3588/linux6.1-sdk`），板卡→SDK 的实际映射放在 `rk-cam-shared/boards.json`。"),
])
edit("rk-aiq-runtime/SKILL.md", [
    ("source /home/mingzq/w/skills/rk-cam-shared/lib.sh",
     "source ~/.claude/skills/rk-cam-shared/lib.sh   # 按实际安装位置调整"),
])
edit("rk-aiq-runtime/references/aiq-architecture.md", [
    ("- RK3588: `$SDK/external/camera_engine_rkaiq/`（`/home/mingzq/mnt/srv78/rk/rk3588/linux6.1-sdk/external/camera_engine_rkaiq`）",
     "- RK3588: `$SDK/external/camera_engine_rkaiq/`（如 `~/rk/rk3588/linux6.1-sdk/external/camera_engine_rkaiq`）"),
    ("- RK3576: 同上 + 独立调参树 `/home/mingzq/mnt/srv78/rk/rk3576/camera_engine_rkaiq`（branch `linux-6.1-stan-rkr6`，已有 build_test/ 配 ISP39/rk3576）",
     "- RK3576: 同上；若你有单独 clone 的 rkaiq 调参工作树也可直接用（配 `-DRKAIQ_TARGET_SOC=rk3576 -DISP_HW_V39`）"),
])
edit("rk-aiq-runtime/references/rebuild.md", [
    ("独立树 `/home/mingzq/mnt/srv78/rk/rk3576/camera_engine_rkaiq`（remote 指 192.168.1.77 内网 gerrit，branch `linux-6.1-stan-rkr6`）：",
     "独立树（自行 clone 的 camera_engine_rkaiq，用于脱离 SDK 快速改 rkaiq）："),
    ("cd /home/mingzq/mnt/srv78/rk/rk3576/camera_engine_rkaiq", "cd <你的独立树路径>"),
    ("- srv78 是多用户构建服务器——**起后台构建前 `ps aux | grep make` 看有没有别人的构建**在跑同一棵树。",
     "- 共享构建服务器上**起后台构建前 `ps aux | grep make` 看有没有别人的构建**在跑同一棵树。"),
])
edit("rk-cam-shared/lib.sh", [
    ('connect 形如 "ssh -o A -o B -J pve root@ip"', 'connect 形如 "ssh -o A -o B [-J 跳板] root@ip"'),
])
edit("rk-isp-tune/references/tool-server-protocol.md", [
    ("板在 office LAN 后 → 两条路都经 ssh", "板不在直连网络（跳板/NAT 后）→ 两条路都经 ssh"),
])
# 个人板名 → 占位名（含历史 industrial，防止旧引用回流）
for p in REL.rglob("*"):
    if p.suffix in {".md", ".sh", ".py", ".json", ".html", ".js"} and p.is_file():
        s = p.read_text()
        t = (s.replace("devkit3588", "myboard").replace("industrial", "myboard")
               .replace("~/mnt/srv78/rk/sdk/isp", "<你的 RK 官方 ISP 文档库>"))
        if t != s:
            p.write_text(t)
print("脱敏替换完成")
EOF

# 4) 整文件模板覆盖（模板内嵌, heredoc 引号定界符防展开）
cat > release/README.md <<'TPL_RELEASE_README'
# RK Camera Skills

![整体架构](diagram/architecture.svg)

Rockchip sensor 开发 + ISP 调试技能集（Claude Code skills）。面向 RK3588 (ISP30) / RK3576 (ISP39) Linux SDK 架构，可扩展其他 ISP 代际。

| 目录 | skill | 覆盖 |
|---|---|---|
| `rk-sensor-bringup/` | sensor 点亮→出图 | 硬件/I2C 检查、驱动移植、camera DTS、media 拓扑验证、RAW 抓图解码 |
| `rk-aiq-runtime/` | rkaiq / 3A server 运行 | 启停/日志/IQ 文件链路/重编部署/排障 |
| `rk-isp-tune/` | ISP 调参 + web 预览 | rkaiq 调参协议实时调参（unix 直连 3A 优先 / tool_server 5543 兜底，逆向文档+node 客户端）、MJPEG web 控制台、IQ 静态调参 |
| `rk-cam-shared/` | （共享层，非 skill） | 板卡档案 boards.json + rsh/rscp 函数库 |

## 安装

```bash
git clone <repo> ~/rk-camera-skills
# 四个目录都链接进 Claude skills 目录（rk-cam-shared 无 SKILL.md，不会出现在技能列表，但脚本依赖它）
for s in rk-sensor-bringup rk-aiq-runtime rk-isp-tune rk-cam-shared; do
  ln -sfn ~/rk-camera-skills/$s ~/.claude/skills/$s
done
```

新开 Claude Code 会话生效；触发词见各 SKILL.md 的 description（中文："sensor 不出图"、"点亮"、"3A server"、"IQ 文件"、"调参"、"实时预览"等）。

## 首次配置

1. **填板卡档案**：`rk-cam-shared/boards.json` 里把 `example-rk3588` 改成你的板（连接命令/芯片/SDK 绝对路径）——字段说明见 `rk-cam-shared/README.md`。
2. **host 依赖**：node ≥18 + jq（web 控制台：`cd rk-isp-tune/scripts/webui/js && npm install`，依赖 ssh2/sharp）。
3. **板上依赖**：ssh 可达（sshd ≥6.7，unix 直连通道需要）；`media-ctl`/`v4l2-ctl`；调参默认 unix 直连 3A（`rkaiq_3A_server` 在跑即可，零额外部署），走 tool_server 5543 兜底时才需装它（两者单客户端互斥）。

## 快速上手

```bash
source ~/.claude/skills/rk-cam-shared/lib.sh
rk_boards                                   # 列板卡
rk-aiq-runtime/scripts/rkaiq-ctl.sh <板名> status
cd rk-isp-tune/scripts/webui/js && npm install        # 首次
node server.js                                # web 预览+调参 http://localhost:8092(面板连接)
```

## 核心技术点

- **调参协议**：`rk-isp-tune/references/tool-server-protocol.md` 是从 rkaiq 源码逆向的完整协议文档（帧格式 + JSON uapi 命令表 + 单位换算 + unix 直连通道），配 node 客户端 `aiq-client.js`（默认 ssh 直连 3A 的 /tmp/UNIX.domain0，免装 tool_server），可脱离闭源 PC IQ Tool 做实时调参。
- **RAW 解码坑**：rkcif compact RAW10 的 stride 是 256 字节对齐（`bytesused/height` 一除便知；web 控制台经 rkcif compact_test 强制非紧凑避开）。
- **bring-up 方法论**：8 阶段分层验证 + 排障树 + 噪声日志清单（`rk-sensor-bringup/references/`）。

## 局限

- NR/锐化的实时参数字段名随 ISP 代际变化，v1 仅提供模块级手动模式切换，细调用 get→改→set（read-modify-write）。
- web 控制台调参面板依赖板上 tool server；无 rkaiq 的系统（如 Armbian 原厂镜像）只能用 RAW 预览。
TPL_RELEASE_README
cat > release/rk-cam-shared/README.md <<'TPL_SHARED_README'
# rk-cam-shared — RK camera skills 共享层

三个 skill（`rk-sensor-bringup` / `rk-aiq-runtime` / `rk-isp-tune`）共用这里。**本目录没有 SKILL.md，不会被识别为 skill**，但脚本运行时依赖它——安装时必须随三个 skill 一起放进 skills 目录。

## 首次使用：填 boards.json

`boards.json` 是板卡档案（连接方式/芯片/ISP 代/SDK 路径），所有脚本经它定位板子与 SDK。把 example 条目改成你的板子：

```json
{
  "name": "myboard",
  "chip": "rk3588", "isp_gen": "ISP30", "iq_dir": "isp3x",
  "sdk": "/path/to/rk3588-linux6.1-sdk",
  "kernel": "/path/to/rk3588-linux6.1-sdk/kernel",
  "rkaiq": "/path/to/rk3588-linux6.1-sdk/external/camera_engine_rkaiq",
  "connect": "ssh -o BatchMode=yes root@192.168.x.x"
}
```

`connect` 是本机可直接执行的完整 ssh 命令（含跳板则加 `-J jump-host`）。

## 文件

| 文件 | 作用 |
|---|---|
| `boards.json` | 板卡档案 + 芯片→ISP→iqfiles 目录映射 |
| `lib.sh` | `rsh`（板上执行）/ `rscp_to/rscp_from`（传文件）/ `rk_board_*` / `rk_check_board` / `rk_media_dump` / `rk_sensor_entities` |

## 快速用法

```bash
source rk-cam-shared/lib.sh
rk_boards                     # 列板卡
rk_check_board myboard        # 连通 + camera 栈在位检查
rsh myboard 'v4l2-ctl --list-devices'
```
TPL_SHARED_README
cat > release/rk-cam-shared/boards.json <<'TPL_BOARDS_JSON'
{
  "_comment": "RK camera skills 板卡档案。把 example 改成你的板子（字段说明见同目录 README.md）；可加多块板。",
  "boards": [
    {
      "name": "example-rk3588",
      "desc": "示例条目——改成你的板子: 名字/芯片/ISP代/SDK绝对路径/连接命令",
      "chip": "rk3588",
      "isp_gen": "ISP30",
      "iq_dir": "isp3x",
      "sdk": "/path/to/rk3588-linux6.1-sdk",
      "kernel": "/path/to/rk3588-linux6.1-sdk/kernel",
      "rkaiq": "/path/to/rk3588-linux6.1-sdk/external/camera_engine_rkaiq",
      "rkaiq_standalone": null,
      "toolchain": "/path/to/rk3588-linux6.1-sdk/prebuilts/gcc/linux-x86/aarch64/gcc-arm-10.3-2021.07-x86_64-aarch64-none-linux-gnu/bin/aarch64-rockchip1031-linux-gnu-",
      "dtb": "your-board.dtb",
      "defconfig": "rockchip_rk3588_defconfig",
      "sensor": null,
      "connect": "ssh -o BatchMode=yes -o ConnectTimeout=6 root@192.168.1.100"
    }
  ],
  "sdk_map": {
    "rk3588": "/path/to/rk3588-sdk",
    "rk3576": "/path/to/rk3576-sdk",
    "rk1126b_ipc": "/path/to/rk1126b_ipc-sdk",
    "rk1126b_platform": "/path/to/rk1126b_platform-sdk"
  },
  "chip_isp_map": {
    "rk3588": {
      "isp": "ISP30",
      "iq_dir": "isp3x",
      "sensor_drv": "kernel/drivers/media/i2c",
      "docs": "docs/cn/Linux/Camera",
      "isp_doc": "官方 ISP 文档包名 ISP30_Doc_250902（可选，从 redmine 下载后见 rk-cam-shared/isp-docs-map.md）"
    },
    "rk3576": {
      "isp": "ISP39",
      "iq_dir": "isp39",
      "sensor_drv": "kernel/drivers/media/i2c",
      "docs": "docs/cn/Linux/Camera",
      "isp_doc": "官方 ISP 文档包名 ISP39_Doc_250324（可选，见 rk-cam-shared/isp-docs-map.md）"
    },
    "rv1126b": {
      "isp": "ISP35",
      "iq_dir": "isp35",
      "sensor_drv": "sysdrv/source/kernel/drivers/media/i2c",
      "docs": "docs/zh/isp"
    },
    "rk356x": {
      "isp": "ISP21",
      "iq_dir": "isp21",
      "sensor_drv": "kernel/drivers/media/i2c",
      "docs": "docs/cn/Linux/Camera"
    }
  }
}
TPL_BOARDS_JSON
cat > release/.gitignore <<'TPL_GITIGNORE'
__pycache__/
*.pyc
TPL_GITIGNORE
# 架构图（源在 diagram/，随文档一起发布）
mkdir -p release/diagram
cp diagram/rk-camera-skills-architecture/architecture.svg release/diagram/
cp diagram/rk-camera-skills-architecture/architecture@2x.png release/diagram/

# 5) 审计（任何命中即失败，不污染 release 仓库）
if grep -rnE --exclude-dir=.git "mingzq|srv78|devkit3588|industrial|192\.168\.1\.77|w/notes|recomputer|-J pve" release/ \
   | grep -vE "^\s*$"; then
    echo "!! 审计发现敏感信息，中止（release 已重建但未提交，请检查）" >&2; exit 1
fi
echo "审计: 0 命中 ✅"

# 6) 语法检查
for f in release/rk-cam-shared/lib.sh release/rk-aiq-runtime/scripts/*.sh; do
    bash -n "$f" || { echo "!! 语法失败: $f" >&2; exit 1; }
done
if command -v node >/dev/null; then   # js 控制台语法检查(node_modules 不需要)
    for f in release/rk-isp-tune/scripts/webui/js/*.js; do
        node --check "$f" || { echo "!! js 语法失败: $f" >&2; exit 1; }
    done
fi
jq empty release/rk-cam-shared/boards.json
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
