# JS 控制台（raw 预览 + sensor 直控，webui 唯一实现）

python 版（console.py/aiq_client.py）2026-10-12 退役；isp 阶段（3A 起 + aiq 调参通道 +
AWB/NR 滑块 + CLI）2026-10-13 随 raw-only 裁剪退役——稳定后按 git 历史捡回
（switchPhase / /api/set / aiq-client.js / probeFormats 的 NV12 分支）。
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

## 板上安全红线（devkit3588 实测，改代码前必读；证据链 troubleshooting.md + 协议文档）

1. **uapi 读写都会 SEGV 3A**（READ 禁用；SET 内含 readback，本板 ISP 流从未跑起 →
   algo ctx 未初始化，awb/cp 写实锤必崩）。uapi 客户端已退役（git 历史 aiq-client.js），
   协议知识见 `../../references/tool-server-protocol.md`——捡回时红线照旧，KEYMAP
   无 `ae.*` 键是故意的（手动 AE uapi 写 = 内核 Oops）。
2. **sensor/VCM 直写是本板唯一实时调参**：`/api/subdev-ctrls` 枚举 →
   `/api/subdev-set` 白名单直写+读回校验（grabbed 控件自动进流暂停窗口重写）。
3. **停 3A 只在无我方流时**（连接序列内置）：流开着动 3A = ISP 中断读已释放 DDR
   统计区 = 内核 panic。AEC 解锁看门狗已随 raw-only 退役（3A 永停无死锁面；
   手动解锁命令见 troubleshooting §1.5-1）。
4. preflight 全员探测强制（sensor 超安全档拒绝拉流 = DDR readback panic 红线），
   超档自动降档自愈（无流窗口安全序列）。

## 实测数字（devkit3588 / imx708 / RG10U 1920x1080 / 同一 rkcif 节点）

| 项 | python（已退役） | JS | 结论 |
|---|---|---|---|
| 拉流吞吐（全管线） | 19.6 fps ≈ 81 MB/s | **27.5+ fps ≈ 114 MB/s** | JS +40%（千兆线速） |
| JPEG 960x540 q70 | ~5-8 ms/帧（PIL） | 2.54 ms/帧（sharp） | JS 胜 |
| RAW10U+half 解码 | 0.91 ms/帧（numpy） | 1.02 ms/帧（typed array） | 平手 |
| 连接复用 | ControlMaster hack | ssh2 channel 原生 | JS 完胜 |

## 板级限制（2026-10-10 定论，troubleshooting.md 第 6 条）

**devkit3588 的 mainpath(video11) NV12 全零输出是板级常态**（跨重启复现，板上从未
跑通；fbcpath 有 FBC 压缩数据）——raw-only 裁剪的直接动因：本板 ISP 预览/调参通路
不可用，预览唯一通路 = RAW 直解（video0, RG10U）。

## 运行

```bash
cd webui/js
npm install                       # sharp(原生二进制) + ssh2
node server.js [--port 8092] [--size 1920x1080] [--quality 70]
# 浏览器 http://localhost:8092
```
