# rkaiq 运行时排障

## 1. 症状 → 根因速查

| 症状 | 根因方向 | 动作 |
|---|---|---|
| 3A server 起不来（无进程） | prepare 失败 exit(-1) | `dmesg \| grep rkaiq` 找 "prepare failed"；九成 IQ 文件（代际/文件名）|
| 日志 "Cound not find rkisp dev names, skipped /dev/mediaX" | 该 media 设备不是完整 ISP 链 | **正常**（CIF-only media 会跳过）；数一数有几个 media 是有效的 |
| "ERR: No sensor attached to /dev/mediaX" | mainpath 上没绑 sensor | 回 rk-sensor-bringup（驱动 probe/链路）|
| 3A 在跑，v4l2 抓不到 NV12 | 没人开流 or mainpath 节点错 | 3A 不自动开流；用 rkisp_demo/web 控制台开流；`media-ctl -p` 找 mainpath 对应 video 节点 |
| `rkaiq engine prepare failed` | IQ 文件解析/代际 | 换正确 `ispXX` 目录文件；先用现成近似文件顶 |
| 3A server 崩溃 SIGSEGV（CacAlgoAdaptor/ACAC 栈）| IQ json 代际错（如 isp39 文件给 ISP30 板）| 换代际正确文件；json 重序列化后再推 |
| tool server 起了但 PC 工具连不上 | 5543 未监听 or 网络不通 | `netstat -tlnp \| grep 5543`；板在 office LAN 后需 ssh 端口转发 |
| tool server 连不上 AIQ（日志 "connect AIQ failed path=/tmp/UNIX.domain0"）| 3A server 没起 | 先起 S40rkaiq_3A |
| 抓图命令无响应 | tool server 的 camera 模块没找到流节点 | 带 stream 设备参数重启 tool server（见其 `-h`）|
| `IPCSERVER ... Permission denied` | Android 调试通道常年打不开 | **无害噪声**，忽略 |

## 1.5 seeed rkaiq + imx708 三大实战坑（2026-09-28, devkit3588 实测）

1. **AEC 冷启动死锁 → 出图全黑**：每次流启动 rkaiq 引擎把 sensor 曝光清近 0 → AE stats 全黑 →
   `AEC:E:InputExp == 0` 死循环（journalctl -u rkaiq_3A 可见），sensor 永远不出亮图。
   **解锁：直写 sensor 一次曝光即可** `v4l2-ctl -d /dev/v4l-subdev2 -c exposure=1000,analogue_gain=4096`
   （给 AEC 一点亮它立刻自愈接管，之后 exposure/gain 会被自动调到合理值）。
   console.py 已内置自动看门狗（近黑帧检测 → 自动直写）。
2. **uapi READ 包会把 rkaiq_3A_server 打成 SEGV**：tool server(5543) 转发读命令 → 3A 段错误
   core-dump → systemd 反复重启（NRestarts 涨）→ 每次重启换 /tmp/UNIX.domain0 → tool server 连接悬空。
   **写命令实测安全**。aiq_client 的 get() 已默认禁读（force=True 才发）。
   修复方向：换 value:"{}" 试读/给 Seeed 提 issue（redmine）。
3. **3A 服务重启会甩掉 tool server**：tool server 的 domain 连接绑老进程。3A 意外重启后需
   `systemctl restart rkaiq-tool` 重连。

4. **kernel panic（两次实锤，2026-09-28）**: 调参/预览高负载期，`ondemand` 调频高频切换 → rk860 CPU 供电芯片
   (i2c fd880000, 0x42/0x43) I2C 写密集 → rk3x-i2c 竞态失联风暴 → DVFS 调压 -110 → printk 路径 Oops → panic。
   特征: panic 前 dmesg 刷 `rk3x-i2c fd880000.i2c: timeout ... dev addr: 0x42/0x43`。
   **缓解（已验证）**: 大核 governor 钉 performance（中断 262/s→0），板上已装 dvfs-pin.service 持久化。
   注意与 VCM 异常区分: VCM 在 i2c-3 (0x0c)，不同总线，其 error -9 只影响 AF 不致命。

## 2. 标准诊断序列

```bash
source rk-cam-shared/lib.sh
rsh <板> 'pgrep -af rkaiq; netstat -tlnp 2>/dev/null | grep 5543; ls -l /tmp/UNIX.domain*'
rsh <板> 'dmesg | grep -iE "rkaiq|iqfile" | tail -40'
rsh <板> 'ls /etc/iqfiles/ | head -20'
rk_media_dump <板> | grep -E "sensor|mainpath|entity"      # 实体名 ↔ IQ 文件名核对
```

健康基线：`pgrep` 有 rkaiq_3A_server；每个有效 media 各一条 "engine ... succeed"；实体名三段与 /etc/iqfiles 文件名能对上。

## 3. 日志定位技巧

- 3A server stdout 全进 syslog（`logger -t rkaiq_3A`）→ `dmesg` 或 `logread`（busybox）。
- 级别控制（重启生效）：`export persist_camera_engine_log=0x4ff4`（格式见 SKILL.md §2）。
- **成功 vs 失败同时段日志 diff** 才是证据；单看失败日志会被噪声带偏。
- 噪声清单（打了≠故障）：`resetLinks start!`、`IPCSERVER Permission denied`、无 camera 场景的 `open /dev/video0/1/2 failed`、`Pre allocate buffers failed wxh(0,0)`、sensor 驱动 `dummy regulator` 警告。

## 4. Android 差异（避免拿 Linux 排障法硬套 Android）

- rkaiq = `librkaiq.so` 链进 `camera.rk30board.so`，跑在 `android.hardware.camera.provider` 进程，**没有 3A server 进程**。
- 排障入口：`logcat`（tag rkaiq/IPCSERVER）、`/data/tombstones/`（provider 崩溃）、`dumpsys media.camera`。
- IQ 文件在 `/vendor/etc/camera/rkisp2/`（Linux 在 /etc/iqfiles/）。
- log 级别：`setprop persist.vendor.rkisp.log 0x4ff4`（同 hex 格式）。
- 全刷镜像会覆盖 vendor 手推文件：`build.sh -Ku` 不重打 vendor，改 vendor 内容必须 `-A`。

## 5. IQ 侧高频故障链（实战沉淀）

1. 文件名三段与 DTS 不符 → Warning + 默认参数（画质差但能出图）。
2. 代际错配 → init 崩（SIGSEGV，tombstone 看 Cac 栈）。
3. json 原始文本含解析器断点的 token → 崩在重载路径 → python 重序列化解决。
4. Gain2Reg 表与驱动增益单位不配套（×1024=1x）→ AEC 反馈为 0/曝光不调 → 核对 IQ `sensor_calib.Gain2Reg` 与驱动 ctrl 范围。
5. 全刷后手推丢失 → 落回源码树出镜像。
