# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 仓库定位

Rockchip camera 技能（Claude skill）的开发真身：**单一 skill `rk-camera`**（三幕全旅程：点亮 → ISP 出图正常 → 按描述调画质）+ skill 自带 webui 控制台。全部中文撰写。**不是可构建的软件项目**——交付物是 SKILL.md / references / webui js，验证靠语法检查与板上实测。

```
rk-camera/              唯一 skill（2026-10-18 由 rk-sensor-bringup + rk-isp-tune 两 skill 合并）：
                     SKILL.md 三幕主线（①点亮八阶段 ②rkaiq 运行时+IQ 文件 ③描述调参闭环）
                     references/ 13 个（点亮侧/运行时侧/调参侧 + 协议·架构·重编深水区）
                     script/     webui 控制台发布位：rkcam-console.js 单文件 + 消费者 package.json
                                 （sharp/ssh2 原生依赖不入包，script/ 下 npm i；
                                 node_modules 为 dev symlink 指根 webui/，gitignored）
webui/               预览控制台开发态（仓库根，skill 目录外——发布只发 rk-camera/，天然不含源码）：
                     js/ 源码（server.js 双源预览 raw=rkcif 直解+sensor 直控 /
                     isp=mainpath NV12 直解，3A 零操作 + radio 原地切换）
                     dist.js 构建器（esbuild bundle + html/schema 内嵌，产物输出 rk-camera/script/）
diagram/             rk-camera-journey.svg(+@2x.png) 工作流程与架构图（真身）；
                     发布副本=rk-camera/img/diagram.png（README 内嵌引用）——图更新后重建并 cp @2x.png 同步两处
```

安装方式是 symlink（`ln -sfn ~/w/skills/<skill> ~/.claude/skills/`），本仓库才是真身；js 的跨目录 require 由 node 的 realpath 解析天然兼容 symlink。

## 常用命令

```bash
# 语法/静态检查（无构建系统，这就是"测试"）
node --check <脚本>.js

# 板上验证（真实验证手段；板=ssh 别名, 连接真身在 ~/.ssh/config）
ssh rk3588 'uname -r; ls /dev/media*; pgrep -af rkaiq_3A_server'
ssh rk3588 'v4l2-ctl --list-devices'
cd webui/js && npm install         # 首次(sharp/ssh2)
node server.js                     # web 双源预览+sensor 直控 http://localhost:8092(面板选板)
node ../dist.js                    # 重建发布产物 rk-camera/script/rkcam-console.js
```

git 提交在仓库根直接 commit（identity 已配 repo-local `mingzq <mingzq@local>`）。仓库无 python 依赖（webui 走 node，js/ 目录 `npm install`）。

## 官方文档引用纪律

官方 PDF 有 Rockchip 版权条款（不得再分发）：**只引用路径/链接，永不拷贝进仓库**。获取渠道分层（SDK 自带 / redmine documents/53 需账号 / 本机快照）见 `rk-camera/references/isp-docs-map.md`。

**本机事实源**（skill 对外发布已脱敏为占位，真值只记在此，不随 skill 发布）：占位约定 `$SDK` / `<文档库>` / `<调参树>` / `<别名>`。

- `$SDK`：RK3588=`/home/mingzq/mnt/srv78/rk/rk3588/linux6.1-sdk`，RK3576=`/home/mingzq/mnt/srv78/rk/rk3576/Linux_Platform_SDK`，linux6.12 统一树（AIQ v6.0x33，一棵树编所有 SoC）=`/home/mingzq/mnt/srv78/rk/sdk/linux6.12-sdk`
- `<文档库>` = `~/mnt/srv78/rk/sdk/isp/`（redmine 快照 3.2G，索引 `rk-camera/references/isp-docs-map.md`）
- `<调参树>` = `/home/mingzq/mnt/srv78/rk/rk3576/camera_engine_rkaiq`（branch `linux-6.1-stan-rkr6`，remote=内网 gerrit）skill 内提炼（标注出处）覆盖日常使用。

## 提交纪律

**git commit 前必须先确认**：列出将提交的文件清单 + commit message，经用户同意后再执行。例外：用户当次指令已明确要求提交时可直接执行。

## 内容约定

- 板卡连接用 `<别名>` 占位（真身 = `~/.ssh/config` 免密条目）；SDK 路径用 `$SDK` 占位——加新板不改文档。
- 提炼官方文档时：给"症状→动作"表 + 指回原典（文档名+章节），别整段抄写。
- git log 中文一行式，说清"改了什么+为什么"（参考 `git log` 既有风格）。
