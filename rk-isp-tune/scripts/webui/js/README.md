# JS 控制台（预览 + 调参，webui 唯一实现）

python 版（console.py/aiq_client.py，8090/8091）已于 2026-10-12 退役删除——安全语义
（AEC 看门狗/EBUSY 纪律/切档安全序列/panic 红线）已全部平移进本目录并带实证注释，
双轨漂移风险反而更大。node 单运行时，前端同构。

```
server.js           HTTP 服务 + 会话(连接/格式/切档/拉流/调参通道) + 安全语义
aiq-client.js       rkaiq 调参协议客户端(模块) + CLI(skill agent 的调参入口)
ssh-source.js       ssh2 拉流源(帧组装/死流看门狗/pause-resume/退避)
decode.js           RG10U 非紧凑/NV12 → half-res RGB
util.js             ssh2 连接(ssh -G 桥接别名)/exec 复用
board-info.js       板端时间/CPU/RAM 轮询
public/index.html   面板(连接/格式/档位/AE/AWB/NR/饱和度/快照/镜像)
```

## 调参通道（aiq-client.js，2026-10-12 板上实测）

| 通道 | 路径 | 条件 |
|---|---|---|
| **unix（首选）** | ssh2 `direct-streamlocal@openssh.com` → 板 `/tmp/UNIX.domain0` 直连 3A ipc | 零板上部署；3A 重启后可重连。**与 rkaiq_tool_server 单客户端互斥**（3A 侧串行 accept），tool 服务在跑时连前 pgrep 检查并报错 |
| tcp（兜底） | ssh2 forwardOut → 板 127.0.0.1:5543 → rkaiq_tool_server | 需板上部署 tool server；独家提供 CAPTURE/SendFile/OffRAW 在线命令；3A 重启后 tool_server 变僵尸转发需重启 |
| auto（默认） | unix socket 在且 tool_server 没跑 → unix；否则 tcp | devkit3588 停掉 rkaiq-tool 服务即走 unix |

协议（24B 头+JSON，写无回包）→ `../../references/tool-server-protocol.md`。

## 红线（devkit3588 实测，改代码前必读；证据链 troubleshooting.md + 协议文档）

1. **uapi READ（cmd_id=1）SEGV 3A**——`get()` 默认拒绝。
2. **uapi SET 同样会 SEGV（2026-10-12 实锤）**：SET 内部隐含 readback（协议 §8），
   本板 mainpath 零输出缺陷（§6）导致 ISP 流从未真正跑起、algo ctx 未初始化 →
   awb/cp 写实锤 SEGV（tcp/unix 两通道、流跑没跑都崩；systemd 2-3s 自动拉起，
   RAW 预览不受影响）。**本板真正可用的实时调参 = 手动曝光 sensor 直写**
   （`/api/aec_mode` 安全序列 + `/api/exp` 直写+读回校验）。uapi 滑块留给
   ISP 出图正常的板子。KEYMAP 无 `ae.*` 键是故意的（手动 AE uapi 写 = 内核 Oops）。
3. AEC 解锁看门狗（阈值 25/2帧/30s 冷却）在 `server.js startStream()` 内联，别删；
   手动冻结模式（aecManual）下不许抢写。
4. 停/起 3A 必须走安全序列（停流→0.8s→停 3A / 起 3A→1.5s→恢复流），
   流开着动 3A = ISP 中断读已释放 DDR 统计区 = 内核 panic。

## 实测数字（devkit3588 / imx708 / RG10U 1920x1080 / 同一 rkcif 节点）

| 项 | python（已退役） | JS | 结论 |
|---|---|---|---|
| 拉流吞吐（全管线） | 19.6 fps ≈ 81 MB/s | **27.5+ fps ≈ 114 MB/s** | JS +40%（千兆线速） |
| JPEG 960x540 q70 | ~5-8 ms/帧（PIL） | 2.54 ms/帧（sharp） | JS 胜 |
| RAW10U+half 解码 | 0.91 ms/帧（numpy） | 1.02 ms/帧（typed array） | 平手 |
| 连接复用 | ControlMaster hack | ssh2 channel 原生 | JS 完胜 |

## 板级限制（2026-10-10 定论，troubleshooting.md 第 6 条）

**devkit3588 的 mainpath(video11) NV12 全零输出是板级常态**（跨重启复现，板上从未
跑通；fbcpath 有 FBC 压缩数据）。格式框里的 NV12 选项会黑屏 ~2s 后被零输出检测
自动切回 RAW。预览唯一可用通路是 RAW 直解（video0, RG10U）——这也是上面红线 2
的根因（ISP 流从未跑起 → uapi SET readback 必崩）。

## 运行

```bash
cd rk-isp-tune/scripts/webui/js
npm install                       # sharp(原生二进制) + ssh2
node server.js [--port 8092] [--board devkit3588] [--aiq-transport auto|unix|tcp]
# 浏览器 http://localhost:8092

# CLI 调参（skill agent 入口）
node aiq-client.js --board devkit3588 panel awb.gainB 300        # ×256 口径
node aiq-client.js --board devkit3588 set /uapi/0/awb_uapi/wbgain '{"rgain":1.2}'
node aiq-client.js --board devkit3588 paths
node demo.js --bench                                              # 解码/JPEG 基准(不碰板)
```
