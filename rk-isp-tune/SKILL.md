---
name: rk-isp-tune
description: >-
  Rockchip ISP 调参 + rkaiq 运行时：rkaiq/3A server 启停、日志、IQ 文件匹配与更新（/etc/iqfiles）、
  rkaiq 源码重编部署；rkaiq 调参协议（tool_server 5543 / unix 直连 3A，协议逆向文档；本板
  uapi 实时调参已退役，锁曝光/增益走 sensor 直写）；web 实时预览控制台（仓库根 webui/，
  独立产品，raw/ISP 双源）；IQ 文件静态调参；sensor 点亮后只求 ISP 正常出图的最小参数集、
  换 sensor 移植 IQ 文件清单（json 结构/关键参数分级）。
  适用于"调参/tuning/画质/偏色/噪点/过曝/曝光不动/白平衡/CCM/3DNR/锐化/实时预览/web 看图/
  抓图对比/IQ 文件怎么改/rkaiq 起不来/3A server/tool server/iqfiles 不匹配/rkaiq 重编/
  ISP 没有在跑/调参工具连不上/点亮后正常出图/IQ json 参数/换 sensor 改 IQ"等场景。
  支持 RK3588 (ISP30) / RK3576 (ISP39) Linux SDK。sensor 不出图先走 rk-sensor-bringup。
---

# RK ISP 调参 + rkaiq 运行时

三个工具，按场景选：

| 场景 | 工具 |
|---|---|
| 看图 + sensor 直控（随时） | **web 控制台** `webui/js/server.js`（仓库根，node，8092，raw/ISP 双源） |
| 固化画质 / 按 ISO 精调 | IQ 文件静态调参（references/iq-params-map.md §5 流程） |
| uapi 实时调参 | **已退役**（2026-10-13 裁剪；2026-10-14 复测本板仍不可用，见 §2） |

⚠ 前置：web 控制台需要 node + `npm install`（webui/js，依赖 ssh2/sharp）；§3 运行时操作只需 ssh。

## 1. Web 控制台（raw/ISP 双源预览 + sensor 直控，node）

```bash
cd webui/js && npm install        # 首次
node server.js                             # 浏览器 http://localhost:8092(面板选板连接)
# 板上直跑(免 host ssh): dev 树 rsync 到板 → npm i sharp → node server.js
#   rockchip 自动识别 → native 模式(启动自连/页面无 Connect; --native 强制 / --ssh 退回面板)
```

- **双源**（2026-10-14）：**3A 零操作**（webui 全程不碰 rkaiq），预览 = host ←ssh2← 板
  `v4l2-ctl --stream-to=-`（raw=rkcif RG10U 非紧凑 half-res / isp=mainpath NV12 全分辨率）
  → RGB → sharp JPEG → MJPEG，板上零依赖；radio 原地换源（`/api/source`）。
  板上原生运行（native）时同一管线走本机 spawn（NativeConn duck-type ssh2，上层零改动）。
