# Putting CipherRamp on one Linux machine

A runbook. Do the steps in order; after each one there is a check. If a check fails, stop there.
What it builds is `docs/DESIGN-G2.md` section 5; where it differs, see "Departures" at the end.

**Marks.** **[YES]** needs the owner's yes in words, for this step, on the day. An agent never does it on its own.
"Laptop" is the owner's Mac, in the folder of this repository. "Machine" is the server.

```
. deploy/env.sh <ip>          # laptop, in every new terminal, zsh or bash. Sets CR_HOST and CR_SSH, and m
m <command>                   # runs it on the machine
```

Commands that spend, or that move keys, are written here as they only *show* what they would do. The option that does it is what they print at the end; add it exactly as printed, with its value if it has one (`--owner-said-yes 97`).

## Every day

| Question or wish | On the machine |
|---|---|
| Is all well? | `sudo cr-check` (exit code 0 when nothing is wrong) |
| What happened? | `journalctl -u cr-api -u cr-watcher -u cr-payer -o cat -n 50`; the machine's minutes: `-u cr-doctor`; messages: `-u cr-alert` |
| Start one service again | `sudo systemctl restart cr-watcher` (or `cr-payer`, `cr-api`). Safe at any time |
| Switch everything off / on | `sudo systemctl stop cipherramp.target` / `start`. Off stays off only until the next reboot; for longer: `disable` / `enable` |
| Back to the release before | `sudo cr-release rollback` |
| Which orders hold dollars on chain? | `sudo cr-tool orders` |
| Copies of the databases | `sudo cr-backup list`, `now`; `restore`: section 4, first |

A service that ends is started again after 5 s, for ever. One that hangs is killed by `cr-doctor` after 90 s without a sign, but not in its first four minutes.
Security updates install themselves; when one needs a reboot, it happens at 04:30 UTC (11:30 in Vietnam) and takes one to three minutes.

## 1. The machine

1. **[YES]** Owner, any provider: this costs money. x86-64, at least 2 vCPU, 4 GB and 30 GB of disk (4 vCPU and 8 GB leave room), Ubuntu 24.04, a public IPv4 address, no long contract before the machine has proved itself.
   Another processor (arm64) has so far only been the test container.
   SSH key `../cipherramp-local/ssh/ovh_cipherramp.pub` (the name is older than the choice of provider): paste its one line into the panel. If there is none: `ssh-keygen -t ed25519 -N '' -C cipherramp-demo -f ../cipherramp-local/ssh/ovh_cipherramp`.
   Where the provider gives only a password, the owner types it once, into `ssh-copy-id -i <the .pub file> root@<ip>`, and never into a chat. This is the first contact: ssh shows a fingerprint; compare it with the one in the panel's console, if there is one.
   *Check:* the panel shows an IPv4 address.
2. Laptop, as the user the provider gives (`root`; or another one, with `'sudo bash -s'`):
   `ssh -i ../cipherramp-local/ssh/ovh_cipherramp root@<ip> 'bash -s' < deploy/machine/first.sh`. It changes nothing.
   *Check:* the last line begins with `this machine will do`. A `FAIL` for a server means that the desk cannot run there: ask the provider, and do nothing else until it is gone. One good answer after a bad one is not enough; run it again over an hour.
   `look` is a question for a person. Most of all: a program that no Ubuntu package brought. Ask the provider what it is for before any key goes there.
   Then, where there is no `ubuntu`, or it does not let our key in: the same line with `'bash -s -- --user'` makes it, with root's SSH keys, and lists them. (From another user than `root`: first `sudo cp ~/.ssh/authorized_keys /root/.ssh/`.) `. deploy/env.sh <ip>`, and
   *Check:* `m sudo id -un` prints `root`. Do not go on without it: the next step closes the door for `root`.
3. Laptop: `deploy/push.sh $CR_HOST --setup`. Sets the machine up, then packs this folder's code, copies it and builds the wallet program there.
   Expected: 2 minutes, then 9 for the wallet on four vCPU. If the connection breaks, wait two minutes and run the same line again; it goes on where it was. (Once, when the laptop fell asleep, `setup.sh` went on by itself to its end; do not count on that.)
   *Check:* every line of the table says `ok`; the last line names the release.
