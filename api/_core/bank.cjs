// Databanka: soukromé úložiště nápadů a obrázků v Cloudflare R2.
// Obrázky jdou z prohlížeče přímo do R2 přes předpodepsaný odkaz (server je nepřijímá), metadata
// (složky, štítky, poznámky) jsou v jednom `index.json` v tomtéž bucketu. Přístup chrání heslo
// z prostředí a podepsaný token; klíče objektů vytváří výhradně server.

const core = require('../../utils/bankServerCore.cjs');
const users = require('../../utils/bankUsers.cjs');
const { authenticate, userStore } = require('../../lib/apiAuth.cjs');

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const DOWNLOAD_EXPIRES = 3600;
const UPLOAD_EXPIRES = 900;
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
const MAX_KEYS_PER_CALL = 200;
const FAILED_LOGIN_DELAY_MS = 1200;

function json(statusCode, payload) {
  return { statusCode, headers: JSON_HEADERS, body: JSON.stringify(payload) };
}

function config() {
  const get = (name) => String(process.env[name] || '').trim();
  const cfg = {
    accountId: get('R2_ACCOUNT_ID'),
    accessKeyId: get('R2_ACCESS_KEY_ID'),
    secretAccessKey: get('R2_SECRET_ACCESS_KEY'),
    bucket: get('BANK_BUCKET') || 'mulen-nano',
    passphrase: get('BANK_PASSPHRASE'),
    tokenSecret: get('BANK_TOKEN_SECRET'),
  };
  const missing = [
    ['R2_ACCOUNT_ID', cfg.accountId],
    ['R2_ACCESS_KEY_ID', cfg.accessKeyId],
    ['R2_SECRET_ACCESS_KEY', cfg.secretAccessKey],
    ['BANK_PASSPHRASE', cfg.passphrase],
    ['BANK_TOKEN_SECRET', cfg.tokenSecret],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  return { cfg, missing };
}

function sign(cfg, method, key, extra = {}) {
  return core.presignObject({
    method,
    accountId: cfg.accountId,
    bucket: cfg.bucket,
    key,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    ...extra,
  });
}

function emptyIndex() {
  return { version: 1, rev: 0, folders: [], items: [] };
}

async function readIndex(cfg, indexKey) {
  // Komprese R2 mění ETag na W/…; If-Match vyžaduje silný ETag původního objektu.
  const response = await fetch(sign(cfg, 'GET', indexKey, { expires: 60 }), { headers: { 'Accept-Encoding': 'identity' } });
  if (response.status === 404) return { index: emptyIndex(), etag: null };
  if (!response.ok) throw new Error(`R2 čtení indexu selhalo (HTTP ${response.status}).`);
  return { index: await response.json(), etag: response.headers.get('etag') };
}

async function writeIndex(cfg, indexKey, index, etag) {
  const headers = { 'Content-Type': 'application/json' };
  if (etag) headers['If-Match'] = etag;
  else headers['If-None-Match'] = '*';
  const response = await fetch(sign(cfg, 'PUT', indexKey, { expires: 60 }), {
    method: 'PUT',
    headers,
    body: JSON.stringify(index),
  });
  if (response.status === 412) return { conflict: true };
  if (!response.ok) throw new Error(`R2 zápis indexu selhal (HTTP ${response.status}).`);
  return { conflict: false, etag: response.headers.get('etag') };
}

function validKeys(keys, prefix) {
  return Array.isArray(keys) && keys.length > 0 && keys.length <= MAX_KEYS_PER_CALL && keys.every((key) => core.isOwnedKey(key, prefix));
}

async function handleAuthed(op, body, cfg, account) {
  const prefix = users.keyPrefix(account.id);
  if (body.space !== undefined && !['library', 'feed'].includes(body.space)) return json(400, { error: 'Neplatný prostor knihovny.' });
  const indexKey = prefix + (body.space === 'feed' ? 'feed.json' : core.INDEX_KEY);
  switch (op) {
    case 'index-get': {
      const { index, etag } = await readIndex(cfg, indexKey);
      return json(200, { index, etag });
    }

    case 'index-put': {
      const next = body.index;
      const problem = core.validateIndex(next, prefix);
      if (problem) return json(400, { error: problem });
      const current = await readIndex(cfg, indexKey);
      // Revize hlídá souběžné úpravy (dvě okna, dvě zařízení); klient při konfliktu načte znovu.
      if (current.index.rev !== next.rev - 1) return json(409, { error: 'Index mezitím změnil jiný klient.', index: current.index });
      const written = await writeIndex(cfg, indexKey, next, current.etag);
      if (written.conflict) {
        const fresh = await readIndex(cfg, indexKey);
        return json(409, { error: 'Index mezitím změnil jiný klient.', index: fresh.index });
      }
      return json(200, { rev: next.rev });
    }

    case 'upload-url': {
      const contentType = String(body.contentType || '');
      const size = Number(body.size || 0);
      if (!core.IMAGE_TYPES[contentType]) return json(400, { error: 'Nepodporovaný typ obrázku (JPEG, PNG, WebP, GIF).' });
      if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) return json(400, { error: 'Obrázek je prázdný nebo větší než 40 MB.' });
      const keys = core.newObjectKeys(contentType, undefined, prefix);
      return json(200, {
        id: keys.id,
        itemKey: keys.itemKey,
        thumbKey: keys.thumbKey,
        itemUrl: sign(cfg, 'PUT', keys.itemKey, { expires: UPLOAD_EXPIRES, contentType }),
        thumbUrl: sign(cfg, 'PUT', keys.thumbKey, { expires: UPLOAD_EXPIRES, contentType: 'image/jpeg' }),
        expires: UPLOAD_EXPIRES,
      });
    }

    case 'download-urls': {
      if (!validKeys(body.keys, prefix)) return json(400, { error: 'Neplatný seznam klíčů.' });
      const urls = {};
      for (const key of body.keys) urls[key] = sign(cfg, 'GET', key, { expires: DOWNLOAD_EXPIRES });
      return json(200, { urls, expires: DOWNLOAD_EXPIRES });
    }

    case 'delete-objects': {
      if (!validKeys(body.keys, prefix)) return json(400, { error: 'Neplatný seznam klíčů.' });
      const results = await Promise.all(
        body.keys.map(async (key) => {
          const response = await fetch(sign(cfg, 'DELETE', key, { expires: 60 }), { method: 'DELETE' });
          return response.ok || response.status === 404;
        }),
      );
      return json(200, { deleted: results.filter(Boolean).length, failed: results.filter((ok) => !ok).length });
    }

    default:
      return json(400, { error: 'Neznámá operace.' });
  }
}

