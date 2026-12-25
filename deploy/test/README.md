# The stand-in machine

Everything here runs in simulation: an Anvil copy of BSC Testnet, a made-up Zcash server on the Mac, throwaway keys. It never reads `../cipherramp-local`.

- `Dockerfile`: Ubuntu 24.04 with systemd, sshd and the user `ubuntu`. systemd needs
  `docker run -d --name cr-machine --hostname cr-machine --privileged --cgroupns private --tmpfs /run --tmpfs /run/lock -p 127.0.0.1:12222:22 -p 127.0.0.1:18443:8443 <image>`.
  A privileged container shares the kernel of its host and can change it; the masked units keep systemd from doing so.
- `sim-host.ts`: the two chains, on the Mac. Writes the facts a machine needs (`facts.json`, `97.json`: `CR_FACTS` and `CR_DEPLOYMENT` for `push.sh`).
- `up.sh`: builds the image and starts one stand-in, ready for `push.sh`.
- `zwallet-sim.mjs`: speaks zwallet's language to the made-up chain. Given to `push.sh --zwallet`.
- `telegram.mjs`: in the place of Telegram's server.
- `faults.sh [kill|reserve|reboot|rollback|stale|memory|zcash|silent]`: each fault with a run under way, which must still be released.
- `checks.sh [apart|door|alert|backup]`: who can read what, the firewall, the messages, copy and restore.
- `soak-report.ts`: on the machine, as root. Plants a clean day, then one trouble at a time: each row of the soak report must be able to fail. Empties the journal.
- `earlier.ts`: on the laptop, without a machine: when `send-zec.ts` may send again after a payment whose end is not known.
- `thief.ts`: a reservation that no database of ours knows, as somebody with the reserver key would make it.
- `cross-x86.sh`: zwallet for x86-64, built in an arm64 container.

| Variable | Meaning |
|---|---|
| `CR_SSH`, `CR_HOST` | how to reach the stand-in, e.g. `ssh -p 12222 -i <throwaway key>` and `ubuntu@127.0.0.1` |
| `BACKEND` | cr-api seen from the Mac, e.g. `https://127.0.0.1:18443` |
| `FACTS`, `CERT`, `KEY` | the facts with addresses that work on the Mac, the machine's certificate, the throwaway forwarder key |
| `REBOOT` | command that restarts the stand-in, e.g. `docker restart -t 200 cr-machine` |
| `OUTSIDE` | prefix that runs `curl` in another container |
| `TELEGRAM`, `TELEGRAM_API` | the file `telegram.mjs` fills, and its address seen from the stand-in |

Do not edit `faults.sh` while it runs: bash reads a script as it goes.
