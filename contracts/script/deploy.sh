#!/usr/bin/env bash
# Deploys ConfidentialDesk and records it in deployments/97.json (local: 97.local.json).
#
#   script/deploy.sh local|live             deploy, then record. Refuses if a deployment was already sent, recorded or not
#   script/deploy.sh local|live --record    only record the deployment already sent, e.g. after recording failed
#   script/deploy.sh local|live --new       deploy another desk on purpose. An existing record is kept under its address
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
ACTION="${2:-deploy}"
SENT="$BROADCAST_DIR/Deploy.s.sol/97/run-latest.json" # forge writes it before it sends anything

record() {
  local hash receipt
  hash="$(jq -r '.transactions[0].hash // empty' "$SENT")"
  [ -n "$hash" ] || { echo "$SENT holds no transaction hash: nothing was sent, or forge stopped while sending." >&2
    echo "Look up the owner's transactions first. If a deployment is there, repeat the forge script command with" >&2
    echo "--resume, which restores the hash, then use --record. Only if there is none, use --new." >&2; return 1; }
  receipt="$(cast receipt --async --json --rpc-url "$RPC" "$hash" 2>/dev/null)" || {
    echo "$hash is not mined. Wait, then run: $0 $MODE --record" >&2; return 1; }
  [ "$(jq -r .status <<<"$receipt")" = 0x1 ] || { echo "$hash failed on chain; use --new to deploy again" >&2; return 1; }
  DESK="$(jq -r .contractAddress <<<"$receipt")" DEPLOY_TX="$hash" DEPLOY_BLOCK="$(cast to-dec "$(jq -r .blockNumber <<<"$receipt")")" \
    forge script script/Deploy.s.sol:Record --rpc-url "$RPC"
}

case "$ACTION" in
  --record)
    [ ! -e "$OUT" ] || { echo "refused: $OUT exists, the deployment is recorded" >&2; exit 1; }
    [ -e "$SENT" ] || { echo "refused: no $SENT, nothing to record" >&2; exit 1; } ;;
  deploy)
    [ ! -e "$OUT" ] || { echo "refused: $OUT exists; use --new to deploy another desk" >&2; exit 1; }
    [ ! -e "$SENT" ] || { echo "refused: a deployment was already sent ($SENT) but not recorded; use --record, or --new to deploy another desk" >&2; exit 1; } ;;
  --new)
    if [ -e "$OUT" ]; then
      mv -n "$OUT" "${OUT%.json}.$(jq -r .desk "$OUT").json"
      [ ! -e "$OUT" ] || { echo "refused: could not move $OUT away" >&2; exit 1; }
    fi ;;
  *) echo "usage: $0 local|live [--record|--new]" >&2; exit 2 ;;
esac

if [ "$ACTION" != --record ]; then
  rm -f "$SENT" # forge also keeps every run under its time; a stale copy must not be recorded for this one
  # After an unfinished run forge refuses to start again; --new was asked for explicitly, so it may start afresh.
  if [ "$ACTION" = --new ]; then SEND+=(--start-fresh); fi
  forge script script/Deploy.s.sol:Deploy "${SEND[@]}"
fi
record || { echo "NOT RECORDED. The deployment may exist: do not deploy again, run $0 $MODE --record" >&2; exit 1; }
cat "$OUT"
