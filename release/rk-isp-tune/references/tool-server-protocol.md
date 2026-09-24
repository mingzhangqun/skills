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

- 板不在直连网络（跳板/NAT 后）→ 用 ssh 隧道（`ssh -N -L 45543:127.0.0.1:5543 <板连接>`）后连本地口；`aiq_client.py` 已内置。
- 写后验证靠 get（写无回包）。读超时 3s 合理（3A server 没跑时 tool server 转发失败直接关连接 → 连接错误）。
- 抓 raw / 传文件等命令走 `TAG_*` RKID 分支（`ISP_ON` 在线抓图、`SendFile`、`I2CFUNC` i2c 读写等）——协议在 `rkaiq_online_protocol.cpp`（4.8k 行），v1 客户端未实现，需要时按同一方法逆向。
- Android 上 domain socket 路径是 `/dev/socket/camera_tool%d`，且实测常年 Permission denied（噪声）。
