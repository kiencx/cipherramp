#!/bin/bash
# Builds zwallet for x86-64 inside an arm64 container of Ubuntu 24.04. A proof before the machine exists, and a second way
# if the build on the machine fails: its result can be copied there and given to `push.sh --zwallet`.
# In the container, read-only: this repository's zwallet and deploy at /w/cipherramp, the patched zingolib at
# /w/cipherramp-local/src/zingolib; writable: /t.   Needs about 4 minutes and 3 GB.
set -euo pipefail
. /w/cipherramp/deploy/versions.env
export DEBIAN_FRONTEND=noninteractive T=x86_64-unknown-linux-gnu
apt-get update -qq
apt-get install -y -qq build-essential gcc-x86-64-linux-gnu g++-x86-64-linux-gnu cmake protobuf-compiler pkg-config ca-certificates curl git xz-utils file > /dev/null
get() { curl -fsS -o /tmp/r.txz "https://static.rust-lang.org/dist/$1.tar.xz"; echo "$2  /tmp/r.txz" | sha256sum -c; tar -xJf /tmp/r.txz -C /tmp; "/tmp/$1/install.sh" --prefix=/usr/local "${@:3}" > /dev/null; }
get "rust-$RUST_VERSION-aarch64-unknown-linux-gnu" "$RUST_SHA256_aarch64" --components=rustc,cargo,rust-std-aarch64-unknown-linux-gnu
get "rust-std-$RUST_VERSION-$T" 3e58dff2d0b72196b5ea4e90536e174d400de88564a52694686b81e091169933 # for $RUST_VERSION; from static.rust-lang.org
export CARGO_HOME=/t/cargo CARGO_TARGET_DIR=/t/x CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc
export CC_x86_64_unknown_linux_gnu=x86_64-linux-gnu-gcc CXX_x86_64_unknown_linux_gnu=x86_64-linux-gnu-g++ AR_x86_64_unknown_linux_gnu=x86_64-linux-gnu-ar
cargo build --release --locked -j 2 --target $T --manifest-path /w/cipherramp/zwallet/Cargo.toml
file /t/x/$T/release/zwallet; sha256sum /t/x/$T/release/zwallet
