#!/bin/bash
# Builds zwallet from the pinned zingolib and our patch. Called by install.sh; as cr-build, never as root.
#   build-zwallet.sh key <release folder>            what the result depends on, as one hash
#   build-zwallet.sh build <release folder> <out>    <out> is the finished program
set -euo pipefail
. "$2/deploy/versions.env"
OPT=/opt/cipherramp
key() {
  (cd "$1/zwallet" && find . -type f ! -name '*.md' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
   echo "$RUST_VERSION $ZINGOLIB_COMMIT $(uname -m) glibc$(getconf GNU_LIBC_VERSION)") | sha256sum | cut -c1-16
}
case $1 in
  key) key "$2" ;;
  build)
    [ "$(id -un)" = cr-build ] || { echo 'only as cr-build'; exit 1; }
    B=$OPT/build
    SRC=$B/cipherramp-local/src/zingolib # Cargo.toml names this place, seen from cipherramp/zwallet
    rm -rf "$B/cipherramp" && mkdir -p "$B/cipherramp" && cp -r "$2/zwallet" "$B/cipherramp/zwallet"
    if [ "$(git -C "$SRC" rev-parse HEAD 2>/dev/null)" != "$ZINGOLIB_COMMIT" ]; then
      rm -rf "$SRC" && mkdir -p "$(dirname "$SRC")"
      git -c advice.detachedHead=false clone -q --depth 1 --branch "$ZINGOLIB_TAG" "$ZINGOLIB_URL" "$SRC"
    fi
    # A tag can be moved; the commit cannot.
    [ "$(git -C "$SRC" rev-parse HEAD)" = "$ZINGOLIB_COMMIT" ] || { echo "$ZINGOLIB_TAG is not commit $ZINGOLIB_COMMIT any more"; exit 1; }
    git -C "$SRC" checkout -q -f "$ZINGOLIB_COMMIT" && git -C "$SRC" clean -qfd
    for p in "$B"/cipherramp/zwallet/patches/*.patch; do git -C "$SRC" apply "$p"; done
    export PATH=$OPT/tools/rust-$RUST_VERSION/bin:$PATH CARGO_HOME=$B/cargo CARGO_TARGET_DIR=$B/target RUSTC_WRAPPER=
    # Two at a time: four compilers at once do not fit into 8 GB beside running services.
    nice -n 10 cargo build --release --locked -j 2 --manifest-path "$B/cipherramp/zwallet/Cargo.toml"
    install -m 0755 "$B/target/release/zwallet" "$3"
    ;;
  *) echo 'key or build'; exit 1 ;;
esac
