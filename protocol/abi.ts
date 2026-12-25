// The desk's interface as DESIGN section 4.3 gives it. services/test/unit/abi.test.ts compares it with the compiled
// contract, so a drift between the two fails the build. Encrypted values are bytes32 handles in the ABI.
import { parseAbi } from 'viem';

export const deskAbi = parseAbi([
  'struct Order { uint8 status; address recipient; address checker; uint48 expiry; uint96 drip; bytes32 quoteHash; bytes32 locked; bytes32 paid; }',
  'function deposit(bytes32 amount, bytes inputProof)',
  'function withdraw(bytes32 amount, bytes inputProof)',
  'function withdrawGas(uint256 weiAmount)',
  'function setRoles(address reserver_, address settler_, address quoteSigner_)',
  'function setLimits(uint64 maxOrder_, uint32 maxOpenOrders_, uint96 gasDrip_, uint32 maxSettlesPerHour_)',
  'function setPaused(bool paused_)',
  'function reserve(bytes32 orderId, address recipient, address checker, uint48 expiry, uint96 drip, bytes32 quoteHash, bytes32 amount, bytes inputProof)',
  'function settle(bytes32 orderId, bytes32 nullifier)',
  'function expire(bytes32 orderId)',
  'function free() view returns (bytes32)',
  'function getOrder(bytes32 orderId) view returns (Order)',
  'function token() view returns (address)',
  'function owner() view returns (address)',
  'function reserver() view returns (address)',
  'function settler() view returns (address)',
  'function quoteSigner() view returns (address)',
  'function maxOrder() view returns (uint64)',
  'function maxOpenOrders() view returns (uint32)',
  'function openOrders() view returns (uint32)',
  'function gasDrip() view returns (uint96)',
  'function maxSettlesPerHour() view returns (uint32)',
  'function paused() view returns (bool)',
  'function paymentUsed(bytes32) view returns (bool)',
  'function inputUsed(bytes32) view returns (bool)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'event Reserved(bytes32 indexed orderId, address indexed recipient, address indexed checker, uint48 expiry, uint96 drip, bytes32 quoteHash)',
  'event Settled(bytes32 indexed orderId, bytes32 nullifier)',
  'event Expired(bytes32 indexed orderId)',
  'event DripFailed(bytes32 indexed orderId)',
  'event Deposited()',
  'event Withdrawn()',
  'event RolesSet(address reserver, address settler, address quoteSigner)',
  'event LimitsSet(uint64 maxOrder, uint32 maxOpenOrders, uint96 gasDrip, uint32 maxSettlesPerHour)',
  'event PausedSet(bool paused)',
  'error NotAuthorized()',
  'error BadStatus()',
  'error BadParams()',
  'error PaymentAlreadyUsed()',
  'error InputAlreadyUsed()',
  'error NotExpired()',
  'error RateLimited()',
  'error Reentrancy()',
]);

export const tokenAbi = parseAbi([
  'function paused() view returns (bool)',
  'function isBlocked(address account) view returns (bool)',
  'function confidentialBalanceOf(address account) view returns (bytes32)',
  'function setOperator(address operator, uint48 until)',
  'function isOperator(address holder, address spender) view returns (bool)',
  'function wrap(address to, uint256 amount) returns (bytes32)',
  // The variant for amounts encrypted by the caller; the desk itself uses the euint64 one.
  'function confidentialTransfer(address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)',
  'event ConfidentialTransfer(address indexed from, address indexed to, bytes32 indexed amount)',
]);
export const underlyingAbi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);
export const versionAbi = parseAbi(['function getVersion() view returns (string)']);
export const hcuAbi = parseAbi(['function isAllowlistActivated() view returns (bool)']);
