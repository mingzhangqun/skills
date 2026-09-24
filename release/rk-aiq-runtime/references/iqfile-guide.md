# IQ 文件指南（匹配 / 格式 / 更新）

## 1. 命名与匹配规则

文件名三段式：`<sensor驱动名>_<camera-module-name>_<camera-module-lens-name>.xml|.json|.bin`

- 三段**全部来自 DTS**：sensor 驱动名来自 compatible 对应的实体名（如 imx415），后两段来自 sensor 节点的 `rockchip,camera-module-name` / `rockchip,camera-module-lens-name`。
- 3A server `sysctl_init(sensor_entity_name, "/etc/iqfiles/")` 时按此拼名匹配；**匹配不上时 rkaiq 打 Warning 并用默认参数**（能出图但画质差）——日志里搜 "not found" / "iqfiles"。
- 模组名惯用大写（`CMK-OT1948-PG1`），没定制的模组常见 `default` / `NC`。

## 2. ISP 代际 → 文件目录与格式

| 芯片 | ISP | iqfiles 子目录 | 主格式 |
|---|---|---|---|
| RK3588 | ISP30 | `isp3x` | xml（isp30 场景）也有 json |
| RK3576 | ISP39 | `isp39` | json |
| RV1126B | ISP35 | `isp35` | json |
| RK356x | ISP21 | `isp21` | xml |

源目录：`$SDK/external/camera_engine_rkaiq/rkaiq/iqfiles/`（还有 FEC/LDCH 网格、AIISP 模型、`camera_profile.ini`）。

**代际错配会崩**：json 里的场景键如 `scene_isp30` / `scene_isp39`，用错代际的文件 → rkaiq 解析出 null 段 → SIGSEGV（典型栈：`rk_aiq_uapi_sysctl_init → RkAiqCore::init → CacAlgoAdaptor::Config fault 0x0`）。**先把芯片的 ISP 代对上再谈内容**。

## 3. buildroot 安装链（camera-engine-rkaiq.mk）

- `BR2_PACKAGE_CAMERA_ENGINE_RKAIQ_IQFILE_USE_BIN=y` 时 xml/json 在构建时**转 .bin**（`conver_iqfiles`，运行时加载更快）；=n 时原样装。
- 装到 `$(TARGET_DIR)/etc/iqfiles/`，FakeCamera 三格式也会装（给无 sensor 的测试）。
- 选装哪些：`BR2_PACKAGE_CAMERA_ENGINE_RKAIQ_NORMAL_IQFILE` / `HDR_IQFILE` 等变量圈选（mk 144-208 行）。

## 4. 更新板上 IQ 文件的正确姿势

```bash
# 用脚本（内部: scp → /etc/iqfiles/ → 重启 3A server）
scripts/iq-push.sh <board> /path/to/imx415_XXX_XXX.xml
# 手动等价:
rscp_to <board> imx415_XXX.xml /etc/iqfiles/
rsh <board> 'killall rkaiq_3A_server; /etc/init.d/S40rkaiq_3A start; sleep 1; dmesg | grep -iE "iq|rkaiq" | tail -10'
```

注意：
- **文件名三段要和板上 DTS 一致**——推上去前先 `rsh <板> 'media-ctl -p | grep sensor'` 看实体名核对。
- bin 模式的板子上放 xml 未必被读（看 mk 配置）；保险做法是同名 xml+json 都放，rkaiq 按代际挑。
- 全量刷机/重刷 rootfs 会覆盖手推文件——**最终要落回 SDK 源码树再出镜像**（Android 侧实测教训：`./build.sh -Ku` 不重打 vendor，必须 `-A`；Linux buildroot 侧同理别依赖手推）。

## 5. host 侧校验/编辑

- `rkisp_parser_demo`（装在 buildroot HOST_DIR/bin/rkisp_parser；源码 `rkaiq_tool_server/rkisp_parser_demo/`）：
  `./rkisp_parser ../../iqfiles/imx347_xxx.xml` — 解析并 dump 结构，改完文件先过它验证。
- json 用 python `json.load → json.dump` 重序列化（实测踩过：某些原始 json 文本里有解析器断掉的 token，重序列化后稳定）。
- xml 直接编辑后跑 parser 校验。

## 6. 没有 IQ 文件时（新 sensor 第一天）

拿 SDK 里**最近似 sensor + 同分辨率档**的现成文件顶上：改名成新 sensor 的三段式（module/lens 用你 DTS 里的），画质会偏但整条 3A 链能跑通——先把出图链路验证完，再向模组厂/FAE 要正式 IQ。`FakeCamera` 文件也可用于纯软件验证。

## 7. camera_profile.ini

同目录的 `camera_profile.ini` 定义 rkisp 拓扑 profile（如多个 video 节点的角色映射），改出流节点时留意它是否需要同步（ rk3588 上 TX 节点分配错常和它有关）。
