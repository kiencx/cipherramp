#!/bin/bash
# Makes an Ubuntu 24.04 machine ready for CipherRamp. Run as root; running it again changes nothing that is right.
#   sudo deploy/machine/setup.sh            everything
#   sudo deploy/machine/setup.sh --check    only the table at the end
# It installs no key and starts no service of ours.
set -euo pipefail
# No `grep -q` behind a pipe in here: it ends early, the program before it fails, and pipefail reports that.
cd "$(dirname "$0")/.."
# shellcheck source=../versions.env
. ./versions.env
[ "$(id -u)" = 0 ] || { echo 'run it with sudo'; exit 1; }
. /etc/os-release
[ "$ID $VERSION_ID" = 'ubuntu 24.04' ] || { echo "this is $PRETTY_NAME, not Ubuntu 24.04"; exit 1; }
ADMIN=${SUDO_USER:-ubuntu}
VAR=/var/lib/cipherramp
OPT=/opt/cipherramp
case $(uname -m) in
  x86_64) NODE_ARCH=x64 RUST_ARCH=x86_64 NODE_SUM=$NODE_SHA256_x64 RUST_SUM=$RUST_SHA256_x86_64 ;;
  aarch64) NODE_ARCH=arm64 RUST_ARCH=aarch64 NODE_SUM=$NODE_SHA256_arm64 RUST_SUM=$RUST_SHA256_aarch64 ;; # the test container on a Mac
  *) echo "no pinned programs for $(uname -m)"; exit 1 ;;
esac
in_container() { systemd-detect-virt -cq; }
# A package that always wants the newest kernel, whatever its flavour: linux-image-generic, -virtual, -generic-hwe-24.04, -aws ...
kernel_updates() { [ -n "$(dpkg-query -W -f '${Status} ${Package}\n' 'linux-image-*' 2>/dev/null | grep '^install ok installed ' | grep -vE ' linux-image-(unsigned-)?[0-9]')" ]; }
step() { printf '\n== %s\n' "$*"; }
# Writes stdin to a file only when the content differs. Says so by its exit code: 0 changed, 1 the same.
put() {
  local to=$1 mode=${2:-0644} new
  new=$(mktemp)
  cat > "$new"
  if [ -f "$to" ] && cmp -s "$new" "$to"; then rm "$new"; chmod "$mode" "$to"; return 1; fi
  install -D -m "$mode" "$new" "$to"
  rm "$new"
  echo "wrote $to"
}

