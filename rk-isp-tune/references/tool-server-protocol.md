# rkaiq_tool_server 协议（5543）— 源码逆向文档

适用: RK3588 (ISP30) / RK3576 (ISP39) Linux SDK 的 `external/camera_engine_rkaiq`（两树结构一致）。
逆向来源: `rkaiq_tool_server/rkaiq/rkaiq_protocol.cpp`（TCP 分发/转发）、`rkaiq/ipc_server/{MessageParser,socket_server}.cpp`（3A 侧解析/执行）、`rkaiq/uAPI2/rk_aiq_user_api2_helper.cpp`（uapi 路径表）。

## 1. 链路

```
PC/aiq_client.py ──TCP 5543──> rkaiq_tool_server ──UNIX /tmp/UNIX.domain0──> 3A server 内 ipc_server
                              （MessageForward: 原样转发，不解析不重封！）
```

关键结论（都在源码里钉死）：
- **tool server 对调参 JSON 是纯透传**：`HandlerTCPMessage` 的 else 分支 → `MessageForward` → `g_domainTcpClient.Send(buffer, size)` 原字节转发。
- `DoChangeAppMode()` 顶部 `return 0`（模式切换是死代码）——不存在"切 tuning 模式"前置动作。
- **写（cmd_id=0）无回包**（`rkaiq_params_tuning` 的 WRITE 分支不 send）；**读（cmd_id=1）回一个同格式包**（`rkaiq_ipc_send`）。

## 2. TCP 包（PC → 5543，一次 send 一个包）

服务器 `recv(BUFFER_SIZE)` 整段当一条消息处理（`netserver/tcp_socket.hpp:120`），单包别超 ~64KB。

```
偏移  字段           类型      值
0     magic          4B        'R', 0xAA, 0xFF, 'K'
4     cmd_id         int32     0=WRITE(set) / 1=READ(get)
8     cmd_ret        int32     0
12    sequence       uint32    自增
16    payload_size   uint32    len(JSON)
20    packet_size    uint32    = payload_size（rkaiq_ipc_send 里两值相同）
24    payload        bytes     JSON 命令
24+n  data_hash      uint32    0 —— 服务端 AIQ_MSGPARSER_CHECK_HASH 未启用，不校验
```

全部小端 packed。回包同格式（magic 可能不在缓冲开头，按 magic 搜索）。

## 3. JSON 命令（payload）

```json
{"op": "replace", "path": "/uapi/0/awb_uapi/mode", "value": "{\"mode\": \"OP_MANUAL\"}"}
```

- `value` 是**字符串化的内层 JSON**（源码注释 rk_aiq_user_api2_helper.cpp:44 的官方示例如此）。
- 分发（socket_server.cpp `rkaiq_params_tuning`）：payload 含 `uapi/0/` → `rkaiq_uapi_unified_ctl`（现代统一 API，路径表见下）；否则走 `rk_aiq_uapi_sysctl_tuning`（旧 tuning 字符串，不推荐）。
- 枚举值用**名字字符串**（`"OP_MANUAL"`、`"RK_AIQ_OP_MODE_MANUAL"`）；整数值（OP_MANUAL=1, RK_AIQ_OP_MODE_MANUAL=2）也常见，不生效就换。
- 部分字段替换可用（JSON-PATCH 语义）；保险做法是 **get 全量 → 改字段 → set 回去**。

## 4. uapi 路径表（94 条，`rk_aiq_user_api2_helper.cpp` 的 `__RKAIQUAPI_DESC_DEF`）

高频核心：

