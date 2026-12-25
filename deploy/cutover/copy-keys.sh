#!/bin/bash
# NEEDS THE OWNER'S YES: the owner has not approved copying any key to a server. Nobody runs this without it.
#
# Copies exactly three files from the operator's folder to the machine, through SSH, into memory there (/run), never to
# its disk on the way. keys.ts then puts each into the folder of the one service that needs it and removes the rest.
#   wallets/desk.ufvk.json   the viewing key of the desk's Zcash address: sees every payment, cannot spend
#   kdesk.key                makes the nullifiers of the desk's payments; must stay the same as long as the desk lives
#   bsc/quote-signer.key     signs quotes; must stay the same, or the receipts of G1 no longer verify
# Everything else stays: bsc/owner.key, wallets/desk (the spending wallet), wallets/payer, bsc/reserver.key, bsc/settler.key.
#   deploy/cutover/copy-keys.sh ubuntu@<ip>      only lists them. The option that copies is printed at the end
# --from-height N after that option: the block from which the viewing wallet reads. Only for a lost machine, when
# `keys import` cannot find it in the copy of the databases (docs/DEPLOY.md, section 4).
set -euo pipefail
cd "$(dirname "$0")/../.."
HOST=${1:?ubuntu@address}
case $HOST in ?*@?*) ;; *) echo "the first word is user@address, not: $HOST (. deploy/env.sh <ip> sets \$CR_HOST)"; exit 1 ;; esac
case "$#:${3:-}:${4:-}" in
  1::|2::) HEIGHT= ;;
  4:--from-height:[1-9]*) HEIGHT="--from-height $4" ;;
  *) echo 'after the option that says yes only: --from-height N'; exit 1 ;;
esac
FROM=${CIPHERRAMP_LOCAL:-$(cd .. && pwd)/cipherramp-local}
SSH=${CR_SSH:-ssh}
UFVK=$FROM/wallets/desk.ufvk.json DESK=$FROM/kdesk.key SIGNER=$FROM/bsc/quote-signer.key
for f in "$UFVK" "$DESK" "$SIGNER"; do [ -f "$f" ] || { echo "missing: $f"; exit 1; }; done
if [ "${2:-}" != --owner-said-yes ]; then
  echo "would copy to $HOST:"; printf '  %s\n' "$UFVK" "$DESK" "$SIGNER"
  echo "nothing was copied. With the owner's yes: --owner-said-yes"
  exit 0
fi
IN=/run/cipherramp-incoming
# Whatever happens below, nothing stays in that folder.
trap '$SSH "$HOST" "sudo rm -rf $IN" || echo "COULD NOT CLEAN UP: on the machine, sudo rm -rf $IN"' EXIT
$SSH "$HOST" "sudo rm -rf $IN && sudo install -d -m 0700 $IN"
for pair in "$UFVK:desk.ufvk.json" "$DESK:kdesk.key" "$SIGNER:quote-signer.key"; do
  # The content goes through the pipe only: not into an argument, a log or this terminal.
  $SSH "$HOST" "sudo sh -c 'umask 077; cat > $IN/${pair##*:}'" < "${pair%:*}"
done
$SSH "$HOST" "sudo cr-tool keys import $HEIGHT"
