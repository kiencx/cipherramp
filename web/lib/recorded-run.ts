// The recorded run itself: public/recorded/run.json, written by scripts/record-run.ts and never by hand. Apart from
// lib/recorded.ts, so that the script can use that file before there is a run.
import type { Hex } from 'viem';
import file from '../public/recorded/run.json';
import type { Recorded } from './recorded';
import { receiptHash } from './share';

export const recorded = file as Recorded;
/** The same file, as this site serves it. */
export const RECORDED_FILE = '/recorded/run.json';
/** The private receipt of the recorded order, whose key is public on purpose: an example that anybody may open. */
export const EXAMPLE = receiptHash({ orderId: recorded.quote.orderId as Hex, settleTx: recorded.settle.tx, key: recorded.publicOnPurpose.demoCheckerKey });
