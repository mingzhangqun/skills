# Pipeline 验证与排障树

阶段 6~7 用。方法论来自实战沉淀：**分层拿证据、判定性实验绕过用户态、成功/失败日志做 diff**。

## 1. 验证命令速查

```bash
source rk-cam-shared/lib.sh
rsh <板> 'dmesg | grep -iE "<sensor>|cif|dphy|csi2"'   # probe 状态（chip ID/err 码）
rsh <板> 'v4l2-ctl --list-devices'                      # video/subdev 归属
rsh <板> 'media-ctl -d /dev/media0 -p'                  # 拓扑+链路使能状态
rk_sensor_entities <板>                                  # sensor 实体在不在
rsh <板> 'cat /proc/interrupts | grep -iE "cif|csi"'     # 帧中断计数（抓流前后各看一次）
rsh <板> 'cat /proc/interrupts | grep rkcif'             # rk3588: rkcifhw 是总中断
rsh <板> 'ls /dev/v4l-subdev*; v4l2-ctl -d /dev/v4l-subdevX -l'   # sensor ctrl 实况
```

**拓扑健康标准**：media-ctl -p 输出里 sensor 实体名形如 `m00_b_imx415 4-001a`，到 rkcif/rkisp 每段 link 都列在 `enabled` 状态，链尾有 video node。

## 2. 排障树（从上到下查，命中的层修完再往下）

```
无 /dev/media*
 └→ 驱动没编/没 probe：dmesg 找 sensor probe 行
     └→ probe 失败码：
         -ENXIO/-ETIMEDOUT → i2c 不通（回 sensor-checklist）
         -EINVAL → 寄存器/模式表问题
         id 读出但值不对 → compatible/地址错 或 换错驱动
sensor 实体在，但 link 段缺失/无 ENABLED
 └→ DTS endpoint 断链（回 dts-reference §2/§4）
链路全 ENABLED，帧中断 = 0（抓流前后不变）
 └→ MIPI 物理层没数据：
     · data-lanes 数与实际不符（2/4 lane）
     · link_freq 错（dphy 速率配错）
     · MCLK 幅度/频率漂（量）
     · sensor 模式表寄存器没写全（FAE init 表漏 delay/关流）
     · 分辨率超 dphy/csi 带宽（4K HDR 上 2-lane dphy 之类）
中断涨，但 v4l2-ctl 抓不到帧 / 图全黑全白
 └→ 格式/分辨率不匹配：--set-fmt-video 的 width/height/pixelformat 必须与 sensor 模式一致
     · 花屏/绿屏 → bayer 序列与实际不符（SRGGB10 vs SBGGR10）
     · 图错位/撕裂 → stride/位宽（RAW10 packed vs unpacked）
RAW 图 OK（阶段 7 过），ISP 不出图
 └→ 转 rk-aiq-runtime：3A server 起没起、IQ 文件匹配、
    TX 节点 open 失败（见 §4 报错表）
```

## 2.5 RAW 直读三坑（2026-09 实战沉淀，devkit3588/imx708）

1. **rkcif 缩放流不能用于看颜色**：set-fmt 到小于 sensor 原生的尺寸时 rkcif 做行混合缩放，
   bayer 结构被破坏——四种子像素排列怎么 demosaic 都是伪彩（且四排列的色度统计完全相同，
   这正是判别特征）。**要颜色必须用 sensor 原生尺寸流**，降采样在 host 端做。
   （原生 4608x2592@10bit ≈ 15.3MB/帧；ssh 拉流 ~32MB/s → 约 2fps 预览）
2. **compact stride 是 256 字节对齐**：2304 宽 packed 本应 2880 B/行实际 3072；4608 宽 5760→5888。
   `v4l2-ctl --get-fmt-video` 的 Bytes per Line 是权威，别算错。
3. **CFA 排列以 sensor pad 的 mbus code 为准**（media-ctl -p 里 sensor 实体的 fmt，驱动默认值），
   video 节点的 fourcc 是我们 set-fmt 给的只能参考；crop Left/Top 若为奇数会平移 bayer 相位。
   验证方法：四排列纯 demosaic 对比（灰度版干净=解包对；某排列颜色像实景=CFA 对）。
4. **线性 raw 直出必暗**：无 gamma 的 10bit 线性映射中位亮度只有 ~25%。判颜色用纯 demosaic，
   看效果挂 tone 链（灰世界 AWB → 0.5/99.5 限幅 → γ2.2），rk-isp-tune 的 console.py 已内置。

## 3. 判定性实验：驱动层直抓（绕过所有用户态）

