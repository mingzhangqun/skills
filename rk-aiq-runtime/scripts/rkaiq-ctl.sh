#!/usr/bin/env bash
# rkaiq-ctl.sh — 板上 rkaiq_3A_server 控制 + IQ 状态检查 + 日志
# 用法: ./rkaiq-ctl.sh <ssh主机> {status|start|stop|restart|iq|log [N]|entities}
#   <ssh主机> = ~/.ssh/config 别名或 user@ip(免密)。连接真身就是 ssh, 无注册表。
set -uo pipefail

[ $# -ge 2 ] || { sed -n '2,4p' "$0"; exit 2; }
HOST="$1"; CMD="$2"; N="${3:-40}"

sensor_entities() {   # media 拓扑里的 sensor 实体行(IQ 文件名核对基准)
    ssh "$HOST" 'for m in /dev/media*; do media-ctl -d $m -p 2>/dev/null \
        | grep -E "sensor|imx|ov[0-9]|os[0-9]|sc[0-9]|gc[0-9]|s5k|ar0|hi[0-9]" | sed "s|^|$m: |"; done'
}

case "$CMD" in
    status)
        echo "== 进程"; ssh "$HOST" 'ps -w 2>/dev/null | grep -E "rkaiq_(3A|tool)_server" | grep -v grep || echo "  (no rkaiq process)"'
        echo "== 5543 监听"; ssh "$HOST" 'netstat -tln 2>/dev/null | grep 5543 || echo "  (tool server 未监听 5543)"'
        echo "== UNIX domain"; ssh "$HOST" 'ls -l /tmp/UNIX.domain* 2>/dev/null || echo "  (no /tmp/UNIX.domain0)"'
        echo "== IQ 匹配日志"; ssh "$HOST" "dmesg | grep -iE 'rkaiq|iqfile' | tail -15"
        ;;
    start)
        ssh "$HOST" '/etc/init.d/S40rkaiq_3A start 2>&1; sleep 1; ps -w | grep rkaiq_3A_server | grep -v grep || { echo "!! start FAILED, log:"; dmesg | grep -i rkaiq | tail -15; }'
        ;;
    stop)
        ssh "$HOST" 'killall rkaiq_3A_server 2>/dev/null; killall rkaiq_tool_server 2>/dev/null; echo stopped'
        ;;
    restart)
        "$0" "$HOST" stop; sleep 1; "$0" "$HOST" start
        ;;
    iq)
        echo "== /etc/iqfiles:"; ssh "$HOST" 'ls /etc/iqfiles/ 2>/dev/null | head -20 || echo "  (目录不存在!)"'
        echo "== sensor 实体名（IQ 文件名核对基准）:"; sensor_entities
        ;;
    log)
        ssh "$HOST" "dmesg | grep -i rkaiq | tail -$N"
        ;;
    entities)
        ssh "$HOST" 'for m in /dev/media*; do echo "===== $m"; media-ctl -d $m -p 2>/dev/null; done' \
            | grep -E "entity.*sensor|mainpath|rkisp-isp-subdev|rkisp-input-params|rkisp-statistics"
        ;;
    *)
        sed -n '2,4p' "$0"; exit 2 ;;
esac
