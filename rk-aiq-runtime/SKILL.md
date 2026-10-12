---
name: rk-aiq-runtime
description: >-
  Rockchip rkaiq / rkaiq_3A_server / rkaiq_tool_server 运行与排障：3A server 启停、日志、
  IQ 文件匹配与更新（/etc/iqfiles）、rkaiq 源码重编部署。适用于"rkaiq 起不来/3A server/aiq server/
  tool server/IQ 文件/iqfiles 不匹配/rkisp 参数节点/rkaiq 重编/ISP 没有在跑/调参工具连不上"等场景。
  支持 RK3588 (ISP30) / RK3576 (ISP39) Linux SDK。sensor 点亮问题先走 rk-sensor-bringup；
  实时调参与 web 预览走 rk-isp-tune。
---

# RK AIQ 运行时（3A server / tool server / IQ 文件链）

## 0. 架构（先记这张图）

```
┌─ 板上 ────────────────────────────────────────────────┐
│ rkaiq_3A_server (S40rkaiq_3A 开机自启)                  │
│   ├─ rkaiq core（3A 算法引擎，每个 /dev/mediaX 一个 ctx）│
│   │    └─ ipc_server ← UNIX socket /tmp/UNIX.domain0   │
│ ┌─ rkaiq_tool_server（PC 调参桥，手动起）               │
│ │    TCP 5543 ←──────────┐                             │
│ └────────────────────────┘                             │
└────────────────────────┼───────────────────────────────┘
                 PC IQ Tool（闭源，redmine 下载） / rk-isp-tune 的 aiq-client.js
```

- **3A server** = rkaiq 宿主进程：枚举每个 `/dev/mediaX`，找齐 `rkisp-isp-subdev` + `rkisp-input-params` + `rkisp-statistics` + `rkisp_mainpath` 四个实体才算有效链，按绑定的 sensor 实体名从 `/etc/iqfiles/` 配 IQ，`sysctl_init→prepare→start`。
- **tool server** = 独立进程：TCP 5543（PC 调参工具用）↔ UNIX domain `/tmp/UNIX.domain0`（转发给 3A server 里的 rkaiq core）。**先起 3A server 再起 tool server**（连不上 domain socket 只是打条日志，不退出）。
- Android 上**没有** 3A server——rkaiq 全量编成 librkaiq.so 链进 camera HAL provider 进程（本 skill 不适用 Android，见 references/troubleshooting.md §Android 差异）。

## 1. 常用操作（scripts/rkaiq-ctl.sh 封装了以下全部）

```bash
source /home/mingzq/w/skills/rk-cam-shared/lib.sh
rsh <板> '/etc/init.d/S40rkaiq_3A start'    # 启动（start-stop-daemon 后台 + logger -t rkaiq_3A）
rsh <板> 'killall rkaiq_3A_server'          # 停止
rsh <板> 'pgrep -af rkaiq_3A_server'        # 状态
rsh <板> 'dmesg | grep rkaiq | tail -30'    # 日志（stdout 全部进 syslog）
```

快捷：`scripts/rkaiq-ctl.sh <board> status|start|stop|iq|log [N行]`。

**关键行为**：3A server 起来后**不会自己开流**——ISP 在应用打开 mainpath video 节点时才真正启动。所以"3A server 在跑但抓不到图"要先确认有人在开流（v4l2-ctl / rkisp_demo / web 控制台）。

## 2. 日志级别（环境变量，hex 编码）

```bash
# Linux: persist_camera_engine_log（Android: persist.vendor.rkisp.log）
rsh <板> 'export persist_camera_engine_log=0x4ff4 && /etc/init.d/S40rkaiq_3A start'
```

格式（与 Android 一致）：**低 4bit=级别**（4=DEBUG）、**中 8bit=子模块**、**高位=模块掩码**。
常用值：全开 DEBUG `0x4ffffff`；CAMHW `0x4000000FF4`；AEC `0x1FF5`；AF `0x4FF4`。改级别必须重启 3A server 生效。

## 3. IQ 文件链路（最常见故障源）

源 → 板：
```
$SDK/external/camera_engine_rkaiq/rkaiq/iqfiles/<ispXX>/<sensor>_<module>_<lens-name>.xml|.json
        │ buildroot: conver_iqfiles（BR2_PACKAGE_CAMERA_ENGINE_RKAIQ_IQFILE_USE_BIN 时转 .bin）
        ▼
板上 /etc/iqfiles/   ← 3A server 按实体名匹配 <sensor>_<camera-module-name>_<lens-name>
```

- `ispXX` 目录按芯片：RK3588=**isp3x**（ISP30），RK3576=**isp39**，RK356x=isp21，RV1126B=isp35。
- **文件名三段必须与 DTS 四件套精确对应**（camera-module-name/lens-name 改了 DTS 就得改文件名）。
- ISP 代际错配 = 崩溃级故障：**isp39 的 json 给 ISP30 的板 → rkaiq init 段 null → SIGSEGV**（tombstone 栈在 CacAlgoAdaptor::Config）。无匹配文件时 rkaiq 有兜底默认（Warning 日志可见）。
- 更新板上 IQ：`scripts/iq-push.sh <board> <iq文件>`（scp 到 /etc/iqfiles/ + 重启 3A server）。
- host 侧验证/转换 IQ 文件：`rkisp_parser_demo`（buildroot HOST_DIR/bin/rkisp_parser，源码 `rkaiq_tool_server/rkisp_parser_demo/`）。

## 4. 何时读哪个 reference

| 任务 | 读 |
|---|---|
| 3A server 启动流程源码级理解 / 为什么跳过某个 media 设备 | `references/aiq-architecture.md` |
| IQ 文件格式、匹配规则、xml/json/bin 差异 | `references/iqfile-guide.md` |
| 改 rkaiq 源码后重编（buildroot 单包 / 独立树） | `references/rebuild.md` |
| 起不来/崩溃/调参工具连不上/常见报错翻译 | `references/troubleshooting.md` |
| 自定义 3A 算法注册 / 官方 3A 架构文档 | `../rk-cam-shared/isp-docs-map.md` → 3A Development Guide |

## 5. 交接

- sensor/media 拓扑层问题 → **rk-sensor-bringup**
- 参数调节、web 实时预览/调参控制台 → **rk-isp-tune**（它的 aiq-client.js 默认 unix 直连 /tmp/UNIX.domain0，兜底才走 tool server 5543，与 tool server 单客户端互斥）
