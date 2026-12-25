// The forwarder to the desk's machine: lib/server/forwarder.ts. Everything it does not know is answered 404 there.
import { backendFrom, makeForwarder } from '../../../lib/server/forwarder';
import { mockAnswer } from '../../../lib/server/mock';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 15;

let forward: ReturnType<typeof makeForwarder> | undefined;
async function answer(request: Request): Promise<Response> {
  return (await mockAnswer(request)) ?? (forward ??= makeForwarder(backendFrom(process.env), { onVercel: process.env.VERCEL === '1' }))(request);
}
export { answer as GET, answer as POST };
