# rk-cam-shared — RK camera skills 共享层

三个 skill（`rk-sensor-bringup` / `rk-aiq-runtime` / `rk-isp-tune`）共用这里，**本目录没有 SKILL.md，不会被识别为 skill**。

## 文件

| 文件 | 作用 |
|---|---|
| `boards.json` | 板卡档案（name/chip/ISP 代/SDK 路径/连接命令）+ 芯片→ISP→iqfiles 目录映射。新增板卡照抄结构填字段即可 |
| `lib.sh` | `rsh`（板上执行）、`rscp_to/rscp_from`（传文件）、`rk_board_*`（板卡字段）、`rk_check_board` / `rk_media_dump` / `rk_sensor_entities`（板上检查）。所有脚本 `source rk-cam-shared/lib.sh` 后使用 |

## 快速用法

```bash
source rk-cam-shared/lib.sh
rk_boards                    # 列板卡
rk_check_board industrial    # 连通 + camera 栈在位检查
rsh industrial 'v4l2-ctl --list-devices'
```

## 连接拓扑（本工作站）

- `industrial`（RK3576）: `ssh industrial` 直连（recomputer-rk3576-industrial.lan）
- `devkit3588`（RK3588）: `ssh -J pve root@192.168.111.160`（office LAN，板子常关机）
- `rk1126b` 等其他板：往 boards.json 加条目

## 位置约定

- 开发仓库：`/home/mingzq/w/skills`（git）
- 安装：三个 skill 目录 symlink 到 `~/.claude/skills/`；本共享目录不安装，脚本通过 `$BASH_SOURCE` 相对定位（symlink 下也能解析）