| 路径 | 用途 | 关键字段（已核对） |
|---|---|---|
| `/uapi/0/ae_uapi/expsw_attr` | AE 总开关/模式/手动曝光增益 | `Enable`、`AecOpType`(RK_AIQ_OP_MODE_MANUAL=2)、`stManual.LinearAE.{ManualTimeEn,ManualGainEn,TimeValue(秒,f32),GainValue(倍数,1~4096),IspDGainValue}` |
| `/uapi/0/ae_uapi/expinfo` / `queryExpInfo` | 当前曝光实况（读） | — |
| `/uapi/0/awb_uapi/mode` | AWB 模式 | `mode`("OP_AUTO"/"OP_MANUAL"/"OP_SEMI_AUTO") |
| `/uapi/0/awb_uapi/wbgain` | 手动 WB 增益 | `rgain/grgain/gbgain/bgain` (f32, 0~8) |
| `/uapi/0/cp_uapi/attr` | 色彩处理（饱和/对比/色相） | `stMan.sta.hw_cpT_{sat,contrast...}_adjStrg`（128=中性） |
| `/uapi/0/accm_uapi/{mode,stManual}` | CCM | 版本相关 |
| `/uapi/0/asharp_uapi/manual` | 锐化手动参数 | `OPMode` + `manual_v4`(V30)/`manual_v34`(V39)…字段随 ISP 代际变 |
| `/uapi/0/abayer2dnr_uapi/manual` | Bayer 2D NR | 同上（manual_v2/manual_v23） |
| `/uapi/0/abayertnr_uapi/manual` | Bayer 3D NR | 同上 |
| `/uapi/0/agamma_uapi/stManual` | Gamma 手动曲线 | — |
| `/uapi/0/adrc_uapi/stManual`、`/uapi/0/adehaze_uapi/stManual` | DRC/去雾 | — |
| `/uapi/0/af_uapi/attr` | AF | — |

其余模块路径模式统一：`/uapi/0/<模块>_uapi/{attr,info,mode,manual,stManual,Info}`——全表 94 条可用 `grep '__RKAIQUAPI_DESC_DEF' rkaiq/uAPI2/rk_aiq_user_api2_helper.cpp` 现场提取（不同 SDK 版本略有差异，以板子对应 SDK 为准）。

## 5. 单位换算（三个口径别搞混）

| 参数 | uapi（本协议） | v4l2 ctrl | IQ 文件 |
|---|---|---|---|
| AE 模拟增益 | 倍数 f32（1~4096） | ×1024（1x=1024） | Gain2Reg 表（code=C1×G^M0−C0） |
| 曝光时间 | **秒** f32 | 行数 | — |
| WB 增益 | 倍数 f32（0~8） | ×256 | — |

## 6. 客户端实现注意

- 板在 office LAN 后 → 用 ssh 隧道（`ssh -N -L 45543:127.0.0.1:5543 <板连接>`）后连本地口；`aiq_client.py` 已内置。
- 写后验证靠 get（写无回包）。读超时 3s 合理（3A server 没跑时 tool server 转发失败直接关连接 → 连接错误）。
- 抓 raw / 传文件等命令走 `TAG_*` RKID 分支（`ISP_ON` 在线抓图、`SendFile`、`I2CFUNC` i2c 读写等）——协议在 `rkaiq_online_protocol.cpp`（4.8k 行），v1 客户端未实现，需要时按同一方法逆向。
- Android 上 domain socket 路径是 `/dev/socket/camera_tool%d`，且实测常年 Permission denied（噪声）。

## 7. 官方文档对照（Rockchip IQ Tools Guide v3.0.2，ISP33/39）

官方对 ToolServer 的正式说明在 `Rockchip_IQ_Tools_Guide_ISP33_ISP39_CN_v3.0.2.pdf`（~/mnt/srv78/rk/sdk/isp/extracted/ISP39_Doc_250324/，索引见 rk-cam-shared/isp-docs-map.md）。与我们逆向结论互证的要点：

### 7.1 官方启动方式与参数

```
rkaiq_tool_server [-d 0] [-w 1920] [-h 1080] [-c /dev/video0] [-s /dev/video11]
  -d  sensor 选择（media-ctl -p 拓扑里 m00_b_xxx 的 NN，双摄 -d 1）
  -c  capture 节点（默认 stream_cif_mipi_id0 = /dev/video0）
  -s  stream/YUV 采集节点（默认 rkisp_mainpath = /dev/video11）
  -i  IQ 文件读取路径（-r=0 时可忽略）
  -w/-h  RTSP 预览输出分辨率（默认 1920x1080）
  -n  在线连续 Raw 采集缓存数（默认 4，大批量采集加大）
  -f  离线帧发送帧率（默认 10）
```

官方流程：**先起相机应用（rkipc/rkisp_demo），再起 tool_server**；启动脚本里建议相机应用后 `sleep 1` 再起。连接成功标志：`rkaiq_tool_server connect AIQ success`。

### 7.2 connect AIQ failed 官方排查（与我们实战互补）

