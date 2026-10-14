# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 仓库定位

Rockchip camera 技能集（Claude skills）的开发真身：两个 skill（bringup 点亮 / isp-tune 引擎域知识全集）+ webui（独立工具产品）+ mkrelease 按需发布。全部中文撰写。**不是可构建的软件项目**——交付物是 SKILL.md / references / webui js，验证靠语法检查与板上实测。

```
rk-sensor-bringup/   skill①：sensor 点亮→出图（8 阶段流程 + references）
rk-isp-tune/         skill③：实时调参知识（IQ 参数地图/调参手册/协议文档）
webui/               预览控制台（js/，node 单运行时，根目录独立产品，单文件 dist 发布）：
                     server.js 双源预览（raw=rkcif 直解+sensor 直控 / isp=mainpath NV12 直解，
                     3A 零操作）+ radio 原地切换
mkrelease.sh         发布版生成器（自举：release/ 平时不占位，需要时一键重建独立 git 仓库；
                     .gitignore 的锚定 /release/ 规则保留，重建后仍生效）
diagram/             架构图（随发布拷入 release/diagram/）
```

安装方式是 symlink（`ln -sfn ~/w/skills/<skill> ~/.claude/skills/`），本仓库才是真身；js 的跨目录 require 由 node 的 realpath 解析天然兼容 symlink。

## 常用命令

```bash
# 发布（重建 release/ → 脱敏 → 审计 → 语法检查 → 提交 release 仓库）
./mkrelease.sh            # 不自动 commit
./mkrelease.sh --commit

# 语法/静态检查（无构建系统，这就是"测试"）
bash -n <脚本>.sh
node --check <脚本>.js

# 板上验证（真实验证手段；板=ssh 别名, 连接真身在 ~/.ssh/config）
ssh rk3588 'uname -r; ls /dev/media*; pgrep -af rkaiq_3A_server'
ssh rk3588 'v4l2-ctl --list-devices'
cd webui/js && npm install   # 首次(sharp/ssh2)
node server.js                                    # web raw 预览+sensor 直控 http://localhost:8092(面板选板)
```

git 提交在仓库根直接 commit（identity 已配 repo-local `mingzq <mingzq@local>`）。仓库无 python 依赖（webui 走 node，js/ 目录 `npm install`）。

## 发布体系（mkrelease.sh 的不变式）

- 发布版是**给外人用的独立仓库**，由 mkrelease.sh 按需重建（2026-10-12 起平时目录不占位——曾长期存在但从未配置 remote/发布，纯重建产物无保留价值）：开发版的私有信息（`mingzq|srv78|devkit3588|industrial|192.168.1.77|w/notes|recomputer|-J pve|~/mnt/srv78/rk/sdk/isp`）由 node 脱敏块与审计 grep 双重拦截——**任何命中直接中止**。新增引用本机路径/板名时，同步在 mkrelease.sh 脱敏规则里加替换。
- 两个文件走模板覆盖（release README、release/.gitignore）——模板以 heredoc 内嵌在 mkrelease.sh 第 4 步（2026-10-12 从 tools/release/ 收编，目录已删）；其余从开发版拷贝后文本替换。
- `.gitignore` 的 `/release/` 必须保持**锚定**——不锚定的 glob 会误伤仓库其它同名目录（历史教训：曾把模板目录一并忽略，模板丢过一次）。

## 官方文档引用纪律

官方 PDF 有 Rockchip 版权条款（不得再分发）：**只引用路径/链接，永不拷贝进仓库**。获取渠道分层（SDK 自带 / redmine documents/53 需账号 / 本机快照 `~/mnt/srv78/rk/sdk/isp/`）见 `rk-isp-tune/references/isp-docs-map.md`。skill 内提炼（标注出处）覆盖日常使用。

## 提交纪律

**git commit 前必须先确认**：列出将提交的文件清单 + commit message，经用户同意后再执行。适用两个仓库——本仓库与 `release/`（含 `mkrelease.sh --commit` 触发的自动提交）。例外：用户当次指令已明确要求提交时可直接执行。

## 内容约定

- 板卡连接用 `<别名>` 占位（真身 = `~/.ssh/config` 免密条目）；SDK 路径用 `$SDK` 占位——加新板不改文档。
- 提炼官方文档时：给"症状→动作"表 + 指回原典（文档名+章节），别整段抄写。
- git log 中文一行式，说清"改了什么+为什么"（参考 `git log` 既有风格）。
