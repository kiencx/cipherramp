import { mockAnswer } from '../../../../lib/server/mock';
import { tip, twice } from '../../../../lib/server/zcash';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 15;

const ask = twice();
export const GET = async (request: Request) => (await mockAnswer(request)) ?? tip(ask);
