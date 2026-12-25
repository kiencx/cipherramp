import { mockAnswer } from '../../../../../lib/server/mock';
import { transaction, twice } from '../../../../../lib/server/zcash';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 15;

const ask = twice();
export const GET = async (request: Request, { params }: { params: Promise<{ txid: string }> }) =>
  (await mockAnswer(request)) ?? transaction(ask, (await params).txid);
