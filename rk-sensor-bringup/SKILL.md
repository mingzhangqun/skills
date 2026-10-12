---
name: rk-sensor-bringup
description: >-
  Rockchip sensor 点亮 bring-up 与出图调试：新 sensor 移植、camera DTS 配置、MIPI CSI 链路验证、
  v4l2/media-ctl 抓 RAW 图。适用于"sensor 不出图/黑屏/花屏/无 /dev/media 节点/i2c 不通/
  camera probe 失败/点亮摄像头/bring-up/新 sensor 移植/MIPI 链路/帧中断为 0"等场景。
  支持 RK3588 (ISP30) / RK3576 (ISP39) Linux SDK。点到 ISP 调参/3A server 运行/实时预览时
  转到 rk-aiq-runtime 与 rk-isp-tune。
---

# RK Sensor Bring-up（点亮 → 出图）

拿一颗新 sensor，从硬件上电到稳定出图的全流程。**核心方法论：分层验证，每层拿到确凿证据再进下一层**——I2C 通 → 驱动 probe → media 拓扑完整 → 帧中断涨 → RAW 有数据 → ISP 出 NV12。绝不要跳层（一上来就开 3A server 排障 = 在错误楼层找钥匙）。

## 0. 定位环境

```bash
# <别名> = ~/.ssh/config 里你的板(免密); 连接选项(跳板/端口/密钥)都写 ssh config, 无注册表
ssh rk3588 'uname -r; ls /dev/media*; pgrep -af rkaiq_3A_server'   # 连通 + camera 栈在位检查
```

- 板卡连接走 `~/.ssh/config` 别名（文档统一 `ssh <别名>`）；SDK 路径统一 `$SDK` 指代，别硬编码。
- SDK 根：RK3588=`/home/mingzq/mnt/srv78/rk/rk3588/linux6.1-sdk`，RK3576=`/home/mingzq/mnt/srv78/rk/rk3576/Linux_Platform_SDK`。
- sensor 驱动目录：`$SDK/kernel/drivers/media/i2c/`（RK3588 有 201 个现成驱动——**先查有没有现成的**，别急着移植）。

## 1. 八阶段主流程

### 阶段 1 — 硬件确认（上电/时钟/复位/I2C 物理层）
→ 细节读 `references/sensor-checklist.md`

供电三路（AVDD/DVDD/IOVDD）、MCLK（一般 24MHz，量频）、RESET/PWDN GPIO 极性与上电时序、I2C 上拉。**先量再猜**：万用表量电压、示波器/频率计量 MCLK，比看日志快。

### 阶段 2 — I2C 联通
```bash
ssh <别名> 'i2cdetect -y <bus>'        # 目标地址应答（UU = 驱动已绑定，正常）
ssh <别名> 'i2ctransfer -y <bus> w1@0x1a 0x00 r2'   # 直接读 sensor ID 寄存器
```
读出 chip ID 对照 datasheet（常见在 reg 0x0000~0x000F）。注意 sensor 处于 power-down 或没给 MCLK 时会 NACK。

### 阶段 3 — 驱动接入
- SDK 已有驱动：menuconfig/defconfig 打开 `CONFIG_VIDEO_<SENSOR>`，编进内核或模块。
- 新 sensor：**参考最近似型号移植**（同厂商同代优先，如 os04a10→os04c10）。
→ 移植模板与 RK 化驱动必备结构（rkmodule API、实体命名 `mNN_F_<name>`、`enum_frame_size` 必须实现等）读 `references/driver-porting.md`

### 阶段 4 — DTS 配置
sensor 节点（compatible/reg/clocks/reset-gpios/camera-module-*）+ MIPI 链（dphy→csi2→rkcif→rkisp virtual channel）。
→ 完整模板、逐字段含义、RK3588 mipi→isp 挂法表、常见错读 `references/dts-reference.md`

### 阶段 5 — 内核编译部署
单编 kernel/dtb（不重编整个 SDK）：
```bash
cd $SDK/kernel
make ARCH=arm64 CROSS_COMPILE=$SDK/prebuilts/.../aarch64-none-linux-gnu- <dtb>.dtb -j$(nproc)
# sensor 驱动若编模块: make ... modules && drivers/media/i2c/<sensor>.ko
scp arch/arm64/boot/dts/rockchip/<dtb>.dtb <别名>:/boot/      # 或按板启动方式放对位置
ssh <别名> 'reboot'
```

