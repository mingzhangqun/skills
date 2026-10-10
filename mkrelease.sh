#!/usr/bin/env bash
# mkrelease.sh — 从开发版一键重建脱敏发布版 release/（幂等：重复执行结果一致）
# 用法: ./mkrelease.sh            # 重建 + 审计 + 语法检查 + git add（不自动 commit）
#       ./mkrelease.sh --commit   # 重建后直接 commit（信息自动带时间戳）
#
# 设计:
#   - 三个整文件重写的（release 根 README / rk-cam-shared README / boards.json 模板）
#     → tools/release/ 下维护模板，直接拷入（保证字节稳定）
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
rm -rf "$REL/rk-isp-tune/scripts/webui/js/node_modules"   # js 原型的 npm 依赖(含 sharp 原生二进制, 使用者自行 npm install)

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
    ("板在 office LAN 后 → 用", "板不在直连网络（跳板/NAT 后）→ 用"),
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

# 4) 整文件模板覆盖
cp tools/release/README.md release/README.md
cp tools/release/rk-cam-shared-README.md release/rk-cam-shared/README.md
cp tools/release/boards.json release/rk-cam-shared/boards.json
cp tools/release/gitignore release/.gitignore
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
for f in release/rk-cam-shared/lib.sh release/rk-sensor-bringup/scripts/*.sh release/rk-aiq-runtime/scripts/*.sh; do
    bash -n "$f" || { echo "!! 语法失败: $f" >&2; exit 1; }
done
python3 -m py_compile release/rk-isp-tune/scripts/webui/*.py && rm -rf release/rk-isp-tune/scripts/webui/__pycache__
if command -v node >/dev/null; then   # js 预览原型语法检查(node_modules 不需要)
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
