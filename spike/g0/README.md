# G0: headless shielded ZEC payments on testnet

Question: can a server without a GUI pay shielded testnet ZEC with a memo, and can a wallet that holds only a viewing
key read the exact amount and memo? Answer from 22 Dec 2026: yes. Numbers and failures are in
[`docs/PROGRESS.md`](../../docs/PROGRESS.md), raw data in [`results/`](results).

`zwallet/` is a small Rust driver over [zingolib](https://github.com/zingolabs/zingolib) `zingolib_v9.0.0-rc.0`
(commit `1b088d2c63fb798e92799186a2061bcae17260d1`). Everything else is dependency-free Node (22 or later) and Python 3.

## Why not the stock `zingolib-cli`

- It takes a viewing key only as a command-line argument, which other local processes can read.
- It fixes 3 confirmations before change can be spent. The library lets the caller choose; we use 1.
- It sends through the Nym mixnet and starts Nym proxies on every online call. `zwallet` is built without the `nym`
  feature, so it talks to the lightwalletd server directly. That is faster, but the server sees the payer's IP address.

## Build

Needs rustup, `protobuf` and `cmake` (`brew install protobuf cmake`). Paths are relative to the directory that holds
this repository; `cipherramp-local` is a sibling folder that is never committed.

```bash
mkdir -p cipherramp-local/src cipherramp-local/wallets && chmod 700 cipherramp-local cipherramp-local/wallets
git clone --depth 1 --branch zingolib_v9.0.0-rc.0 https://github.com/zingolabs/zingolib.git cipherramp-local/src/zingolib
git -C cipherramp-local/src/zingolib apply "$PWD/cipherramp/spike/g0/patches/one-scan-worker.patch"
CARGO_TARGET_DIR="$PWD/cipherramp-local/target" cargo build --release --manifest-path cipherramp/spike/g0/zwallet/Cargo.toml
```

About one minute on an 11-core Mac. The patch limits sync to one scan worker (the library fixes it at two).

## Reproduce

```bash
W=cipherramp-local/wallets; Z=cipherramp-local/target/release/zwallet
$Z create      --dir $W/payer                               # prints the address to fund
$Z create      --dir $W/desk                                # prints the desk address
$Z export-ufvk --dir $W/desk  --out $W/desk.ufvk.json       # file mode 600, nothing secret on stdout
$Z import-ufvk --dir $W/watch       --ufvk-file $W/desk.ufvk.json
$Z import-ufvk --dir $W/watch-fresh --ufvk-file $W/desk.ufvk.json
```

Fund the payer once at https://faucet.testnet.valargroup.dev (0.125 TAZ per IP address per 24 hours), then:

```bash
cd cipherramp/spike/g0/scripts
node watch.mjs --out ../results/runA-watch.json --events ../results/runA-watch-raw.jsonl --expect 10 &
node send.mjs  --to <desk address> --count 10 --out ../results/runA-sent.json
wait
node compare.mjs --sent ../results/runA-sent.json --watch ../results/runA-watch.json --fresh watch-fresh --out ../results/runA-compare.json   # exit 0 = exact
node restart-test.mjs --to <desk address>                            # kills the watcher twice, five more payments
node failure-test.mjs --to <desk address> --out ../results/failures.json
$OLDPWD/cipherramp-local/target/release/zwallet once --dir $OLDPWD/cipherramp-local/wallets/watch-fresh > ../results/fresh-wallet-snapshot.json
python3 -I direct-read.py ../results/runA-sent.json ../results/fresh-wallet-snapshot.json ../results/direct-read.json
python3 -I timings.py ../results
```

`compare.mjs` also alters the data in five ways (amount, memo, missing, extra, unconfirmed) and fails if any of them
goes unnoticed. Environment: `CIPHERRAMP_LOCAL`, `ZWALLET_BIN`, `LIGHTWALLETD`.

## `zwallet run` protocol

One JSON object per line. `t` is Unix time in milliseconds.

| Out | Meaning |
|---|---|
| `open` | `wallet: {address, birthday, has_spend_key}` |
| `tx` | `tx: {txid, status, height, block_hash, kind, fee, received: [{pool, index, zat, memo, spend, scope}]}`. Sent when first seen, on any change, and again for every known transaction after a restart |
| `tx_gone` | a reported transaction is no longer in the wallet |
| `height` | `height, complete`. `height` is the known chain tip, **not** a scanned height. Only when `complete` is true has every block up to it been scanned and every payment in them already been sent out |
| `sync_error` | `error, retry_in_s`. The driver retries by itself, 5 to 15 s apart |
| `sent`, `send_failed`, `balance`, `list` | answers, with the `id` of the command |

Commands on stdin: `{"id":1,"cmd":"send","to":"utest1…","zat":20000,"memo":"…"}`, or `"outputs":[{to,zat,memo},…]` for
several recipients in one transaction; `balance`; `list`; `quit`.

`status` is `calculated`, `transmitted`, `mempool`, `confirmed` or `failed`. While a transaction is unmined its `height`
is only the expected one and `block_hash` is null. `txid` and `block_hash` use the usual display order; lightwalletd's
`TxFilter.hash` needs the txid bytes reversed.
