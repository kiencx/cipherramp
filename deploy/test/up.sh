#!/bin/bash
# Starts a stand-in machine for the scripts of this folder, from nothing.   deploy/test/up.sh <work folder> <name> <ssh port> <api port>
# In the work folder: `throwaway` (an SSH key made for this) and `local/deploy-test/`, which sim-host.ts has filled.
set -euo pipefail
cd "$(dirname "$0")/../.."
S=${1:?work folder} NAME=${2:?name} SSH_PORT=${3:?port} API_PORT=${4:?port}
docker image inspect cr-machine:test > /dev/null 2>&1 || docker build -q -t cr-machine:test deploy/test
docker run -d --name "$NAME" --hostname "$NAME" --privileged --cgroupns private --tmpfs /run --tmpfs /run/lock -p "127.0.0.1:$SSH_PORT:22" -p "127.0.0.1:$API_PORT:8443" cr-machine:test > /dev/null
docker exec -i "$NAME" sh -c 'cat > /home/ubuntu/.ssh/authorized_keys && chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys && chmod 600 /home/ubuntu/.ssh/authorized_keys && mkdir -p /opt/cipherramp-test' < "$S/throwaway.pub"
put() { docker exec -i "$NAME" sh -c "cat > /opt/cipherramp-test/$1 && chmod 755 /opt/cipherramp-test /opt/cipherramp-test/$1"; }
put zwallet-sim.mjs < deploy/test/zwallet-sim.mjs
put zwallet.ts < sim/zwallet.ts
fact() { node -p "JSON.parse(require('fs').readFileSync('$S/local/deploy-test/$1.json','utf8')).$2"; }
fact host controlSeen | put control
fact facts payTo | put payTo
for _ in $(seq 60); do ssh -i "$S/throwaway" -p "$SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR ubuntu@127.0.0.1 true 2>/dev/null && break; sleep 0.5; done
echo "$NAME is up"
