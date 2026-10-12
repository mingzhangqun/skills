---
name: rk-isp-tune
description: >-
  Rockchip ISP 参数调节与 web 实时预览：rkaiq 调参协议实时调参（unix 直连 3A / tool_server 5543；
  AE 曝光/AWB 白平衡/降噪/锐化/饱和度）、MJPEG web 预览控制台、IQ 文件静态调参。
  适用于"调参/tuning/画质/偏色/噪点/过曝/曝光不动/白平衡/CCM/3DNR/锐化/实时预览/
  web 看图/抓图对比/IQ 文件怎么改"等场景。
  支持 RK3588 (ISP30) / RK3576 (ISP39)。sensor 不出图先走 rk-sensor-bringup；
  3A server/IQ 文件运行问题走 rk-aiq-runtime。
---

# RK ISP 调参 + Web 实时预览

三个工具，按场景选：

| 场景 | 工具 |
|---|---|
| 看图 + 手动曝光（随时） | **web 控制台** `scripts/webui/js/server.js`（node，8092） |
| 快速改参数（立即生效） | `scripts/webui/js/aiq-client.js`（CLI）或控制台滑块 |
| 固化画质 / 按 ISO 精调 | IQ 文件静态调参（references/iq-params-map.md §5 流程） |

⚠ 前置：host 需要 node + `npm install`（js/ 目录，依赖 ssh2/sharp）。

## 1. Web 控制台（预览 + 调参一体，node）

```bash
cd scripts/webui/js && npm install        # 首次
node server.js --board devkit3588         # 浏览器 http://localhost:8092
```

- **预览通路（默认 RAW 直解）**：host ←ssh2← 板 `v4l2-ctl --stream-to=-`（rkcif RG10U
  非紧凑）→ half-res RGB → sharp JPEG → MJPEG。板上**零依赖**。NV12(ISP mainpath)
  选项在 mainpath 零输出缺陷的板上会黑屏 ~2s 后自动切回（troubleshooting §6）。
- 面板：格式框（板上枚举）/ sensor 档位单选（安全序列切换，超安全档标红拒绝）/
  全量节点+占用 / AEC 手动曝光 / AWB / NR / 饱和度 / 快照（`/tmp/rkcam_*.jpg`，量化用）。
- **调参通道**（自动）：优先 unix 直连 3A（`/tmp/UNIX.domain0`，ssh2 streamlocal，
  零板上部署）；板上 rkaiq_tool_server 在跑则走 tcp 5543。两者单客户端互斥。
- **手动曝光** = 唯一本板安全可用的实时调参：面板"手动冻结"（安全序列停流→停 3A）
  → 曝光/增益滑块 ssh 直写 sensor（读回校验）。**不碰 uapi AE**。
- 备选 mode B（板上 gst 出 mjpeg）已随 python 版退役；需要时按 git 历史翻 console.py。

## 2. CLI 实时调参（脚本化/远程）

```bash
cd scripts/webui/js
node aiq-client.js --board devkit3588 panel awb.mode manual
node aiq-client.js --board devkit3588 panel awb.gainB 300        # ×256 口径
node aiq-client.js --board devkit3588 panel ccm.saturation 128   # 128=中性
node aiq-client.js --board devkit3588 set /uapi/0/awb_uapi/wbgain '{"rgain":1.2,"bgain":1.8}'
node aiq-client.js --board devkit3588 --transport unix panel awb.gainR 300   # 强制 unix 直连
node aiq-client.js --board devkit3588 paths                       # 常用路径速查
```

- 协议细节（封包/命令表/单位换算三口径/通道互斥）→ `references/tool-server-protocol.md`。
- **写无回包**；READ 已禁（会崩 3A），验证靠画面/快照。
- ⚠ **uapi SET 仅在 ISP 流真正跑通的板子上可用**（SET 内部隐含 readback，引擎
  ctx 未初始化会 SEGV 3A——devkit3588 mainpath 零输出缺陷下 awb/cp 写必崩，
  2026-10-12 实锤）。锁曝光/增益一律走 sensor 直写（面板手动模式或
  `v4l2-ctl -d <subdev> -c exposure=…,analogue_gain=…`）。

## 3. 静态 IQ 调参

模块→路径→IQ 段映射、按 ISO 分段结构、改→校验→推板流程 → `references/iq-params-map.md`。
调参方向速查（偏色/噪点/过曝/拖影…） → `references/tuning-cookbook.md`。
官方参数语义深查（Tuning Guide 全模块 / ISP Dev Guide uapi 结构体 / Color Optimization） → `../rk-cam-shared/isp-docs-map.md`。

## 4. 三条铁律

1. **先量化再调**：控制台快照 + 数字化对比，别凭肉眼记忆。
2. **实时找手感、IQ 文件固化**：uapi 改的是运行态；最终画质要落 IQ 文件（防重启丢失）。
3. **单位三口径**（uapi 倍数/v4l2 ×1024/IQ Gain2Reg 表）换算错了参数差 3 个数量级。

## 5. 交接

- 预览没图像（黑屏/无流）→ **rk-sensor-bringup**（pipeline-debug 排障树）
- 3A server 起不来 / IQ 文件匹配 / rkaiq 重编 → **rk-aiq-runtime**
- 官方 PC IQ Tool（GUI 标定）→ redmine 下载（redmine-issue skill）
