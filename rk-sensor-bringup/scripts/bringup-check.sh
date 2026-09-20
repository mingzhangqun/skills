#!/usr/bin/env bash
# bringup-check.sh — sensor bring-up 分层体检（阶段 2/6/7 一键化）
# 用法: ./bringup-check.sh <board> [--i2c N] [--capture "video=/dev/video0,W=3840,H=2160,FMT=RG10,COUNT=1"]
#       [--sensor imx415]
# 依赖: source ../rk-cam-shared/lib.sh（自动定位）
set -uo pipefail

_SD="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.." && pwd)/rk-cam-shared"
# shellcheck source=../../rk-cam-shared/lib.sh
source "$_SD/lib.sh"

BOARD="" I2C="" SENSOR="" CAP=""
while [ $# -gt 0 ]; do
    case "$1" in
        --i2c)    I2C="$2"; shift 2 ;;
        --sensor) SENSOR="$2"; shift 2 ;;
        --capture) CAP="$2"; shift 2 ;;
        -*) echo "未知参数: $1" >&2; exit 2 ;;
        *)  BOARD="$1"; shift ;;
    esac
done
[ -n "$BOARD" ] || { sed -n '2,6p' "$0"; echo "boards: $(jq -r '.boards[].name' "$_SD/boards.json" | tr '\n' ' ')"; exit 2; }
SENSOR="${SENSOR:-camera}"

echo "############ 阶段 0 — 板卡与 camera 栈"
rk_check_board "$BOARD" || { echo "!! 板卡不可达，先解决连接"; exit 1; }

echo; echo "############ 阶段 2 — I2C 扫描${I2C:+ (总线 $I2C)}"
if [ -n "$I2C" ]; then
    rsh "$BOARD" "i2cdetect -y $I2C 2>/dev/null" || echo "!! i2cdetect 失败（busybox 版无 -y? 手动 rsh 查）"
    echo "提示: UU=驱动已绑定(好) 数字=有应答无驱动 空=无应答(查供电/MCLK/复位)"
else
    echo "跳过（--i2c <N> 指定总线；总线号看 DTS &i2cN 节点）"
fi

echo; echo "############ 阶段 6 — dmesg / media 拓扑 / 中断"
rsh "$BOARD" "dmesg | grep -iE '$SENSOR|cif|dphy|csi2' | tail -20"
echo "--- sensor 实体:"
rk_sensor_entities "$BOARD" || true
echo "--- 拓扑头（每 media 设备前 25 行，完整拓扑用 rk_media_dump）:"
rsh "$BOARD" 'for m in /dev/media*; do echo "== $m"; media-ctl -d $m -p 2>/dev/null | head -25; done' 2>/dev/null
echo "--- 中断基线:"
rsh "$BOARD" 'cat /proc/interrupts | grep -iE "cif|csi" | head -10'

if [ -n "$CAP" ]; then
    echo; echo "############ 阶段 7 — 驱动层直抓（判定性实验）"
    V=$(echo "$CAP" | sed 's/.*video=\([^,]*\).*/\1/')
    W=$(echo "$CAP" | sed 's/.*W=\([^,]*\).*/\1/'); H=$(echo "$CAP" | sed 's/.*H=\([^,]*\).*/\1/')
    FMT=$(echo "$CAP" | sed 's/.*FMT=\([^,]*\).*/\1/'); CNT=$(echo "$CAP" | sed 's/.*COUNT=\([^,]*\).*/\1/'); CNT="${CNT:-1}"
    [ -n "$V" ] && [ "$V" != "$CAP" ] || { echo "!! --capture 参数不完整（video/W/H/FMT/COUNT）"; exit 2; }
    rsh "$BOARD" "v4l2-ctl -d $V --set-fmt-video=width=$W,height=$H,pixelformat=$FMT && \
        v4l2-ctl -d $V --stream-mmap=3 --stream-count=$CNT --stream-to=/tmp/cap.raw; \
        echo 抓后中断:; cat /proc/interrupts | grep -iE 'cif' | head -5; ls -l /tmp/cap.raw"
    echo "--- 中断计数应上涨；文件应约 $((W*H*10/8)) 字节/帧(RAW10 packed)"
    rscp_from "$BOARD" /tmp/cap.raw /tmp/cap.raw && \
        echo "已拉回 /tmp/cap.raw — host 侧: $(dirname "$0")/raw2png.sh /tmp/cap.raw $W $H <bayer> 10"
else
    echo; echo "（阶段 7 直抓未执行：加 --capture \"video=/dev/video0,W=3840,H=2160,FMT=RG10,COUNT=1\"）"
fi
