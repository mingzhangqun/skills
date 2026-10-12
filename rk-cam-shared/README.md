# rk-cam-shared

三个 skill（`rk-sensor-bringup` / `rk-aiq-runtime` / `rk-isp-tune`）共用这里。**本目录没有 SKILL.md，不会被识别为 skill**，安装时随三个 skill 一起放进 skills 目录。

| 文件 | 内容 |
|---|---|
| `isp-docs-map.md` | Rockchip ISP 官方文档地图（按芯片代际索引文档包名/获取渠道） |

## 约定（2026-10-12 起，lib.sh/boards.json 退役）

- **板卡连接的真身 = `~/.ssh/config` 别名**（免密）。文档与脚本统一 `ssh <别名>`，
  无板卡注册表——连接选项（跳板/端口/密钥）都写进 ssh config。
- SDK 路径统一用 `$SDK` 指代，按板自行代入。
