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
   ~~web 控制台内置看门狗~~ 已随 raw-only 退役（3A 连接即停, 无死锁面）；手动解锁即上面这条命令。
2. **uapi READ 包会把 rkaiq_3A_server 打成 SEGV**：tool server(5543) 转发读命令 → 3A 段错误
   core-dump → systemd 反复重启（NRestarts 涨）→ 每次重启换 /tmp/UNIX.domain0 → tool server 连接悬空。
   （当时）aiq-client 的 get() 默认禁读（force 才发）——客户端已退役，禁令不变。
   **源码级机理（linux6.12-sdk 源码分析，2026-09-29）——"写安全"是表象**：
   - uapi 框架 `__rkaiq_uapi_common_call`（uAPI2/rk_aiq_user_api2_helper.cpp）的 **SET 分支第一步是
     内部 GET readback**（拿旧参数 JSON → cJSON patch → j2s 反序列化 → arg_set）——
     **每个 uapi 写都隐含一次读**，风险不在读写方向而在模块。
   - AE 的 getExpSwAttr（uAPI2/rk_aiq_user_api2_ae.cpp:471）**没有 enable/就绪检查**（set 有
     CHECK_USER_API_ENABLE，get 没有），SYNC 分支直插闭源库 `rk_aiq_uapi_ae_getExpSwAttr(mAlgoCtx)`
     ——引擎状态不就绪/正在 reconfig 时读到坏上下文 → SEGV。**手动 AE 的 uapi SET 踩的就是
     这个内部 readback 的雷**。
   - setExpSwAttr 变更后 `waitSignal(sync_mode)`：SYNC 模式**阻塞等算法线程消费**，3A 停滞时
     写线程挂死（且持 mCfgMutex，连锁堵死后续 AE uapi）。
   - AWB/饱和度的小结构（几个 float）readback 当时（2026-09-29, mainpath NV12 还能出图的年代）实测存活。
     **⚠ 2026-10-12 修正**：mainpath 零输出缺陷（§6）后 ISP 流从未 STREAMON、algo ctx 不初始化，
     awb wbgain / cp attr 的 SET 实锤必 SEGV（tcp/unix 两通道一致，rkcif RAW 流不算引擎的流）——
     详见 tool-server-protocol.md §8 实锤段。**uapi 写只在 ISP 真流跑通的板子上可用**。
   - 新版（USE_NEWSTRUCT）加了 algo_handle 判空，**readback-then-set 设计未变**——升级 AIQ 不消除风险。
   修复方向：换 value:"{}" 试读/给 Seeed 提 issue（redmine）。手动曝光唯一安全路径仍是 sensor 直写。
3. **3A 服务重启会甩掉 tool server**：tool server 的 domain 连接绑老进程。3A 意外重启后需
   `systemctl restart rkaiq-tool` 重连。unix 直连通道（协议文档 §9）免疫此问题——
   客户端重连即到新 3A 进程（webui 客户端已随 raw-only 退役）。

4. **kernel panic（两次实锤，2026-09-28）**: 调参/预览高负载期，`ondemand` 调频高频切换 → rk860 CPU 供电芯片
   (i2c fd880000, 0x42/0x43) I2C 写密集 → rk3x-i2c 竞态失联风暴 → DVFS 调压 -110 → printk 路径 Oops → panic。
   特征: panic 前 dmesg 刷 `rk3x-i2c fd880000.i2c: timeout ... dev addr: 0x42/0x43`。
   **缓解（已验证）**: 大核 governor 钉 performance（中断 262/s→0），板上已装 dvfs-pin.service 持久化。
   注意与 VCM 异常区分: VCM 在 i2c-3 (0x0c)，不同总线，其 error -9 只影响 AF 不致命。

