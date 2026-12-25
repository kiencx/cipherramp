#!/usr/bin/env node
// Mutation check: breaks ConfidentialDesk.sol in one place at a time and reports which unit tests notice.
//
//   node test/mutation/run.mjs [id ...]     all mutants, or the ones named
//
// Works in a temporary copy; src/ is never touched. Exit code 1 if a mutant survives that is not marked `equivalent`.
// Runs JOBS mutants at a time (default 4). The fast unit suites run first; the invariant suite runs only for a mutant they miss.

import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE = readFileSync(join(ROOT, "src/ConfidentialDesk.sol"), "utf8");

// [id, what is broken, find, replace, which occurrence (default: the only one), note if equivalent]
const M = [
  // access checks
  ["A1", "`onlyOwner` checks nothing", "if (msg.sender != owner) revert NotAuthorized();\n        _;", "_;"],
  ["A2", "`reserve` open to anyone", "if (msg.sender != reserver) revert NotAuthorized();", ""],
  ["A3", "`settle` open to anyone", "if (msg.sender != settler) revert NotAuthorized();", ""],
  ["A4", "`expire` open to anyone", "if (msg.sender != settler && msg.sender != owner) revert NotAuthorized();", ""],
  ["A5", "the owner may settle", "if (msg.sender != settler) revert", "if (msg.sender != settler && msg.sender != owner) revert"],
  ["A6", "the owner may not expire", "if (msg.sender != settler && msg.sender != owner) revert", "if (msg.sender != settler) revert"],
  ["A7", "the reserver may expire", "if (msg.sender != settler && msg.sender != owner) revert", "if (msg.sender != settler && msg.sender != owner && msg.sender != reserver) revert"],
  // onlyOwner per function
  ...["deposit(externalEuint64 amount, bytes calldata inputProof)", "withdraw(externalEuint64 amount, bytes calldata inputProof)", "withdrawGas(uint256 weiAmount)", "setRoles(address reserver_, address settler_, address quoteSigner_)", "setPaused(bool paused_)"].map((f, i) => [`A8${"abcde"[i]}`, `\`${f.split("(")[0]}\` without \`onlyOwner\``, `${f} external nonReentrant onlyOwner {`, `${f} external nonReentrant {`]),
  ["A8f", "`setLimits` without `onlyOwner`", "        nonReentrant\n        onlyOwner\n", "        nonReentrant\n"],
  // nullifier
  ["N1", "a used nullifier is accepted", "if (paymentUsed[nullifier]) revert PaymentAlreadyUsed();", ""],
  ["N2", "the nullifier is not recorded", "paymentUsed[nullifier] = true;", ""],
  ["N3", "a zero nullifier is accepted", "if (nullifier == 0) revert BadParams();", ""],
  // the encrypted lock
  ["L1", "no select: the lock is the amount asked", "FHE.select(fits, amt, FHE.asEuint64(0))", "amt"],
  ["L2", "too large an amount locks all that is free", "FHE.select(fits, amt, FHE.asEuint64(0))", "FHE.select(fits, amt, _free)"],
  ["L3", "select branches swapped", "FHE.select(fits, amt, FHE.asEuint64(0))", "FHE.select(fits, FHE.asEuint64(0), amt)"],
  ["L4", "inventory not checked", "FHE.and(FHE.le(amt, _free), FHE.le(amt, maxOrder))", "FHE.le(amt, maxOrder)"],
  ["L5", "`maxOrder` not checked", "FHE.and(FHE.le(amt, _free), FHE.le(amt, maxOrder))", "FHE.le(amt, _free)"],
  ["L6", "`or` instead of `and`", "FHE.and(FHE.le(amt, _free)", "FHE.or(FHE.le(amt, _free)"],
  ["L7", "`lt` instead of `le` for the inventory", "FHE.and(FHE.le(amt, _free)", "FHE.and(FHE.lt(amt, _free)"],
  ["L8", "`lt` instead of `le` for `maxOrder`", "FHE.le(amt, maxOrder)", "FHE.lt(amt, maxOrder)"],
  ["L9", "`withdraw` ignores what is free", "FHE.select(FHE.le(amt, _free), amt, FHE.asEuint64(0))", "amt"],
  ["L10", "`withdraw` of exactly what is free gives 0", "FHE.select(FHE.le(amt, _free), amt", "FHE.select(FHE.lt(amt, _free), amt"],
  // _free
  ["F1", "`reserve` does not reduce `_free`", "_storeFree(FHE.sub(_free, locked));", ""],
  ["F2", "`reserve` subtracts the amount asked, not the lock", "FHE.sub(_free, locked)", "FHE.sub(_free, amt)"],
  ["F3", "`withdraw` does not reduce `_free`", "_storeFree(FHE.sub(_free, w));", ""],
  ["F4", "`deposit` does not credit", "_storeFree(FHE.add(moved, _free)); // receipt", "// receipt"],
  ["F5", "`deposit` credits the amount asked, not the receipt", "FHE.add(moved, _free)", "FHE.add(amt, _free)"],
  ["F6", "`expire` does not return the lock", "_storeFree(FHE.add(o.locked, _free));", ""],
  ["F7", "`settle` also returns the lock", "o.paid = paid;", "o.paid = paid; _storeFree(FHE.add(o.locked, _free));"],
  ["F8", "`deposit` uses the token's operand order", "FHE.add(moved, _free)", "FHE.add(_free, moved)"],
  ["F9", "`expire` uses the token's operand order", "FHE.add(o.locked, _free)", "FHE.add(_free, o.locked)", 1, "the token never holds the handle of a lock as an operand of a balance sum, so no collision can occur today; kept as defence in depth"],
  // access lists
  ["G1", "the desk forgets to allow itself on `_free`", "FHE.allowThis(value);", ""],
  ["G2", "the owner cannot read `_free`", "FHE.allow(value, owner);", ""],
  ["G3", "the checker cannot read the lock", "FHE.allow(locked, checker);", ""],
  ["G4", "the recipient cannot read the lock", "FHE.allow(locked, recipient);", ""],
  ["G5", "the reserver cannot read the lock", "FHE.allow(locked, msg.sender);", ""],
  ["G6", "the settler can read the lock", "FHE.allow(locked, msg.sender);", "FHE.allow(locked, msg.sender); FHE.allow(locked, settler);"],
  ["G7", "the checker cannot read the receipt", "FHE.allow(paid, o.checker);", ""],
  ["G8", "the settler cannot read the receipt", "FHE.allow(paid, msg.sender);", ""],
  ["G9", "the desk is not allowed on the receipt", "FHE.allowThis(paid);", "", 1, "the token already grants its `from`, the desk; the spec asks for the grant anyway"],
  ["G10", "the token gets the lock for good", "FHE.allowTransient(o.locked, address(token));", "FHE.allow(o.locked, address(token));"],
  ["G11", "the desk keeps the reservation input", "euint64 locked = FHE", "FHE.allowThis(amt); euint64 locked = FHE"],
  // state machine and parameters
  ["S1", "`settle` in any state", "if (o.status != Status.Reserved) revert BadStatus();", "", 1],
  ["S2", "`expire` in any state", "if (o.status != Status.Reserved) revert BadStatus();", "", 2],
  ["S3", "an order id can be used again", "if (o.status != Status.None) revert BadStatus();", ""],
  ["S4", "`expire` before expiry", "if (block.timestamp <= o.expiry) revert NotExpired();", ""],
  ["S5", "`expire` at the deadline itself", "block.timestamp <= o.expiry", "block.timestamp < o.expiry"],
  ["S6", "`settle` refused after expiry", "if (nullifier == 0) revert BadParams();", "if (nullifier == 0 || block.timestamp > o.expiry) revert BadParams();"],
  ["S7", "input handles can repeat", "if (inputUsed[handle]) revert InputAlreadyUsed();", ""],
  ["S8", "input handles are not recorded", "inputUsed[handle] = true;", ""],
  ["S9", "an empty proof is accepted", "if (inputProof.length == 0) revert BadParams();", ""],
  ["S10", "`settle` does not close the order", "--openOrders;", "", 1],
  ["S11", "`expire` does not close the order", "--openOrders;", "", 2],
  ["S12", "the open-order cap is off by one", "openOrders >= maxOpenOrders", "openOrders > maxOpenOrders"],
  ["S13", "shortest expiry off by one", "expiry <= block.timestamp + MIN_LOCK", "expiry < block.timestamp + MIN_LOCK"],
  ["S14", "longest expiry off by one", "expiry > block.timestamp + MAX_LOCK", "expiry >= block.timestamp + MAX_LOCK"],
  ["S15", "any drip accepted", "(drip != 0 && drip != gasDrip) || ", ""],
  ["S16", "`reserve` while paused", "paused || orderId == 0", "orderId == 0"],
  ["S17", "`deposit` while paused", "if (paused) revert BadParams();", ""],
  ["S18", "zero order id", "orderId == 0 || ", ""],
  ["S19", "zero recipient", "recipient == address(0) || ", ""],
  ["S20", "zero checker", "checker == address(0) || ", ""],
  ["S21", "zero quote hash", "quoteHash == 0\n", "false\n"],
  ["S22", "the desk as recipient", "|| recipient == address(this) ", ""],
  ["S23", "the token as recipient", "|| recipient == address(token) ", ""],
  ["S24", "the token as checker", "|| checker == address(token)", ""],
  ["S25", "the owner may expire early", "if (block.timestamp <= o.expiry) revert", "if (block.timestamp <= o.expiry && msg.sender != owner) revert"],
  // rate limit
  ["R1", "no rate limit", "if (used >= maxSettlesPerHour) revert RateLimited();", ""],
  ["R2", "one settlement too many", "used >= maxSettlesPerHour", "used > maxSettlesPerHour"],
  ["R3", "the count never resets", "hour == _settleHour ? _settlesThisHour : 0", "_settlesThisHour"],
  ["R4", "the hour is not recorded", "_settleHour = hour;", ""],
  ["R5", "settlements are not counted", "_settlesThisHour = used + 1;", ""],
  ["R6", "a limit of 0 is accepted", "if (maxSettlesPerHour_ == 0) revert BadParams();", ""],
  // reentrancy lock
  ["X1", "the lock checks nothing", "if (_lock != 1) revert Reentrancy();", ""],
  ["X2", "the lock is never taken", "_lock = 2;", ""],
  ["X3", "the lock is never released", "_;\n        _lock = 1;", "_;"],
  ["X4", "`settle` unlocked", "settle(bytes32 orderId, bytes32 nullifier) external nonReentrant", "settle(bytes32 orderId, bytes32 nullifier) external"],
  ["X5", "`expire` unlocked", "expire(bytes32 orderId) external nonReentrant", "expire(bytes32 orderId) external"],
  ["X6", "`reserve` unlocked", ") external nonReentrant {\n        if (msg.sender != reserver)", ") external {\n        if (msg.sender != reserver)"],
  ["X7", "`deposit` unlocked", "deposit(externalEuint64 amount, bytes calldata inputProof) external nonReentrant", "deposit(externalEuint64 amount, bytes calldata inputProof) external"],
  ["X8", "`withdraw` unlocked", "withdraw(externalEuint64 amount, bytes calldata inputProof) external nonReentrant", "withdraw(externalEuint64 amount, bytes calldata inputProof) external"],
  ["X9", "`withdrawGas` unlocked", "withdrawGas(uint256 weiAmount) external nonReentrant", "withdrawGas(uint256 weiAmount) external"],
  // order of effects
  ["E1", "status set after the transfer", ["o.status = Status.Settled;", "o.paid = paid;"], ["", "o.paid = paid; o.status = Status.Settled;"]],
  ["E2", "nullifier recorded after the transfer", ["paymentUsed[nullifier] = true;", "o.paid = paid;"], ["", "o.paid = paid; paymentUsed[nullifier] = true;"]],
  ["E3", "open orders counted down after the transfer", ["o.status = Status.Settled;\n        --openOrders;", "o.paid = paid;"], ["o.status = Status.Settled;", "o.paid = paid; --openOrders;"]],
  ["E4", "`withdraw` updates `_free` after the transfer", ["_storeFree(FHE.sub(_free, w));", "token.confidentialTransfer(msg.sender, w);"], ["", "token.confidentialTransfer(msg.sender, w); _storeFree(FHE.sub(_free, w));"]],
  // payout and drip
  ["P1", "tokens go to the checker", "token.confidentialTransfer(recipient, o.locked)", "token.confidentialTransfer(o.checker, o.locked)"],
  ["P2", "the receipt is not stored", "o.paid = paid;", ""],
  ["P3", "`paid` records the lock, not the receipt", "o.paid = paid;", "o.paid = o.locked;"],
  ["P4", "a failed drip reverts the settlement", "if (!sent) emit DripFailed(orderId);", "require(sent);"],
  ["P5", "no gas cap on the drip call", "recipient.call{value: drip, gas: DRIP_CALL_GAS}", "recipient.call{value: drip}"],
  ["P5b", "the drip call gets less gas", "DRIP_CALL_GAS = 10_000", "DRIP_CALL_GAS = 9_000"],
  ["P5c", "the drip call gets more gas", "DRIP_CALL_GAS = 10_000", "DRIP_CALL_GAS = 11_000"],
  ["P6", "the drip is the current limit, not the order's", "uint256 drip = o.drip;", "uint256 drip = o.drip == 0 ? 0 : gasDrip;"],
  ["P7", "drip paid although nobody asked", "uint256 drip = o.drip;", "uint256 drip = gasDrip;"],
  ["P8", "`DripFailed` missing", "if (!sent) emit DripFailed(orderId);", ""],
  ["P9", "`withdrawGas` hides a failed transfer", "(bool sent,) = msg.sender.call{value: weiAmount}(\"\");\n        if (!sent) revert BadParams();", "msg.sender.call{value: weiAmount}(\"\");"],
  ["P10", "an exact gas balance is not enough", "address(this).balance >= drip", "address(this).balance > drip"],
];

