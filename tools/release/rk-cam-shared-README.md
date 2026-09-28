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
