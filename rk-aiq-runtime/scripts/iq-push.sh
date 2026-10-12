#!/usr/bin/env bash
# iq-push.sh — 推 IQ 文件到板 /etc/iqfiles/ 并重启 3A server
# 用法: ./iq-push.sh <ssh主机> <iq文件路径> [远端文件名（默认同 basename）]
#   <ssh主机> = ~/.ssh/config 别名或 user@ip(免密)
#   推之前自动核对 sensor 实体名，提示文件名三段是否匹配。
set -uo pipefail

[ $# -ge 2 ] || { sed -n '2,4p' "$0"; exit 2; }
HOST="$1"; IQ="$2"; REMOTE_NAME="${3:-$(basename "$IQ")}"
[ -f "$IQ" ] || { echo "!! 文件不存在: $IQ"; exit 1; }

echo "== 板上 sensor 实体名（IQ 文件名应为 <sensor>_<module>_<lens>.xml|json）:"
ssh "$HOST" 'for m in /dev/media*; do media-ctl -d $m -p 2>/dev/null     | grep -E "sensor|imx|ov[0-9]|os[0-9]|sc[0-9]|gc[0-9]|s5k|ar0|hi[0-9]" | sed "s|^|$m: |"; done'

echo "== 推送"
cat "$IQ" | ssh "$HOST" "cat > '/etc/iqfiles/$REMOTE_NAME'" && echo "pushed: $IQ -> $HOST:/etc/iqfiles/$REMOTE_NAME" || exit 1

echo "== 重启 3A server"
ssh "$HOST" 'killall rkaiq_3A_server 2>/dev/null; sleep 1; /etc/init.d/S40rkaiq_3A start; sleep 2'
ssh "$HOST" 'pgrep -af rkaiq_3A_server >/dev/null && echo "3A server OK" || { echo "!! 起不来:"; dmesg | grep -iE "rkaiq|iqfile" | tail -15; }'
ssh "$HOST" 'dmesg | grep -iE "iq|rkaiq" | tail -8'
