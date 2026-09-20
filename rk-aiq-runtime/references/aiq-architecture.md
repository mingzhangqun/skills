# rkaiq 架构源码级说明

源码位置（两个板通用，结构一致）：
- RK3588: `$SDK/external/camera_engine_rkaiq/`（`/home/mingzq/mnt/srv78/rk/rk3588/linux6.1-sdk/external/camera_engine_rkaiq`）
- RK3576: 同上 + 独立调参树 `/home/mingzq/mnt/srv78/rk/rk3576/camera_engine_rkaiq`（branch `linux-6.1-stan-rkr6`，已有 build_test/ 配 ISP39/rk3576）

## 1. 目录地图

| 目录 | 内容 |
|---|---|
| `rkaiq/` | core：`aiq_core`（引擎）、`algos/`（各算法模块）、`hwi/`（ISP 硬件抽象）、`ipc_server/`（UNIX socket 服务端）、`uAPI2/`（对外 C API，rk_aiq_user_api2_*）、`iqfiles/`（IQ 文件源）、`xcore/`（日志等基础库）|
| `rkaiq_3A_server/` | 3A 守护进程（单 cpp 364 行）+ `S40rkaiq_3A` init 脚本 |
| `rkaiq_tool_server/` | PC 调参桥（TCP 5543 ↔ UNIX domain）+ `netserver/` + `camera/`（抓图能力）+ `rkaiq/`（协议实现 rkaiq_online_protocol.cpp，4807 行）|
| `rkisp_demo/` | V4L2 取流 demo（DRM 显示 + 3A server 配合出 NV12）|
| `rkisp_parser_demo/` | host 侧 IQ 文件解析/校验 |
| `media_enquiry/` | media 拓扑查询小工具 |
| `IspFec/` `smart_ir/` `irfpa_isp/` | FEC 标定 / 智能 IR / 红外热成像辅助 |

## 2. 3A server 启动流程（rkaiq_3A_server.cpp，行号按 rk3588 版）

```
main (313)
 ├ parse_args (235)            # -s 静默；无关键参数
 ├ 枚举 /dev/media0..N
 │   └ rkaiq_get_media_info (96)
 │       ├ media_device_enumerate
 │       ├ 找 4 个实体: "rkisp-isp-subdev" / "rkisp-input-params"
 │       │   / "rkisp-statistics" / "rkisp_mainpath"
 │       │   └ 找不齐 → "Cound not find rkisp dev names, skipped <mdev>"  ← 该 media 设备被跳过（CIF-only 的 media 常态，非错误）
 │       └ sensor_name = rk_aiq_uapi2_sysctl_getBindedSnsEntNmByVd(mainpath)
 │           └ NULL → "ERR: No sensor attached to <mdev>" ← sensor 未绑定，回 bringup
 ├ init_engine (140)
 │   ├ aiq_ctx = rk_aiq_uapi2_sysctl_init(sensor_entity_name, IQ_PATH="/etc/iqfiles/", NULL, NULL)
 │   ├ rk_aiq_uapi2_sysctl_setListenStrmStatus(ctx, false)   # 不自动开流
 │   └ rk_aiq_uapi2_sysctl_prepare(ctx, width, height, RK_AIQ_WORKING_MODE_NORMAL)
 │       └ 失败 → "rkaiq engine prepare failed !" + exit(-1)  ← 大概率 IQ 文件问题
 └ start_engine (161): rk_aiq_uapi2_sysctl_start(ctx)
```

之后常驻循环，**等待应用开流**：应用 `open(mainpath video node)` → rkaiq 收到 stream 事件 → ISP start → 3A 开始跑。

## 3. tool server 协议栈

```
PC IQ Tool ──TCP 5543──> rkaiq_tool_server (main:560)
  Bind(5543) → onNewConnection → RKAiqProtocol::HandlerTCPMessage
    rkaiq_tool_server/rkaiq/rkaiq_online_protocol.cpp
      ├ TCP 报文: magic "#&#^ToolServerMsg#&#^" + 长度 + JSON + 尾 "#&#^@`#`@`#`"
      ├ 命令分发: CMD_TYPE_JSON_WRITE / JSON_READ / 文件传输 / 抓图回调
      └ DoAnswer*() 组响应包
  转发: netserver/domain_tcp_client ──UNIX /tmp/UNIX.domain0──> 3A server 内 ipc_server
      rkaiq/ipc_server/{socket_server, MessageParser, command_process}.cpp
      └ 分发到 rkaiq_tool_{ae,awb,anr,sharp,imgproc,sysctl}.cpp
```

Android 差异：UNIX domain 路径换成 `/dev/socket/camera_tool%d`（CSI.md 实测该 socket 常年 "Permission denied" 打不开——源码注释自认 "will always failed"，无害噪声）。

## 4. 自定义重编时的关键 CMake 变量

- `RKAIQ_TARGET_SOC`：rk3588 / rk3576 / rv1126b / rk356x / rk3562
- `ISP_HW_VERSION`：`-DISP_HW_V30`（rk3588）/ `-DISP_HW_V39`（rk3576）/ `-DISP_HW_V35`（rv1126b）/ `-DISP_HW_V21`（rk356x）
- 独立树已有 build_test/ 缓存（rk3576+V39+`/usr/bin/aarch64-linux-gnu-gcc`）——重编前核对编译器存在。

## 5. 板上相关节点速查

| 节点 | 作用 |
|---|---|
| `/dev/mediaX` | media 控制器（sensor→dphy→csi2→cif→isp 拓扑）|
| `/dev/v4l-subdev*` | subdev（sensor/isp/dphy）|
| rkisp mainpath video 节点 | NV12/YUV 输出（应用取流口）|
| rkisp-input-params video 节点 | 写 ISP 参数（3A 用）|
| rkisp-statistics video 节点 | 读 ISP 统计（3A 用）|
| CIF TX 节点（rk3588 的 video0/1/2 等）| RAW 透传/3A 拷贝路径 |
| `/etc/iqfiles/` | IQ 文件 |
| `/tmp/UNIX.domain0` | tool server ↔ 3A server 通道 |
| TCP 5543 | PC 调参工具入口 |