4. Machine: if the table said that an update wants a reboot: `sudo reboot`, wait a minute, log in again.
5. Machine: `sudo cr-release switch <id>` with the id from step 3. Nothing starts yet: there is no configuration.
   *Check:* `sudo cr-release list` marks it `current`.
6. Machine: `sudo cr-tool trial --minutes 10`. A throwaway wallet and a throwaway key; nothing is sent.
   *Check:* four times `ok`. The last line fails when a later encryption takes more than 12 s: then stop and read DESIGN-G2 5.4. Copy the output into `docs/PROGRESS.md` (T-O1).

## 2. The cut-over from the laptop

Nothing before step 6 touches the running desk. After step 8 the laptop can no longer run it.

| # | Where | Do | Check |
|---|---|---|---|
| 1 | laptop | End `pnpm local`, if it runs (Ctrl-C). Then `pnpm local --chain live` **without** `--yes-live` | It prints the desk and refuses. `0 open orders`, and nobody uses the wallets and databases |
| 2 | machine | `sudo cr-tool keys new <ip>` | Two addresses, RESERVER and SETTLER. A second call says `kept` |
| 3 | machine | `sudo cr-tool keys new-payer` | One `utest1…` address, PAYER |
| 4 | laptop | **[YES]** (three keys go to a server) `deploy/cutover/copy-keys.sh $CR_HOST` shows the three files; the option it names copies them | "it is the address the website shows, it cannot spend"; `quoteSigner` is no longer empty. Write the `birthday` it prints into `docs/PROGRESS.md`: "A lost machine" may need it |
| 5 | laptop | `cp contracts/deployments/97.json ../cipherramp-local/97.before.json` | The file is there |
| 6 | laptop | **[YES]** (owner key, one transaction) `node deploy/cutover/owner-tx.ts --action limits`: read, then with the option it names | A hash; `contracts/deployments/97.json` has the new limits |
| 7 | laptop | `LIMITS` in `web/lib/config.ts`: the same `maxOrder`, `maxSettlesPerHour`, `gasDrip` as in `97.json`. Then the trust list and the capacity in `README.md`; `web/test/readme.test.ts` fails until the list agrees | `node deploy/src/facts.ts` prints the desk. While the two differ it names the difference, and `push.sh` sends nothing |
| 8 | laptop | **[YES]** (owner key, one transaction) `node deploy/cutover/owner-tx.ts --action roles --reserver RESERVER --settler SETTLER`: read, then with the option | A hash. `diff` with the copy of step 5: new limits, new roles, two entries in `history`. `pnpm verify` still passes on a file of G1 |
| 9 | laptop, machine | `deploy/push.sh $CR_HOST`, then `sudo cr-release switch <id>`: the release has to know the new roles, or `verify` refuses the machine's own receipts | `sudo grep -ci <the RESERVER address> /opt/cipherramp/current/contracts/deployments/97.json` prints 1 |
| 10 | laptop | **[YES]** (spends test ZEC) `node deploy/cutover/fund-payer.ts --to PAYER`: read, then with the option | `mined`. If the laptop's payer has less than 10.1 M zat: a smaller `--zat`, at least 6,000,000 (at 4,000,000 the alarm for a low payer sounds); or, instead of this step, the sweep of section 5: it pays PAYER from the desk's own wallet, which has to hold about 6.1 M zat for that. With less than 4,000,000 on PAYER the alarm sounds |
| 11 | laptop | **[YES]** (test BNB, at most 0.15) `node deploy/cutover/fund-gas.ts`: read, then with the option. It fills up to 0.03 for RESERVER, 0.03 for SETTLER, 0.09 for the desk; the addresses are the contract's own, so step 8 comes first | Three hashes, three balances |
| 12 | laptop, machine | Laptop: `pnpm desk:owner` prints `free inventory N base units`. Machine: `sudo cr-tool configure --free N` | Four files written |
| 13 | machine | `sudo cr-tool preflight` | Every line `ok` |
| 14 | machine | `sudo systemctl enable --now cipherramp.target`, wait two minutes, `sudo cr-check` | Every line `ok`, button `live`. The payer shows 8 notes |
| 15 | machine | **[YES]** (one run: test BNB and test ZEC) `sudo cr-tool client --visitor 10.0.0.1 --out /tmp/first`: on the live desk it says what it costs; then with the option | `"ok":true`. Then `node --no-warnings /opt/cipherramp/current/services/src/cli/verify.ts /tmp/first/*.json; echo $?` ends with 0 |
| 16 | owner | Once, the copies of what never changes: section 4 | The files are on the laptop, mode 600 |
| 17 | owner | Section 3, the website | |

