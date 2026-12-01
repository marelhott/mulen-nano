import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const core = require('./bankServerCore.cjs');
const users = require('./bankUsers.cjs');
const { handler } = require('../api/_core/bank.cjs');
const presign = require('../api/_core/r2-presign.cjs');
const { resetUserCache } = require('../lib/apiAuth.cjs');

// Úložiště v paměti s podmíněným zápisem jako R2.
let objects: Map<string, { body: string; etag: string }>;
let version = 0;
async function storage(url: string, init: any = {}) {
  const key = new URL(url).pathname.replace('/mulen-nano/', '');
  const current = objects.get(key);
  if (init.method !== 'PUT') {
    return current ? new Response(current.body, { headers: { ETag: current.etag } }) : new Response('', { status: 404 });
  }
  const match = init.headers['If-Match'];
  if ((match && match !== current?.etag) || (init.headers['If-None-Match'] && current)) return new Response('', { status: 412 });
  version += 1;
  objects.set(key, { body: init.body, etag: `"${version}"` });
  return new Response('', { status: 200 });
}

const call = async (body: Record<string, unknown>, token?: string) => {
  const response = await handler({ httpMethod: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });
  return { status: response.statusCode, ...JSON.parse(response.body) };
};
const legacy = () => core.signToken('test-BANK_TOKEN_SECRET').token;

async function invite(name = 'Syn', pin = '246810') {
  const created = await call({ op: 'user-create', name }, legacy());
  const accepted = await call({ op: 'invite-accept', id: created.id, code: created.code, pin });
  return { ...created, token: accepted.token as string };
}

