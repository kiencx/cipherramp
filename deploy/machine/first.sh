#!/bin/bash
# The first look at a rented machine, before anything of ours goes there. From the laptop, as the user the provider gives:
#   ssh -i KEY root@<ip> 'bash -s' < deploy/machine/first.sh              looks; changes nothing
#   ssh -i KEY root@<ip> 'bash -s -- --user' < deploy/machine/first.sh    makes the user `ubuntu`, where there is only root
# Exit code 0: this machine will do. 1: it will not, and the lines with FAIL say why. `look` is for a person to judge.
set -uo pipefail
bad=0 looks=0
row() { printf '%-5s %s\n' "$1" "$2"; case $1 in FAIL) bad=1 ;; look) looks=$((looks + 1)) ;; esac; }

if [ "${1:-}" = --user ]; then
  set -e
  [ "$(id -u)" = 0 ] || { echo 'only root can make a user'; exit 1; }
  command -v sudo visudo >/dev/null || { echo 'there is no sudo here: apt-get install sudo'; exit 1; }
  grep -Eqs '^[^#]*(ssh-|ecdsa-|sk-)' /root/.ssh/authorized_keys || { echo 'root has no SSH key here, so ubuntu would get none'; exit 1; }
  getent passwd ubuntu >/dev/null || useradd --create-home --shell /bin/bash ubuntu
  # No password: only the key opens this account, and sudo asks for nothing, as in the images of the large providers.
  new=$(mktemp); echo 'ubuntu ALL=(ALL) NOPASSWD:ALL' > "$new"; visudo -cqf "$new"
  install -m 0440 -o root -g root "$new" /etc/sudoers.d/90-cipherramp; rm "$new"
  install -d -m 0700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
  # Root's keys beside those that are there. One of the provider's among them would keep its way in: hence the list.
  keys=/home/ubuntu/.ssh/authorized_keys; touch $keys
  [ -z "$(tail -c1 $keys)" ] || echo >> $keys
  while read -r line; do grep -qxF -- "$line" $keys || printf '%s\n' "$line" >> $keys; done < <(grep -E '^[^#]*(ssh-|ecdsa-|sk-)' /root/.ssh/authorized_keys)
  chown ubuntu:ubuntu $keys; chmod 0600 $keys
  echo 'These keys open ubuntu, and with it everything. Each should be yours:'; ssh-keygen -lf $keys
  echo 'ubuntu is ready. Log in as ubuntu once before setup.sh closes the door for root.'
  exit 0
fi

. /etc/os-release
if [ "$ID $VERSION_ID" = 'ubuntu 24.04' ]; then row ok "$PRETTY_NAME"; else row FAIL "$PRETTY_NAME, not Ubuntu 24.04"; fi
case $(uname -m) in x86_64) row ok x86_64 ;; aarch64) row look 'aarch64: so far only the test container was one' ;; *) row FAIL "$(uname -m): no pinned programs for it" ;; esac
atleast() { if [ "$2" -ge "$3" ]; then row ok "$1: $2 $4"; else row FAIL "$1: $2 $4, wanted $3"; fi; }
atleast processors "$(nproc)" 2 ''
atleast memory "$(awk '/MemTotal/{print int($2/1000)}' /proc/meminfo)" 3700 MB
atleast 'free disk' "$(df -m --output=avail / | tail -1 | tr -d ' ')" 22000 MB
if [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]; then row ok 'clock in step'; else row look 'the clock is not in step with a time server (yet?)'; fi