function apply(src, find, replace, nth) {
  const parts = src.split(find);
  const n = parts.length - 1;
  if (nth === undefined ? n !== 1 : n < nth) throw new Error(`expected ${nth ?? "exactly one"} match(es), found ${n}: ${find}`);
  const k = nth ?? 1;
  return parts.slice(0, k).join(find) + replace + parts.slice(k).join(find);
}

const only = process.argv.slice(2);
const jobs = Number(process.env.JOBS ?? 4);
const temp = mkdtempSync(join(tmpdir(), "desk-mutants-"));

/** Runs the unit suites in `dir` and returns the names of the tests that fail. */
async function forge(dir, args) {
  const child = spawn("forge", ["test", ...args], { cwd: dir, env: { ...process.env, FOUNDRY_PROFILE: "unit" } });
  let out = "";
  for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d) => (out += d));
  const status = await new Promise((done, fail) => child.on("error", fail).on("close", done));
  if (/Compiler run failed/.test(out)) throw new Error("mutant does not compile:\n" + out.slice(0, 1500));
  if (!/Ran \d+ test/.test(out)) throw new Error("no tests ran:\n" + out.slice(0, 1500));
  const failed = [...new Set([...out.matchAll(/^\[FAIL.*?\] (\w+)/gm)].map((m) => m[1]))];
  if (status !== 0 && failed.length === 0) failed.push("(suite failed)");
  return failed;
}

