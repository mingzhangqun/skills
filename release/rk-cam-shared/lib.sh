#!/usr/bin/env bash
# rk-cam-shared/lib.sh — RK camera skills 共享函数库
# 用法: source 本文件后使用 rsh/rscp_to/rk_board_* 系列函数
# 板卡档案见同目录 boards.json

_RK_SHARED_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
_RK_BOARDS_JSON="$_RK_SHARED_DIR/boards.json"

# ---- 板卡解析 ----------------------------------------------------------

# rk_board_field <board> <field>   — 取 boards.json 中某板的字段值
rk_board_field() {
    local board="$1" field="$2"
    jq -r --arg b "$board" --arg f "$field" \
        '.boards[] | select(.name == $b) | .[$f] // empty' "$_RK_BOARDS_JSON"
}

# rk_boards — 列出所有已登记板卡
rk_boards() {
    jq -r '.boards[] | "\(.name)\t\(.chip)\t\(.isp_gen)\t\(.desc)"' "$_RK_BOARDS_JSON" | column -t -s $'\t'
}

# rk_board_assert <board> — 板卡不存在则报错退出
rk_board_assert() {
    rk_board_field "$1" name >/dev/null
    [ -n "$(rk_board_field "$1" name)" ] || { echo "ERROR: 板卡 '$1' 不在 boards.json，可用: $(jq -r '.boards[].name' "$_RK_BOARDS_JSON" | tr '\n' ' ')" >&2; return 1; }
}

# ---- 板上执行 / 传文件 --------------------------------------------------

# rsh <board> <command...>  — 在板上执行命令（经 boards.json 的 connect 通道）
#   例: rsh devkit3588 'ls /dev/media*'
#       rsh devkit3588 'v4l2-ctl --list-devices'
rsh() {
    local board="$1"; shift
    rk_board_assert "$board" || return 1
    local conn; conn="$(rk_board_field "$board" connect)"
    $conn "$*"
}

# rscp_to <board> <local_file> <remote_path> — 推文件到板（走 ssh 管道，不依赖板上有 scp）
rscp_to() {
    local board="$1" local_f="$2" remote="$3"
    rk_board_assert "$board" || return 1
    local conn; conn="$(rk_board_field "$board" connect)"
    # 把 ssh 选项拆开: connect 形如 "ssh -o A -o B [-J 跳板] root@ip"
    local args; read -ra args <<<"$conn"
    cat "$local_f" | "${args[@]}" "cat > '$remote'" && echo "pushed: $local_f -> $board:$remote"
}

# rscp_from <board> <remote_path> <local_file> — 从板拉文件
rscp_from() {
    local board="$1" remote="$2" local_f="$3"
    rk_board_assert "$board" || return 1
    local conn; conn="$(rk_board_field "$board" connect)"
    local args; read -ra args <<<"$conn"
    "${args[@]}" "cat '$remote'" > "$local_f" && echo "pulled: $board:$remote -> $local_f"
}

# ---- SDK 路径助手 -------------------------------------------------------

rk_sdk_of()    { rk_board_field "$1" sdk; }
rk_kernel_of() { rk_board_field "$1" kernel; }
rk_isp_of()    { rk_board_field "$1" isp_gen; }
rk_iqdir_of()  { rk_board_field "$1" iq_dir; }

# ---- 常用板上检查（bringup 快捷方式）------------------------------------

# rk_check_board <board> — 基本连通 + camera 栈在位检查
rk_check_board() {
    local board="$1"
    echo "== $board 连通性"
    rsh "$board" 'echo "  uname: $(uname -r)"; echo "  model: $(cat /proc/device-tree/model 2>/dev/null | tr -d "\0")"' || return 1
    echo "== media 设备"
    rsh "$board" 'ls /dev/media* 2>/dev/null || echo "  (无 /dev/media* — camera 驱动未启用或未加载)"'
    echo "== 3A server / iqfiles"
    rsh "$board" 'ls /etc/init.d/ | grep -i rkaiq; ls /etc/iqfiles/ 2>/dev/null | head -5; pgrep -af rkaiq_3A_server || echo "  (rkaiq_3A_server 未运行)"'
}

# rk_media_dump <board> — 打印全部 media 拓扑（板上有 media-ctl 时）
rk_media_dump() {
    rsh "$1" 'for m in /dev/media*; do echo "===== $m"; media-ctl -d $m -p 2>/dev/null; done' 2>/dev/null
}

# rk_sensor_entities <board> — grep media 拓扑里的 sensor 实体
rk_sensor_entities() {
    rsh "$1" 'for m in /dev/media*; do media-ctl -d $m -p 2>/dev/null | grep -E "sensor|imx|ov[0-9]|os[0-9]|sc[0-9]|gc[0-9]|s5k|ar0|hi[0-9]" | sed "s|^|$m: |"; done' 2>/dev/null
}
