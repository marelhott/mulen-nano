// Jádro serverové části Databanky (Cloudflare R2). Čistá logika bez I/O, aby šla testovat:
// přihlašovací token, kontrola hesla, generování a validace klíčů objektů, podpis S3 (SigV4) odkazů.
// Klient nikdy neposílá vlastní klíč objektu; klíče vždy vzniknou tady a jen v povolených předponách.

const crypto = require('crypto');

/** Povolené typy nahrávaných obrázků a přípona, pod kterou se uloží. */
const IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

// Správce má klíče bez předpony (historická data), ostatní uživatelé pod `u/<uid>/`.
const KEY_PATTERN = /^(u\/u[0-9a-f]{12}\/)?(items|thumbs)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$/;
const INDEX_KEY = 'index.json';

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function hmacHex(secret, message) {
  return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

function signToken(secret, now = Date.now(), ttlMs = null, claims = {}) {
  const exp = ttlMs === null ? null : now + ttlMs;
  const payload = b64url(JSON.stringify(exp === null
    ? { ...claims, exp, remember: true, nonce: crypto.randomUUID() }
    : { ...claims, exp }));
  return { token: `${payload}.${hmacHex(secret, payload)}`, expiresAt: exp };
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Obsah platného tokenu, nebo null. Starší tokeny nenesou `uid` a patří správci. */
function readClaims(secret, token, now = Date.now()) {
  if (!secret || typeof token !== 'string') return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  if (!safeEqual(signature, hmacHex(secret, payload))) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const { exp, remember, nonce } = claims;
    const valid = (exp === null && remember === true && typeof nonce === 'string' && nonce.length > 0)
      || (Number.isFinite(exp) && exp > now);
    return valid ? claims : null;
  } catch {
    return null;
  }
}

function verifyToken(secret, token, now = Date.now()) {
  return readClaims(secret, token, now) !== null;
}

/** Heslo porovnáváme v konstantním čase; prázdné očekávané heslo nikdy nesouhlasí. */
function checkPassphrase(input, expected) {
  if (!expected || typeof input !== 'string' || input.length === 0) return false;
  return safeEqual(input, expected);
}

function bearerToken(headers) {
  const raw = String((headers && (headers.authorization || headers.Authorization)) || '');
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function isBankKey(key) {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

/** Smí účet s touto předponou (správce má prázdnou) sahat na daný objekt? */
function isOwnedKey(key, prefix) {
  if (!isBankKey(key)) return false;
  return prefix ? key.startsWith(prefix) : !key.startsWith('u/');
}

function newObjectKeys(contentType, makeId = () => crypto.randomUUID(), prefix = '') {
  const ext = IMAGE_TYPES[contentType];
  if (!ext) return null;
  const id = makeId();
  return { id, itemKey: `${prefix}items/${id}.${ext}`, thumbKey: `${prefix}thumbs/${id}.jpg` };
}

function toAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function sha256Hex(message) {
  return crypto.createHash('sha256').update(message, 'utf8').digest('hex');
}

function hmacBuf(key, message) {
  return crypto.createHmac('sha256', key).update(message, 'utf8').digest();
}

/**
 * Předpodepsaný odkaz na objekt v R2. Pokud je zadaný `contentType`, je součástí podpisu,
 * takže nahrání jiného typu, než server povolil, R2 odmítne.
 */
function presignObject({ method, accountId, bucket, key, accessKeyId, secretAccessKey, expires = 3600, contentType, query: extraQuery = {}, now = new Date() }) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const region = 'auto';
  const amzDate = toAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;

  const headers = contentType ? { 'content-type': contentType, host } : { host };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(';');
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]}\n`).join('');

  const query = {
    ...extraQuery,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((name) => `${encodeRfc3986(name)}=${encodeRfc3986(query[name])}`)
    .join('&');

  const canonicalUri = `/${encodeRfc3986(bucket)}/${key.split('/').map(encodeRfc3986).join('/')}`;
  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacBuf(`AWS4${secretAccessKey}`, dateStamp);
  const kSigning = hmacBuf(hmacBuf(hmacBuf(kDate, region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Podpis v hlavičce (SigV4 `Authorization`). R2 ho vyžaduje u operací na úrovni bucketu
 * (výpis, CORS, vytvoření), kde předpodepsaný odkaz nefunguje.
 */
function signedRequest({ method, accountId, accessKeyId, secretAccessKey, path, query = {}, body = '', contentType, extraHeaders = {}, now = new Date() }) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const region = 'auto';
  const amzDate = toAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const payloadHash = sha256Hex(body);

  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, ...extraHeaders };
  if (contentType) headers['content-type'] = contentType;
  const names = Object.keys(headers).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([n, v]) => [n.toLowerCase(), String(v).trim()]));
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((n) => `${encodeRfc3986(n)}=${encodeRfc3986(String(query[n]))}`)
    .join('&');
  const canonicalUri = path.split('/').map((seg, i) => (i === 0 ? seg : encodeRfc3986(seg))).join('/');
  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmacBuf(`AWS4${secretAccessKey}`, dateStamp);
  const kSigning = hmacBuf(hmacBuf(hmacBuf(kDate, region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const outHeaders = {};
  for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() !== 'host') outHeaders[name] = value;
  outHeaders.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const url = `https://${host}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  return { url, headers: outHeaders };
}

const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 50000;

/** Vrací text chyby, nebo null, když je index v pořádku. */
function validateIndex(index, prefix = '') {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return 'Index není objekt.';
  if (index.version !== 1) return 'Nepodporovaná verze indexu.';
  if (!Number.isInteger(index.rev) || index.rev < 0) return 'Neplatná revize indexu.';
  if (!Array.isArray(index.folders) || !Array.isArray(index.items)) return 'Index musí mít složky i položky.';
  if (index.items.length > MAX_ITEMS) return 'Příliš mnoho položek.';
  for (const item of index.items) {
    if (!item || typeof item.id !== 'string') return 'Položka bez id.';
    if (item.itemKey !== undefined && !isOwnedKey(item.itemKey, prefix)) return 'Položka má neplatný klíč.';
    if (item.thumbKey !== undefined && !isOwnedKey(item.thumbKey, prefix)) return 'Položka má neplatný klíč náhledu.';
  }
  if (Buffer.byteLength(JSON.stringify(index), 'utf8') > MAX_INDEX_BYTES) return 'Index je příliš velký.';
  return null;
}

module.exports = {
  IMAGE_TYPES,
  INDEX_KEY,
  signToken,
  verifyToken,
  checkPassphrase,
  bearerToken,
  isBankKey,
  isOwnedKey,
  readClaims,
  newObjectKeys,
  presignObject,
  signedRequest,
  validateIndex,
};