5. **kernel panic（第 4/5 次，2026-09-29 终局定因）——4608 全幅的 DDR readback 统计 + 流起停循环**:
   两次都在 `rkisp_stats_get_rawaelite_meas_ddr` 于 **ISP 帧中断上下文** NULL deref（读悬空的 DDR 统计区）
   → "Fatal exception in interrupt" → panic。第 5 次时**全程无人操作**（仅 host console 自动重连拉流），
   推翻了"stop/start 3A 专属"的首次定位——真正条件：
   - **前提**：ISP 输入 = sensor 全幅 4608x2592（超在线统计上限 → stats 走 **DDR readback** 路径）
   - **触发**：**任何** mainpath 流的 stop/start 循环（手动切换/断流重连/MIPI drop 后超时重启）——
     每次起停都可能与 3A/params 交互竞态（dmesg `waiting on params stream on/off event timeout` 是失同步实锤）
   - ssh 拉流客户端的"断线自动重连"设计 = 持续制造流循环 = 反复掷骰子
   **根治（web 控制台已实现，实测有效）**: 启动时把 sensor 降档到 binning 小尺寸（imx708 实际 1920x1080，
   ISP 在线统计、67fps），再重启 3A 令其按新尺寸 re-prepare 全链路（运行中的 3A 占用 csi2/isp-subdev，
   直接 media-ctl set 会 EINVAL）。js/server.js 的 preflight + 模式表 risk 档拒绝即此（超安全档需 force）。
   验证（2026-09-29 烤机）: 1920 模式下 3 次强制断流重连 + 2 轮手动曝光完整循环 + 长时预览，
   板子零 Oops（dmesg 里 grep oops 命中的全是 ramoops 注册日志）。
   **注意**: sensor 模式切换后必须重启 3A 才生效——只切 sensor 不重启 3A 会 `CIF_ISP_PIC_SIZE_ERROR`。
   遗留: 平帧检测对 NV12+NR+静景误报（相邻帧可完全一致）已修——NV12 平帧照常展示并喂 AEC 看门狗
   （吞掉会让看门狗失明→全黑死锁无法自愈）。
   ⚠ **2026-10-10 修正**: 上段"NR+静景导致相邻帧全同"是误读——那些帧是**全零帧**（见第 6 条），
   平帧照常展示/喂看门狗的设计依然正确（理由换成"零帧也必须喂看门狗"）。
   **教训: 在有 panic 前科的板上，任何"自动重试/自动重连"都要先问一句——重试的每次循环会不会踩雷**。

6. **mainpath(video11) NV12 全零输出——板级常态，2026-10-10 定论（跨重启复现）**:
   - 症状: mainpath/selfpath 出 NV12（任意尺寸）帧率正常（66fps）但内容**全零**；rkcif(video0) RAW 正常；
     **fbcpath(video13) 有真数据**（FBC 压缩格式，3264512 B/帧@1080p，均值≈33）
   - 引擎侧无异常: `CAMHW start success. isOnline:1` + `sysctl_start success`，
     CSI/MIPI/ISP 中断活跃；媒体链路/格式协商（SRGGB10_1X10/1920x1080）全程一致
   - **板上 bash 历史佐证从未跑通过**: video11 仅一条 `--info`，所有流操作都在 video0+RG10
   - compact_test 0/1、多次 3A 重启、强制 sensor fmt 重设、**整机重启**均无效；
     断开 rkcif→ISP online 链路强制 offline 则连帧都不出（offline 需 SDK 协调 DDR 喂入）
   - 结论: 此板（seeed 镜像+当前内核）ISP 无压缩输出口不可用，**预览唯一通路 = RAW 直解(video0)**；
     FBC 数据解压需 RGA/MPP（未验证）。修复方向: 给 Seeed/Rockchip 提 redmine（附本条证据链）

## 2. 标准诊断序列

```bash
ssh <别名> 'pgrep -af rkaiq; netstat -tlnp 2>/dev/null | grep 5543; ls -l /tmp/UNIX.domain*'
ssh <别名> 'dmesg | grep -iE "rkaiq|iqfile" | tail -40'
ssh <别名> 'ls /etc/iqfiles/ | head -20'
ssh <别名> 'for m in /dev/media*; do media-ctl -d $m -p; done' | grep -E "sensor|mainpath|entity"   # 实体名 ↔ IQ 文件名核对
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
