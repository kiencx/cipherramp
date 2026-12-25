// The recorded run itself: public/recorded/run.json, written by scripts/record-run.ts and never by hand. Apart from
// lib/recorded.ts, so that the script can use that file before there is a run.
import file from '../public/recorded/run.json';
import type { Recorded } from './recorded';

export const recorded = file as Recorded;
/** The same file, as this site serves it. */
export const RECORDED_FILE = '/recorded/run.json';
