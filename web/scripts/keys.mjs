// Looks for private keys in what the site publishes. One key is meant to be there: the checker key of the recorded run
// (docs/DESIGN-G2.md 2.4). It is allowed by its address, which belongs to exactly one key, so a new recording has to be
// entered in protocol/constants.ts by hand, and every other key is a problem, whatever name it stands under.
import { privateKeyToAddress } from 'viem/accounts';
import { PUBLISHED_CHECKER } from '../../protocol/constants.ts'; // not by package name: Node reads no TypeScript below node_modules

/** The addresses that hold or held a role at the desk. Written here because contracts/ is not on Vercel; test/site.test.ts compares them with contracts/deployments/97.json. */
export const ROLE_ADDRESSES = [
  '0xDb03c7551681A656507DAF68fd39B92cd68922CF', '0x69a03785b04f2CcF2933B60BeF230268cf277160', '0xd3071F212BE6a97E1eCA573Db5959b2a9BA2dB06', '0x2FB9042EF16df8d3e6A6F591265B4d1DA98ab9F1',
  '0x19A385472C435Af0D2dc293281DC2cc461ba2bd6', '0xB3e07e71F7801bb3Eeef8105895AD4D26FAAAD40',
];

/**
 * Not ours, and known to everybody: the two signer keys of the stand-in for tests that Zama publishes in @fhevm/sdk 0.13.9
 * (cleartext/signers.js), and the first account of every Hardhat and Anvil node, in an example in a comment of viem's source.
 */
export const KNOWN_TEST_KEYS = ['0x0971c80ff03b428fd2094dd5354600ab103201c5', '0xc9990fefe0c27d31d0c2aa36196b085c0c4d456c', '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266'];

const SHAPES = /-----BEGIN (?:\w+ )?PRIVATE KEY-----[A-Za-z0-9+/\\n]{20}|secret-extended-key-|uview(?:test)?1[0-9a-z]{30}/;
/** A 32-byte value under a name that says key or secret. `payKey` opens one payment's number and is public by design. */
const NAMED = /(\w*(?:key|secret|seed)\w*)\\*["']?\s*[:=]\s*\\*["'`](?:0x)?([0-9a-f]{64})\\*["'`]/gi;
const address = (hex) => {
  try {
    return privateKeyToAddress(`0x${hex}`).toLowerCase();
  } catch {
    return null; // zero, or past the end of the curve: no key
  }
};

/**
 * @param {{ name: string; text: string }[]} files
 * @param {string[]} more addresses of ours that the files need not name
 * @returns {string[]} what is wrong, without the keys themselves
 */
export function findKeys(files, more = ROLE_ADDRESSES, allowed = PUBLISHED_CHECKER) {
  const problems = [];
  const known = new Set([...files.map((f) => f.text), ...more].flatMap((t) => (t.match(/0x[0-9a-f]{40}(?![0-9a-f])/gi) ?? []).map((a) => a.toLowerCase())));
  const seen = new Map();
  const of = (hex) => {
    if (!seen.has(hex)) seen.set(hex, address(hex));
    return seen.get(hex);
  };
  const ok = [allowed.toLowerCase(), ...KNOWN_TEST_KEYS];
  for (const { name, text } of files) {
    if (SHAPES.test(text)) problems.push(`${name}: contains a key`);
    for (const [, hex] of text.matchAll(/(?<![0-9a-f])(?:0x)?([0-9a-f]{64})(?![0-9a-f])/gi)) {
      const a = of(hex.toLowerCase());
      if (!ok.includes(a) && known.has(a)) problems.push(`${name}: contains the private key of ${a}`);
    }
    for (const [, field, hex] of text.matchAll(NAMED)) {
      if (field !== 'payKey' && !ok.includes(of(hex.toLowerCase()))) problems.push(`${name}: a 32-byte value named ${field}`);
    }
  }
  return [...new Set(problems)];
}
