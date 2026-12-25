#!/bin/bash
# On the laptop, for a machine that is lost: gives a new one what fetch-copy.sh had taken from the old one.
#   deploy/cutover/send-copy.sh ubuntu@<ip> <…/server/databases-….tar>     beside the hourly copies there
#   deploy/cutover/send-copy.sh ubuntu@<ip> <…/server/keys-….tar>          NEEDS THE OWNER'S YES: keys go to a server
set -euo pipefail
HOST=${1:?ubuntu@address} FILE=${2:?the tar}
case $HOST in ?*@?*) ;; *) echo "the first word is user@address, not: $HOST (. deploy/env.sh <ip> sets \$CR_HOST)"; exit 1 ;; esac
SSH=${CR_SSH:-ssh}
[ -s "$FILE" ] || { echo "missing or empty: $FILE"; exit 1; }
tar -tf "$FILE" > /dev/null || { echo 'that tar is damaged'; exit 1; }
case $(basename "$FILE") in
  databases-*) $SSH "$HOST" 'sudo cr-backup import' < "$FILE" ;;
  keys-*)
    if [ "${3:-}" != --owner-said-yes ]; then
      echo "would give $HOST the keys and the payer wallet in $FILE"
      echo "nothing was sent. It needs the owner's yes, and then a third word: --owner-said-yes"
      exit 0
    fi
    $SSH "$HOST" 'sudo cr-tool keys unpack' < "$FILE" ;;
  *) echo 'the file is called databases-… or keys-…, as fetch-copy.sh named it'; exit 1 ;;
esac
