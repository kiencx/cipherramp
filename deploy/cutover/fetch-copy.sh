#!/bin/bash
# On the laptop: a copy from the machine into ../cipherramp-local/server, looked at before it gets its name.
#   deploy/cutover/fetch-copy.sh ubuntu@<ip> databases     the newest hourly copy of both databases
#   deploy/cutover/fetch-copy.sh ubuntu@<ip> keys          NEEDS THE OWNER'S YES: keys and the payer wallet. cr-payer
#                                                          stops for a moment. Only says what it would do, at first
set -euo pipefail
cd "$(dirname "$0")/../.."
HOST=${1:?ubuntu@address} WHAT=${2:?databases or keys}
case $HOST in ?*@?*) ;; *) echo "the first word is user@address, not: $HOST (. deploy/env.sh <ip> sets \$CR_HOST)"; exit 1 ;; esac
SSH=${CR_SSH:-ssh}
TO=${CIPHERRAMP_LOCAL:-$(cd .. && pwd)/cipherramp-local}/server
case $WHAT in
  databases) FROM=newest; MUST='desk\.db payer\.db' ;;
  keys)
    FROM=keys; MUST='keys/api/bsc/reserver\.key keys/api/bsc/quote-signer\.key keys/api/forwarder\.key keys/watcher/bsc/settler\.key keys/watcher/kdesk\.key wallets/payer/(zingo-wallet\.dat|wallet\.json)'
    if [ "${3:-}" != --owner-said-yes ]; then
      echo "would copy the machine's five keys and its payer wallet to $TO"
      echo "nothing was copied. It needs the owner's yes, and then a third word: --owner-said-yes"
      exit 0
    fi ;;
  *) echo 'databases or keys'; exit 1 ;;
esac
umask 077
mkdir -p "$TO" && chmod 700 "$TO"
FILE=$TO/$WHAT-$(date -u +%Y%m%dT%H%M%SZ).tar
trap 'rm -f "$FILE.part"' EXIT
$SSH "$HOST" "sudo cr-backup export $FROM" > "$FILE.part" || { echo 'the machine could not make the copy; nothing was kept'; exit 1; }
LIST=$(tar -tvf "$FILE.part") || { echo 'what arrived is damaged; nothing was kept'; exit 1; }
for f in $MUST; do
  # A name, and more than nothing in it.
  awk -v f="(^|/)$f\$" '$NF ~ f && $5 > 0 { n++ } END { exit !n }' <<< "$LIST" || { echo "$f is missing or empty in it; nothing was kept"; exit 1; }
done
mv "$FILE.part" "$FILE"
echo "$FILE"
awk '$5 > 0 { print "  " $5 "\t" $NF }' <<< "$LIST"
