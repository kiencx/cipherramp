#!/bin/bash
# Faults on the stand-in machine, each with a run under way that must still end well. Simulation only.
# Needs: CR_SSH, CR_HOST, and FACTS, CERT, KEY of the stand-in as seen from this Mac (deploy/test/README.md).
set -uo pipefail
cd "$(dirname "$0")/../.."
M() { $CR_SSH "$CR_HOST" "$@"; }
N=${N:-$((RANDOM % 200 + 20))} # another visitor each time: one has three runs a day
OUT=$(mktemp -d)
bad=0
say() { printf '%s  %s\n' "$(date +%H:%M:%S)" "$*"; }
expect() { if [ "$2" = "$3" ]; then say "ok    $1: $2"; else say "FAIL  $1: $2, wanted $3"; bad=1; fi; }
begin() { # name: starts a visitor and waits until its payment was asked for (or for the mark given as $2)
  N=$((N + 1)); name=$1
  node --no-warnings deploy/src/client.ts --backend "$BACKEND" --facts "$FACTS" --cert "$CERT" --key "$KEY" --visitor "10.$((RANDOM % 200)).$N.1" --out "$OUT" > "$OUT/$name.log" 2>&1 &
  client=$!
  until grep -Eq "\"name\":\"${2:-pay}\"|\"event\":\"end\"" "$OUT/$name.log"; do sleep 0.3; done
}
finish() { wait $client; expect "$1: the run was released and every check held" $? 0; grep '"event":"run"' "$OUT/$1.log" | sed -E 's/.*"state":("?[A-Za-z_]+"?).*"seconds":([0-9.a-z]+).*/          \1 after \2 s/'; }
pid() { M "systemctl show -p MainPID --value $1"; }
up() { # waits until all three are active again
  for _ in $(seq 60); do [ "$(M 'systemctl is-active cr-watcher cr-payer cr-api' | sort -u)" = active ] && return; sleep 1; done; }

only=${1:-all}
want() { [ "$only" = all ] || [ "$only" = "$1" ]; }

if want kill; then
  for u in cr-watcher cr-payer cr-api; do
    begin "kill-$u"
    p=$(pid $u); M "sudo kill -9 $p"; sleep 7; up
    [ "$(pid $u)" != "$p" ] && [ "$(pid $u)" != 0 ]; expect "kill -9 $u: systemd started it again" $? 0
    finish "kill-$u"
  done
  begin kill-wallets
  M 'sudo pkill -9 -f "bin/zwallet run"'; sleep 8; up
  expect 'kill -9 of both wallet processes: two run again' "$(M 'pgrep -fc "bin/zwallet run"')" 2
  finish kill-wallets
fi
if want reserve; then
  begin kill-in-reservation admitted
  M 'sudo systemctl kill --kill-whom=main -s KILL cr-api'; sleep 7; up
  finish kill-in-reservation
fi
if want reboot; then
  begin reboot
  $REBOOT; for _ in $(seq 60); do M true 2>/dev/null && break; sleep 1; done
  sleep 3; up
  expect 'after the reboot the target is active' "$(M systemctl is-active cipherramp.target)" active
  finish reboot
fi
if want rollback; then
  begin rollback
  before=$(M 'readlink /opt/cipherramp/current')
  t=$(date +%s); M 'sudo cr-release rollback --now'; say "rollback took $(($(date +%s) - t)) s"
  [ "$(M 'readlink /opt/cipherramp/current')" != "$before" ]; expect 'rollback: another release is current' $? 0
  finish rollback
  M 'sudo cr-release rollback' | tail -1
  expect 'rollback of the rollback: the first release again' "$(M 'readlink /opt/cipherramp/current')" "$before"
fi
if want stale; then
  # The doctor leaves a service alone for its first 240 s, and the file has to be 90 s old.
  while [ "$(M "echo \$(( \$(cut -d. -f1 /proc/uptime) - \$(systemctl show -p ActiveEnterTimestampMonotonic --value cr-watcher) / 1000000 ))")" -lt 245 ]; do sleep 5; done
  begin stale
  p=$(pid cr-watcher); t=$(date +%s); M "sudo kill -STOP $p"
  for _ in $(seq 240); do [ "$(pid cr-watcher)" != "$p" ] && [ "$(pid cr-watcher)" != 0 ] && break; sleep 1; done
  say "halted cr-watcher: another one runs after $(($(date +%s) - t)) s"
  expect 'the doctor killed it' "$(M 'journalctl -u cr-doctor -o cat --since -5min | grep -c "\"killed-stale\",\"unit\":\"cr-watcher\""')" 1
  finish stale
fi
if want memory; then
  M 'sudo systemctl set-property --runtime cr-payer MemoryMax=60M'; sleep 15
  M 'sudo systemctl set-property --runtime cr-payer MemoryMax=1200M'; sleep 12; up
  expect 'over its memory limit: killed by the kernel, started again' "$(M 'journalctl -u cr-payer --since -40s | grep -q "oom-kill" && systemctl is-active cr-payer')" active
fi
if want zcash; then
  begin zcash
  port=$(M "python3 -c 'import json;print(json.load(open(\"/etc/cipherramp/desk.json\"))[\"lightwalletd\"].split(\":\")[-1])'")
  M "sudo iptables -I OUTPUT -p tcp --dport $port -j DROP"; say 'the Zcash server cannot be reached for 150 s'; sleep 150
  say "status meanwhile: $(M 'sudo cr-check' | grep button)"
  M "sudo iptables -D OUTPUT -p tcp --dport $port -j DROP"
  finish zcash
fi
if want silent; then
  # The Zcash server takes packets and says nothing, so a pass lasts as long as its questions do. Then a clean stop.
  begin silent mined
  port=$(M "python3 -c 'import json;print(json.load(open(\"/etc/cipherramp/desk.json\"))[\"lightwalletd\"].split(\":\")[-1])'")
  M "sudo iptables -I OUTPUT -p tcp --dport $port -j DROP"; sleep 20
  t=$(date +%s); M 'sudo systemctl stop cr-watcher'; took=$(($(date +%s) - t)); say "cr-watcher stopped after $took s in a pass without answers: $(M 'systemctl show -p Result,ExecMainCode,ExecMainStatus cr-watcher | tr "\n" " "')"
  [ $took -lt 150 ]; expect 'it ended by itself, before systemd made it' $? 0
  M "sudo iptables -D OUTPUT -p tcp --dport $port -j DROP; sudo systemctl start cr-watcher"
  finish silent

  # One that does not end by itself at all: halted, so that only SIGKILL helps, with a payment that waits for its release.
  begin halted mined
  M 'sudo systemctl kill --kill-whom=main -s STOP cr-watcher'
  t=$(date +%s); M 'sudo systemctl stop cr-watcher'; say "halted cr-watcher: systemd gave up after $(($(date +%s) - t)) s: $(M 'systemctl show -p Result --value cr-watcher')"
  M 'sudo systemctl reset-failed cr-watcher; sudo systemctl start cr-watcher'
  finish halted
fi
echo; [ $bad = 0 ] && say 'all as expected' || say 'NOT all as expected'
echo "logs and receipts: $OUT"
exit $bad
