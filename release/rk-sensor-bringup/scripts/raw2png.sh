#!/usr/bin/env bash
# raw2png.sh — host 侧把 sensor RAW dump 转成可看的 png（纯 python3+numpy+PIL，无 ffmpeg 依赖）
# 用法: ./raw2png.sh <raw文件> <width> <height> <bayer序列:rggb|grbg|gbrg|bggr> <位宽:8|10|12|16> [packed] [stride]
#   packed  = MIPI packed RAW（RAW10: 4像素5字节; RAW12: 2像素3字节）——rk3588 v4l2 直抓默认是 packed
#   不带 packed = 已解包的 16bit 端对齐 raw（每像素 2 字节）
#   stride  = 每行字节数（可选，0=紧密排列）。坑：RK rkcif 直抓的 compact RAW10 是 256 字节对齐
#             stride——2304 宽 packed 本应 2880 B/行，实际是 3072！抓帧后 bytesused/height 一除便知。
#             多帧文件默认取第一帧。
# 示例: ./raw2png.sh /tmp/cap.raw 2304 1296 rggb 10 packed 3072
set -euo pipefail
[ $# -ge 5 ] || { sed -n '2,8p' "$0"; exit 2; }
F="$1" W="$2" H="$3" BAYER="$4" BW="$5" PACKED="${6:-}" STRIDE="${7:-0}"
[ -f "$F" ] || { echo "!! 文件不存在: $F"; exit 1; }

# 解析器: 系统 python3 有 numpy 用之，否则用 skills 专用 venv（~/.venvs/rk-cam）
PY=python3; python3 -c "import numpy" 2>/dev/null || PY=$HOME/.venvs/rk-cam/bin/python

"$PY" - "$F" "$W" "$H" "$BAYER" "$BW" "$PACKED" "$STRIDE" <<'EOF'
import sys, warnings, numpy as np
from PIL import Image

f, w, h, bayer, bw, packed, stride = sys.argv[1:8]
w, h, bw, stride = int(w), int(h), int(bw), int(stride)
data = np.fromfile(f, dtype=np.uint8)
max_val = (1 << bw) - 1

# ---- 每行像素字节数（stride=0 时紧密排列）----
if packed:
    row_bytes = w * 10 // 8 if bw == 10 else w * 12 // 8 if bw == 12 else None
    if row_bytes is None:
        print(f"!! packed 只支持 10/12 位，当前 {bw}", file=sys.stderr); sys.exit(2)
else:
    row_bytes = w if bw == 8 else w * 2
stride = stride if stride > 0 else row_bytes

nframes = data.size // (stride * h)
if nframes == 0:
    print(f"!! 文件太小: {data.size} B < 1 帧 ({stride*h} B)", file=sys.stderr); sys.exit(1)
data = data[:stride * h].reshape(h, stride)   # 取第一帧
if stride != row_bytes:
    print(f"stride={stride} B/行 (像素数据 {row_bytes} B/行, 对齐余量 {stride-row_bytes} B)")
pix = data[:, :row_bytes]

if packed and bw == 10:
    # MIPI RAW10: 4 像素 5 字节（4 高字节 + 1 字节拼 4×2bit 低位）
    g = pix.reshape(h, -1, 5)
    lo = g[:, :, 4]
    raw = np.empty((h, w), np.uint16)
    for i in range(4):
        raw[:, i::4] = (g[:, :, i].astype(np.uint16) << 2) | ((lo >> (2 * i)) & 3)
elif packed and bw == 12:
    # MIPI RAW12: 2 像素 3 字节
    g = pix.reshape(h, -1, 3)
    p0 = (g[:, :, 0].astype(np.uint16) << 4) | (g[:, :, 1] >> 4)
    p1 = (g[:, :, 2].astype(np.uint16) << 4) | (g[:, :, 1] & 0xF)
    raw = np.column_stack([p0, p1])[:, :w]
elif not packed and bw == 8:
    raw = pix.astype(np.uint16)
else:  # 16bit 端对齐
    raw = pix.view(np.uint16)
raw = raw[:, :w].astype(np.float64)

# ---- 统计（先看数字再看图）----
print(f"统计: min={raw.min():.0f} max={raw.max():.0f} mean={raw.mean():.1f} ({100*raw.mean()/max_val:.1f}% of full scale)")
gx = np.abs(np.diff(raw, axis=1)).mean()
print(f"水平梯度均值: {gx:.2f}  (≈0=无数据/黑图; >1=真实场景)")

# ---- 归一化（裁 1~99 分位拉伸对比度）----
img = raw / max_val
lo, hi = np.percentile(img, [1, 99])
img = np.clip((img - lo) / max(hi - lo, 1e-6), 0, 1)

# ---- bayer → RGB（调试级 demosaic：R/B 用 2x2 最近邻，G 用 4 邻域均值）----
# 布局图（bayer 名 = 左上 2x2 的通道排列）:  rggb→[R G; G B]  grbg→[G R; B G]  gbrg→[G B; R G]  bggr→[B G; G R]
C = {"rggb": ("r", "g", "g", "b"), "grbg": ("g", "r", "b", "g"),
     "gbrg": ("g", "b", "r", "g"), "bggr": ("b", "g", "g", "r")}.get(bayer)
if not C:
    print(f"!! bayer 序列 {bayer} 不认识（rggb/grbg/gbrg/bggr）", file=sys.stderr); sys.exit(2)
R = np.zeros((h, w)); G = np.zeros((h, w)); B = np.zeros((h, w))
gmask = np.zeros((h, w), bool)
for dy in (0, 1):
    for dx in (0, 1):
        ch = C[dy * 2 + dx]
        tgt = {"r": R, "g": G, "b": B}[ch]
        tgt[dy::2, dx::2] = img[dy::2, dx::2]
        if ch == "g":
            gmask[dy::2, dx::2] = True

# R/B: 所在子格是单一点阵 → 2x2 最近邻放大
def fill_nn(A, dy, dx):
    sub = A[dy::2, dx::2]
    return np.repeat(np.repeat(sub, 2, axis=0), 2, axis=1)

pos = {}
for dy in (0, 1):
    for dx in (0, 1):
        pos.setdefault(C[dy * 2 + dx], (dy, dx))
rdy, rdx = pos["r"]; bdy, bdx = pos["b"]
Rf = fill_nn(R, rdy, rdx)
Bf = fill_nn(B, bdy, bdx)

# G: 已有一半像素，缺的用 4 邻域 G 均值（nanmean over roll）
Gv = np.where(gmask, G, np.nan)
stack = np.stack([np.roll(Gv, 1, 0), np.roll(Gv, -1, 0), np.roll(Gv, 1, 1), np.roll(Gv, -1, 1)])
with warnings.catch_warnings(), np.errstate(invalid="ignore"):
    warnings.simplefilter("ignore")
    fill = np.nanmean(stack, axis=0)
Gf = np.where(gmask, G, np.nan_to_num(fill))

rgb = np.dstack([Rf, Gf, Bf])
out = f.rsplit(".", 1)[0] + ".png"
Image.fromarray((np.clip(rgb, 0, 1) * 255).astype(np.uint8)).save(out)
print(f"已输出: {out}  (文件含 {nframes} 帧，取第 1 帧; bayer={bayer}；无 3A 裸解码颜色必然偏，正常)")
EOF
