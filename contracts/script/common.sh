# Sourced by deploy.sh and fund.sh. Sets RPC, OUT and FOUNDRY_BROADCAST for `local` or `live`, and refuses a mix-up.
#
#   local   an anvil fork of chain 97 on this machine:  anvil --fork-url https://bsc-testnet-rpc.publicnode.com
#   live    the public testnet; also needs CONFIRM_LIVE=97
set -euo pipefail
export PATH="$PATH:$HOME/.foundry/bin"
cd "$(dirname "${BASH_SOURCE[0]}")/.."

MODE="${1:-}"
case "$MODE" in
  local) RPC="${RPC_URL:-http://127.0.0.1:8545}"; OUT=deployments/97.local.json; BROADCAST_DIR=broadcast-local ;;
  live)  RPC="${RPC_URL:-https://bsc-testnet-rpc.publicnode.com}"; OUT=deployments/97.json; BROADCAST_DIR=broadcast ;;
  *) echo "usage: $0 local|live" >&2; exit 2 ;;
esac

CHAIN="$(cast chain-id --rpc-url "$RPC")"
[ "$CHAIN" = 97 ] || { echo "refused: $RPC is chain $CHAIN, not 97" >&2; exit 1; }
CLIENT="$(cast client --rpc-url "$RPC")"
case "$MODE:$CLIENT" in
  local:anvil*) ;;
  local:*) echo "refused: 'local' needs an anvil fork, but $RPC runs $CLIENT" >&2; exit 1 ;;
  live:anvil*) echo "refused: 'live' was asked for, but $RPC is an anvil fork" >&2; exit 1 ;;
  live:*) [ "${CONFIRM_LIVE:-}" = 97 ] || { echo "refused: set CONFIRM_LIVE=97 to send transactions to the public testnet" >&2; exit 1; } ;;
esac

# No storage cache: forge caches by chain and block, so it would mix up the testnet and a local fork of it, and miss
# balances set on the fork.
export DEPLOYMENT_OUT="$OUT" FOUNDRY_BROADCAST="$BROADCAST_DIR" FOUNDRY_NO_STORAGE_CACHING=true
# Explicit price: forge's own estimate on chain 97 (base fee 0) is 1 wei, and such a transaction is never mined.
SEND=(--rpc-url "$RPC" --broadcast --slow --legacy --with-gas-price "${GAS_PRICE_WEI:-120000000}")
