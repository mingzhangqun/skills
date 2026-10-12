# rk camera skills

RK sensor 开发 + ISP 调试技能集（RK3588 ISP30 / RK3576 ISP39，架构预留 RV1126B/ISP35）。

| 目录 | skill | 覆盖 |
|---|---|---|
| `rk-sensor-bringup/` | sensor 点亮→出图 | 硬件/I2C/驱动移植/DTS/pipeline 验证/RAW 抓图 |
| `rk-aiq-runtime/` | rkaiq / 3A server 运行 | 启停/日志/IQ 文件链路/重编部署/排障 |
| `rk-isp-tune/` | ISP 调参 + web 预览 | 实时调参协议客户端（unix 直连 3A 优先）+ web 控制台 + IQ 静态调参 |
| `rk-cam-shared/` | （共享层，非 skill） | ISP 官方文档地图 + 连接/路径约定 |

## 安装（symlink 进 ~/.claude/skills，本仓库为开发真身）

```bash
for s in rk-sensor-bringup rk-aiq-runtime rk-isp-tune; do
  ln -sfn ~/w/skills/$s ~/.claude/skills/$s
done
```

新会话生效（技能触发词见各 SKILL.md description）。

## host 依赖

- node ≥18（web 控制台：`cd rk-isp-tune/scripts/webui/js && npm install`，依赖 ssh2/sharp）
- ssh 免密可达板卡（连接真身 = `~/.ssh/config` 别名，文档统一 `ssh <别名>`）

## 首次上手

```bash
ssh <别名> 'uname -r; ls /dev/media*'                # 连通 + camera 栈在位
rk-aiq-runtime/scripts/rkaiq-ctl.sh <别名> status
cd rk-isp-tune/scripts/webui/js && node server.js    # web 预览+调参 http://localhost:8092
```