1. `ps` 确认相机应用在跑（AIQ 由相机应用拉起——rkaiq-runtime 的 3A service 也一样）
2. **`cat /proc/rkisp*`**：官方钦定的 ISP 模块状态口——只打印头部几行（clk/Interrupt/Input）= AIQ 没运行；打印模块列表但大部分 OFF = **缺 IQ 文件或命名错**（这条比翻 journalctl 快）
3. tool_server 起得比 AIQ 初始化早 → 打 failed 无害，初始化完自动连上
4. 双摄时会提示 `Please select AIQ node to connect:` 输入 index

### 7.3 官方 FAQ：连接正常、写不报错、参数不生效

- **双摄调错对象**：调的不是预览的那颗（调 Gamma/手动 AE 这类明显参数验证通路）
- **内存耗尽**：ReadAll/WriteAll 大 JSON 时进程被杀（官方要求 ≥5MB 可用内存）——对应我们"CMA 太满导致 3A 重启"的同类经验
- **AIQ 状态异常**：预览偏绿=没加载 IQ；画面正常但遮镜头亮度不响应=AE 停摆（采完整 AIQ log 提 redmine）
- **应用 API 覆盖**：相机应用代码在调 AIQ API，把工具的写覆盖掉
- **ISO 档位不一致**（高频坑）：NR/Sharp 等参数按 ISO 分档，改的档位 ≠ 当前工作档位；先用 TunerAssistant 读当前 ISO 定档位再改

### 7.4 与逆向结论的差异/印证

- 官方确认 tool_server "仅传递数据，不含拉流推流预览"——与我们"纯透传"结论一致；官方预览走 rtsp_server demo 或用户自己的应用
- 官方 Tuner 的 AIQ 版本匹配机制（Get AIQ Version → 版本列表）解释了**协议/字段随 AIQ 版本变**的原因（asharp manual_v4/manual_v34 之类代际差异）——字段不生效先核 AIQ 版本
- `strings /oem/usr/lib/librkaiq.so | grep "AIQ v"` 可直接读板上 AIQ 版本号

## 8. SET 内部 readback 机理（linux6.12-sdk 源码分析，2026-09-29）

**每个 uapi SET 都隐含一次 GET**——`__rkaiq_uapi_common_call`（uAPI2/rk_aiq_user_api2_helper.cpp，
宏版在 rk_aiq_user_api2_helper.h `__RKAIQUAPI_CALLER`）的 SET 分支：

```
SET 请求 → 先内部 GET（arg_get 读当前参数 → j2s_struct_to_json dump）
        → cJSON patch 合并 → j2s_json_to_struct 反序列化 → arg_set 下发
```

对调参客户端的含义：

1. **"写无回包但写不是纯写"**——写命令把读路径的风险全继承了。某模块 READ 会崩（如 AE），
   它的 SET 同样可能崩（内部 readback 踩同一个雷）。
2. **AE 是高危模块的三重叠加**：getExpSwAttr 无就绪检查 + 直插闭源库读 mAlgoCtx（引擎
   reconfig 中读到坏上下文→SEGV）；setExpSwAttr 的 SYNC 模式 `waitSignal` 阻塞等算法线程消费，
   3A 停滞时写线程挂死（还持 mCfgMutex 连锁堵死）。手动 AE 封禁因此**不能只看成"写危险"，
   是 readback+同步等待+reconfig 的组合**。
3. **patch 语义的来源**：正因为 readback-merge，部分字段替换才能工作（我们只发变更字段，
   框架用旧值补全）——get→改→set 的官方建议同源于此。
4. `sync.sync_mode` 字段：请求里设 ASYNC 可绕过 waitSignal 阻塞，但 readback 依旧——不构成解禁理由。
5. 新版源码（USE_NEWSTRUCT）有 algo_handle 判空等修补，**readback-then-set 设计未变**——
   升级 AIQ 版本不消除该风险面。

源码位置备忘：`linux6.12-sdk/external/camera_engine_rkaiq/rkaiq/`——
uAPI2/rk_aiq_user_api2_helper.{cpp,h}（分发/j2s）、uAPI2/rk_aiq_user_api2_ae.cpp（AE 入口，
set 带 CHECK_USER_API_ENABLE/get 不带）、aiq_core/algo_handlers/RkAiqAeHandle.cpp（waitSignal/
readback 深层）、ipc_server/command_process.cpp（旧二进制 RPC 路径，5543 JSON 不走它）。
