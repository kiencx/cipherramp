#!/bin/bash
# What the machine must refuse, keep apart, copy and report. Simulation only; ends with a restored database.
# Needs what faults.sh needs, and TELEGRAM: a file that a stand-in for Telegram's server fills (README.md).
set -uo pipefail
cd "$(dirname "$0")/../.."
M() { $CR_SSH "$CR_HOST" "$@"; }
bad=0
expect() { if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1: '$2', wanted '$3'"; bad=1; fi; }
only=${1:-all}
want() { [ "$only" = all ] || [ "$only" = "$1" ]; }
K=/var/lib/cipherramp

if want apart; then
  # user, file: may it be read? Tried as that user, on the real files.
  while read -r user may file <&3; do
    got=$(M "sudo -u $user test -r $file && echo yes || echo no")
    expect "$user may read $file: $may" "$got" "$may"
  done 3<<L
cr-api yes $K/keys/api/bsc/reserver.key
cr-api yes $K/keys/api/bsc/quote-signer.key
cr-api no $K/keys/watcher/bsc/settler.key
cr-api no $K/keys/watcher/kdesk.key
cr-api no $K/wallets/payer/wallet.json
cr-api no $K/wallets/watch/wallet.json
cr-api no $K/db/payer/payer.db
cr-watcher yes $K/keys/watcher/bsc/settler.key
cr-watcher no $K/keys/api/bsc/reserver.key
cr-watcher no $K/keys/api/forwarder.key
cr-watcher no $K/wallets/payer/wallet.json
cr-payer yes $K/wallets/payer/wallet.json
cr-payer no $K/db/desk/desk.db
cr-payer no $K/keys/api/bsc/reserver.key
cr-payer no $K/keys/watcher/bsc/settler.key
cr-alert no $K/db/desk/desk.db
cr-alert no $K/keys/api/forwarder.key
cr-alert no $K/backup
cr-build no $K/keys/api/bsc/reserver.key
L
  expect 'no service can write its own program' "$(M 'for u in cr-api cr-watcher cr-payer cr-alert cr-build; do sudo -u $u test -w /opt/cipherramp/current/services/src/cli/api.ts && echo $u; done')" ''
  # The user without rights to the socket gets no payment out of cr-payer.
  expect 'cr-watcher cannot reach the payer' "$(M 'sudo -u cr-watcher curl -s -o /dev/null -w "%{http_code}" --unix-socket /run/cipherramp/payer/payer.sock http://x/health')" 000
  expect 'cr-api can' "$(M 'sudo -u cr-api curl -s -o /dev/null -w "%{http_code}" --unix-socket /run/cipherramp/payer/payer.sock http://x/health')" 200
fi
if want door; then
  expect 'no mark: 404' "$(curl -s -o /dev/null -w '%{http_code}' --cacert "$CERT" "$BACKEND/api/status")" 404
  expect 'without the pinned certificate: refused by the client' "$(curl -s -o /dev/null -w '%{http_code}' "$BACKEND/api/status")" 000
  # Another service behind the firewall: reachable on the machine itself, closed from outside.
  ip=$(M "hostname -I | cut -d' ' -f1")
  M 'sudo systemd-run -q --collect --unit=cr-test-open python3 -m http.server 9000' ; sleep 1
  expect 'port 9000 answers on the machine' "$(M 'curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:9000/')" 200
  expect 'port 9000 is closed from outside' "$($OUTSIDE curl -s -m 4 -o /dev/null -w '%{http_code}' "http://$ip:9000/")" 000
  expect 'port 8443 is open from outside' "$($OUTSIDE curl -sk -m 4 -o /dev/null -w '%{http_code}' "https://$ip:8443/")" 404
  M 'sudo systemctl stop cr-test-open'
fi
if want alert; then
  : > "$TELEGRAM"
  M "printf '{\"token\":\"0:THROWAWAY\",\"chat\":1,\"api\":\"$TELEGRAM_API\"}' | sudo -u cr-alert sh -c 'umask 077; cat > $K/keys/alert/telegram.json'"
  M 'sudo systemctl stop cr-payer'; sleep 190
  expect 'cr-doctor writes down that it is not there, and 0 MB' "$(M "journalctl -u cr-doctor -o cat -n 20 | grep '\"facts\"' | tail -1 | grep -cE '\"mb\":\{\"watcher\":[1-9][0-9]*,\"payer\":0,\"api\":[1-9].*\"active\":\{\"watcher\":1,\"payer\":0,\"api\":1\}'")" 1
  M 'sudo systemctl start cr-payer'; sleep 130
  expect 'a stopped service is told' "$(grep -c 'PROBLEM: cr-payer is not running' "$TELEGRAM")" 1
  expect 'and that it is over' "$(grep -c 'OVER after .*: cr-payer is not running' "$TELEGRAM")" 1
  expect 'the token is not in the journal' "$(M 'journalctl -u cr-alert -o cat | grep -c THROWAWAY')" 0
fi
visitor() { node --no-warnings deploy/src/client.ts --backend "$BACKEND" --facts "$FACTS" --cert "$CERT" --key "$KEY" --visitor "10.$((RANDOM % 200)).$((RANDOM % 200)).1"; }
if want backup; then
  copy=$(M 'sudo cr-backup now'); W=$(mktemp -d)
  count() { M "sudo /opt/cipherramp/current/bin/node --no-warnings -e 'const d=new (require(\"node:sqlite\").DatabaseSync)(\"$1\",{readOnly:true});console.log(d.prepare(\"SELECT count(*) AS n FROM $2\").get().n)'"; }
  runs=$(count $K/db/desk/desk.db runs); jobs=$(count $K/db/payer/payer.db jobs)
  expect 'the copy holds the same runs' "$(count $K/backup/$copy/desk.db runs)" "$runs"

  # An order that is paid and not released, and of which the copy knows nothing.
  visitor > "$W/lost.log" & client=$!
  until grep -q '"name":"mined"' "$W/lost.log"; do sleep 0.3; done
  M "sudo cr-backup restore $copy --yes" > "$W/refused" 2>&1; expect 'restore over a paid order: refused' $? 1
  cat "$W/refused"
  expect 'it names the order as PAID and unknown to the copy' "$(grep -c 'PAID; the copy does not hold it' "$W/refused")" 1
  expect 'the desk went on' "$(M 'systemctl is-active cr-watcher cr-payer cr-api' | sort -u)" active
  t=$(date +%s); M "sudo cr-backup restore $copy --yes --forget-open-orders"; echo "      restore took $(($(date +%s) - t)) s"
  kill $client 2>/dev/null; wait $client 2>/dev/null; sleep 100
  expect 'restored: the runs of the copy' "$(count $K/db/desk/desk.db runs)" "$runs"
  expect 'restored: the jobs of the copy' "$(count $K/db/payer/payer.db jobs)" "$jobs"
  expect 'owners and modes' "$(M "sudo stat -c '%U:%G %a' $K/db/desk/desk.db $K/db/payer/payer.db | tr '\n' ' '")" 'cr-watcher:cr-desk 660 cr-payer:cr-payer 600 '
  M 'sudo cr-tool orders' > "$W/orders"; cat "$W/orders"
  expect 'cr-tool orders says that this payer has nothing' "$(grep -c 'UNMATCHED.*Reserved on chain, so its payer has NOTHING' "$W/orders")" 1
  expect 'and cr-check wants a person for it' "$(M 'sudo cr-check' | grep -c 'LOOK  payments that need a person: 1')" 1

  # The way out: the databases that were put aside know the order.
  aside=$(M 'sudo cr-backup list' | grep replaced- | head -1)
  M "sudo cr-backup restore $aside --yes"; expect "restore of $aside" $? 0; sleep 100
  M 'sudo cr-tool orders' > "$W/orders2"
  expect 'the payer has the dollars after all: no order is forgotten' "$(grep -c NOTHING "$W/orders2")" 0
  expect 'and it was released once' "$(M "sudo /opt/cipherramp/current/bin/node --no-warnings -e 'const d=new (require(\"node:sqlite\").DatabaseSync)(\"$K/db/desk/desk.db\",{readOnly:true});console.log(d.prepare(\"SELECT state FROM orders ORDER BY created_ms DESC LIMIT 1\").get().state)'")" SETTLED

  # Released, and forgotten once more. Unmatched again, but the chain says Settled: nobody has to do anything.
  M "sudo cr-backup restore $copy --yes" | tail -1; sleep 220
  M 'sudo cr-check' > "$W/settled"; expect 'an UNMATCHED payment of a settled order leaves cr-check green' $? 0
  grep -A1 'need a person' "$W/settled"
  expect 'and it says so' "$(grep -cE '[1-9][0-9]* more left out: UNMATCHED here, but Settled on chain' "$W/settled")" 1

  M "sudo cp -a $K/backup/$copy $K/backup/20000101T000000Z; sudo sh -c 'printf garbagegarbage | dd of=$K/backup/20000101T000000Z/desk.db bs=1 seek=8200 conv=notrunc status=none'"
  expect 'a damaged copy is refused' "$(M 'sudo cr-backup restore 20000101T000000Z --yes 2>&1 | grep -cE "damaged|malformed"; systemctl is-active cr-api')" $'1\nactive'
  M "sudo rm -r $K/backup/20000101T000000Z"

  # The desk's own database is damaged: no copy can be made of it, and nobody can say which orders are open.
  good=$(M 'sudo cr-backup now')
  M "sudo systemctl stop cipherramp.target cr-doctor.timer cr-alert.timer cr-api cr-payer cr-watcher; sudo sh -c 'rm -f $K/db/desk/desk.db-*; head -c 40000 /dev/urandom > $K/db/desk/desk.db'"
  for _ in 1 2 3; do M 'sudo cr-backup now' > /dev/null 2>&1 && expect 'a copy of a damaged database fails' 0 1; done
  expect 'failed copies leave nothing behind' "$(M "sudo find $K/backup -maxdepth 1 -name '.2*' | wc -l")" 0
  M "sudo cr-backup restore $good --yes" 2>&1 | tail -2; expect 'over a database nobody can read: refused' "${PIPESTATUS[0]}" 1
  M "sudo cr-backup restore $good --yes --forget-open-orders" | tail -1
  expect 'what did not run before a restore does not run after it' "$(M 'systemctl is-active cipherramp.target cr-watcher cr-payer cr-api' | sort -u)" inactive
  M 'sudo systemctl start cipherramp.target'; sleep 20
  visitor | tail -1 | grep -q '"good":1'; expect 'a run after the restore is released' $? 0
  M 'sudo cr-check'; rm -r "$W"
fi
echo; [ $bad = 0 ] && echo 'all as expected' || echo 'NOT all as expected'
exit $bad
