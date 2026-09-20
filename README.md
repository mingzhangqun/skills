# rk camera skills

RK sensor 开发 + ISP 调试技能集（RK3588 ISP30 / RK3576 ISP39，架构预留 RV1126B/ISP35）。

| 目录 | skill | 覆盖 |
|---|---|---|
| `rk-sensor-bringup/` | sensor 点亮→出图 | 硬件/I2C/驱动移植/DTS/pipeline 验证/RAW 抓图 |
| `rk-aiq-runtime/` | rkaiq / 3A server 运行 | 启停/日志/IQ 文件链路/重编部署/排障 |
| `rk-isp-tune/` | ISP 调参 + web 预览 | 5543 实时调参协议客户端 + web 控制台 + IQ 静态调参 |
| `rk-cam-shared/` | （共享层，非 skill） | 板卡档案 boards.json + rsh/rscp 函数库 |

## 安装（symlink 进 ~/.claude/skills，本仓库为开发真身）

```bash
for s in rk-sensor-bringup rk-aiq-runtime rk-isp-tune; do
  ln -sfn ~/w/skills/$s ~/.claude/skills/$s
done
```

新会话生效（技能触发词见各 SKILL.md description）。

## host 依赖

- python3 + numpy/PIL（无则自动用 `~/.venvs/rk-cam`；建 venv: `python3 -m venv ~/.venvs/rk-cam && ~/.venvs/rk-cam/bin/pip install numpy pillow`）
- ssh 可达板卡（连接方式在 `rk-cam-shared/boards.json`）
- jq（rk-cam-shared/lib.sh）

## 首次上手

```bash
source rk-cam-shared/lib.sh && rk_boards
rk-aiq-runtime/scripts/rkaiq-ctl.sh <板名> status
rk-isp-tune/scripts/webui/console.py --board <板名>
```