# Every server the machine has to reach. Three tries each, only the TCP connection: a network that drops some is worse than one
# that drops all. The packages come from where this machine's own apt sources point.
reach() { # name, port, what for
  local n=0
  for _ in 1 2 3; do timeout 5 bash -c "</dev/tcp/$1/$2" 2>/dev/null && n=$((n + 1)); done
  if [ $n = 3 ]; then row ok "reaches $1:$2 ($3)"; else row FAIL "reaches $1:$2 only $n times of 3 ($3)"; fi
}
out=$(mktemp -d) || { echo 'FAIL  no temporary folder, so nothing was tried'; exit 1; }
# From the files themselves: `apt-get indextargets` says nothing before the first `apt-get update`.
sites=$(cat /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources 2>/dev/null | grep -E '^(URIs:|deb )' | grep -oE 'https?://[^/ ]+' | sort -u)
apt=$(sed -nE 's#^http://([^:]+)$#\1 80 packages#p; s#^https://([^:]+)$#\1 443 packages#p; s#^https?://(.+):([0-9]+)$#\1 \2 packages#p' <<< "$sites")
[ -n "$apt" ] || row look 'apt has no source on the web, so nobody tried one'
i=0
while read -r host port what; do
  [ -n "$host" ] || continue
  i=$((i + 1)); reach "$host" "$port" "$what" > "$out/$(printf %02d $i)" &
done <<LIST
testnet.zec.rocks 443 Zcash, all the time
bsc-testnet-rpc.publicnode.com 443 BNB Chain, all the time
relayer.testnet.zama.org 443 encryption, every order
ethereum-sepolia-rpc.publicnode.com 443 encryption: where Zama's keys are checked
zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com 443 the public key for encryption, every start
api.telegram.org 443 alarms
nodejs.org 443 setup
registry.npmjs.org 443 setup and every release
static.rust-lang.org 443 setup
github.com 443 wallet build
index.crates.io 443 wallet build
static.crates.io 443 wallet build
$apt
LIST
wait
cat "$out"/*
grep -q ^FAIL "$out"/* && bad=1
rm -r "$out"

# Whatever no Ubuntu package brought was put there by the provider, or by somebody else. Not proof: a package can start
# anything, and root can hide anything from a script like this.
if [ "$(id -u)" = 0 ]; then
  before=$looks
  owned() { dpkg -S "$1" >/dev/null 2>&1 || dpkg -S "${1#/usr}" >/dev/null 2>&1; }
  units=$(systemctl list-units --type=service --state=running --no-legend --plain 2>/dev/null | awk '{print $1}')
  [ -n "$units" ] || row look 'systemd does not say which services run'
  for unit in $units; do # the file of the service, because its program can be a plain shell or Python
    file=$(systemctl show -p FragmentPath --value "$unit")
    owned "$file" || row look "service $unit: ${file:-its file} is in no package. It starts: $(systemctl show -p ExecStart --value "$unit" | sed -n 's/.*argv\[\]=\([^;]*\);.*/\1/p' | cut -c1-120)"
  done
  while read -r exe; do
    owned "$exe" || row look "running program $exe is in no package"
  done < <(for p in /proc/[0-9]*; do readlink "$p/exe"; done 2>/dev/null | sed 's/ (deleted)$//' | sort -u)
  if ls /var/lib/apt/lists/*Release >/dev/null 2>&1; then
    foreign=$(LC_ALL=C apt list --installed 2>/dev/null | awk -F/ '/,local\]|installed,local/{print $1}' | tr '\n' ' ')
    [ -z "$foreign" ] || row look "packages that no source of this machine offers: $foreign"
    other=$(apt-get indextargets --format '$(SITE) $(ORIGIN)' 2>/dev/null | sort -u | awk '$2 != "Ubuntu"{print $1}' | tr '\n' ' ')
    [ -z "$other" ] || row look "sources of packages that are not Ubuntu's: $other"
  else
    row look 'apt has no lists yet, so nobody can tell foreign packages: apt-get update, then this again'
  fi
  [ "$looks" != "$before" ] || row ok 'running services and programs all come from packages of Ubuntu'
  port=$(sshd -T 2>/dev/null | awk '/^port /{print $2}' | tr '\n' ' ')
  [ "$port" = '22 ' ] || row look "sshd listens on ${port:-an unknown port}; setup.sh opens only 22 in the firewall and would shut you out"
else
  row look 'not root, so nobody looked for foreign programs: use sudo'
fi
[ $looks = 0 ] || echo "$looks line(s) with \`look\`: a person has to answer each before any key goes there"
if [ $bad = 1 ]; then echo 'NOT this machine, or not yet'; elif [ $looks = 0 ]; then echo 'this machine will do'; else echo 'this machine will do, once those lines are answered'; fi
exit $bad