beforeEach(() => {
  objects = new Map();
  for (const key of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'BANK_TOKEN_SECRET']) vi.stubEnv(key, `test-${key}`);
  vi.stubEnv('BANK_PASSPHRASE', '111222');
  vi.stubGlobal('fetch', storage);
  resetUserCache();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('účty Databanky', () => {
  it('staré přihlášení zůstane správcem a může spravovat účty', async () => {
    const me = await call({ op: 'me' }, legacy());
    expect(me.user).toMatchObject({ id: 'owner', role: 'owner' });
    expect(me.ownerPinSet).toBe(false);
    expect((await call({ op: 'index-get' }, legacy())).status).toBe(200);
  });

  it('správce se do nastavení vlastního PINu přihlásí původním PINem', async () => {
    expect((await call({ op: 'login', name: 'Mara', passphrase: '111222' })).user.role).toBe('owner');
    expect((await call({ op: 'login', passphrase: '111222' })).user.role).toBe('owner');
  });

  it('pozvánka je jednorázová, PIN se neukládá čitelně a uživatel se přihlásí', async () => {
    const son = await invite();
    expect(objects.get('users.json')!.body).not.toContain('246810');
    expect(objects.get('users.json')!.body).not.toContain(son.code);
    expect((await call({ op: 'invite-accept', id: son.id, code: son.code, pin: '999999' })).status).toBe(400);
    expect((await call({ op: 'login', name: ' syn ', passphrase: '246810' })).user).toMatchObject({ id: son.id, role: 'user' });
    expect((await call({ op: 'login', name: 'syn', passphrase: '111222' })).status).toBe(401);
  }, 15000);

  it('krátký PIN a prošlou pozvánku odmítne', async () => {
    const created = await call({ op: 'user-create', name: 'Syn' }, legacy());
    expect((await call({ op: 'invite-accept', id: created.id, code: created.code, pin: '1505' })).status).toBe(400);
    expect(() => users.checkInvite(JSON.parse(objects.get('users.json')!.body), created.id, created.code, Date.now() + 8 * 86400000)).toThrow(/vypršela/);
  });

  it('po pěti špatných pokusech účet zablokuje i pro správný PIN a po 15 minutách pustí', async () => {
    await invite();
    const store = require('../lib/apiAuth.cjs').userStore();
    const attempt = (pin: string, now: number) => users.login(store, { name: 'Syn', pin, now });
    for (let i = 0; i < 5; i += 1) await expect(attempt('000000', 1000)).rejects.toMatchObject({ status: 401 });
    await expect(attempt('246810', 2000)).rejects.toMatchObject({ status: 429 });
    await expect(attempt('246810', 1000 + 16 * 60000)).resolves.toMatchObject({ user: { name: 'Syn' } });
  });

  it('souběžné pokusy se nedostanou k ověření PINu mimo počítadlo', async () => {
    await invite();
    const store = require('../lib/apiAuth.cjs').userStore();
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => users.login(store, { name: 'Syn', pin: '000000' })));
    const checked = results.filter((result: any) => result.reason?.status === 401).length;
    expect(checked).toBe(JSON.parse(objects.get('users.json')!.body).users[0].fails);
    expect(checked).toBeLessThanOrEqual(5);
  });

  it('uživatel má vlastní index a na cizí soubory nedosáhne', async () => {
    const son = await invite();
    objects.set('index.json', { body: JSON.stringify({ version: 1, rev: 3, folders: [], items: [] }), etag: '"owner"' });
    expect((await call({ op: 'index-get' }, son.token)).index.rev).toBe(0);
    const slot = await call({ op: 'upload-url', contentType: 'image/png', size: 10 }, son.token);
    expect(slot.itemKey.startsWith(`u/${son.id}/items/`)).toBe(true);
    const foreign = 'items/00000000-0000-0000-0000-000000000000.png';
    for (const op of ['download-urls', 'delete-objects']) expect((await call({ op, keys: [foreign] }, son.token)).status).toBe(400);
    expect((await call({ op: 'download-urls', keys: [slot.itemKey] }, legacy())).status).toBe(400);
    expect((await call({ op: 'index-put', index: { version: 1, rev: 1, folders: [], items: [{ id: 'a', itemKey: foreign }] } }, son.token)).status).toBe(400);
    expect((await call({ op: 'index-put', index: { version: 1, rev: 1, folders: [], items: [] } }, son.token)).status).toBe(200);
    expect(objects.has(`u/${son.id}/index.json`)).toBe(true);
    expect(objects.get('index.json')!.etag).toBe('"owner"');
  });

  it('uživatel nesmí spravovat účty ani nahrávat modely', async () => {
    const son = await invite();
    expect((await call({ op: 'user-list' }, son.token)).status).toBe(403);
    expect((await call({ op: 'owner-pin', name: 'Syn2', pin: '333333' }, son.token)).status).toBe(403);
    vi.stubEnv('R2_PRESIGN_ALLOW_PUT', 'true');
    const put = await presign.handler({ httpMethod: 'POST', headers: { authorization: `Bearer ${son.token}` }, body: JSON.stringify({ op: 'put', bucket: 'loras', key: 'loras/a.safetensors' }) });
    expect(put.statusCode).toBe(403);
  });

  it('nová pozvánka i smazání uživatele odvolají jeho přihlášení', async () => {
    const son = await invite();
    const again = await call({ op: 'user-invite', id: son.id }, legacy());
    expect((await call({ op: 'index-get' }, son.token)).status).toBe(401);
    const renewed = await call({ op: 'invite-accept', id: son.id, code: again.code, pin: '135791' });
    expect((await call({ op: 'index-get' }, renewed.token)).status).toBe(200);
    await call({ op: 'user-delete', id: son.id }, legacy());
    expect((await call({ op: 'index-get' }, renewed.token)).status).toBe(401);
  });

  it('obnova přes BANK_OWNER_RESET pustí správce bez jména i po zapomenutém PINu, jinak ne', async () => {
    await call({ op: 'owner-pin', name: 'Zapomenute', pin: '808080' }, legacy());
    expect((await call({ op: 'login', name: '', passphrase: '111222' })).status).toBe(401);
    vi.stubEnv('BANK_OWNER_RESET', '1');
    expect((await call({ op: 'login', name: '', passphrase: '000000' })).status).toBe(401);
    const result = await call({ op: 'login', name: '', passphrase: '111222' });
    expect(result.user).toMatchObject({ id: 'owner', name: 'Zapomenute' });
    expect((await call({ op: 'index-get' }, result.token)).status).toBe(200);
  }, 15000);

  it('vlastní PIN správce odhlásí staré tokeny a zruší původní PIN', async () => {
    const result = await call({ op: 'owner-pin', name: 'Mara', pin: '808080' }, legacy());
    expect(result.status).toBe(200);
    expect((await call({ op: 'index-get' }, legacy())).status).toBe(401);
    expect((await call({ op: 'index-get' }, result.token)).status).toBe(200);
    expect((await call({ op: 'login', name: 'Mara', passphrase: '111222' })).status).toBe(401);
    expect((await call({ op: 'login', name: 'Mara', passphrase: '808080' })).status).toBe(200);
  }, 15000);
});
