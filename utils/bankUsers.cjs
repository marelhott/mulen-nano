// Uživatelé Databanky: správce a jím přidaní lidé. Čistá logika nad úložištěm s `read()` a
// `write(data, etag)`; zápis je podmíněný, takže souběžné požadavky se navzájem nepřepíšou.
// PINy se ukládají jen jako scrypt otisk se solí, pozvánky jen jako otisk kódu.

const crypto = require('crypto');

const OWNER_ID = 'owner';
const DEFAULT_OWNER_NAME = 'mara';
const PIN_PATTERN = /^\d{6,12}$/;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_USERS = 20;
const WRITE_RETRIES = 4;

class UserError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const emptyData = () => ({ version: 1, owner: { name: DEFAULT_OWNER_NAME, ver: 0, legacyRevoked: false }, users: [] });
const normalizeName = (name) => String(name || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('cs');
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(pin), salt, 32).toString('hex') };
}

function pinMatches(pin, stored) {
  return same(hashPin(pin, stored.salt).hash, stored.hash);
}

function assertPin(pin) {
  if (!PIN_PATTERN.test(String(pin || ''))) throw new UserError(400, 'PIN musí mít 6 až 12 číslic.');
}

function accounts(data) {
  return [{ id: OWNER_ID, record: data.owner }, ...data.users.map((record) => ({ id: record.id, record }))];
}

function assertName(data, name, ignoreId) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (clean.length < 2 || clean.length > 30) throw new UserError(400, 'Jméno musí mít 2 až 30 znaků.');
  const taken = accounts(data).some((entry) => entry.id !== ignoreId && normalizeName(entry.record.name) === normalizeName(clean));
  if (taken) throw new UserError(409, 'Toto jméno už někdo používá.');
  return clean;
}

const findById = (data, id) => accounts(data).find((entry) => entry.id === id);

function publicUser(id, record) {
  return { id, name: record.name, role: id === OWNER_ID ? 'owner' : 'user' };
}

/** Předpona objektů a indexů v R2. Správce zůstává na původních cestách. */
const keyPrefix = (id) => (id === OWNER_ID ? '' : `u/${id}/`);

/** Kdo je držitel tokenu, nebo null, když byl odvolán. */
function accountForClaims(data, claims) {
  if (!claims) return null;
  // Tokeny z doby jediného PINu platí jako správce, dokud je správce neodvolá.
  if (claims.uid === undefined) return data.owner.legacyRevoked ? null : publicUser(OWNER_ID, data.owner);
  const entry = findById(data, claims.uid);
  if (!entry || entry.record.ver !== claims.ver) return null;
  return publicUser(entry.id, entry.record);
}

/** Načte, upraví a podmíněně uloží; při souběhu zopakuje nad novějším stavem. */
async function mutate(store, change) {
  for (let attempt = 0; attempt < WRITE_RETRIES; attempt += 1) {
    const { data, etag } = await store.read();
    const result = change(data);
    if (!(await store.write(data, etag)).conflict) return result;
  }
  throw new UserError(409, 'Účty mezitím změnil někdo jiný. Zkus to znovu.');
}

/**
 * Ověří jméno a PIN. Pokus se započítá a uloží ještě před ověřením: když zápis narazí na souběh,
 * PIN se vůbec nezkontroluje, takže paralelní hádání neobejde blokování.
 */
