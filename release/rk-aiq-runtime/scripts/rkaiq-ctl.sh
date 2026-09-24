#!/usr/bin/env bash
# rkaiq-ctl.sh — 板上 rkaiq_3A_server 控制 + IQ 状态检查 + 日志
# 用法: ./rkaiq-ctl.sh <board> {status|start|stop|restart|iq|log [N]|entities}
set -uo pipefail
_SD="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.." && pwd)/rk-cam-shared"
# shellcheck source=../../rk-cam-shared/lib.sh
source "$_SD/lib.sh"

[ $# -ge 2 ] || { sed -n '2,3p' "$0"; exit 2; }
BOARD="$1"; CMD="$2"; N="${3:-40}"

case "$CMD" in
    status)
        echo "== 进程"; rsh "$BOARD" 'ps -w 2>/dev/null | grep -E "rkaiq_(3A|tool)_server" | grep -v grep || echo "  (no rkaiq process)"'
        echo "== 5543 监听"; rsh "$BOARD" 'netstat -tln 2>/dev/null | grep 5543 || echo "  (tool server 未监听 5543)"'
        echo "== UNIX domain"; rsh "$BOARD" 'ls -l /tmp/UNIX.domain* 2>/dev/null || echo "  (no /tmp/UNIX.domain0)"'
        echo "== IQ 匹配日志"; rsh "$BOARD" "dmesg | grep -iE 'rkaiq|iqfile' | tail -15"
        ;;
    start)
        rsh "$BOARD" '/etc/init.d/S40rkaiq_3A start 2>&1; sleep 1; ps -w | grep rkaiq_3A_server | grep -v grep || { echo "!! start FAILED, log:"; dmesg | grep -i rkaiq | tail -15; }'
        ;;
    stop)
        rsh "$BOARD" 'killall rkaiq_3A_server 2>/dev/null; killall rkaiq_tool_server 2>/dev/null; echo stopped'
        ;;
    restart)
        "$0" "$BOARD" stop; sleep 1; "$0" "$BOARD" start
        ;;
    iq)
        echo "== /etc/iqfiles:"; rsh "$BOARD" 'ls /etc/iqfiles/ 2>/dev/null | head -20 || echo "  (目录不存在!)"'
        echo "== sensor 实体名（IQ 文件名核对基准）:"; rk_sensor_entities "$BOARD"
        ;;
    log)
        rsh "$BOARD" "dmesg | grep -i rkaiq | tail -$N"
        ;;
    entities)
        rk_media_dump "$BOARD" | grep -E "entity.*sensor|mainpath|rkisp-isp-subdev|rkisp-input-params|rkisp-statistics"
        ;;
    *)
        sed -n '2,3p' "$0"; exit 2 ;;
esac
