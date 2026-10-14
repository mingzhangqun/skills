# JS 控制台（raw/ISP 双源预览 + sensor 直控，webui 唯一实现）

raw 源=rkcif RAW 直解 + sensor/VCM 直控；ISP 源=mainpath NV12 直解（2026-10-14 上线，
3A 零操作语义）。aiq 调参层（uapi 滑块/CLI）仍退役（git 历史捡回，本板 uapi 不可用）。
node 单运行时，前端同构。

```
server.js           HTTP 服务 + 会话(连接/切档/拉流/换源) + 安全语义
ssh-source.js       ssh2 拉流源(帧组装/死流看门狗/0帧三振/暂停窗口/退避)
decode.js           RG10U 非紧凑 → half-res RGB；NV12 → 全分辨率 RGB
media.js            板上探测(图发现/格式/模式梯子/节点/subdev 控件)
util.js             ssh2 连接(ssh -G 桥接别名)/exec 复用/主机探活
board-info.js       板端时间/CPU/RAM/网速轮询
public/index.html   面板(连接/分辨率切换/Sensor 直控/Focus/快照/镜像/log 窗)
```

架构/流程详图（框图 + 字节级数据示例）：
`../../diagram/webui-console-flow/`（architecture.md + webui-console-flow.svg）。

## 实测数字（devkit3588 / imx708 / RG10U 1920x1080 / 同一 rkcif 节点）

| 项 | 值 |
|---|---|
| 拉流吞吐（全管线） | **27.5+ fps ≈ 114 MB/s**（千兆线速饱和） |
| JPEG 960x540 q70 | 2.54 ms/帧（sharp） |
| RAW10U+half 解码 | 1.02 ms/帧（typed array） |
| 连接建立 | ~2.3s（图发现 + 格式协商 + 首帧） |

## 板级历史（2026-10-10 记录；已两度翻案）

**devkit3588 的 mainpath(video11) NV12 全零输出曾是"板级常态"**（跨重启复现）——raw-only
裁剪的直接动因之一。**2026-10-14 翻案并产品化**：NV12 直采有效，webui 已上双源
（Sensor=rkcif RAW 直解 / ISP=mainpath NV12 直解，radio 原地切换）；解码为 BT.601
limited-range（节点 Full Range 上报不实），4:2:0 色度索引教训见 decode.js 注释。

## 运行

```bash
cd webui/js
npm install                       # sharp(原生二进制) + ssh2
node server.js [--port 8092] [--size 1920x1080] [--quality 70]
# 浏览器 http://localhost:8092
```