async function login(store, { name, pin, ownerPassphrase, ownerReset = false, now = Date.now() }) {
  const wrong = () => new UserError(401, 'Nesprávné jméno nebo PIN.');
  const { data, etag } = await store.read();
  const wanted = normalizeName(name);
  // Obnova správce (jen přes proměnnou prostředí) funguje i při zapomenutém jménu.
  const recovering = ownerReset && (!wanted || wanted === DEFAULT_OWNER_NAME || wanted === normalizeName(data.owner.name));
  const entry = (recovering ? findById(data, OWNER_ID) : undefined)
    || accounts(data).find((candidate) => normalizeName(candidate.record.name) === wanted)
    || (!wanted && !data.owner.pin ? findById(data, OWNER_ID) : undefined);
  if (!entry) throw wrong();
  const { record, id } = entry;
  if (record.lockedUntil > now) {
    throw new UserError(429, `Příliš mnoho špatných pokusů. Zkus to znovu za ${Math.ceil((record.lockedUntil - now) / 60000)} min.`);
  }
  if (record.lockedUntil) { delete record.lockedUntil; record.fails = 0; }
  record.fails = (record.fails || 0) + 1;
  if (record.fails >= MAX_FAILS) record.lockedUntil = now + LOCK_MS;
  if ((await store.write(data, etag)).conflict) throw new UserError(429, 'Probíhá jiný pokus o přihlášení. Zkus to za chvíli.');

  // Než si správce nastaví vlastní PIN, platí původní PIN z prostředí.
  const ok = record.pin && !(recovering && id === OWNER_ID)
    ? pinMatches(pin, record.pin)
    : id === OWNER_ID && Boolean(ownerPassphrase) && typeof pin === 'string' && same(pin, ownerPassphrase);
  if (!ok) throw wrong();

  return mutate(store, (fresh) => {
    const current = findById(fresh, id);
    if (!current || current.record.ver !== record.ver) throw wrong();
    current.record.fails = 0;
    delete current.record.lockedUntil;
    return { user: publicUser(id, current.record), ver: current.record.ver };
  });
}

function newInvite(record, now) {
  const code = crypto.randomBytes(18).toString('base64url');
  record.invite = { hash: sha256(code), expiresAt: now + INVITE_MS };
  return code;
}

function listUsers(data) {
  return data.users.map((record) => ({
    id: record.id,
    name: record.name,
    ready: Boolean(record.pin),
    inviteExpiresAt: record.invite?.expiresAt ?? null,
  }));
}

function createUser(store, name, now = Date.now()) {
  return mutate(store, (data) => {
    if (data.users.length >= MAX_USERS) throw new UserError(400, 'Víc uživatelů už přidat nejde.');
    const record = { id: `u${crypto.randomBytes(6).toString('hex')}`, name: assertName(data, name), ver: 1, createdAt: now };
    const code = newInvite(record, now);
    data.users.push(record);
    return { id: record.id, code };
  });
}

function requireUser(data, id) {
  const record = data.users.find((entry) => entry.id === id);
  if (!record) throw new UserError(404, 'Uživatel neexistuje.');
  return record;
}

/** Nová pozvánka zruší starý PIN i všechna přihlášení; fotky zůstanou. */
function reinviteUser(store, id, now = Date.now()) {
  return mutate(store, (data) => {
    const record = requireUser(data, id);
    delete record.pin;
    delete record.lockedUntil;
    record.fails = 0;
    record.ver += 1;
    return { id, code: newInvite(record, now) };
  });
}

function deleteUser(store, id) {
  return mutate(store, (data) => {
    requireUser(data, id);
    data.users = data.users.filter((entry) => entry.id !== id);
    return { id };
  });
}

function checkInvite(data, id, code, now = Date.now()) {
  const record = data.users.find((entry) => entry.id === id);
  if (!record?.invite || record.invite.expiresAt <= now || !same(sha256(code), record.invite.hash)) {
    throw new UserError(400, 'Pozvánka neplatí nebo vypršela. Požádej o novou.');
  }
  return record;
}

function acceptInvite(store, { id, code, pin, now = Date.now() }) {
  assertPin(pin);
  return mutate(store, (data) => {
    const record = checkInvite(data, id, code, now);
    record.pin = hashPin(pin);
    record.fails = 0;
    delete record.lockedUntil;
    delete record.invite;
    return { user: publicUser(id, record), ver: record.ver };
  });
}

/** Vlastní PIN správce. Odhlásí všechna ostatní zařízení včetně těch se starým společným PINem. */
async function setOwnerPin(store, { name, pin }) {
  assertPin(pin);
  return mutate(store, (data) => {
    data.owner.name = assertName(data, name, OWNER_ID);
    data.owner.pin = hashPin(pin);
    data.owner.fails = 0;
    delete data.owner.lockedUntil;
    data.owner.ver += 1;
    data.owner.legacyRevoked = true;
    return { user: publicUser(OWNER_ID, data.owner), ver: data.owner.ver };
  });
}

module.exports = {
  OWNER_ID, UserError, emptyData, keyPrefix, accountForClaims, listUsers,
  login, createUser, reinviteUser, deleteUser, checkInvite, acceptInvite, setOwnerPin,
};
