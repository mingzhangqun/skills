# JS 控制台（raw/ISP 双源预览 + sensor 直控，webui 唯一实现）

raw 源=rkcif RAW 直解 + sensor/VCM 直控；ISP 源=mainpath NV12 直解（2026-10-14 上线，
3A 零操作语义）。aiq 调参层（uapi 滑块/CLI）仍退役（git 历史捡回，本板 uapi 不可用）。
node 单运行时，前端同构。

```
server.js           HTTP 服务 + 会话(连接/切档/拉流/换源) + 安全语义 + 运行模式(ssh/native)
ssh-source.js       ssh2 拉流源(帧组装/死流看门狗/暂停窗口/退避)
native-conn.js      设备本机连接适配(duck-type ssh2 的 exec/sftp/unix-socket/end: spawn/fs/net)
decode.js           bayer RAW(四排列×8/10/12bit 紧凑位流, 不写 compact_test) → half-res RGB；NV12 → 全分辨率 RGB
media.js            板上探测(图发现/格式/模式梯子/节点/subdev 控件)
util.js             ssh2 连接(ssh -G 桥接别名; 惰性加载)/exec 复用/主机清单(~/.ssh/config)
board-info.js       板端时间/CPU/RAM/网速轮询
public/index.html   面板(连接/分辨率切换/Sensor 直控/Focus/快照/镜像/log 窗)
```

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
node server.js [--port 8092] [--size 1920x1080] [--quality 70] [--native|--ssh]
# 浏览器 http://localhost:8092
```

## 设备原生运行（native，免 host ssh）

server.js 直跑在板上：缺省自动识别（device-tree compatible 含 rockchip），
`--native` 强制 / `--ssh` 强制退回 ssh 面板（识别误判、或板上想 ssh 别板时的逃生口）。

- 启动即自动连接，前端不显示 Connect/主机面板（native badge 替位；自连失败时 ↻ 重连）
- NativeConn duck-type ssh2 被用的 4 个能力：`exec`=spawn `/bin/sh -c`（**进程组杀**：
  dash 会 fork 真负载，单杀 shell 留孤儿占 video 节点）、`sftp`=fs、
  `openssh_forwardOutStreamLocal`=net 直连 unix socket（热应用通道）、`end`=no-op
  —— media/iq/board-info/ssh-source 上层调用点零改动
- 板上依赖：node ≥18 + `npm i sharp`（ssh2 惰性加载可不装）；root 或 /dev/video*、/dev/media* 可访问

```bash
# 板上
cd webui/js && npm install sharp
node server.js                   # rockchip 自动识别 → native，浏览器开 板IP:8092
```
