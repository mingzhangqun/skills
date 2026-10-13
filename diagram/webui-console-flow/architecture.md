# webui/js 架构与数据通路（raw-only）

> 2026-10-13 raw-only 裁剪后的现状快照：6 个 JS 模块 + 单文件前端。
> isp 阶段（3A 起 + aiq 调参通道）已随裁剪退役（git 历史捡回），见 README。
> 配图：`webui-console-flow.svg`（本文件同目录，所有图的矢量版）。
> 板卡一律以 `<别名>` 指代（真身 = `~/.ssh/config` 免密条目）。

## 1. 总体框图（三层）

```
┌─────────────────────────── 浏览器 ────────────────────────────┐
│ public/index.html (473 行, 单文件前端)                          │
│                                                                │
│  ┌─ Connection ─┐  ┌─ Preview ────┐  ┌─ Sensor 直控 ────────┐  │
│  │ hostSel 下拉  │  │ <img> MJPEG │  │ /api/subdev-ctrls    │  │
│  │ Manual IP/pw │  │ 📷 Snapshot │  │ 动态枚举→滑块/勾选/  │  │
│  │ devinfo 板况 │  │ ⇄⇅ 显示翻转 │  │ 下拉; Focus 框(VCM)  │  │
│  └──────────────┘  └──────────────┘  └──────────────────────┘  │
│  ┌─ Log 窗 ── 服务端 slog + 本地 clog, 1s 增量轮询 ──────────┐  │
│  └───────────────────────────────────────────────────────────┘  │
│  localStorage: rkHost(选中) rkHosts(清单缓存) rkManual(凭据,  │
│                连接成功才写) rkOrient(镜像)                    │
└──────┬─────────────────────────────┬───────────────────┬──────┘
    fetch /api/* (JSON)        <img src=/stream>      1s 轮询
                            (multipart MJPEG)    /api/status /api/log
┌──────▼─────────────────────────────▼───────────────────▼──────┐
│                    server.js (434 行, 单进程)                   │
│                                                                │
│  HTTP 路由层(13 端点) ── 会话层 ────────────── 流循环            │
│  ├ /api/connect     ├ session{conn,src,hub…}  ├ SshRawSource   │
│  ├ /api/subdev-*    ├ sessionConnect()       ├ → rg10uHalf    │
│  ├ /api/mode        ├ preflight 超档拦截     ├ → sharp JPEG   │
│  ├ /api/modes/nodes ├ vcmHold 长驻 fd        ├ → Hub(最新帧)  │
│  ├ /stream /api/…   └ LOG 环(300 条)         └ 零输出检测     │
└──┬─────────┬──────────┬──────────┬──────────┬──────────────────┘
   │         │          │          │          │
 util.js  media.js  ssh-source  decode.js  board-info.js
 (94行)   (173行)    (89行)      (30行)     (66行)
```

## 2. 模块依赖 + 板端命令映射

```
              ┌──────────── server.js ────────────┐
              │  唯一有状态者: session + LOG + Hub │
              └───┬──────┬──────┬──────┬──────┬───┘
                  │      │      │      │      │
              ┌───▼──┐ ┌─▼───┐ ┌▼──────┐ ┌──▼──┐ ┌▼──────────┐
              │util  │ │media│ │ssh-   │ │decode│ │board-info │
              │      │ │     │ │source │ │      │ │           │
              └──────┘ └─────┘ └───────┘ └──────┘ └───────────┘
              media/ssh-source/board-info 只借 util 的
              execOnce/sleep —— 探测层全部无状态、显式传参
              decode 是纯函数, 零依赖
```

