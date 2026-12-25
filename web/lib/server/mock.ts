import { mockEnabled } from '../../mock/scenarios';

/** The mock's answer, under `next dev` with the flag only. NODE_ENV is a constant in a build, so that the import, and
 *  with it the mock, is not part of a production build. */
export async function mockAnswer(request: Request): Promise<Response | null> {
  if (process.env.NODE_ENV === 'development' && mockEnabled()) {
    const { handle } = await import('../../mock/server');
    return handle(request, new URL(request.url).pathname.split('/').slice(2));
  }
  return null;
}
