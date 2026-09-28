# rk-cam-shared — RK camera skills 共享层

三个 skill（`rk-sensor-bringup` / `rk-aiq-runtime` / `rk-isp-tune`）共用这里，**本目录没有 SKILL.md，不会被识别为 skill**。

## 文件

| 文件 | 作用 |
|---|---|
| `boards.json` | 板卡档案（name/chip/ISP 代/SDK 路径/连接命令）+ 芯片→ISP→iqfiles→官方文档包映射（`chip_isp_map[].isp_doc`）。新增板卡照抄结构填字段即可 |
| `lib.sh` | `rsh`（板上执行）、`rscp_to/rscp_from`（传文件）、`rk_board_*`（板卡字段）、`rk_check_board` / `rk_media_dump` / `rk_sensor_entities`（板上检查）。所有脚本 `source rk-cam-shared/lib.sh` 后使用 |
| `isp-docs-map.md` | **RK 官方 ISP 文档地图**（~/mnt/srv78/rk/sdk/isp）：9 代际包 + 专题包 + 散装文档索引、"什么问题查哪本"速查。查官方参数语义/排障 FAQ/驱动文档先看这里 |

## 快速用法

```bash
source rk-cam-shared/lib.sh
rk_boards                    # 列板卡
rk_check_board devkit3588    # 连通 + camera 栈在位检查
rsh devkit3588 'v4l2-ctl --list-devices'
```

## 连接拓扑（本工作站）

- `devkit3588`（RK3588）: `ssh rk3588`（recomputer-rk3588-devkit.lan，用户 seeed，sudo 需密码）
- `rk1126b` 等其他板：往 boards.json 加条目

## 位置约定

- 开发仓库：`/home/mingzq/w/skills`（git）
- 安装：三个 skill 目录 symlink 到 `~/.claude/skills/`；本共享目录不安装，脚本通过 `$BASH_SOURCE` 相对定位（symlink 下也能解析）