| 模块 | 导出 | 板端命令/数据源 |
|---|---|---|
| `util.js` | connectBoard / connectDirect / execOnce / sshHosts / sshHostsAlive / sleep | 本机 `ssh -G <别名>` 解析 config → ssh2 Client（密钥）；BatchMode 探活 |
| `media.js` | probeMedia / probeFormats / probeModes / enumVideoDevs / enumSubdevCtrls / enumNodes / ensureUnpacked / sensorEntityOf / cifMedia | `media-ctl -p/--get-v4l2/--set-v4l2`、`v4l2-ctl --list-devices/-L`、`fuser`、`/sys/.../compact_test` |
| `ssh-source.js` | SshRawSource / ssh2Channel | `v4l2-ctl --stream-mmap=4 --stream-to=-`（stdout 裸字节流） |
| `decode.js` | rg10uHalf | 无（纯 typed array） |
| `board-info.js` | boardInfoOnce / boardInfoPoll | `/proc/stat` `/proc/meminfo` `/proc/net/dev` `hostname` `date` |
| `server.js` | —（入口） | `systemctl stop/restart rkaiq_3A`、`exec 3< subdev`（VCM 持握） |

## 3. 流程 ①：连接建立（sessionConnect，~2.3s）

```
POST /api/connect {"alias":"<别名>"}
        │
        ▼
1. 旧会话回收: sessionDisconnect() → sleep(1600)
   （板端 v4l2-ctl 自然退出需宽限, 抢跑 = EBUSY）
        ▼
2. 建连 connectBoard('<别名>')
   本机: ssh -G <别名> → {hostname,user,identityfile,port}
   ssh2 Client(密钥认证, readyTimeout 8s) → conn(复用到断开)
        ▼
3. 图发现 probeMedia: for m in /dev/media*; media-ctl -d $m -p
     | grep -E "^- entity|device node name"
   回包节选:
     == /dev/media0
     - entity 4: m00_b_imx708 4-001a (1 pad…)
     device node name /dev/v4l-subdev2
     - entity 8: m01_f_dw9800w 4-000c (0 pad)   ← 0 pad = VCM
     device node name /dev/v4l-subdev3
   解析结果(挂 session):
     media.cif = {media:'/dev/media0',
                  sensor:'m00_b_imx708 4-001a',
                  sensorNode:'/dev/v4l-subdev2'}
     media.vcm = {entity:'m01_f_dw9800w 4-000c',
                  node:'/dev/v4l-subdev3'}
        ▼
4. VCM 持握 vcmHold(true):
   conn.exec('exec 3< /dev/v4l-subdev3; sleep 100000')
   长驻 channel 按住 fd → 驱动 open→resume 供电, 镜片不弹回
        ▼
5. preflight 超档拦截:
   media-ctl --get-v4l2 '"m00_b_imx708 4-001a":0[fmt]'
   回包: fmt:SRGGB10_1X10/4608x2592@10000/714286
        │
        ├── W×H 以内 → 通过
        │
        └── 超档(板重启常回全幅) → throw oversize → 502
            前端识别 "switch mode down" → 自动重试 {downscale:true}:
            media-ctl set SRGGB10_1X10/1920x1080
            + systemctl restart rkaiq_3A (re-prepare) + sleep 3 → 复验
        ▼
6. 格式/尺寸定档:
   enumVideoDevs: v4l2-ctl --list-devices
     → [{name:'rkcif-mipi-lvds2 (video0…)', nodes:['/dev/video0',…]}, …]
   probeFormats: v4l2-ctl -d /dev/video0 --list-formats 命中 'RG10'
     → formats=[{id:'RG10U', kind:'raw', dev:'/dev/video0',
                 w:1920, h:1080, label:'Sensor',
                 fourccs:['RG10','BA10','GB10','BG10']}]
   ensureUnpacked: echo 0 0 0 0
     > /sys/devices/platform/rkcif-mipi-lvds2/compact_test
   get-v4l2 回读档位 → modeSize='1920x1080' (同步进 formats)
        ▼
7. boardInfoPoll(conn, state, 1s) 启动(失联保持旧值)
   systemctl stop rkaiq_3A      ← raw-only 核心时序: 此刻无我方流,
   log: [3A] raw-only: 3A stopped (sensor direct control)
        ▼
   startStream() → 流程 ②
        ▼
   响应 {"ok":true, "host":"<别名>",
         "fmt":"/dev/video0 · RG10U 1920x1080",
         "time":"12:33:41", "ram":"3.1/15.4G (20%)"}
```

## 4. 流程 ②：帧数据通路（字节级）