exports.handler = async (event) => {
  try {
    if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });

    let body = {};
    try {
      body = JSON.parse(event.body || '{}');
    } catch {
      return json(400, { error: 'Invalid JSON body' });
    }

    const op = String(body.op || '');
    const { cfg, missing } = config();

    if (op === 'status') return json(200, { configured: missing.length === 0, missing });
    if (missing.length > 0) return json(503, { error: 'Databanka není nakonfigurovaná.', missing });

    const store = userStore();
    // Po přihlášení vydáme trvalý token svázaný s účtem a jeho verzí.
    const session = ({ user, ver }) => json(200, {
      ...core.signToken(cfg.tokenSecret, Date.now(), null, { uid: user.id, ver }),
      user,
    });

    if (op === 'login') {
      try {
        return session(await users.login(store, { name: body.name, pin: body.passphrase, ownerPassphrase: cfg.passphrase, ownerReset: String(process.env.BANK_OWNER_RESET || '').trim() === '1' }));
      } catch (error) {
        // Zpomalení brání rychlému zkoušení; počítadlo pokusů je v uložených účtech.
        if (error.status === 401) await new Promise((resolve) => setTimeout(resolve, FAILED_LOGIN_DELAY_MS));
        throw error;
      }
    }
    if (op === 'invite-info') {
      return json(200, { name: users.checkInvite((await store.read()).data, body.id, body.code).name });
    }
    if (op === 'invite-accept') return session(await users.acceptInvite(store, { id: body.id, code: body.code, pin: body.pin }));

    const account = await authenticate(event.headers);
    if (!account) return json(401, { error: 'Přihlášení vypršelo nebo chybí.' });

    // Platné starší přihlášení lze převést bez opětovného zadání PINu.
    if (op === 'session') {
      const claims = core.readClaims(cfg.tokenSecret, core.bearerToken(event.headers));
      const kept = claims.uid === undefined ? {} : { uid: claims.uid, ver: claims.ver };
      return json(200, { ...core.signToken(cfg.tokenSecret, Date.now(), null, kept), user: account });
    }
    if (op === 'me') return json(200, { user: account, ownerPinSet: Boolean((await store.read()).data.owner.pin) });

    if (op.startsWith('user-') || op === 'owner-pin') {
      if (account.role !== 'owner') return json(403, { error: 'Účty spravuje jen správce.' });
      if (op === 'user-list') return json(200, { users: users.listUsers((await store.read()).data) });
      if (op === 'user-create') return json(200, await users.createUser(store, body.name));
      if (op === 'user-invite') return json(200, await users.reinviteUser(store, body.id));
      if (op === 'user-delete') return json(200, await users.deleteUser(store, body.id));
      if (op === 'owner-pin') return session(await users.setOwnerPin(store, { name: body.name, pin: body.pin }));
    }
    return await handleAuthed(op, body, cfg, account);
  } catch (err) {
    if (err instanceof users.UserError) return json(err.status, { error: err.message });
    return json(500, { error: 'Databanka selhala.', detail: String(err?.message || err) });
  }
};
