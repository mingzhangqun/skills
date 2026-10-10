# console.py JS 可行性原型(非生产)

回答"console.py 用 JS 实现是否更合理"的实测原型。已长成**纯预览控制台**(ssh2 拉流 +
RAW 解码 + sharp JPEG + MJPEG + 面板连接/格式切换 + AEC 解锁看门狗)；调参通路
(5543/滑块/aec 安全序列)按约定不进, 留在 python 版。

## ⚠ 板级限制(2026-10-10 定论, 见 rk-aiq-runtime/references/troubleshooting.md 第 6 条)

**devkit3588 的 mainpath(video11) NV12 全零输出是板级常态**(跨重启复现, 板上从未跑通过;
fbcpath 有 FBC 压缩数据)。格式框里的 NV12 选项在这块板上会是黑屏——预览唯一可用通路
是 RAW 直解(video0, RG10U)。ISP 出图修复需向 Seeed/Rockchip 提 redmine。

## 实测数字(devkit3588 / imx708 / RG10U 1920x1080 / 同一 rkcif 节点)

| 项 | Python(console.py) | JS(本原型) | 结论 |
|---|---|---|---|
| RAW10U+half 解码 | 0.91 ms/帧 (numpy) | 1.02 ms/帧 (typed array) | 平手 |
| JPEG 960x540 q70 | ~5-8 ms/帧 (PIL, 量级) | 2.54 ms/帧 (sharp) | JS 略胜 |
| 拉流吞吐(全管线) | **19.6 fps ≈ 81 MB/s** | **27.5 fps ≈ 114 MB/s** | **JS +40%** |
| 连接复用 | ControlMaster/ControlPath hack | ssh2 channel 原生 | JS 完胜 |
| 帧组装/追新 | select+非阻塞 drain 手工体操 | stream 背压原生 | JS 简单 |

27.5fps ≈ 千兆线速 ⇒ **python 版 19.6fps 的瓶颈大概率在自身字节搬运**
(per-chunk `bytes` concat 的重复拷贝), 不在 ssh 链路——这是本次原型最有价值的发现。

## 运行

```bash
cd rk-isp-tune/scripts/webui/js
npm install
node demo.js --bench          # 解码/JPEG 基准(不碰板)
node demo.js --mock           # 合成流验证帧组装/追新/pause/stop(不碰板)
node demo.js --live --sec 6   # 真板: board_info×3 + 6s RG10U 拉流(加 --jpeg 含编码)
node server.js --mock         # 完整预览服务(mock 流, 不碰板) → http://localhost:8092
node server.js                # 真板预览服务(需板空闲; 默认 8092, 避开 python console 8090/8091)
```

server.js = 纯预览控制台(/, /stream MJPEG, /api/status 含流停 fps 归零), 按
"先不管调参"裁剪: 无 5543/无滑块/无 aec 安全序列。启动做只读安全前置检查:
sensor 不在在线统计安全档就拒绝拉流(降档动作留给 python console, 3A 生命周期
操作不进 JS 原型)。⚠ 两个控制台不可同时拉同一 video 节点(EBUSY)。
实测(mock): /api/status fps 24.5(25fps 源)、/stream 2s 50 帧、页面 200。

## 分层判决

- **传输层换 JS(ssh2): 合理** — 连接复用原生、吞吐 +40%、流控代码减半
- **解码层: 平手但 python 可维护性胜** — numpy 是声明式数组运算; JS 达到同性能
  靠手写循环+输出 buffer 复用+GC 纪律, 格式一多(NV12/YUYV/紧凑/tone 链)代码量翻几倍
- **整体重写: 不合理** — 安全逻辑重验证成本 >> 收益; 且 ssh2 不读 ~/.ssh/config
  (本原型用 `ssh -G` 桥接解析别名, 复杂跳板场景仍是 OpenSSH 子进程的天下)

## 建议路径(优先级)

1. **python 主体不动**, 吸收吞吐发现: 把 `SshRawSource.frames()` 的 `raw += chunk`
   换成预分配 `bytearray`+`memoryview`(消除逐 chunk 拷贝), 有望拿回大半 40%;
   连接复用可用 asyncssh 替代 ControlMaster hack——JS 能拿的, python 库也有
2. 两进程混合(JS 流网关 + python 调参/安全层): 可行但复杂度不划算, 不推荐
3. 全迁 JS: 仅当产品化(单运行时分发/前端同构)再议