media-ctl 手动使能全链 + v4l2-ctl 直抓。**成功 = 内核/DTS/供电/sensor 全部无辜，问题在用户态（rkaiq/HAL/应用）**；失败 = 问题在下面的层。

```bash
rsh <板> '
# 1. 看拓扑里各 pad 名（示例是 rk3588 单链；以 media-ctl -p 实际输出为准）
media-ctl -d /dev/media0 -p
# 2. 使能链路（把 sensor→dphy→csi2→rkcif 每段 [1]）
media-ctl -d /dev/media0 --links "\"m00_b_imx415\" 0->\"rockchip-csi2-dphy0\" 0[1]"
media-ctl -d /dev/media0 --links "\"rockchip-csi2-dphy0\" 1->\"rockchip-mipi-csi2\" 0[1]"
# 3. 配 sensor subdev 格式 + video 节点格式
media-ctl -d /dev/media0 --set-v4l2 "\"m00_b_imx415\":0[fmt:SRGGB10_1X10/3840x2160]"
v4l2-ctl -d /dev/video0 --set-fmt-video=width=3840,height=2160,pixelformat=RG10
# 4. 抓 1 帧
v4l2-ctl -d /dev/video0 --stream-mmap=3 --stream-count=1 --stream-to=/tmp/cap.raw
cat /proc/interrupts | grep rkcifhw'
rscp_from <板> /tmp/cap.raw /tmp/cap.raw
scripts/raw2png.sh /tmp/cap.raw 3840 2160 rggb 10
```

RAW10 是 MIPI packed（4 像素 5 字节），脚本会先解包再转 png。**看图要点**：有真实场景梯度 = sensor 真出数据；全黑=无数据；均匀灰=读到的 dummy；条纹=lane 相位错。

## 4. 报错速查表（含实测踩过的坑）

| 报错/现象 | 含义 | 动作 |
|---|---|---|
| `start failed on VIDIOC_STREAMON, fd=-1` | 节点 open 曾失败且从未重试 | 查 open 失败原因（多在 link 未使能） |
| `update sensor info failed -19` | rkcif 找不到 remote sensor（link 断/未使能）| media-ctl 查链路使能 |
| `[CAMHW]:E:mipi tx:-9 prepare err:` | TX 节点 prepare 失败（ret=-9） | 注意源码日志格式串本身有 bug，"-9"后的数字是垃圾，别采信 |
| `selectSensorOutputFormat: size()==0` | HAL 枚举不到 sensor 格式 | 驱动缺 `enum_frame_size`（RK 化必做项） |
| `open /dev/video0/1/2 failed`、`Could not retrieve media entity rkisp-isp-subdev` | **成功路径也打的噪声** | 别顺着它查（见 §5 噪声清单） |
| `video23 poll timeout` + `rkcifhw 中断=0` | ISP 无输入，sensor 从未出流 | 回排障树上三楼：MIPI 物理层 |
| `force to 2 readback` | 分辨率超两虚拟 ISP 共享上限 → ISP 从 DDR 读 RAW | **正常工作模式，不是错**（在线模式 TX 只是 3A 拷贝路径） |
| dmesg sensor probe 无任何输出 | 驱动没编/节点没开 | defconfig + DTS status |
| i2cdetect 显示普通数字而非 UU | 驱动没绑定 | `ls /sys/bus/i2c/devices/<bus>-<addr>/driver` 判定 |

## 5. 噪声日志清单（出现≠故障，别被带偏）

- 相机相关 `resetLinks start!`（每次 open 都出现，正常）
- `IPCSERVER: cid[0] Error get socket Permission denied`（rkaiq 调试通道，源码注释自认 "will always failed"）
- `open /dev/video0/1/2 failed`（无 camera 场景的探测）
- `Pre allocate buffers failed wxh(0,0)`（未配置时的预分配尝试）
- sensor 驱动 probe 时 `dummy regulator` 警告（电源由 PMIC/常供，正常）
- `vana2/vdig/vddl dummy regulator`（dtsi 只给了部分供电的常见组合）

## 6. 方法论备忘

- **决定性证据用"成功 vs 失败同时段日志 diff"**，别单看失败日志。
- 画面量化：截图 → 拉普拉斯均值=清晰度、均值=曝光；`v4l2-ctl -C focus_absolute` 看镜头位置——**位置相同清晰度不同 = ISP 链差异而非对焦差异**。
- rkaiq 模块日志级别（Android 侧经验，Linux 同理可查 rkisp log 参数）：低 4bit 级别、中 8bit 子模块、高位模块掩码。
- 板上长时观测：`nohup <抓流/日志命令> > /tmp/xx.log 2>&1 &`，别在交互里盯。
