#!/usr/bin/env zsh
# Builds tools/build/astcdec — a minimal ASTC block decoder driver that links the
# astcenc library vendored (read-only) in the iOS game repo.
# Requires clang++ on macOS; artifacts are written only to tools/build/.

set -e

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="${ASTCENC_SRC:-/Users/dan/game/open-horizon-ios/deps/astcenc/src}"
INC="${ASTCENC_INC:-/Users/dan/game/open-horizon-ios/deps/astcenc}"

if [ ! -f "$SRC/astcenc_entry.cpp" ]; then
    echo "astcenc sources not found at $SRC" >&2
    exit 1
fi

mkdir -p "$HERE/build"

clang++ -O2 -std=c++20 -DASTCENC_DECOMPRESS_ONLY -fno-exceptions -fno-rtti \
    -I"$INC" -o "$HERE/build/astcdec" "$HERE/astcdec.cpp" \
    "$SRC"/astcenc_averages_and_directions.cpp \
    "$SRC"/astcenc_block_sizes.cpp \
    "$SRC"/astcenc_color_quantize.cpp \
    "$SRC"/astcenc_color_unquantize.cpp \
    "$SRC"/astcenc_compress_symbolic.cpp \
    "$SRC"/astcenc_compute_variance.cpp \
    "$SRC"/astcenc_decompress_symbolic.cpp \
    "$SRC"/astcenc_diagnostic_trace.cpp \
    "$SRC"/astcenc_entry.cpp \
    "$SRC"/astcenc_find_best_partitioning.cpp \
    "$SRC"/astcenc_ideal_endpoints_and_weights.cpp \
    "$SRC"/astcenc_image.cpp \
    "$SRC"/astcenc_integer_sequence.cpp \
    "$SRC"/astcenc_mathlib.cpp \
    "$SRC"/astcenc_mathlib_softfloat.cpp \
    "$SRC"/astcenc_partition_tables.cpp \
    "$SRC"/astcenc_percentile_tables.cpp \
    "$SRC"/astcenc_pick_best_endpoint_format.cpp \
    "$SRC"/astcenc_quantization.cpp \
    "$SRC"/astcenc_symbolic_physical.cpp \
    "$SRC"/astcenc_weight_align.cpp \
    "$SRC"/astcenc_weight_quant_xfer_tables.cpp

echo "built $HERE/build/astcdec"
