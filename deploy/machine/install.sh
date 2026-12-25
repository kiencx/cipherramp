#!/bin/bash
# Puts one release beside the others in /opt/cipherramp/releases. Changes nothing that runs; `cr-release switch` does.
#   sudo deploy/machine/install.sh [--zwallet FILE]     from the unpacked folder that push.sh has made
# --zwallet takes a finished program instead of building one here.
set -euo pipefail
FROM=$(cd "$(dirname "$0")/../.." && pwd)
[ "$(id -u)" = 0 ] || { echo 'run it with sudo'; exit 1; }
OPT=/opt/cipherramp
. "$FROM/deploy/versions.env"
GIVEN=
[ "${1:-}" = --zwallet ] && GIVEN=$(realpath "$2")
ID=$(cat "$FROM/RELEASE")
[[ $ID =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$ ]] || { echo 'no release id; make the folder with deploy/push.sh'; exit 1; }
TO=$OPT/releases/$ID
as_builder() { runuser -u cr-build -- env HOME=$OPT/build NO_UPDATE_NOTIFIER=1 npm_config_update_notifier=false PATH=/usr/local/bin:/usr/bin:/bin "$@"; }
if [ -d "$TO" ]; then echo "release $ID is installed already"; exit 0; fi

echo "== Release $ID"
NEW=$OPT/build/new
rm -rf "$NEW" && install -d -o cr-build -g cr-build "$NEW"
cp -r "$FROM/." "$NEW/" && chown -R cr-build:cr-build "$NEW"
echo '== Packages'
# As cr-build, and without the packages' own scripts: nothing from the registry runs as root here.
(cd "$NEW" && as_builder node $OPT/tools/pnpm-$PNPM_VERSION/bin/pnpm.cjs install --prod --frozen-lockfile --ignore-scripts --reporter=append-only)

echo '== Wallet program'
KEY=$("$NEW/deploy/machine/build-zwallet.sh" key "$NEW")
if [ -n "$GIVEN" ]; then KEY=given-$(sha256sum "$GIVEN" | cut -c1-16); fi
BIN=$OPT/zwallet/$KEY
if [ -x "$BIN/zwallet" ]; then
  echo "already here: $KEY"
else
  OUT=$OPT/build/zwallet.new
  if [ -n "$GIVEN" ]; then install -m 0755 "$GIVEN" "$OUT"; else
    started=$(date +%s)
    as_builder "$NEW/deploy/machine/build-zwallet.sh" build "$NEW" "$OUT"
    echo "built in $(($(date +%s) - started)) s"
  fi
  install -d -m 0755 "$BIN" && install -m 0755 -o root -g root "$OUT" "$BIN/zwallet" && rm -f "$OUT"
fi
sha256sum "$BIN/zwallet"

echo '== Checks'
mkdir -p "$NEW/bin"
ln -s $OPT/tools/node-$NODE_VERSION/bin/node "$NEW/bin/node"
ln -s "$BIN/zwallet" "$NEW/bin/zwallet"
# Each program must load with everything it imports, and then stop because its configuration does not exist.
for p in services/src/cli/watcher.ts services/src/cli/payer.ts services/src/cli/api.ts; do
  out=$(as_builder "$NEW/bin/node" --no-warnings "$NEW/$p" --config /nonexistent/config 2>&1) && { echo "$p started without a configuration"; exit 1; }
  grep -q 'ENOENT.*/nonexistent/config' <<< "$out" || { echo "$p does not load:"; echo "$out" | head -20; exit 1; }
done
# It must run on this processor and with this system's libraries, a finished one as well. Without a command it says so and
# ends; anything else is another program, or none that works here. As cr-build: root never runs it.
out=$(as_builder "$BIN/zwallet" 2>&1 || true)
if ! grep -q '"missing command"' <<< "$out"; then
  echo "zwallet does not run here: $(head -c 300 <<< "$out")"
  case $BIN in $OPT/zwallet/?*) rm -rf "$BIN" ;; esac # or the next try would take it for a good one
  exit 1
fi

chown -R root:root "$NEW" && chmod -R u+rwX,go+rX,go-w "$NEW"
mv "$NEW" "$TO"
install -m 0755 "$TO/deploy/bin/cr-release" "$TO/deploy/bin/cr-backup" "$TO/deploy/bin/cr-check" "$TO/deploy/bin/cr-tool" /usr/local/sbin/
echo "installed $TO"