```
板端 (/dev/video0)                 node 进程                      浏览器
─────────────────                 ─────────                       ──────
v4l2-ctl -d /dev/video0
 --set-fmt-video=width=1920,
   height=1080,pixelformat=RG10
 --stream-mmap=4 --stream-poll
 --stream-count=10000000
 --stream-to=-        ═══RAW10 非紧凑字节流(ssh2 channel)═══▶
                                  │
                    ┌─ SshRawSource 帧组装 ─────────────────┐
                    │ frameBytes = stride×h                  │
                    │   RG10U: stride = 1920×2 = 3840 B/行   │
                    │          (紧凑 RG10 则 256 对齐)        │
                    │   frameBytes = 3840×1080 = 4,147,200 B │
                    │                                         │
                    │ pending 缓冲: chunk 累积                │
                    │   n = floor(pending/frameBytes)         │
                    │   n>1 → 丢旧留新(只 yield 最新帧) ①     │
                    │ 12s 无新字节 → destroy → 退避重连       │
                    │   退避 1.5s→×2→上限 10s, 健康帧复位 1.5 │
                    └──────────────┬──────────────────────────┘
                                   │ yield frame (4.15MB 零拷贝视图)
                    ┌──────────────▼──────────────────────────┐
                    │ rg10uHalf(frame,1920,1080,3840,out)     │
                    │ 2×2 RGGB quad → 1 个 RGB 像素(半分辨率) │
                    │                                         │
                    │ 例: quad 原始 10bit 值                   │
                    │   R=0x2D0(720)  Gr=0x320(800)           │
                    │   Gb=0x310(784) B=0x1F4(500)            │
                    │ out.R = 720>>2               = 180      │
                    │ out.G = (800+784)>>3 = 1584>>3 = 198 ② │
                    │ out.B = 500>>2               = 125      │
                    │ → out 960×540×3 = 1,555,200 B(复用防GC) │
                    └──────────────┬──────────────────────────┘
                                   │
                    ┌──────────────▼──────────────────────────┐
                    │ 稀疏亮度采样: 每 997 字节取 1 个          │
                    │  mean<2 连续 60 帧 → notice 零输出警告 ③ │
                    │ sharp(out,{raw:960×540×3})              │
                    │   .jpeg({quality:70}) ≈2.54ms → JPEG     │
                    │ Hub.set(jpeg)  ← 只存最新一帧            │
                    │   fps 窗口 2s; >3s 无新帧 fps 归 0       │
                    └──────────────┬──────────────────────────┘
                                   │
                    ┌─ /stream (multipart/x-mixed-replace) ──┐
                    │ 30ms 轮询 Hub, jpeg!==last 才推:        │
                    │                                         │
                    │ --frame\r\n                              │
                    │ Content-Type: image/jpeg\r\n            │
                    │ Content-Length: 43210\r\n\r\n           │
                    │ <FFD8 …JPEG… FFD9>\r\n       ══════════▶ <img>
                    └─────────────────────────────────────────┘  (error/load
                                                                  500ms 自动重连)
实测吞吐(1080p): 27.5fps ≈ 114MB/s(千兆线速)
解码 1.02ms/帧 + JPEG 2.54ms/帧
```

> ① 延迟控制核心：ssh 是可靠字节流，追不上就丢整旧帧，永远显示最新。
> ② G 通道先求和再 `>>3`：两个 10bit 值之和是 11bit，等效 (Gr+Gb)/2 再压到 8bit。
> ③ 帧率正常但内容全 0 = DMA 没数据；与暗帧区分（欠曝是黑电平 4~16，不是 0）。

## 5. 流程 ③：sensor 直控写（/api/subdev-set）

