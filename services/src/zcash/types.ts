// What `zwallet run` reports (zwallet/README.md) and what lightwalletd answers.
export type TxStatus = 'calculated' | 'transmitted' | 'mempool' | 'confirmed' | 'failed';
export interface ReceivedNote {
  pool: string;
  index: number;
  zat: number;
  memo: string | null;
  spend: string;
  scope: string;
}
export interface SentNote {
  pool: string;
  index: number;
  zat: number;
  memo: string | null;
  to: string;
}
export interface WalletTx {
  txid: string;
  status: TxStatus;
  /** Real only while `status` is confirmed; otherwise the height it was expected at. */
  height: number;
  block_hash: string | null;
  expiry_height?: number | null;
  kind: string;
  fee: number | null;
  received: ReceivedNote[];
  sent?: SentNote[];
}
export interface WalletInfo {
  address: string;
  birthday: number;
  has_spend_key: boolean;
}
/** `height` is the known tip. It says what has been scanned only when `complete` is true. */
export interface Scan {
  height: number;
  complete: boolean;
}

/** Path A of DESIGN 9.1. */
export interface WatchWallet {
  readonly info: WalletInfo;
  readonly scan: Scan;
  list(): Promise<WalletTx[]>;
}
export type { ZcashServer } from '../../../protocol/lightwalletd.ts';