setup() {
  step 'Packages'
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  local log=/var/log/cipherramp-setup.log
  echo "details in $log"
  # The automatic updates of a new machine, or an earlier run of this script, may still hold the lock.
  local wait='-o DPkg::Lock::Timeout=300'
  # Joined by && because `set -e` is off inside a group before ||: else only the last line would count.
  # The last line: one provider's image had a kernel of the first day and no package that brings newer ones.
  # shellcheck disable=SC2086
  { apt-get $wait -y -o Dpkg::Options::=--force-confold upgrade &&
    apt-get $wait -y install ca-certificates curl git openssl xz-utils ufw unattended-upgrades python3 \
      build-essential cmake clang pkg-config protobuf-compiler &&
    { in_container || apt-get $wait -y install systemd-timesyncd; } &&
    { in_container || kernel_updates || apt-get $wait -y install linux-image-virtual; }; } >> $log 2>&1 || { tail -20 $log; return 1; }

  step 'Users and groups'
  # cr-desk: who writes desk.db. cr-pay: who may use the payer's socket.
  for g in cr-desk cr-pay; do getent group $g >/dev/null || groupadd --system $g; done
  for u in cr-watcher cr-payer cr-api cr-alert cr-build; do
    getent passwd $u >/dev/null || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin $u
  done
  usermod -aG cr-desk cr-watcher
  usermod -aG cr-desk,cr-pay cr-api
  usermod -aG cr-pay cr-payer

  step 'Folders'
  dir() { install -d -m "$1" -o "$2" -g "$3" "$4"; }
  dir 0755 root root $OPT; dir 0755 root root $OPT/releases; dir 0755 root root $OPT/zwallet; dir 0755 root root $OPT/tools
  dir 0750 cr-build cr-build $OPT/build
  dir 0755 root root /etc/cipherramp
  # 0711: a service reaches its own folder below and cannot list the others.
  for d in $VAR $VAR/keys $VAR/wallets $VAR/db; do dir 0711 root root $d; done
  dir 0700 cr-api cr-api $VAR/keys/api;             dir 0700 cr-api cr-api $VAR/keys/api/bsc
  dir 0700 cr-watcher cr-watcher $VAR/keys/watcher; dir 0700 cr-watcher cr-watcher $VAR/keys/watcher/bsc
  dir 0700 cr-alert cr-alert $VAR/keys/alert
  dir 0700 cr-watcher cr-watcher $VAR/wallets/watch
  dir 0700 cr-payer cr-payer $VAR/wallets/payer
  dir 2770 cr-watcher cr-desk $VAR/db/desk
  dir 0700 cr-payer cr-payer $VAR/db/payer
  dir 0700 root root $VAR/backup

  step 'Node, pnpm, Rust'
  local tmp; tmp=$(mktemp -d)
  if [ ! -x $OPT/tools/node-$NODE_VERSION/bin/node ]; then
    local n=node-v$NODE_VERSION-linux-$NODE_ARCH
    curl -fsS --retry 3 -o "$tmp/node.txz" "https://nodejs.org/dist/v$NODE_VERSION/$n.tar.xz"
    echo "$NODE_SUM  $tmp/node.txz" | sha256sum -c --quiet
    tar -xJf "$tmp/node.txz" -C "$tmp" --no-same-owner
    rm -rf $OPT/tools/node-$NODE_VERSION && mv "$tmp/$n" $OPT/tools/node-$NODE_VERSION
  fi
  ln -sfn $OPT/tools/node-$NODE_VERSION/bin/node /usr/local/bin/node
  if [ ! -f $OPT/tools/pnpm-$PNPM_VERSION/bin/pnpm.cjs ]; then
    curl -fsS --retry 3 -o "$tmp/pnpm.tgz" "https://registry.npmjs.org/pnpm/-/pnpm-$PNPM_VERSION.tgz"
    echo "$PNPM_SHA512  $tmp/pnpm.tgz" | sha512sum -c --quiet
    tar -xzf "$tmp/pnpm.tgz" -C "$tmp" --no-same-owner
    rm -rf $OPT/tools/pnpm-$PNPM_VERSION && mv "$tmp/package" $OPT/tools/pnpm-$PNPM_VERSION
  fi
  if [ ! -x $OPT/tools/rust-$RUST_VERSION/bin/cargo ]; then
    local r=rust-$RUST_VERSION-$RUST_ARCH-unknown-linux-gnu
    curl -fsS --retry 3 -o "$tmp/rust.txz" "https://static.rust-lang.org/dist/$r.tar.xz"
    echo "$RUST_SUM  $tmp/rust.txz" | sha256sum -c --quiet
    tar -xJf "$tmp/rust.txz" -C "$tmp" --no-same-owner
    "$tmp/$r/install.sh" --prefix=$OPT/tools/rust-$RUST_VERSION --components=rustc,cargo,rust-std-$RUST_ARCH-unknown-linux-gnu --disable-ldconfig >/dev/null
  fi
  rm -rf "$tmp"
  chmod -R go-w $OPT/tools

  step 'Clock'
  timedatectl set-timezone UTC 2>/dev/null || ln -sfn /usr/share/zoneinfo/UTC /etc/localtime
  in_container || systemctl enable --now systemd-timesyncd

  step 'Swap and memory'
  # The services never swap (MemorySwapMax=0), so no key reaches the disk that way. It is for the build of the wallet.
  if ! in_container && [ -z "$(swapon --noheadings --show)" ] && [ "$(awk '/MemTotal/{print $2}' /proc/meminfo)" -lt 6000000 ]; then
    fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
  # A crashed process must not leave its memory, and with it a key, on the disk.
  systemctl disable --now apport.service 2>/dev/null || true
  put /etc/sysctl.d/90-cipherramp.conf <<< $'kernel.core_pattern=|/bin/false\nfs.suid_dumpable=0' || true
  in_container || sysctl -q -p /etc/sysctl.d/90-cipherramp.conf

  step 'Logs'
  # Only in the journal: rsyslog would keep a second copy of ours in /var/log/syslog, under other rules.
  if put /etc/systemd/journald.conf.d/90-cipherramp.conf <<< $'[Journal]\nStorage=persistent\nCompress=yes\nSystemMaxUse=300M\nMaxRetentionSec=21day\nForwardToSyslog=no'; then
    systemctl restart systemd-journald
  fi

  step 'Security updates'
  put /etc/apt/apt.conf.d/20auto-upgrades <<< $'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";' || true
  put /etc/apt/apt.conf.d/52cipherramp <<< $'Unattended-Upgrade::Automatic-Reboot "true";\nUnattended-Upgrade::Automatic-Reboot-WithUsers "true";\nUnattended-Upgrade::Automatic-Reboot-Time "04:30";' || true
  systemctl enable --now unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer

  step 'SSH'
  if [ -d /etc/ssh ]; then
    local home; home=$(getent passwd "$ADMIN" | cut -d: -f6) || true
    # Not for root's own key: these rules close the door for root, and nobody would be left.
    if [ -n "$home" ] && [ "$(id -u "$ADMIN")" != 0 ] && grep -Eqs '^[^#]*(ssh-|ecdsa-|sk-)' "$home/.ssh/authorized_keys"; then
      # sshd takes the first value it reads. cloud-init has 50-cloud-init.conf; one provider had 01-permitrootlogin.conf.
      put /etc/ssh/sshd_config.d/00-cipherramp.conf 0600 <<< $'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nX11Forwarding no\nMaxAuthTries 4' || true
      # Also when the file is old: the last run may have written it and then stopped.
      mkdir -p /run/sshd
      sshd -t
      systemctl reload-or-restart ssh
    else
      echo "NOT DONE: passwords and root stay allowed, because '$ADMIN' is root, or does not exist, or has no SSH key here. Log in as another user with a key and sudo, and run this again."
    fi
  fi

  step 'Firewall'
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw allow 22/tcp comment SSH >/dev/null
  ufw allow 8443/tcp comment cr-api >/dev/null
  ufw --force enable
}