```
前端: 拖滑块/勾选 → sensSet() 防抖 300ms
  POST /api/subdev-set {"name":"vertical_flip","value":1}
        │
        ▼
┌─ 枚举白名单 ────────────────────────────────────────────────┐
│ v4l2-ctl -d /dev/v4l-subdev2 -L, 回包节选:                    │
│                                                              │
│  exposure (int): min=16 max=2602 step=1 default=1160         │
│                  value=1160 flags=slider                     │
│  vertical_blanking (int): min=40 max=8387616 …               │
│  horizontal_flip (bool): default=0 value=0 flags=grabbed ①  │
│  test_pattern (menu): min=0 max=8 default=0 value=0          │
│      0: Disabled / 1: Solid Color …                          │
│                                                              │
│ 解析成: {name,type,min,max,step,def,value,ro,grabbed,items}  │
│ 守卫: 不在枚举表→400 / ro→400 / 越界 min..max→400            │
└──────────────────────────────────────────────────────────────┘
        ▼
┌─ 直写 + 读回 ───────────────────────────────────────────────┐
│ ① v4l2-ctl -d … -c vertical_flip=1                           │
│ ② v4l2-ctl -d … --get-ctrl=vertical_flip                    │
│    → "vertical_flip: 0" (没写进)                             │
└──────────────────────────────────────────────────────────────┘
        │
   读回≠期望 且 grabbed 且流活着?
        │ 是                                    ┌─ 否(普通控件) ─┐
        ▼                                      │  直接到结果     │
┌─ 停流窗口重写 (flip 类 modify-layout) ──────┐└────────────────┘
│ log warn: "rejected (grabbed),               │
│   retrying in stream-pause window"           │
│ src.pause() → sleep(1600) → 重写①②           │
│ finally src.resume() → 流退避自愈重开        │
└──────────────────────────────────────────────┘
        ▼
┌─ 结果 ──────────────────────────────────────────────────────┐
│ 读回==期望 → {"ok":true,"current":"vertical_flip: 1"}        │
│   + log "[subdev] vertical_flip=1 ✓" (绿)                    │
│ name==vertical_blanking 时附回 ctrls(新枚举) ③               │
│   → 前端 renderSensCtrls 重绘(曝光 max 已随 vts 变)          │
└──────────────────────────────────────────────────────────────┘
```

> ① `grabbed` = 流开着时驱动拒绝修改（翻转改读出几何 → bayer 相位平移，必须停流写）。
> ② 联动链：`vts = height + vblank`，exposure 上限 = f(vts)——实测 vblank 58→2058 后
>    exposure max 精确 2602→4602（+2000）。

前端两个映射细节：

- **对数滑杆**（`min≥1` 且 `max/min>100` 触发）：vblank 40..8387616 → 滑杆 0..1000，
  `toLog(v)=1000·ln(v/40)/ln(209690)`。例：值 1232→滑杆 280；滑杆 500→值 18317。
  低区细高区粗，每格分辨率 ≈0.7%。
- **增益显示**：`analogue_gain` 是 ×1024 口径，4096 显示为 `4.0x`。

## 6. 流程 ④：模式切换（/api/mode 全断安全序列）

```
POST /api/mode {"size":"1536x864"}
        │
        ▼
ensureModes() 懒探测(首调才跑): MODE_LADDER 11 档逐个
  media-ctl set → get 回读落点 → 去重(驱动最近邻匹配)
  结果: [{size:'1536x864',fps:120}, …, {size:'4608x2592',fps:14}]
        │
        ▼
┌─ 守卫 ──────────────────────────────────────────────────────┐
│ modeRisk(m) = m.w>W || m.h>H   ← 与 /api/modes 同源 ①       │
│   risk 档无 force → 403 "DDR readback panic red line"       │
└──────────────────────────────────────────────────────────────┘
        ▼
┌─ 为什么必须全断(2026-10-12 实证) ──────────────────────────┐
│ 会话连接存在时(流刚停也算) media-ctl set 必 EINVAL;          │
│ 完全 conn.end() 后独立连接 set 稳定成功                      │
└──────────────────────────────────────────────────────────────┘
        ▼
sessionDisconnect() ──▶ sleep(2000)
        ▼
开独立连接 mconn ──▶ get-v4l2 取 mbus 码(限字符集正则 ②)
        ▼
media-ctl --set-v4l2 '"m00_b_imx708 4-001a":0[fmt:SRGGB10_1X10/1536x864]'
        │  失败→sleep(3s) 重试 1 次→仍失败: 恢复会话+报错
        ▼
3A 活着才 restart re-prepare; raw 阶段 3A 已停 → 跳过
        ▼
mconn.end() ──▶ sessionConnect(opts) 整会话重连(含停 3A)
        ▼
{"ok":true,"mode":"1536x864","fmtline":"/dev/video0 · RG10U 1536x864"}
log: [mode] sensor → 1536x864@120fps, session rebuilt
```

