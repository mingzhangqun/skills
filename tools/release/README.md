# RK Camera Skills

![整体架构](diagram/architecture.svg)

Rockchip sensor 开发 + ISP 调试技能集（Claude Code skills）。面向 RK3588 (ISP30) / RK3576 (ISP39) Linux SDK 架构，可扩展其他 ISP 代际。

| 目录 | skill | 覆盖 |
|---|---|---|
| `rk-sensor-bringup/` | sensor 点亮→出图 | 硬件/I2C 检查、驱动移植、camera DTS、media 拓扑验证、RAW 抓图解码 |
| `rk-aiq-runtime/` | rkaiq / 3A server 运行 | 启停/日志/IQ 文件链路/重编部署/排障 |
| `rk-isp-tune/` | ISP 调参 + web 预览 | rkaiq 调参协议实时调参（unix 直连 3A 优先 / tool_server 5543 兜底，逆向文档+node 客户端）、MJPEG web 控制台、IQ 静态调参 |
| `rk-cam-shared/` | （共享层，非 skill） | 板卡档案 boards.json + rsh/rscp 函数库 |

## 安装

```bash
git clone <repo> ~/rk-camera-skills
# 四个目录都链接进 Claude skills 目录（rk-cam-shared 无 SKILL.md，不会出现在技能列表，但脚本依赖它）
for s in rk-sensor-bringup rk-aiq-runtime rk-isp-tune rk-cam-shared; do
  ln -sfn ~/rk-camera-skills/$s ~/.claude/skills/$s
done
```

新开 Claude Code 会话生效；触发词见各 SKILL.md 的 description（中文："sensor 不出图"、"点亮"、"3A server"、"IQ 文件"、"调参"、"实时预览"等）。

## 首次配置

1. **填板卡档案**：`rk-cam-shared/boards.json` 里把 `example-rk3588` 改成你的板（连接命令/芯片/SDK 绝对路径）——字段说明见 `rk-cam-shared/README.md`。
2. **host 依赖**：node ≥18 + jq（web 控制台：`cd rk-isp-tune/scripts/webui/js && npm install`，依赖 ssh2/sharp）；raw2png.sh 另需 python numpy（缺时自动用 `~/.venvs/rk-cam`）。
3. **板上依赖**：ssh 可达（sshd ≥6.7，unix 直连通道需要）；`media-ctl`/`v4l2-ctl`；调参默认 unix 直连 3A（`rkaiq_3A_server` 在跑即可，零额外部署），走 tool_server 5543 兜底时才需装它（两者单客户端互斥）。

## 快速上手

```bash
source ~/.claude/skills/rk-cam-shared/lib.sh
rk_boards                                   # 列板卡
rk-aiq-runtime/scripts/rkaiq-ctl.sh <板名> status
cd rk-isp-tune/scripts/webui/js && npm install        # 首次
node server.js --board <板名>                # web 预览+调参 http://localhost:8092
```

## 核心技术点

- **调参协议**：`rk-isp-tune/references/tool-server-protocol.md` 是从 rkaiq 源码逆向的完整协议文档（帧格式 + JSON uapi 命令表 + 单位换算 + unix 直连通道），配 node 客户端 `aiq-client.js`（默认 ssh 直连 3A 的 /tmp/UNIX.domain0，免装 tool_server），可脱离闭源 PC IQ Tool 做实时调参。
- **RAW 解码坑**：rkcif compact RAW10 的 stride 是 256 字节对齐（`raw2png.sh` 已处理，`bytesused/height` 一除便知）。
- **bring-up 方法论**：8 阶段分层验证 + 排障树 + 噪声日志清单（`rk-sensor-bringup/references/`）。

## 局限

- NR/锐化的实时参数字段名随 ISP 代际变化，v1 仅提供模块级手动模式切换，细调用 get→改→set（read-modify-write）。
- web 控制台调参面板依赖板上 tool server；无 rkaiq 的系统（如 Armbian 原厂镜像）只能用 RAW 预览。
