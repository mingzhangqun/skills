# ISP 调参 Cookbook（症状 → 参数方向）

先定位再调参：**用 web 控制台快照做量化**（亮度均值=曝光、拉普拉斯均值=清晰度、看直方图两端=动态范围），别凭感觉。

## 1. 曝光类

| 症状 | 方向 |
|---|---|
| 过曝/欠曝（AE 仍自动） | AE target/ratio（IQ 文件 AEC 段）——先确认 AE 真的在调（`v4l2-ctl -l` 看 gain/exp 变不变；imx708 实测过 AEC 反馈恒 0 的闭源库 bug） |
| 要锁曝光 | 实时: sensor 直写（v4l2-ctl exposure/analogue_gain，**手动 AE 的 uapi 写已封禁**——会打死 rkaiq，见 aiq_client KEYMAP 注释） |
| 低照度太暗 | 提增益上限（AE range / sensor Gain2Reg 段覆盖），代价是噪点；或拉 Gamma 暗部 |
| 强光死白 | AE target 降 / 启用 DRC / HDR |
| 画面忽明忽暗 | AE 收敛太快: AEC 段 damp/收敛系数放缓 |

### 1.1 AEC 调优官方四步（Tuning Guide §3.1.1，顺序不能乱）

前提（缺一样 AE 就调不准）：黑电平标定对、Shading 标定完、AWB/CCM 标定对、各模式预设一组 Gamma。

1. **AE 权重表**（测光感兴趣区域）——IPC 场景主体在中央，中央权重高于周边
2. **AE Route**（曝光量在时间/增益间的分配）——抓拍快速运动→限曝光时间优先增益；车牌白天→曝光限 2~4ms；夜晚低照→优先时间保噪声
3. **AE SetPoint/DynamicSetpoint**（目标亮度）——实验室静物标准：中心高光区（纹理卡/陶瓷）不过曝、边角枯叶图/玫瑰亮度合理
4. **收敛速度与平滑性**（一对平衡点）——防震荡前提下提收敛；行车/DV 场景需要快收敛。验证法：实验室开关灯测收敛

## 2. 色彩类

| 症状 | 方向 |
|---|---|
| 整体偏色（偏绿/偏红） | 先 AWB: 锁手动 WB `awb.gainR/gainB` 找平衡 → 固化到 IQ `AWB` 段; 还偏就是 CCM（IQ `CCM` 段按色温矩阵，需灰卡/色卡标定） |
| 饱和度低/过高 | 实时 `ccm.saturation`（hw_cpT_sat_adjStrg，128=中性）；固化改 IQ CP 段 |
| 暗角 | LSC（IQ `LSC` 段） |
| 夜间偏色 | AWB 低光白点/范围段（色温扩展） |
| 偏紫（IR 串扰） | 查 IR-cut 硬件 + AWB/CCM 夜间段 |

## 3. 噪点/清晰度

| 症状 | 方向 |
|---|---|
| 低光噪点重 | 3D NR（`abayertnr`，时间域）优先于 2D——运动拖尾再收 3D 提 2D；高 ISO 段是重点（IQ 文件按 ISO 数组） |
| NR 后画面糊 | 降 NR 强度 + 提 Sharp；或 MFNR（ayuvme）替代纯 3D |
| 边缘振铃/白边 | Sharp 的 edge/overshoot 参数（IQ `Sharp` 段 radius/strength 按 ISO） |
| 细节涂抹感 | YNR 太强（`aynr`）；check 分频段曲线 |
| 运动拖影 | 3D NR 运动自适应（motion adj）或降 3D 权重 |

## 4. 动态范围/HDR

| 症状 | 方向 |
|---|---|
| 逆光人脸黑 | DRC / Amerge（HDR 合成强度）；HDR 模式下改 `hdr` 分支段 |
| 高光细节丢失 | 启 HDR X2/X3（sensor 模式要支持, 见 driver-porting）或提短曝权重 |

## 5. 标定类（一次性）

**标定顺序**（官方流程图，Tuning Guide 图 3-2——顺序错则后续标定白做）：
黑电平 → RawNR/YUVNR/3DNR → 静态坏点(DPCC) → 镜头 Shading(LSC) → AWB → CCM → 畸变(FEC)。

| 任务 | 工具 |
|---|---|
| CCM 标定 | 24 色卡 + PC IQ Tool（闭源，redmine 下载）或手算矩阵 |
| LSC 标定 | 均匀光源拍 raw → IQ Tool |
| FEC 镜头畸变 | SDK 自带 `IspFec` 工具（rkaiq 树） |
| AWB 标定 | 灰卡 + IQ Tool AWB 标定流程 |
| 模组 OTP 个体校正 | OTP Calibration Guide（文档地图 ISP30/35/351 包内） |

## 6. 调到满意后的固化

1. web 控制台/aiq_client 实时参数记录下来（AE target 类实时参数不一定能直接落 IQ——uapi 改的是运行态）
2. 对应改 IQ 文件段（iq-params-map.md §2 的映射）+ `rkisp_parser` 校验
3. `iq-push.sh` 推板重启验证
4. 长期固化: 文件放回 SDK 源码树 `rkaiq/iqfiles/<ispXX>/` 再出镜像（防全刷回退——实测教训见 rk-aiq-runtime/iqfile-guide.md §4）

## 7. 上游文档（深入）

**完整官方文档地图：`rk-cam-shared/isp-docs-map.md`**（~/mnt/srv78/rk/sdk/isp/ 全量索引，按 ISP 代际/问题类型查）。高频：

- `Rockchip_Tuning_Guide_ISP30/ISP39`（各代参数语义权威：AEC 公共/线性/HDR 曝光参数、sensorinfo/moduleinfo、NR/Sharp 关键参数+名词解释）
- `Rockchip_IQ_Tools_Guide_ISP33_ISP39_CN_v3.0.2`（官方 Tuner 用法、ToolServer 参数、在线调试 FAQ）
- `Rockchip_Color_Optimization_Guide`（各代，色彩精调：AWB/CCM 标定光源数、工具版本配套）
- `Rockchip_Development_Guide_ISP30`（369 页，全模块 uapi API 结构体——iq-params-map 的权威版）
- RK3588/RK3576 最新文档索引: `$SDK/docs/cn/Common/ISP/The-Latest-Camera-Documents-Link.txt`（指到 redmine.rock-chips.com/documents/53）
- 官方 PC 端 IQ Tool 下载: redmine（用 redmine-issue skill 问 FAE 或搜文档库）
