#!/usr/bin/env node
// Creates the desk's BSC testnet keys and K_desk, outside the repo. Prints addresses only.
//
//   node script/gen-keys.mjs [dir]      default dir: ../../cipherramp-local
//
//   <dir>/bsc/<role>.key       0x-prefixed private key, mode 600   (owner, reserver, settler, quote-signer)
//   <dir>/bsc/addresses.json   public addresses
//   <dir>/kdesk.key            K_desk, 32 random bytes as 0x-prefixed hex, mode 600
//
// An existing file is never overwritten: a second run only fills in what is missing. K_desk belongs to one desk for
// good (docs/DESIGN.md section 7): keep a copy with the owner's cold material.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";

const HERE = dirname(fileURLToPath(import.meta.url));
const base = resolve(process.argv[2] ?? join(HERE, "../../../cipherramp-local"));
const dir = join(base, "bsc");
const ROLES = { owner: "owner", reserver: "reserver", settler: "settler", quoteSigner: "quote-signer" };

// "wx" fails if the file exists, so nothing can be replaced even in a race.
const create = (path, text, mode) => writeFileSync(path, text, { flag: "wx", mode });

if (!existsSync(base)) mkdirSync(base, { recursive: true, mode: 0o700 });
if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
chmodSync(dir, 0o700);

const addresses = {};
for (const [field, name] of Object.entries(ROLES)) {
  const path = join(dir, `${name}.key`);
  const made = !existsSync(path);
  if (made) create(path, generatePrivateKey() + "\n", 0o600);
  addresses[field] = privateKeyToAddress(readFileSync(path, "utf8").trim());
  console.log(`${field.padEnd(12)} ${addresses[field]}  ${made ? "created" : "kept"}`);
}

const list = join(dir, "addresses.json");
if (!existsSync(list)) create(list, JSON.stringify(addresses, null, 2) + "\n", 0o600);
else if (JSON.stringify(JSON.parse(readFileSync(list, "utf8"))) !== JSON.stringify(addresses)) {
  console.error(`${list} does not match the key files. Not changed.`);
  process.exit(1);
}

const k = join(base, "kdesk.key");
const madeK = !existsSync(k);
if (madeK) create(k, "0x" + randomBytes(32).toString("hex") + "\n", 0o600);
console.log(`K_desk       ${madeK ? "created" : "kept"}`);
