# JS 控制台（raw 预览 + sensor 直控，webui 唯一实现）

isp 阶段（3A 起 + aiq 调参通道 + AWB/NR 滑块 + CLI）2026-10-13 随 raw-only 裁剪退役——
稳定后按 git 历史捡回（switchPhase / /api/set / aiq-client.js / probeFormats 的 NV12 分支）。
node 单运行时，前端同构。

```
server.js           HTTP 服务 + 会话(连接/切档/拉流) + 安全语义
ssh-source.js       ssh2 拉流源(帧组装/死流看门狗/暂停窗口/退避)
decode.js           RG10U 非紧凑 → half-res RGB
media.js            板上探测(图发现/格式/模式梯子/节点/subdev 控件)
util.js             ssh2 连接(ssh -G 桥接别名)/exec 复用/主机探活
board-info.js       板端时间/CPU/RAM/网速轮询
public/index.html   面板(连接/Sensor 直控/Focus/快照/镜像/log 窗)
```

架构/流程详图（框图 + 字节级数据示例）：
`../../diagram/webui-console-flow/`（architecture.md + webui-console-flow.svg）。

## 实测数字（devkit3588 / imx708 / RG10U 1920x1080 / 同一 rkcif 节点）

| 项 | 值 |
|---|---|
| 拉流吞吐（全管线） | **27.5+ fps ≈ 114 MB/s**（千兆线速饱和） |
| JPEG 960x540 q70 | 2.54 ms/帧（sharp） |
| RAW10U+half 解码 | 1.02 ms/帧（typed array） |
| 连接建立 | ~2.3s（图发现 + preflight + 停 3A + 首帧） |

## 板级限制（2026-10-10 记录；⚠ 2026-10-13 部分翻案，见下）

**devkit3588 的 mainpath(video11) NV12 全零输出曾是"板级常态"**（跨重启复现）——raw-only
裁剪的直接动因之一。**2026-10-13 重启后翻案**：mainpath NV12 出真实场景内容，
ISP 阶段捡回的前提恢复——但 panic/SEGV 风险需在新状态下重新验证后再动，当前仍 raw-only。

## 运行

```bash
cd webui/js
npm install                       # sharp(原生二进制) + ssh2
node server.js [--port 8092] [--size 1920x1080] [--quality 70]
# 浏览器 http://localhost:8092
```
