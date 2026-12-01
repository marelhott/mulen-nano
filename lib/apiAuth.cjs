// Sdílené ověření přístupu k serverovým endpointům. Přihlášením (jméno + PIN) vznikne token
// podepsaný BANK_TOKEN_SECRET; platí pro banku, R2 presign i placené volání poskytovatelů.
// Seznam účtů je v `users.json` v bucketu Databanky, aby šlo přístup kdykoli odvolat.

const bankCore = require('../utils/bankServerCore.cjs');
const users = require('../utils/bankUsers.cjs');

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const USERS_KEY = 'users.json';
const CACHE_MS = 15_000;

function json(statusCode, payload) {
  return { statusCode, headers: JSON_HEADERS, body: JSON.stringify(payload) };
}

const env = (name) => String(process.env[name] || '').trim();

let cache = null;
const resetUserCache = () => { cache = null; };

/** Úložiště účtů v R2, nebo null, když R2 není nastavené. */
function userStore() {
  const cfg = {
    accountId: env('R2_ACCOUNT_ID'),
    accessKeyId: env('R2_ACCESS_KEY_ID'),
    secretAccessKey: env('R2_SECRET_ACCESS_KEY'),
    bucket: env('BANK_BUCKET') || 'mulen-nano',
  };
  if (!cfg.accountId || !cfg.accessKeyId || !cfg.secretAccessKey) return null;
  const sign = (method) => bankCore.presignObject({ ...cfg, method, key: USERS_KEY, expires: 60 });
  return {
    async read() {
      // Silný ETag bez komprese je potřeba pro podmíněný zápis přes If-Match.
      const response = await fetch(sign('GET'), { headers: { 'Accept-Encoding': 'identity' } });
      if (response.status === 404) return { data: users.emptyData(), etag: null };
      if (!response.ok) throw new Error(`R2 čtení účtů selhalo (HTTP ${response.status}).`);
      return { data: await response.json(), etag: response.headers.get('etag') };
    },
    async write(data, etag) {
      const headers = { 'Content-Type': 'application/json', ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }) };
      const response = await fetch(sign('PUT'), { method: 'PUT', headers, body: JSON.stringify(data) });
      cache = null;
      if (response.status === 412) return { conflict: true };
      if (!response.ok) throw new Error(`R2 zápis účtů selhal (HTTP ${response.status}).`);
      return { conflict: false };
    },
  };
}

async function cachedUsers(store) {
  const bucket = `${env('R2_ACCOUNT_ID')}/${env('BANK_BUCKET')}`;
  if (cache && cache.bucket === bucket && Date.now() - cache.at < CACHE_MS) return cache.data;
  const { data } = await store.read();
  cache = { bucket, data, at: Date.now() };
  return data;
}

/** Přihlášený účet `{ id, name, role }`, nebo null. Při výpadku úložiště vyhodí chybu (nepustí). */
async function authenticate(headers) {
  const claims = bankCore.readClaims(env('BANK_TOKEN_SECRET'), bankCore.bearerToken(headers));
  if (!claims) return null;
  const store = userStore();
  // Bez R2 žádné účty nejsou, platí jen původní přihlášení správce.
  return users.accountForClaims(store ? await cachedUsers(store) : users.emptyData(), claims);
}

/** Vrací null, když je požadavek autorizovaný; jinak hotovou chybovou odpověď. */
async function denyUnauthorized(event, successKey = 'success') {
  if (!env('BANK_TOKEN_SECRET')) {
    return json(503, {
      [successKey]: false,
      error: 'Serverové generování není nakonfigurované (chybí BANK_TOKEN_SECRET).',
    });
  }
  let account;
  try {
    account = await authenticate(event.headers);
  } catch {
    return json(503, { [successKey]: false, error: 'Přihlášení teď nejde ověřit. Zkus to za chvíli.' });
  }
  if (!account) {
    return json(401, { [successKey]: false, error: 'Pro generování se nejdřív přihlas PINem ke knihovně.' });
  }
  return null;
}

module.exports = { json, denyUnauthorized, authenticate, userStore, resetUserCache, JSON_HEADERS };
