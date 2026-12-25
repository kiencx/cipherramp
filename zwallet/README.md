# zwallet

A headless Zcash **testnet** wallet for the desk's watcher and the payer: JSON lines on stdin and stdout over
[zingolib](https://github.com/zingolabs/zingolib) `zingolib_v9.0.0-rc.0`. Promoted from `spike/g0/zwallet`, which stays
as the record of milestone G0.

## Build

Rust toolchain as in `rust-toolchain.toml`, `cmake` and `protoc` installed. zingolib is a local checkout with one patch
(`patches/one-scan-worker.patch`), at `../../cipherramp-local/src/zingolib`; see `spike/g0/README.md` for the checkout.

```sh
CARGO_TARGET_DIR=$PWD/../cipherramp-local/target cargo build --release --manifest-path zwallet/Cargo.toml
```

## Commands

```
zwallet create      --dir D [--server U]      new wallet; prints address and birthday only
zwallet export-ufvk --dir D --out F           writes the viewing key to file F (mode 600), never to stdout
zwallet import-ufvk --dir D --ufvk-file F     watch-only wallet from that file
zwallet once        --dir D [--server U]      sync, print one snapshot, exit
zwallet run         --dir D [--server U]      long-running, JSON lines
```

`--min-conf N` (default 1): confirmations before a note may be spent. Keys never reach stdout or the command line.

**One process per wallet.** Every command holds an exclusive lock on `<dir>/zwallet.lock`. A second process waits up to
45 s, then ends with `fatal`. `run` saves and ends on `quit`, SIGTERM, end of file on stdin, or when nobody reads its
stdout any more, so it cannot outlive its parent.

## `run`: events

Each line has `ev` and `t` (ms since 1970). Answers carry the `id` of the command.

| `ev` | Fields |
|---|---|
| `open` | `wallet: {address, birthday, has_spend_key}` |
| `tx` | `tx: {txid, status, height, block_hash, expiry_height, kind, fee, received: [{pool, index, zat, memo, spend, scope}], sent: [{pool, index, zat, memo, to}]}`. Sent when first seen, on any change, and for every known transaction after a start |
| `tx_gone` | `txid`: the wallet dropped it |
| `height` | `height, complete`. `height` is the **known chain tip, not a scanned height**. Only `complete: true` means that every block up to it was scanned and every payment in them already reported |
| `sync_started`, `sync_error`, `save_error` | `error`, `retry_in_s`. It retries by itself after 5 to 15 s, over a new connection. A sync that stays incomplete for 20 s has its connection tested, and is stopped when nothing comes back within 10 s |
| `fatal`, `closed` | the process ends |

`status`: `calculated` (signed; not with the network as far as the file knows, also after a try to send it that failed), `transmitted`, `mempool`, `confirmed` (mined), `failed`.
Only for `confirmed` is `height` the real height. **`failed` is not final:** the wallet also sets it when the server's
answer to a broadcast was lost, and for a mined transaction that a reorganisation undid. Either can still be mined until
`expiry_height`. After a `broadcast` that failed `zwallet` turns `failed` back into `calculated`, so that the notes stay taken: zingolib would
let the next payment spend them too, and only one of the two could be mined. If the process was killed in between, the next `run` does it before it reads a command, for
payments with a memo that have not expired and whose notes no other transaction has. `failed` remains after `send`, and once it expired. `scope` is `external` for a payment and `internal` for change.

## `run`: commands

| `cmd` | Answer |
|---|---|
| `{"id","cmd":"build","to","zat","memo"}` | `built` with `result: {txid, expiry_height, build_ms}`. Signed and saved; nothing is sent |
| `{"id","cmd":"broadcast","txid"}` | `send_start`, then `sent`. Accepts `calculated` transactions, and `failed` ones that have not expired: the same transaction again, never another. One that the server has already is a success |
| `{"id","cmd":"send", ...}` | both at once. `outputs: [{to, zat, memo}]` pays several recipients in one transaction |
| `{"id","cmd":"balance"}`, `{"id","cmd":"list"}`, `{"cmd":"quit"}` | |

A failed payment answers `send_failed` with `error` and `broadcast`: `never` (nothing left this process) or `unknown`
(it may have reached the network: do not pay again before `services/src/zcash/payer.ts` has ruled that out).