check() {
  local bad=0
  row() { # name, command
    if eval "$2" >/dev/null 2>&1; then printf 'ok    %s\n' "$1"; else printf 'FAIL  %s\n' "$1"; bad=1; fi
  }
  step 'Check'
  row "Node $NODE_VERSION" "[ \"\$(node --version)\" = v$NODE_VERSION ]"
  row "pnpm $PNPM_VERSION" "[ \"\$(node $OPT/tools/pnpm-$PNPM_VERSION/bin/pnpm.cjs --version)\" = $PNPM_VERSION ]"
  row "Rust $RUST_VERSION" "$OPT/tools/rust-$RUST_VERSION/bin/rustc --version | grep -F 'rustc $RUST_VERSION '"
  row 'five service users without a shell' "[ \"\$(getent passwd cr-watcher cr-payer cr-api cr-alert cr-build | grep -c nologin)\" = 5 ]"
  row 'key folders closed to others' "[ \"\$(stat -c %a $VAR/keys/api $VAR/keys/watcher $VAR/wallets/watch $VAR/wallets/payer $VAR/backup | sort -u)\" = 700 ]"
  row 'firewall on, only 22 and 8443 open' "[ \"\$(ufw status | awk '/ALLOW/{print \$1}' | sort -u | tr '\n' ' ')\" = '22/tcp 8443/tcp ' ] && [ \"\$(ufw status | grep -c '^Status: active')\" = 1 ]"
  row 'security updates on' "systemctl is-enabled unattended-upgrades apt-daily-upgrade.timer && [ \"\$(apt-config dump | grep -c 'Automatic-Reboot-Time \\\"04:30\\\"')\" = 1 ]"
  row 'journal kept, at most 300 MB and 21 days' '[ -d /var/log/journal ] && [ "$(systemd-analyze cat-config systemd/journald.conf | grep -c "^SystemMaxUse=300M")" = 1 ]'
  if command -v sshd >/dev/null; then
    row 'SSH only with a key, not as root' "mkdir -p /run/sshd; [ \"\$(sshd -T | grep -cxE 'passwordauthentication no|kbdinteractiveauthentication no|permitrootlogin no')\" = 3 ]"
    # The files above, and what the running sshd offers a stranger.
    row 'the running sshd offers nothing but keys' "[ \"\$(ssh -o PreferredAuthentications=none -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR nobody@127.0.0.1 true 2>&1 | grep -c '(publickey)')\" = 1 ]"
  fi
  if in_container; then
    echo 'skip  clock, swap, core dumps: they belong to the host of this container'
  else
    row 'clock in step with a time server (can take a minute after the first start)' '[ "$(timedatectl show -p NTPSynchronized --value)" = yes ]'
    row 'the kernel gets its updates' kernel_updates
    row 'no core dumps' '[ "$(sysctl -n kernel.core_pattern)" = "|/bin/false" ]'
  fi
  [ -f /run/reboot-required ] && echo 'note  an update wants a reboot: sudo reboot'
  return $bad
}

[ "${1:-}" = --check ] || setup
check
