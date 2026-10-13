---
name: rk-isp-tune
description: >-
  Rockchip ISP 调参 + rkaiq 运行时：rkaiq/3A server 启停、日志、IQ 文件匹配与更新（/etc/iqfiles）、
  rkaiq 源码重编部署；rkaiq 调参协议实时调参（unix 直连 3A / tool_server 5543；AE 曝光/AWB
  白平衡/降噪/锐化/饱和度）；web 实时预览控制台（仓库根 webui/，独立产品）；IQ 文件静态调参。
  适用于"调参/tuning/画质/偏色/噪点/过曝/曝光不动/白平衡/CCM/3DNR/锐化/实时预览/web 看图/
  抓图对比/IQ 文件怎么改/rkaiq 起不来/3A server/tool server/iqfiles 不匹配/rkaiq 重编/
  ISP 没有在跑/调参工具连不上"等场景。
  支持 RK3588 (ISP30) / RK3576 (ISP39) Linux SDK。sensor 不出图先走 rk-sensor-bringup。
---

# RK ISP 调参 + rkaiq 运行时

三个工具，按场景选：

| 场景 | 工具 |
|---|---|
| 看图 + sensor 直控（随时） | **web 控制台** `webui/js/server.js`（仓库根，node，8092） |
| 快速改参数（立即生效） | `webui/js/aiq-client.js`（CLI）或控制台滑块 |
| 固化画质 / 按 ISO 精调 | IQ 文件静态调参（references/iq-params-map.md §5 流程） |

⚠ 前置：§1/§2 的 webui 工具需要 node + `npm install`（webui/js，依赖 ssh2/sharp）；§3 运行时操作只需 ssh。

## 1. Web 控制台（预览 + 调参一体，node）

```bash
cd webui/js && npm install        # 首次
node server.js                             # 浏览器 http://localhost:8092(面板选板连接)
```

- **预览通路（默认 RAW 直解）**：host ←ssh2← 板 `v4l2-ctl --stream-to=-`（rkcif RG10U
  非紧凑）→ half-res RGB → sharp JPEG → MJPEG。板上**零依赖**。NV12(ISP mainpath)
  选项在 mainpath 零输出缺陷的板上会黑屏 ~2s 后自动切回（troubleshooting §6）。
- 面板：格式框（板上枚举）/ sensor 档位单选（安全序列切换，超安全档标红拒绝）/
  全量节点+占用 / Sensor 直控（曝光/增益…） / Focus / AWB / NR / 饱和度 / 快照（`/tmp/rkcam_*.jpg`，量化用）。
- **调参通道**（自动）：优先 unix 直连 3A（`/tmp/UNIX.domain0`，ssh2 streamlocal，
  零板上部署）；板上 rkaiq_tool_server 在跑则走 tcp 5543。两者单客户端互斥。
- **sensor 直控** = 唯一本板安全可用的实时调参：raw 阶段（连接即停 3A）自动加载
  Sensor 面板，曝光/增益滑块直写 subdev（读回校验）。**不碰 uapi AE**。
- 备选 mode B（板上 gst 出 mjpeg）已随 python 版退役；需要时按 git 历史翻 console.py。

## 2. CLI 实时调参（脚本化/远程）

```bash
cd webui/js
node aiq-client.js --host rk3588 panel awb.mode manual
node aiq-client.js --host rk3588 panel awb.gainB 300        # ×256 口径
node aiq-client.js --host rk3588 panel ccm.saturation 128   # 128=中性
node aiq-client.js --host rk3588 set /uapi/0/awb_uapi/wbgain '{"rgain":1.2,"bgain":1.8}'
node aiq-client.js --host rk3588 --transport unix panel awb.gainR 300   # 强制 unix 直连
node aiq-client.js --host rk3588 paths                       # 常用路径速查
```

- 协议细节（封包/命令表/单位换算三口径/通道互斥）→ `references/tool-server-protocol.md`。
- **写无回包**；READ 已禁（会崩 3A），验证靠画面/快照。
- ⚠ **uapi SET 仅在 ISP 流真正跑通的板子上可用**（SET 内部隐含 readback，引擎
  ctx 未初始化会 SEGV 3A——devkit3588 mainpath 零输出缺陷下 awb/cp 写必崩，
  2026-10-12 实锤）。锁曝光/增益一律走 sensor 直写（面板手动模式或
  `v4l2-ctl -d <subdev> -c exposure=…,analogue_gain=…`）。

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
                 PC IQ Tool（闭源，redmine 下载） / webui 的 aiq-client.js
```

- **3A server** = rkaiq 宿主进程：枚举每个 `/dev/mediaX`，找齐 `rkisp-isp-subdev` + `rkisp-input-params` + `rkisp-statistics` + `rkisp_mainpath` 四个实体才算有效链，按绑定的 sensor 实体名从 `/etc/iqfiles/` 配 IQ，`sysctl_init→prepare→start`。
- **tool server** = 独立进程：TCP 5543（PC 调参工具用）↔ UNIX domain `/tmp/UNIX.domain0`（转发给 3A server 里的 rkaiq core）。**先起 3A server 再起 tool server**（连不上 domain socket 只是打条日志，不退出）。
- Android 上**没有** 3A server——rkaiq 全量编成 librkaiq.so 链进 camera HAL provider 进程（本节 Linux 流程不适用 Android，见 references/troubleshooting.md §Android 差异）。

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
| 改 rkaiq 源码后重编（buildroot 单包 / 独立树） | `references/rebuild.md` |
| 起不来/崩溃/调参工具连不上/常见报错翻译 | `references/troubleshooting.md` |
| 自定义 3A 算法注册 / 官方 3A 架构文档 | `references/isp-docs-map.md` → 3A Development Guide |

## 7. 交接

- 预览没图像（黑屏/无流，sensor/media 层）→ **rk-sensor-bringup**（pipeline-debug 排障树）
- 官方 PC IQ Tool（GUI 标定）→ redmine 下载（redmine-issue skill）
