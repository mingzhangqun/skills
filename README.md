# rk camera skills

RK sensor 开发 + ISP 调试技能集（RK3588 ISP30 / RK3576 ISP39，架构预留 RV1126B/ISP35）。

| 目录 | skill | 覆盖 |
|---|---|---|
| `rk-sensor-bringup/` | sensor 点亮→出图 | 硬件/I2C/驱动移植/DTS/pipeline 验证/RAW 抓图 |
| `rk-isp-tune/` | ISP 调参 + rkaiq 运行 | 3A server 启停/日志/IQ 文件链/重编 + 调参协议/静态 IQ 调参 |

## 安装（symlink 进 ~/.claude/skills，本仓库为开发真身）

```bash
for s in rk-sensor-bringup rk-isp-tune; do
  ln -sfn ~/w/skills/$s ~/.claude/skills/$s
done
```

新会话生效（技能触发词见各 SKILL.md description）。

## host 依赖

- node ≥18（web 控制台：`cd webui/js && npm install`，依赖 ssh2/sharp）
- ssh 免密可达板卡（连接真身 = `~/.ssh/config` 别名，文档统一 `ssh <别名>`）
- 替代：**设备原生运行**——server.js 直跑板上（rockchip 自动识别 → native 模式，
  免 host ssh；板上只需 `npm i sharp`，详见 `webui/js/README.md`）

## 首次上手

```bash
ssh <别名> 'uname -r; ls /dev/media*'                # 连通 + camera 栈在位
ssh <别名> 'pgrep -af rkaiq_3A_server; ls /tmp/UNIX.domain*'   # 3A 状态
cd webui/js && node server.js                     # web 双源预览+sensor 直控 http://localhost:8092
```