**Which file goes where**

| From the laptop's `../cipherramp-local/` | To the machine, `/var/lib/cipherramp/` | Who can read it there |
|---|---|---|
| `wallets/desk.ufvk.json` (sees every payment to the desk, cannot spend) | `wallets/watch/` (a wallet made from it) | `cr-watcher` |
| `kdesk.key` | `keys/watcher/kdesk.key` | `cr-watcher` |
| `bsc/quote-signer.key` | `keys/api/bsc/quote-signer.key` | `cr-api` |
| **Never leaves the laptop:** `bsc/owner.key` (owns the desk), `wallets/desk/` (spends the desk's ZEC), `wallets/payer/`, `bsc/reserver.key`, `bsc/settler.key`, the SSH key | – | – |

Made on the machine: `keys/api/bsc/reserver.key`, `keys/watcher/bsc/settler.key`, `wallets/payer/`, `keys/api/forwarder.key`, `keys/api/tls.key`.
Root on the machine, and whoever holds the SSH key, can read all of them. What a thief could take with them: DESIGN-G2 section 8, last row.

**The way back to the laptop.** Possible at any time, 15 to 45 minutes.

1. Machine: `sudo systemctl disable --now cipherramp.target cr-api cr-payer`, then `sudo systemctl start cr-watcher`. No new orders, no new payments; the watcher goes on releasing and expiring.
   The first command also ended the two timers, so start them again: `sudo systemctl start cr-doctor.timer cr-alert.timer`. *Check:* after a minute `sudo cr-check` says `the desk is switched off`, and how far the watcher has read.
2. Machine: `sudo cr-tool orders --wait 45`. It ends when no order is open **on chain**; `cr-check`'s "under way" counts only the website's runs. *Check:* `0 open order(s)`.
   One that stays and is `NOT KNOWN to this desk`: laptop, **[YES]**, `node deploy/cutover/owner-tx.ts --action expire --order <id>` after its time.
   If somebody keeps making new ones, that is a stolen key: "Keys stolen" below.
3. Machine: `sudo systemctl disable --now cr-watcher cr-doctor.timer cr-alert.timer`. *Check:* `systemctl is-active cr-api cr-payer cr-watcher` says `inactive` three times.
4. Laptop, **[YES]**: `node deploy/cutover/owner-tx.ts --action roles --reserver 0x19A385472C435Af0D2dc293281DC2cc461ba2bd6 --settler 0xB3e07e71F7801bb3Eeef8105895AD4D26FAAAD40`: read, then with the option.
   It refuses while an order is open. *Check:* `pnpm local --chain live`, without `--yes-live`, shows every check `ok`. The limits can stay.
5. The laptop's databases know nothing of the orders the machine served, and list their payments as unmatched. They are not released twice: the contract refuses a payment it has seen.
6. **[YES]** The test ZEC in the machine's payer wallet, back to the laptop's payer; on the machine, with cr-payer stopped.
   The address of the laptop's payer: laptop, `node deploy/cutover/fund-payer.ts --to <PAYER of the machine>`, without the option. It is in the first line, `from utest1…`; nothing is sent. Then on the machine, read, then with the option:
   `sudo -u cr-payer env ZWALLET_BIN=/opt/cipherramp/current/bin/zwallet /opt/cipherramp/current/bin/node --no-warnings /opt/cipherramp/current/deploy/cutover/fund-payer.ts --wallet /var/lib/cipherramp/wallets/payer --to <address of the laptop's payer> --zat all --parts 1`

Before step 6 of the cut-over the way back is only: do nothing. The laptop still runs the desk.

**Keys stolen**, or the machine is no longer ours. On the laptop, in this order; do not wait for open orders, the thief makes new ones.

1. **[YES]** `node deploy/cutover/owner-tx.ts --action pause`. Stops new reservations. Does **not** stop a release by whoever has the settler key; step 3 does.
2. If the machine still obeys: `sudo systemctl disable --now cipherramp.target cr-api cr-payer cr-watcher`, then `sudo systemctl start cr-doctor.service`, because nothing else looks at the databases now, and copy the output of `sudo cr-check` and `sudo cr-tool orders`: it says who had paid.
3. A new quote signer, because the old one was on the machine. The old key is moved aside, never deleted:
   `d=../cipherramp-local/stolen-$(date -u +%Y%m%dT%H%M%SZ); mkdir -m 700 "$d" && mv ../cipherramp-local/bsc/quote-signer.key ../cipherramp-local/bsc/addresses.json "$d"/ && node contracts/script/gen-keys.mjs`
   It keeps the keys that are there and prints the addresses. *Check:* `quoteSigner … created`. If it says `kept`, the stolen key is still in use: stop.
   **[YES]** `node deploy/cutover/owner-tx.ts --action roles --reserver 0x19A385472C435Af0D2dc293281DC2cc461ba2bd6 --settler 0xB3e07e71F7801bb3Eeef8105895AD4D26FAAAD40 --quote-signer <the new address>`. The first two never were on a server.
   With orders open it lists them, says what becomes of them, refuses, and names the option for "I have read this" (`--with-open-orders <their number>`). Use it here: every minute the thief can release up to the hourly limit.
4. After their time (two hours at most) **[YES]** `--action expire --order all`. The dollars go back to the inventory. Somebody who had paid one of these orders gets nothing by this: pay them by hand, section 4.
5. Test ZEC on the machine's payer wallet: whoever is faster. If the machine obeys, step 6 of the way back.
   The token of the bot was on the machine too. Owner, in Telegram: @BotFather, `/revoke`; the new token goes into the file of section 5 on the new machine.
6. A new machine, with **neither** file of `fetch-copy.sh`: the keys are stolen, and the databases may have been changed. A new SSH key first, if that was the way in: move the two files in `../cipherramp-local/ssh/` aside and make a pair of the same name (section 1). Then
   section 1, `. deploy/env.sh <new ip>`, and of the cut-over: steps 2 and 3 (new keys, new certificate, new `forwarder.key`, new payer); 4 **[YES]** (takes the new quote signer);
   8 **[YES]** with the new addresses, without `--quote-signer`; 9; 10 **[YES]** for the new PAYER; 11 **[YES]** test BNB for the new RESERVER and SETTLER; 12. Then section 5, and the three variables of section 3.
   In the provider's panel: delete the old machine.
7. **[YES]** `--action resume`, when `sudo cr-tool preflight` on the new machine complains of nothing but the pause. If it names open orders: step 4 first. Then steps 14 to 16 of the cut-over.
8. **[YES]** (one live run, and a deployment) Record the run again: the website compares the recorded quote with the quote signer of now and would say "Does not hold". `node scripts/record-run.ts`, read, then with the option. Enter the new checker address
   as `PUBLISHED_CHECKER` in `protocol/constants.ts` and in `README.md`, the new role addresses in `web/scripts/keys.mjs`, install again in `web/`, run the tests, then deploy the website (section 3) and a release for the machine. *Check:* `node scripts/record-run.ts --check`, exit 0.

What stays lost: with `desk.ufvk.json` the thief sees every payment to the desk's address, past and future, until the desk has another address, and `kdesk.key` belongs to it; that takes a new deployment. They cannot spend from it.
`pnpm verify` and the recorded run on the website compare with the quote signer of now: receipts from before step 3 no longer pass, and the recorded run not before step 8.

## 3. The website on Vercel

Not done by any script here, and no value of these is ever pasted into a chat. From the root of the repository, with a CLI of
version 60 or later: `vercel link` (delete the `.env.local` that it writes), the settings below, then `vercel deploy --prod`. `.vercelignore` lets only `web/` and `protocol/`
go up, without the tests. The two commands stand in `web/vercel.json`.

| Setting | Value |
|---|---|
| Root directory | `web`, with "include files outside the root directory" **on**: `web/` takes `../protocol` |
| Node | 22.x |
| Install command | `pnpm install --ignore-workspace --frozen-lockfile` |
| Build command | `pnpm build && node scripts/check-build.mjs` |
| Function region | On the **project** (`serverlessFunctionRegion`, or Settings, Functions): `regions` in `web/vercel.json` alone did not change it on 23 Dec. Check `x-vercel-id` in an answer: the second name is the function's. The one nearest to the machine: `hkg1` (Hong Kong) or `sin1` (Singapore) for Vietnam, `fra1` (Frankfurt) for Germany, `cdg1` (Paris) for France |
| `BACKEND_URL` (Production) | `https://<ip>:8443`, no path |
| `BACKEND_CERT_PEM` (Production) | the content of `/etc/cipherramp/api-cert.pem`, which is public |
| `BACKEND_HMAC_KEY` (Production, sensitive) | the content of `/var/lib/cipherramp/keys/api/forwarder.key`, without the line break |
| Must **not** exist | `CIPHERRAMP_MOCK`, `CIPHERRAMP_SIM`, `CIPHERRAMP_FHE_CHECK` |
| Firewall | 120 requests a minute per address on `/api/`. `vercel firewall rules add` only stages it; `vercel firewall publish` asks a person |

**[YES]** The secret goes from the machine to Vercel through a pipe, so that it appears nowhere:

```
v=$(m sudo cat /var/lib/cipherramp/keys/api/forwarder.key) && [ ${#v} -eq 66 ] && printf %s "$v" | vercel env add BACKEND_HMAC_KEY production --sensitive || echo 'NOT SET'; unset v
v=$(m cat /etc/cipherramp/api-cert.pem) && [ -n "$v" ] && printf '%s\n' "$v" | vercel env add BACKEND_CERT_PEM production || echo 'NOT SET'; unset v
```

*Check:* `https://<site>/api/status` answers with `"backend":"up"`. If it says "not connected", a variable is missing or malformed (the function's log names it, never its value);
"not answering" means address, port, certificate or key do not match. Then one run through the site in a browser, and `node deploy/src/client.ts --site https://<site>` from the laptop.
The website must be built from the same tree as the release: after step 7 of the cut-over.

## 4. Copies

- Every hour both databases, 48 of them, in `/var/lib/cipherramp/backup`. They are on the same disk: they help against a mistake, not against a lost machine.
  What a restore puts aside, `replaced-<time>`, is deleted after 48 hours by the same job: the website promises visitors that no copy of the hashes of their addresses lives longer than two more days.
- **[YES]** Once after the cut-over the owner takes what cannot be made again and does not change: `deploy/cutover/fetch-copy.sh $CR_HOST keys`, then with the option it names.
  The payer wallet in it may be old; it reads the rest from the chain. The viewing key is not in it: it comes from the laptop.
- A copy of the databases on the laptop, whenever wanted: `deploy/cutover/fetch-copy.sh $CR_HOST databases`. It holds visitors' amounts and addresses of test assets, and `desk.db` also holds `pay_key` of each settled order.
  It holds the same hashes and their salt, so **delete each within two days**: `find ../cipherramp-local/server -name 'databases-*.tar' -mmin +2880 -delete`. Against a lost machine take a new one instead of keeping an old one.
  Both go to `../cipherramp-local/server`, mode 600, and get their name only after the list of their files was looked at. A copy that broke off is not kept.

**Restore on the same machine.** For databases that are damaged; hardly ever for anything else.

1. `sudo cr-check` and `sudo cr-tool orders`. Best wait until no order is open.
2. `sudo cr-backup restore <name> --yes`. If the databases of now hold orders that are reserved or paid and have not ended, it lists them and does nothing.
   `--forget-open-orders` overrides that. The copy does not know an order made after it: nobody releases it, and nobody expires it.
3. It stops the desk, puts what is there aside as `replaced-<time>`, takes both databases of one hour, and, when `cipherramp.target` was running, starts it again with all three services, also one that somebody had stopped by hand. With the target off, nothing is started. If a file cannot be copied, the old ones come back and it says so. `replaced-<time>` can be restored in the same way, for two days.
4. After two minutes: `sudo cr-check`, `sudo cr-tool orders`. No order is paid or released twice: the payer finds an earlier payment by its memo, the contract refuses a payment it has seen.

**`UNMATCHED` after a restore** is a payment for an order the copy does not know. It can be harmless, or **a payer who got nothing**. `sudo cr-tool orders` says which, for each.
Two minutes later `sudo cr-check` leaves out those that are Settled on chain, and says how many.

| On chain the order is | Then |
|---|---|
| Settled | The payer has the dollars. Nothing to do |
| Reserved | The payer has **nothing**, and the lock runs out within two hours. At once: `sudo cr-backup restore replaced-<time> --yes`. That database knows the order, and the watcher releases it. Do **not** expire it before. It refuses while the database of now has open orders of its own: `sudo systemctl stop cr-api cr-payer`, so that no new ones come, wait until they have ended, and try again. If the lock of the lost order would run out first: `--forget-open-orders`, but only when none of those it lists says `PAID`; the owner then expires them ("The way back", step 2) |
| Reserved, and `replaced-<time>` is damaged, deleted, or was on a machine that is lost | Nobody can release it: its secrets were in that file. After its time **[YES]** `owner-tx.ts --action expire --order <id>`, then as in the next line |
| Expired | The payer has nothing and the desk cannot refund. Through the website the payer is our own wallet, and only a visitor's test dollars are missing. For an own-wallet order the owner sends the same test ZEC or test dollars by hand, to an address the payer names |

**A lost machine.** Needs the two files of `fetch-copy.sh`; without the one of the keys: new keys, as in "Keys stolen" step 6. The order of the steps matters: step 5 reads the databases of step 4.

1. Section 1 for the new machine, and `. deploy/env.sh <new ip>`. The old one must be off for good: two desks with the same keys disturb each other.
2. **[YES]** `deploy/cutover/send-copy.sh $CR_HOST ../cipherramp-local/server/keys-<time>.tar`, then with the option. *Check:* five times `took`, and the payer wallet.
3. Machine: `sudo cr-tool keys new <new ip>` says `kept` three times and makes a new certificate.
4. Laptop: `deploy/cutover/send-copy.sh $CR_HOST ../cipherramp-local/server/databases-<time>.tar`; machine: `sudo cr-backup restore <the name it printed> --yes`. *Check:* `The desk was not running and was not started`.
5. **[YES]** `deploy/cutover/copy-keys.sh $CR_HOST`, as in the cut-over: makes the viewing wallet; the two keys are `kept`.
   *Check:* `the viewing wallet reads from block N`, a block **before** the copy of step 4: so it sees also what was paid between the copy and the loss, and that shows as `UNMATCHED`.
   Reserver, settler and quote signer are those of `contracts/deployments/97.json`, so no new roles are needed; the payer is the one of before.
   If it says that the database `does not say how far it had read`, or there is no copy of the databases: add `--from-height N` after the option. N is any block before the oldest payment.
   The birthday that step 4 of the cut-over printed is always right, or a block of that day from an explorer; an earlier one only takes longer to read, a later one loses payments.
6. Steps 12 to 15 of the cut-over; `no open orders` may fail in `preflight`, for the orders of before. What happened after the copy is unknown: the table above, for each line of `sudo cr-tool orders`.
7. The website needs the new `BACKEND_URL` and `BACKEND_CERT_PEM`; `BACKEND_HMAC_KEY` stays. The bot's file is in no copy: section 5 again.

## 5. Messages

Owner: make a bot with @BotFather, write to it once, find the chat number. Then on the machine, typed there and nowhere else:

```
sudo -u cr-alert sh -c 'umask 077; cat > /var/lib/cipherramp/keys/alert/telegram.json'      # {"token": "…", "chat": 123}  then Ctrl-D
```

*Check:* `sudo systemctl stop cr-payer`, a message within three minutes; `start`, another one. Without this file the same words are only in `journalctl -u cr-alert`.
The machine cannot report its own death: one free outside monitor on `https://<site>/api/status` that wants the text `"backend":"up"`.

| Message | What to do |
|---|---|
| `reserver` / `settler` / `desk … has … tBNB` | Send test BNB to the address in the message |
| `the payer wallet has … zat` | **[YES]** Laptop: `pnpm desk:owner --action sweep --to <PAYER>` (`sudo cr-tool keys show` prints it): shows what the desk's wallet would send; then with the option it names. Or one faucet claim |
| `order(s) are past their time and nobody expires them` | `sudo cr-tool orders`. Look for a payer who got nothing (section 4), then `--action expire` as in "The way back", step 2 |
| `cUSDCMock left` | Laptop: `pnpm desk:owner --action deposit …`, then `pnpm desk:owner`, then on the machine `sudo cr-tool configure --free N` and `sudo systemctl restart cr-api` |
| `the button is paused: …` | The reason is in the message. After `the desk is out of test dollars` the figure must be set again as in the line above |
| `payment(s) need a person`, `ALARM` | `sudo cr-check`. Nothing is lost by waiting; do not restore a copy because of it |
| `is not answering` | A public server. The desk goes on by itself when it is back |
| `was restarted because it hung` | Once: nothing. Often: `journalctl -u cr-<name> -n 200` |

## 6. A new release

Laptop: `pnpm typecheck && pnpm test && node_modules/.bin/tsc -p deploy/tsconfig.json`, then `deploy/push.sh $CR_HOST`. Machine: `sudo cr-release switch <id>`.
It waits until no run is under way, four minutes at most; a run that is still going then goes on after the restart. It copies the databases, then starts the services one after the other and waits until each says `ready`. If one does not: `sudo cr-release rollback --now`.
The wallet program is built again only when its source, zingolib or Rust changed. Five releases are kept. A switch does not write the configuration again; when a release needs that, run `cr-tool configure`.

## 7. The 24-hour soak

**[YES]** It costs what 36 visitors cost. Machine:

```
sudo cr-tool soak start               # says what it costs; then with the option. One run every 40 minutes, straight to cr-api; ends by itself after 24 hours
                                      # refuses while an update waits for a reboot. After a reboot a run first waits up to three minutes for the desk
sudo cr-tool soak fault api           # each waits for the right moment of a run, does it, writes it down:
sudo cr-tool soak fault watcher       #   killed with one confirmation
sudo cr-tool soak fault zcash         #   seven minutes without the Zcash server, IPv4 and IPv6: cr-alert speaks after five
sudo cr-tool soak fault reboot
sudo cr-tool soak report              # at any time; the last one after 24 hours, into docs/PROGRESS.md
sudo cr-tool soak stop                # to end it earlier
```

Start it on a desk with nothing under way. The report counts what systemd started, so a client that died counts as failed. Copy it before the next `start`, which clears receipts and faults.
Beside it, from the laptop through the public site: three runs (`client.ts --site`), because a visitor has three a day, one of them during the reboot; and one own-wallet order.
In the last hour, on the machine, each with the option it names: `sudo cr-tool client --visitor 10.250.0.1 --runs 14 --at once`, then `--visitor 10.251.0.1 --runs 12 --every 20`.
The report is one table with `pass`, `FAIL` or `look` for each line of DESIGN-G2 9.3 (a soak shorter than 24 hours fails), and a list of what has to be judged by hand.

## Departures from DESIGN-G2 section 5

| Design | Here | Why |
|---|---|---|
| Hetzner, sudo user `ops` | Any provider, user `ubuntu` | The host changed more than once. A second account with the same rights protects nothing |
| `cr-doctor` does everything | `cr-doctor` (root, no network) and `cr-alert` (network, no rights) | A program with root should not read answers from the internet, and the bot token is not root's |
| Provider firewall and `ufw` | `ufw`; a firewall of the provider stays as it is unless the owner sets it | It is a setting of the account |
| `/var/lib/cipherramp` 0750, one flat `keys/` | 0711, a folder for each service, 0700 | Three users pass through it; the services expect `<keys>/bsc/<role>.key` |
| `/run/cipherramp/<name>.alive` | `/run/cipherramp/<name>/alive` | systemd makes and removes one folder for each service, writable by it alone |
| `pnpm typecheck` on the machine | On the laptop, before | Its compiler is not installed there. `install.sh` loads each program instead |
| A deploy sets the status to `paused` | It only waits until no run is under way, four minutes at most | `cr-api` has no such switch |
| The watcher gets a `startHeight` | The viewing wallet starts at today's height, or before the oldest payment of a database that is there | The same effect without a change of the watcher |
| Payer: one payment of 10 M zat, then a split | One payment of eight notes | One transaction less |
| `desk:owner` gets `set-limits`, `set-roles` | `deploy/cutover/owner-tx.ts`, with pause, resume and expire | It writes the deployment file as well. `desk:owner` got the sweep |
| 36 soak runs through the public site | 33 on the machine, 3 through the site | A visitor has three runs a day (7.2), and the soak has one address |
| Zcash server blocked for 5 minutes in the soak | 7 minutes | `cr-alert` waits five before it speaks |
| Provider's daily backup covers disk loss | Only if the owner buys it | Not every provider has one |
