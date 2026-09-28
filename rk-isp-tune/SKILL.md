---
name: rk-isp-tune
description: >-
  Rockchip ISP 参数调节与 web 实时预览：rkaiq_tool_server 5543 协议实时调参（AE 曝光/AWB 白平衡/
  降噪/锐化/饱和度）、MJPEG web 预览控制台、IQ 文件静态调参。适用于"调参/tuning/画质/偏色/噪点/
  过曝/曝光不动/白平衡/CCM/3DNR/锐化/实时预览/web 看图/抓图对比/IQ 文件怎么改"等场景。
  支持 RK3588 (ISP30) / RK3576 (ISP39)。sensor 不出图先走 rk-sensor-bringup；
  3A server/IQ 文件运行问题走 rk-aiq-runtime。
---

# RK ISP 调参 + Web 实时预览

三个工具，按场景选：

| 场景 | 工具 |
|---|---|
| 看图（随时） | **web 控制台** `scripts/webui/console.py` |
| 快速改参数（立即生效） | `scripts/webui/aiq_client.py`（CLI）或控制台滑块 |
| 固化画质 / 按 ISO 精调 | IQ 文件静态调参（references/iq-params-map.md §5 流程） |

## 1. Web 控制台（预览 + 调参一体）

```bash
cd scripts/webui
./console.py --board devkit3588                    # dev: --dev /dev/videoN --size 1280x720
# 浏览器: http://localhost:8090
```

- **预览通路（默认）**：host ←ssh← 板 `v4l2-ctl --stream-to=-`（RAW NV12）→ numpy 转 RGB → MJPEG。板上**零依赖**。
- video 节点：不传 `--dev` 时自动从 media-ctl 找 mainpath；找错就 `--dev` 显式给。
- 分辨率/格式要与 sensor 出流一致（`v4l2-ctl --list-formats-ext` 查）；NV12 出不了图试 YUYV。
- **调参面板**：需要板上 `rkaiq_3A_server` + `rkaiq_tool_server` 都在跑（`rk-aiq-runtime` 的 `rkaiq-ctl.sh status` 检查；tool server 未跑时面板显示"未连接"）。AE/AWB/饱和度滑块即拖即生效；NR/锐化 v1 仅切手动模式（字段名随 ISP 代际变，用 read-modify-write，见 references/iq-params-map.md）。
- 快照按钮存 `/tmp/rkcam_*.jpg`——量化用（拉普拉斯均值=清晰度、均值=曝光）。
- 断流自动重启；host 端看不到原因时看 `/tmp/rkcam_src.err`（板端 v4l2-ctl stderr）。
- 备选 mode B（板上 gstreamer 出 mjpeg，host CPU 更省）: 板上 `gst-launch-1.0 v4l2src ! videoconvert ! jpegenc ! multipartmux ! tcpserversink port=5544`，host `./console.py --board X --src tcp://板IP:5544`（需 buildroot 开 multipart 插件）。

## 2. CLI 实时调参（脚本化/远程）

```bash
cd scripts/webui
./aiq_client.py --board devkit3588 panel ae.mode manual
./aiq_client.py --board devkit3588 panel ae.expTimeUs 20000        # 20ms
./aiq_client.py --board devkit3588 panel ae.analogGain 4096        # 4x（v4l2 口径 ×1024）
./aiq_client.py --board devkit3588 panel awb.mode manual
./aiq_client.py --board devkit3588 panel awb.gainB 300             # ×256 口径
./aiq_client.py --board devkit3588 get /uapi/0/ae_uapi/queryExpInfo   # 读当前曝光实况
./aiq_client.py --board devkit3588 set /uapi/0/awb_uapi/wbgain '{"rgain":1.2,"bgain":1.8}'
./aiq_client.py --board devkit3588 paths                          # 常用路径速查
```

协议细节（封包/命令表/单位换算三口径）→ `references/tool-server-protocol.md`。**写无回包**，验证用 get。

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