> ① risk 守卫曾是死代码（`m.risk` 读原始项恒 undefined，全幅档可直切 DDR panic）——
>   现已收编为 `modeRisk()` 单一来源。
> ② mbus 提取正则限定 `[A-Z0-9_]+`：`\S+` 贪婪会把 `CODE/1536x864@10000/666666`
>   整段吞掉 → set EINVAL。

## 7. HTTP API 速查

| 端点 | 方法 | 请求示例 | 响应示例 |
|---|---|---|---|
| `/` | GET | — | index.html（dist 构建时 `__INDEX_HTML__` 内嵌，`Buffer.byteLength` 算长度） |
| `/api/ssh-hosts` | GET | — | `["<别名1>","<别名2>",…]` 全量即时返回；探活异步进 log：`[hosts] 8 in ssh config, 6 alive — dead: …` |
| `/api/connect` | POST | `{"alias":"<别名>"}` 或 `{"host":"192.168.x.x","user":"root","password":"…"}` | `{"ok":true,"host":"<别名>","fmt":"/dev/video0 · RG10U 1920x1080","time":"12:33:41"}` |
| `/api/status` | GET | — | `{"fps":27.5,"frames":55,"time":"12:33:41","cpu":"4%","ram":"3.1/15.4G (20%)","net":"↑7.8MB/s ↓1.2KB/s","hostname":"<板>","host":"<别名>","connected":true,"fmtline":"/dev/video0 · RG10U 1920x1080","modeSize":"1920x1080","notice":""}` |
| `/api/formats` | GET | — | `{"formats":[{"id":"RG10U","kind":"raw","dev":"/dev/video0","w":1920,"h":1080,"label":"Sensor","fourccs":["RG10","BA10","GB10","BG10"]}],"current":"RG10U"}` |
| `/api/modes` | GET | — | `{"sensor":"m00_b_imx708 4-001a","modes":[{"size":"1536x864","w":1536,"h":864,"fps":120,"risk":false},{"size":"4608x2592","fps":14,"risk":true}],"formats":[…]}` |
| `/api/mode` | POST | `{"size":"1536x864"}`（risk 档加 `"force":true`） | `{"ok":true,"mode":"1536x864","fmtline":"/dev/video0 · RG10U 1536x864"}` / 403 |
| `/api/subdev-ctrls` | GET | — | `{"subdev":"/dev/v4l-subdev2","ctrls":[…],"vcm":{"node":"/dev/v4l-subdev3","ctrls":[{name:'focus_absolute',min:0,max:1023,…}]}}` |
| `/api/subdev-set` | POST | `{"name":"exposure","value":1200}` / `{"name":"focus_absolute","value":600,"vcm":true}` | `{"ok":true,"current":"exposure: 1200"}`（vblank 写附 `"ctrls":[…]`） |
| `/api/nodes` | GET | — | `{"nodes":[{"dev":"/dev/video0","group":"rkcif-mipi-lvds2 (video0,1,2,3)","fourccs":["RG10",…],"holders":[{"pid":"1234","cmd":"v4l2-ctl"}]}]}` |
| `/api/snapshot` | GET | — | `{"saved":"/tmp/rkcam_120546.jpg"}`（Hub 当前帧落 host 侧） |
| `/stream` | GET | — | multipart MJPEG 流（`Connection: close`） |
| `/api/log` `/api/log/clear` | GET/POST | `?since=41` | `{"next":42,"lines":[{"id":40,"lvl":"warn","t":"12:05:46","s":"[subdev] vertical_flip=1 rejected (grabbed), …"}]}` |
| `/api/disconnect` | POST | — | `{"ok":true}` |

log 环机制：`logSeq` 单调自增、清空数组不重置游标——已开页面持旧 `next` 仍能收到
新行；lvl `ok/warn/err` 前端着色绿/黄/红。
