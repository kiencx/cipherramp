#!/bin/bash
# On the laptop: packs one release, copies it to the machine and installs it there beside the others. What runs there
# does not change until `cr-release switch`.
#   deploy/push.sh ubuntu@<ip> [--setup] [--zwallet FILE]
# --setup: first makes the machine ready (deploy/machine/setup.sh). --zwallet: a program already on the machine.
# --pack DIR instead of a host: only makes the folder. CR_SSH: the ssh command, for example "ssh -i ~/.ssh/key".
# CR_FACTS, CR_DEPLOYMENT: another facts and deployment file, for the simulation.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=${1:?ubuntu@address or --pack}; shift
SSH=${CR_SSH:-ssh}
PACK=
if [ "$HOST" = --pack ]; then PACK=${1:?a folder}; shift; fi
[ -n "$PACK" ] || case $HOST in ?*@?*) ;; *) echo "the first word is user@address, not: $HOST (. deploy/env.sh <ip> sets \$CR_HOST)"; exit 1 ;; esac
SETUP=0 GIVEN=
while [ $# -gt 0 ]; do
  case $1 in
    --setup) SETUP=1; shift ;;
    --zwallet) GIVEN="--zwallet $2"; shift 2 ;;
    *) echo "unknown: $1"; exit 1 ;;
  esac
done
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT

# What git would keep, of the parts the machine needs. web/lib is for the test client only.
git ls-files -co --exclude-standard -- protocol services/src contracts/deployments contracts/abi zwallet deploy web/lib docs/DEPLOY.md \
  package.json pnpm-lock.yaml tsconfig.json | sort -u > "$WORK/list"
if grep -Ei '\.(key|seed|pem|dat|db)$|(^|/)\.env|(^|/)wallets?/|ufvk' "$WORK/list"; then echo 'these must not leave this laptop; nothing was sent'; exit 1; fi
mkdir "$WORK/r"
while read -r f; do [ -f "$f" ] && printf '%s\0' "$f"; done < "$WORK/list" | xargs -0 tar -cf - | tar -xf - -C "$WORK/r"
# Also stops when the website's LIMITS are not those of contracts/deployments/97.json. In the simulation too.
node --no-warnings deploy/src/facts.ts > "$WORK/r/deploy/facts.json" || { echo 'nothing was sent'; exit 1; }
if [ -n "${CR_FACTS:-}" ]; then
  cp "$CR_FACTS" "$WORK/r/deploy/facts.json"
  if [ -n "${CR_DEPLOYMENT:-}" ]; then cp "$CR_DEPLOYMENT" "$WORK/r/contracts/deployments/97.json"; fi
fi
# By content too: no file may hold one of the operator's keys. Only the number of hits is ever shown.
node --no-warnings deploy/src/scan.ts "$WORK/r" || { echo 'nothing was sent'; exit 1; }
SUM=$(cd "$WORK/r" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256 | cut -c1-8)
ID=$(date -u +%Y%m%dT%H%M%SZ)-$SUM
echo "$ID" > "$WORK/r/RELEASE"
if [ -n "$PACK" ]; then mkdir -p "$PACK" && cp -R "$WORK/r" "$PACK/$ID" && echo "$PACK/$ID"; exit 0; fi

echo "== $ID to $HOST"
COPYFILE_DISABLE=1 tar --no-xattrs -czf - -C "$WORK/r" . | $SSH "$HOST" "rm -rf cipherramp-incoming && mkdir -p cipherramp-incoming && tar -xzf - -C cipherramp-incoming"
[ $SETUP = 1 ] && $SSH "$HOST" "sudo cipherramp-incoming/deploy/machine/setup.sh"
# shellcheck disable=SC2029
$SSH -o ServerAliveInterval=15 "$HOST" "sudo cipherramp-incoming/deploy/machine/install.sh $GIVEN && rm -rf cipherramp-incoming"
echo "next, on the machine: sudo cr-release switch $ID"