- 面板：Sensor 直控（曝光/增益/翻转/测试图案…，subdev 控件全枚举）/ 分辨率切换
  （modeSel 双语义：raw=sensor 档原地换档 / isp=ISP 输出梯子缩放出流）/ Focus（VCM）/
  IQ 编辑（**主区底部左列工作台**，`/api/iq`：journalctl 回溯当前加载文件 + cat 解析，**严格 json 结构镜像树**——
  全文件全模块可编辑（场景三级嵌套、多场景天然支持）；按值类型出控件（bool→chk/枚举→select/
  范围→slider/数组→逗号框锁长度/**曲线组自动识别为可拖拽曲线**（DySetpoint/BLC/伽马等，ISO 对数横轴）/
  真矩阵→网格），元数据来自 `iq-schema.json`（`iq-schema-gen.js` 从 iq_parser_v2 头文件 M4 描述符生成）；
  改完 `Push` = 写回板上文件（.bak-月日 基线备份+滚动保留 3 份）+ **自动重启 3A 生效（硬校验: 新进程必须晚于写盘, 否则红字报错）**
  （ISP 源走停流→重启→复流序列，"3A 零被动操作"的唯一显式例外），`Pull` 重拉 / `Restore` 回最近备份；
  参数语义见 references/iq-json-key-params.md）/
  快照（`/tmp/rkcam_*.jpg`，量化用）/ 镜像 / log 窗（分级着色）。
- **sensor 直控** = 唯一本板安全可用的实时调参：滑块直写 subdev（白名单+读回校验，
  grabbed 控件自动进流暂停窗口重写）。**不碰 uapi AE**。
- sensor 档位切换：`/api/mode`（modeSel 下拉/API 双入口；停流→media-ctl 换档→重协商
  起流，原地完成不重建会话 ~2s）。
  超档拦截已退役（2026-10-14）：档位真值=设备枚举/回读，全幅直连已板测安全，
  板重启回全幅直接连入再切小即可。

## 2. uapi 实时调参（已退役，协议知识保留）

> 2026-10-13 随 webui raw-only 裁剪退役（客户端 aiq-client.js 在 git 历史）。
> 本板实锤（2026-10-14 复测维持）：**READ 必崩 3A**；**SET 包可送达但触发引擎重初始化**
> （AE 崩最小曝光/服务自重启出残废态）——本板 uapi 仍不可用。旧归因"ISP 流从未跑起
> → algo ctx 未初始化"已被推翻（流正常跑着复测仍如此），真因未明。ISP 出图正常的
> 板子按 `references/tool-server-protocol.md`（封包/命令表/单位换算三口径/通道互斥/
> unix 直连通道）重建即可。锁曝光/增益一律走 sensor 直写。

## 3. rkaiq 运行时（3A server / tool server / IQ 文件链）

### 3.1 架构（先记这张图）

```
┌─ 板上 ────────────────────────────────────────────────┐
│ rkaiq_3A_server (S40rkaiq_3A 开机自启)                  │
│   ├─ rkaiq core（3A 算法引擎，每个 /dev/mediaX 一个 ctx）│
│   │    └─ ipc_server ← UNIX socket /tmp/UNIX.domain0   │
│ ┌─ rkaiq_tool_server（PC 调参桥，手动起）               │
│ │    TCP 5543 ←──────────┐                             │
│ └────────────────────────┘                             │
└────────────────────────┼───────────────────────────────┘
                 PC IQ Tool（闭源，redmine 下载；webui 客户端已退役）
```

- **3A server** = rkaiq 宿主进程：枚举每个 `/dev/mediaX`，找齐 `rkisp-isp-subdev` + `rkisp-input-params` + `rkisp-statistics` + `rkisp_mainpath` 四个实体才算有效链，按绑定的 sensor 实体名从 `/etc/iqfiles/` 配 IQ，`sysctl_init→prepare→start`。
- **tool server** = 独立进程：TCP 5543（PC 调参工具用）↔ UNIX domain `/tmp/UNIX.domain0`（转发给 3A server 里的 rkaiq core）。**先起 3A server 再起 tool server**（连不上 domain socket 只是打条日志，不退出）。
- Android 上**没有** 3A server——rkaiq 全量编成 librkaiq.so 链进 camera HAL provider 进程（本节 Linux 流程不适用 Android）。

### 3.2 常用操作

```bash
ssh <别名> '/etc/init.d/S40rkaiq_3A start'    # 启动（buildroot 镜像；systemd 镜像用 systemctl start rkaiq_3A）
ssh <别名> 'killall rkaiq_3A_server'          # 停止（systemd 镜像会自动拉起, 停服务用 systemctl stop rkaiq_3A）
ssh <别名> 'pgrep -af rkaiq_3A_server'        # 状态
ssh <别名> 'dmesg | grep rkaiq | tail -30'    # 日志（stdout 全部进 syslog）
```

**关键行为**：3A server 起来后**不会自己开流**——ISP 在应用打开 mainpath video 节点时才真正启动。所以"3A server 在跑但抓不到图"要先确认有人在开流（v4l2-ctl / rkisp_demo / web 控制台）。

### 3.3 日志级别（环境变量，hex 编码）

```bash
# Linux: persist_camera_engine_log（Android: persist.vendor.rkisp.log）
ssh <别名> 'export persist_camera_engine_log=0x4ff4 && /etc/init.d/S40rkaiq_3A start'
```

格式（与 Android 一致）：**低 4bit=级别**（4=DEBUG）、**中 8bit=子模块**、**高位=模块掩码**。
常用值：全开 DEBUG `0x4ffffff`；CAMHW `0x4000000FF4`；AEC `0x1FF5`；AF `0x4FF4`。改级别必须重启 3A server 生效。

### 3.4 IQ 文件链路（最常见故障源）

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
- 更新板上 IQ：scp 到 /etc/iqfiles/ + 重启 3A（完整序列见 references/iqfile-guide.md §4）。
- host 侧验证/转换 IQ 文件：`rkisp_parser_demo`（buildroot HOST_DIR/bin/rkisp_parser，源码 `rkaiq_tool_server/rkisp_parser_demo/`）。

## 4. 静态 IQ 调参

**sensor 点亮后只求正常出图**（不纠结画质）：最小参数集 + 换 sensor 移植清单 → `references/iq-json-key-params.md`。
模块→路径→IQ 段映射、按 ISO 分段结构、改→校验→推板流程 → `references/iq-params-map.md`。
调参方向速查（偏色/噪点/过曝/拖影…） → `references/tuning-cookbook.md`。
官方参数语义深查（Tuning Guide 全模块 / ISP Dev Guide uapi 结构体 / Color Optimization） → `references/isp-docs-map.md`。

## 5. 三条铁律

1. **先量化再调**：控制台快照 + 数字化对比，别凭肉眼记忆。
2. **实时找手感、IQ 文件固化**：uapi 改的是运行态；最终画质要落 IQ 文件（防重启丢失）。
3. **单位三口径**（uapi 倍数/v4l2 ×1024/IQ Gain2Reg 表）换算错了参数差 3 个数量级。

## 6. 何时读哪个 reference

| 任务 | 读 |
|---|---|
| 调参协议封包/命令表/通道互斥 | `references/tool-server-protocol.md` |
| 3A server 启动流程源码级理解 / 为什么跳过某个 media 设备 | `references/aiq-architecture.md` |
| IQ 文件格式、匹配规则、xml/json/bin 差异 | `references/iqfile-guide.md` |
| 板上没有/不匹配 IQ 文件——SDK/GitHub 找候选、部署重启验证 | `references/iqfile-guide.md` §6 |
| IQ json 内部结构、"正常出图"最小参数集、换 sensor 移植清单 | `references/iq-json-key-params.md` |
| 改 rkaiq 源码后重编（buildroot 单包 / 独立树） | `references/rebuild.md` |
| 自定义 3A 算法注册 / 官方 3A 架构文档 | `references/isp-docs-map.md` → 3A Development Guide |

## 7. 交接

- 预览没图像（黑屏/无流，sensor/media 层）→ **rk-sensor-bringup**（pipeline-debug 排障树）
- 官方 PC IQ Tool（GUI 标定）→ redmine 下载（redmine-issue skill）
