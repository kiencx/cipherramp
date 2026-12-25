// The README promises the website's own words about trust. This keeps the promise, also after `setLimits`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DESK } from '../lib/config';
import { trustLines } from '../lib/limits';
import { PUBLISHED_CHECKER } from '@cipherramp/protocol/constants';

const readme = readFileSync(join(import.meta.dirname, '../../README.md'), 'utf8').replace(/\s+/g, ' ');

it('the README names what must be trusted, word for word as the site does', () => {
  trustLines().forEach(([bold, plain], i) => expect(readme).toContain(`${i + 1}. **${bold}** ${plain}`));
  expect(readme).toContain(DESK);
});
it('the README names the one published key by its address', () => expect(readme).toContain(PUBLISHED_CHECKER));
