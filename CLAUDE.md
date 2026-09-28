# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 仓库定位

Rockchip camera 技能集（Claude skills）的开发真身：三个 skill + 一个共享层 + 双仓库发布体系。全部中文撰写。**不是可构建的软件项目**——交付物是 SKILL.md / references / 脚本，验证靠语法检查与板上实测。

```
rk-sensor-bringup/   skill①：sensor 点亮→出图（8 阶段流程 + references）
rk-aiq-runtime/      skill②：rkaiq/3A server 运行与排障
rk-isp-tune/         skill③：5543 实时调参 + web 控制台（scripts/webui/console.py + aiq_client.py）
rk-cam-shared/       共享层，无 SKILL.md（不会被子代理识别为 skill）：
                     boards.json（板卡档案=唯一事实源：连接命令/SDK路径/芯片→ISP→iq_dir→官方文档包映射）
                     lib.sh（rsh/rscp/rk_board_*）、isp-docs-map.md（官方文档地图）、dl/（redmine 下载器）
release/             发布版，独立 git 仓库（嵌套）；.gitignore 用锚定的 /release/ 排除
tools/release/       发布模板（README/boards.json 占位版等，整文件覆盖进 release）
mkrelease.sh         一键重建发布版
diagram/             架构图（随发布拷入 release/diagram/）
```

安装方式是 symlink（`ln -sfn ~/w/skills/<skill> ~/.claude/skills/`），本仓库才是真身；脚本经 symlink 调用时必须用 `readlink -f` 解析相对路径（lib.sh 已处理）。

## 常用命令

```bash
# 发布（重建 release/ → 脱敏 → 审计 → 语法检查 → 提交 release 仓库）
./mkrelease.sh            # 不自动 commit
./mkrelease.sh --commit

# 语法/静态检查（无构建系统，这就是"测试"）
bash -n <脚本>.sh
python3 -m py_compile <脚本>.py
python3 -m json.tool rk-cam-shared/boards.json

# 板上验证（真实验证手段；板卡在 boards.json）
source rk-cam-shared/lib.sh
rk_check_board devkit3588
rsh devkit3588 'v4l2-ctl --list-devices'
rk-isp-tune/scripts/webui/console.py --board devkit3588   # web 预览 http://localhost:8090
```

git 提交在仓库根直接 commit（identity 已配 repo-local `mingzq <mingzq@local>`）。host python 依赖 numpy/PIL 走 `~/.venvs/rk-cam`（系统 python3 PEP668 且无 numpy）。

## 发布体系（mkrelease.sh 的不变式）

- release/ 是**给外人用的独立仓库**：开发版的私有信息（`mingzq|srv78|devkit3588|industrial|192.168.1.77|w/notes|recomputer|-J pve|~/mnt/srv78/rk/sdk/isp`）由 python 脱敏块与审计 grep 双重拦截——**任何命中直接中止**。新增引用本机路径/板名时，同步在 mkrelease.sh 脱敏规则里加替换。
- 三个文件走模板覆盖（release README、rk-cam-shared README、boards.json 占位版，在 tools/release/ 维护）；其余从开发版拷贝后文本替换。
- `.gitignore` 的 `/release/` 必须保持**锚定**（曾因无锚定把 tools/release/ 模板一并忽略，模板丢过一次）。

## 板上安全红线（改 aiq_client.py / console.py 前必读）

devkit3588（seeed rkaiq 镜像）实测出的致命操作，已封禁，勿"修复"回去：

1. **uapi READ 包（cmd_id=1）会把 rkaiq_3A_server 打成 SEGV**——`AiqClient.get()` 默认拒绝，`get_all()` 返回静态提示，不要恢复。
2. **手动 AE 的 uapi 写会打死 rkaiq 进程**，且进程退出清理 subdev fd 时触发内核 `subdev_close` NULL Oops（第三次 kernel panic 根因）——KEYMAP 无 ae.* 键是故意的；手动曝光唯一安全路径 = sensor 直写 `v4l2-ctl -d <subdev> -c exposure=…,analogue_gain=…`。
3. AEC 冷启动死锁（引擎清零曝光→stats 全黑→死循环）的解锁看门狗在 console.py `aec_unlock_watchdog()`，别删。
4. 板子 DVFS 已钉 performance（dvfs-pin.service）——防 rk860 供电 I2C 风暴 panic；测性能/功耗前别动它。

细节与证据链：`rk-aiq-runtime/references/troubleshooting.md`、`rk-isp-tune/references/tool-server-protocol.md`。

## 官方文档引用纪律

官方 PDF 有 Rockchip 版权条款（不得再分发）：**只引用路径/链接，永不拷贝进仓库**。获取渠道分层（SDK 自带 / redmine documents/53 需账号 / 本机快照 `~/mnt/srv78/rk/sdk/isp/`）见 `rk-cam-shared/isp-docs-map.md`。skill 内提炼（标注出处）覆盖日常使用。

## 提交纪律

**git commit 前必须先确认**：列出将提交的文件清单 + commit message，经用户同意后再执行。适用两个仓库——本仓库与 `release/`（含 `mkrelease.sh --commit` 触发的自动提交）。例外：用户当次指令已明确要求提交时可直接执行。

## 内容约定

- 板卡/SDK/路径等环境事实只写进 `rk-cam-shared/boards.json`，references 里用 `<板>` 占位——加新板不改文档。
- 提炼官方文档时：给"症状→动作"表 + 指回原典（文档名+章节），别整段抄写。
- git log 中文一行式，说清"改了什么+为什么"（参考 `git log` 既有风格）。
