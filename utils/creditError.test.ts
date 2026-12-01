import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const core = require('./bankServerCore.cjs');
const { handler } = require('../api/_core/provider-generate.cjs');

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('chyba kreditu', () => {
  it('označí zdroj klíče a účet, ale klíč nevypíše', async () => {
    vi.stubEnv('BANK_TOKEN_SECRET', 'tajemstvi');
    vi.stubEnv('OPENROUTER_API_KEY', 'server-key-value');
    vi.stubEnv('R2_ACCOUNT_ID', '');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: { message: 'maximum cost exceeds your available credits' } }), { status: 402 }));
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const authorization = `Bearer ${core.signToken('tajemstvi').token}`;
    for (const [apiKey, label] of [[undefined, 'klíč na serveru'], ['browser-key-value', 'klíč z Nastavení']]) {
      const response = await handler({ httpMethod: 'POST', headers: { authorization }, body: JSON.stringify({ action: 'generateImage', prompt: 'x', apiKey }) });
      expect(response.statusCode).toBe(402);
      expect(JSON.parse(response.body).error).toContain(`[${label}`);
      expect(response.body).not.toContain('key-value');
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain('key-value');
  });
});