### 阶段 6 — pipeline 验证
```bash
ssh <别名> 'dmesg | grep -iE "imx|ov[0-9]|os[0-9]|sc[0-9]|camera|cif|dphy"'   # probe 结果 + chip ID
ssh <别名> 'media-ctl -d /dev/media0 -p | grep -oE "m[0-9]{2}_f_[a-z0-9_]+ [0-9]+-[0-9a-f]+"'   # 应出现 mNN_F_<sensor> 实体
ssh <别名> 'for m in /dev/media*; do echo "== $m"; media-ctl -d $m -p; done'   # 完整拓扑, 链路 sensor→dphy→csi2→rkcif→rkisp
ssh <别名> 'cat /proc/interrupts | grep -iE "cif|csi"'   # 记下基线
```
→ 排障树、常见报错速查、噪声日志清单读 `references/pipeline-debug.md`

### 阶段 7 — RAW 出图（验证 sensor 真在出数据）
**前置：先停 3A server**（`S40rkaiq_3A` 开机自启，别默认它没跑）——它持有 media pipeline，
手动 link/格式配置会和它打架（sensor 模式切换必须重启 3A 即是实证），dmesg 也被其探测噪声刷屏：
```bash
ssh <别名> 'killall rkaiq_3A_server rkaiq_tool_server 2>/dev/null'   # 或 rk-aiq-runtime 的 rkaiq-ctl.sh stop
# 手动使能链路后直抓（判定性实验——绕过所有用户态）
ssh <别名> 'media-ctl -d /dev/media0 --links "sensor:0->csi2:0[1],..."; \
  v4l2-ctl -d /dev/videoX --set-fmt-video=width=W,height=H,pixelformat=XXXX; \
  v4l2-ctl -d /dev/videoX --stream-mmap=3 --stream-count=1 --stream-to=/tmp/cap.raw'
# 人眼确认: rk-isp-tune web 控制台连板即此链路(raw 阶段, 快照落 /tmp/rkcam_*.jpg)
# 离线 dump 转换脚本已随 python 全线退役——需要时翻 git 历史找 raw2png.sh
# (packed RAW10/12、rkcif 256 对齐 stride 都处理过)
```
帧中断计数应随抓取上涨；RAW 图有真实场景梯度 = sensor/MIPI/驱动全通。
停 3A 后无 AE，sensor 曝光是驱动默认值——RAW 全黑/全白不一定是故障，手动直写再抓
（sensor 直写是安全红线内唯一手动曝光路径）：`ssh <别名> 'v4l2-ctl -d /dev/v4l-subdevX -c exposure=1000,analogue_gain=4096'`

### 阶段 8 — ISP 出图（3A server + NV12）
sensor 层全通后，起 rkaiq 拿 ISP 处理后的图：
- 确认 `/etc/iqfiles/` 有匹配 sensor 的 IQ 文件（无则先拷一个近似型号的顶上，详见 rk-aiq-runtime skill）
- `ssh <别名> '/etc/init.d/S40rkaiq_3A start'`（或 rk-aiq-runtime skill 的 rkaiq-ctl.sh）
- 从 rkisp mainpath 节点抓 NV12，或直接用 **rk-isp-tune skill 的 web 控制台**实时看图（推荐——阶段 7~8 之间反复用它确认图像质量）

## 2. 何时读哪个 reference

| 症状/任务 | 读 |
|---|---|
| 选型阶段：SoC 接口/分辨率/HDR/ISP 代际兼容 | `references/sensor-selection.md` |
| i2cdetect 无应答 / 疑供电时钟问题 | `references/sensor-checklist.md` |
| 写/改 camera dtsi | `references/dts-reference.md` |
| 新 sensor 移植、改驱动 | `references/driver-porting.md` |
| 拓扑不全/无中断/黑屏花屏/报错翻译 | `references/pipeline-debug.md` |
| 官方文档深查（VI 驱动指南 / MIPI FAQ / 模组信息表） | `../rk-isp-tune/references/isp-docs-map.md` |

## 3. 交接

- 3A server 起不来、IQ 文件匹配、rkaiq 重编 → **rk-aiq-runtime**
- 图像质量问题（偏色/噪点/曝光）、实时调参、web 预览 → **rk-isp-tune**
