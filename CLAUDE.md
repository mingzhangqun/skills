# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 仓库定位

Rockchip camera 技能集（Claude skills）的开发真身：两个 skill（bringup 点亮 / isp-tune 引擎域知识全集）+ webui（独立工具产品）。全部中文撰写。**不是可构建的软件项目**——交付物是 SKILL.md / references / webui js，验证靠语法检查与板上实测。

```
rk-sensor-bringup/   skill①：sensor 点亮→出图（8 阶段流程 + references）
rk-isp-tune/         skill③：实时调参知识（IQ 参数地图/调参手册/协议文档）
webui/               预览控制台（js/，node 单运行时，根目录独立产品，单文件 dist 发布）：
                     server.js 双源预览（raw=rkcif 直解+sensor 直控 / isp=mainpath NV12 直解，
                     3A 零操作）+ radio 原地切换
```

安装方式是 symlink（`ln -sfn ~/w/skills/<skill> ~/.claude/skills/`），本仓库才是真身；js 的跨目录 require 由 node 的 realpath 解析天然兼容 symlink。

## 常用命令

```bash
# 语法/静态检查（无构建系统，这就是"测试"）
node --check <脚本>.js

# 板上验证（真实验证手段；板=ssh 别名, 连接真身在 ~/.ssh/config）
ssh rk3588 'uname -r; ls /dev/media*; pgrep -af rkaiq_3A_server'
ssh rk3588 'v4l2-ctl --list-devices'
cd webui/js && npm install   # 首次(sharp/ssh2)
node server.js                                    # web 双源预览+sensor 直控 http://localhost:8092(面板选板)
```

git 提交在仓库根直接 commit（identity 已配 repo-local `mingzq <mingzq@local>`）。仓库无 python 依赖（webui 走 node，js/ 目录 `npm install`）。

## 官方文档引用纪律

官方 PDF 有 Rockchip 版权条款（不得再分发）：**只引用路径/链接，永不拷贝进仓库**。获取渠道分层（SDK 自带 / redmine documents/53 需账号 / 本机快照 `~/mnt/srv78/rk/sdk/isp/`）见 `rk-isp-tune/references/isp-docs-map.md`。skill 内提炼（标注出处）覆盖日常使用。

## 提交纪律

**git commit 前必须先确认**：列出将提交的文件清单 + commit message，经用户同意后再执行。例外：用户当次指令已明确要求提交时可直接执行。

## 内容约定

- 板卡连接用 `<别名>` 占位（真身 = `~/.ssh/config` 免密条目）；SDK 路径用 `$SDK` 占位——加新板不改文档。
- 提炼官方文档时：给"症状→动作"表 + 指回原典（文档名+章节），别整段抄写。
- git log 中文一行式，说清"改了什么+为什么"（参考 `git log` 既有风格）。
