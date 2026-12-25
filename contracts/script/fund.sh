#!/usr/bin/env bash
# Mints and wraps test dollars, approves the desk, sends gas:  [INVENTORY=500000000] script/fund.sh local|live
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
[ -e "$OUT" ] || { echo "refused: no $OUT; deploy first" >&2; exit 1; }
forge script script/Fund.s.sol:Fund "${SEND[@]}"
