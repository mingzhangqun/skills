# rk-cam — Rockchip camera 全旅程 skill（点亮 → 出图正常 → 调好图）

Claude skill：拿一颗新 sensor，从硬件上电到稳定出图、再到**按症状描述调画质**的全流程知识 + 自带 web 预览控制台。

v0.1.0（2026-10-18）· MIT License（见 [LICENSE](LICENSE)）

## 它能做什么

- **第一幕·点亮 sensor**：供电/I2C 检查 → 驱动移植 → DTS 配置 → media pipeline 验证 → RAW 出图。分层验证方法论（每层拿到确凿证据再进下一层）+ 完整排障树。
- **第二幕·ISP 出图基本正常**：rkaiq/3A server 运行时（启停/日志/架构）、IQ 文件匹配与部署、"能出图"最小参数集与换 sensor 移植清单。
- **第三幕·按描述调画质**：你描述症状（"画面偏绿 / 夜间噪点多 / 过曝"），Claude 走 **量化快照 → 症状→参数方向 → 控制台改 IQ → 对比验证** 的闭环。
- 深水区按需下钻：调参协议（unix 直连）逆向文档、rkaiq 架构源码级说明、rkaiq 重编指引、官方文档地图。

## 环境要求

| 端 | 要求 |
|---|---|
| host | Linux / macOS + node ≥ 16 + npm；`~/.ssh/config` 里有目标板的免密别名 |
| 板 | Rockchip Linux SDK 镜像（buildroot 或 systemd 均可），ssh 可达 |
| 控制台 | `script/` 下 `npm install`（sharp 为原生二进制，需联网；离线环境提前在有网机器装好再拷贝） |

**支持分级**：RK3588 / RK3576 板测级；RK3572 / RV1106 / RV1103B / RV1126B 知识级（webui 已知限制：buildroot 镜像上 IQ 探测依赖 journalctl、Sensor 源 RAW 直解仅 RG10U 格式）；RV1126 经典款（ISP20/xml）仅点亮，调参走 PC IQ Tool。

板卡 ssh 别名示例（`~/.ssh/config`，skill 文档统一用 `<别名>` 占位）：

```
Host rk3588
    HostName 192.168.x.x        # 板子 IP（建议在路由器绑静态租约）
    User root
    # Port 22 / ProxyJump 跳板 / IdentityFile 密钥 按需
```

## 安装

```bash
# 方式一：整目录拷入
cp -r rk-cam ~/.claude/skills/

# 方式二：clone 仓库后 symlink（便于随仓库更新）
ln -sfn /path/to/rk-cam ~/.claude/skills/rk-cam
```

## 3 分钟上手

1. 起控制台：

   ```bash
   cd rk-cam/script && npm install    # 首次
   node rkcam-console.js              # 浏览器 http://localhost:8092，面板选板连接
   ```

   也可把单文件拷到**板上原生运行**（自动识别 rockchip device-tree → 免 host ssh，板上只需 `npm i sharp`）。

2. 对 Claude 说（示例）：
   - “帮我点亮 os04c10，板子别名 rk3588”
   - “rkaiq 起来了但画面偏绿，怎么调？”
   - “夜间噪点太多，把 3DNR 加强一些”
3. Claude 按 skill 三幕主线推进，用控制台快照做量化对比，最终改动固化到板上 IQ 文件。

## 目录

```
SKILL.md       Claude 读的主线（三幕 + 全部 reference 索引）
references/    13 篇：点亮侧 / 运行时侧 / 调参侧 + 协议·架构·重编深水区
script/        web 控制台发布位：rkcam-console.js 单文件（esbuild，html+schema 内嵌）
               + package.json（sharp/ssh2 消费者依赖）
```

## 由来与边界

- 2026-10 由 rk-sensor-bringup + rk-isp-tune 两个 skill 合并而成（旅程本就一条）。
- 控制台源码与构建器在开发仓库根 `webui/`（发布包不含，改源码后 `node webui/dist.js` 重建 script/ 产物）。
- 官方 Rockchip PDF 有版权条款（不得再分发）：本 skill 内均为**提炼 + 标注出处**，只引用路径，永不拷贝原文。