function workdir(n) {
  const dir = join(temp, String(n));
  for (const p of ["src", "test", "foundry.toml", "remappings.txt"]) cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  symlinkSync(join(ROOT, "dependencies"), join(dir, "dependencies"));
  return dir;
}

async function check(dir, [id, what, find, replace, nth, equivalent]) {
  let src = SOURCE;
  if (Array.isArray(find)) find.forEach((f, i) => (src = apply(src, f, replace[i])));
  else src = apply(src, find, replace, nth);
  writeFileSync(join(dir, "src/ConfidentialDesk.sol"), src);
  let failed = await forge(dir, ["--no-match-contract", "Invariants"]);
  if (!failed.length) failed = await forge(dir, ["--match-contract", "Invariants"]);
  const names = failed.slice(0, 3).map((f) => `\`${f}\``).join(", ") + (failed.length > 3 ? ` and ${failed.length - 3} more` : "");
  const verdict = failed.length ? "killed" : equivalent ? "equivalent" : "**SURVIVED**";
  return { verdict, row: `| ${id} | ${what} | ${verdict} | ${failed.length ? names : (equivalent ?? "none")} |` };
}

const todo = M.filter(([id]) => !only.length || only.includes(id));
const results = new Array(todo.length);
try {
  if ((await forge(workdir("base"), [])).length) throw new Error("the unmutated contract must pass first");
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, todo.length) }, async (_, n) => {
      const dir = workdir(n);
      while (next < todo.length) {
        const i = next++;
        try {
          results[i] = await check(dir, todo[i]);
        } catch (e) {
          results[i] = { verdict: "ERROR", row: `| ${todo[i][0]} | ${todo[i][1]} | ERROR | ${String(e.message).replace(/\s+/g, " ").slice(0, 300)} |` };
        }
        console.error(results[i].row);
      }
    }),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log("| Id | Mutation | Result | Tests that fail |\n|---|---|---|---|");
for (const r of results) console.log(r.row);
const count = (v) => results.filter((r) => r.verdict === v).length;
const bad = count("**SURVIVED**") + count("ERROR");
console.log(`\n${results.length} mutants: ${count("killed")} killed, ${count("equivalent")} equivalent, ${count("**SURVIVED**")} survived, ${count("ERROR")} errors`);
process.exit(bad ? 1 : 0);
