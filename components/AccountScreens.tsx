import React, { useCallback, useEffect, useState } from 'react';
import {
  acceptInvite, accountOverview, bankLogout, createUser, deleteUser, inviteInfo, listUsers, reinviteUser, setOwnerPin,
  type BankAccount, type Invite, type ManagedUser,
} from '../services/bankService';
import type { ToastType } from './Toast';

const PIN_PATTERN = /^\d{6,12}$/;
const message = (error: unknown) => (error instanceof Error ? error.message : 'Akce se nepodařila.');
const inviteLink = (invite: Invite) => `${window.location.origin}/#invite=${invite.id}.${invite.code}`;

function pinProblem(pin: string, repeat: string): string {
  if (!PIN_PATTERN.test(pin)) return 'PIN musí mít 6 až 12 číslic.';
  return pin === repeat ? '' : 'PINy se neshodují.';
}

function PinFields(props: { pin: string; repeat: string; onPin: (value: string) => void; onRepeat: (value: string) => void }) {
  return <>
    <label className="mn-field"><span>Nový PIN (6 až 12 číslic)</span>
      <input type="password" inputMode="numeric" maxLength={12} autoComplete="new-password" value={props.pin} onChange={(e) => props.onPin(e.target.value)} />
    </label>
    <label className="mn-field"><span>Nový PIN znovu</span>
      <input type="password" inputMode="numeric" maxLength={12} autoComplete="new-password" value={props.repeat} onChange={(e) => props.onRepeat(e.target.value)} />
    </label>
  </>;
}

export function InviteGate(props: { invite: Invite; onAccepted: () => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [invalid, setInvalid] = useState('');
  const [error, setError] = useState('');
  const [pin, setPin] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const { id, code } = props.invite;

  useEffect(() => {
    let cancelled = false;
    setName(''); setInvalid('');
    inviteInfo({ id, code }).then((info) => { if (!cancelled) setName(info.name); }, (failure) => { if (!cancelled) setInvalid(message(failure)); });
    return () => { cancelled = true; };
  }, [id, code]);

  if (invalid) return <div className="m-auto w-full max-w-xs space-y-5 p-6">
    <p role="alert" className="mn-field-error">{invalid}</p>
    <button type="button" className="mn-quiet-button" onClick={props.onCancel}>Přejít na přihlášení</button>
  </div>;
  if (!name) return <p role="status" className="m-auto text-sm text-[var(--text-secondary)]">Ověřuji pozvánku…</p>;

  return <form className="m-auto w-full max-w-xs space-y-5 overflow-y-auto p-6" onSubmit={async (event) => {
    event.preventDefault();
    const problem = pinProblem(pin, repeat);
    if (problem) { setError(problem); return; }
    setBusy(true); setError('');
    try { await acceptInvite(props.invite, pin, props.onAccepted); }
    catch (failure) { setError(message(failure)); setBusy(false); }
  }}>
    <div className="space-y-2">
      <h2 className="mn-account-title">Vítej, {name}</h2>
      <p className="text-sm text-[var(--text-secondary)]">Nastav si PIN. Příště se přihlásíš jménem „{name}“ a tímto PINem.</p>
    </div>
    <input type="text" autoComplete="username" value={name} readOnly hidden />
    <PinFields pin={pin} repeat={repeat} onPin={setPin} onRepeat={setRepeat} />
    {error && <p role="alert" className="mn-field-error">{error}</p>}
    <button type="submit" disabled={busy || !pin || !repeat} className="mn-action-primary">{busy ? 'Ukládám…' : 'Nastavit PIN'}</button>
  </form>;
}

function InviteLink(props: { name: string; invite: Invite; onToast: (toast: { message: string; type: ToastType }) => void }) {
  const link = inviteLink(props.invite);
  return <div role="status" className="space-y-3 rounded-lg border border-[var(--accent)] p-4">
    <p className="text-sm">Pošli tento odkaz uživateli <strong>{props.name}</strong>. Platí 7 dní, funguje jen jednou a znovu se nezobrazí.</p>
    <label className="mn-field"><span>Odkaz s pozvánkou</span><input readOnly value={link} onFocus={(e) => e.target.select()} /></label>
    <button type="button" className="mn-quiet-button" onClick={() => void navigator.clipboard.writeText(link).then(
      () => props.onToast({ message: 'Odkaz je zkopírovaný.', type: 'success' }),
      () => props.onToast({ message: 'Zkopíruj odkaz ručně z pole.', type: 'warning' }),
    )}>Zkopírovat odkaz</button>
  </div>;
}

function UserManagement(props: { onToast: (toast: { message: string; type: ToastType }) => void }) {
  const [users, setUsers] = useState<ManagedUser[] | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [shared, setShared] = useState<{ name: string; invite: Invite } | null>(null);

  const reload = useCallback(async () => setUsers(await listUsers()), []);
  useEffect(() => { reload().catch((failure) => setError(message(failure))); }, [reload]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await work(); await reload(); }
    catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  };

  return <section aria-labelledby="mn-users-title" className="space-y-4">
    <div className="space-y-1">
      <h3 id="mn-users-title" className="text-base font-bold">Uživatelé</h3>
      <p className="text-sm text-[var(--text-secondary)]">Každý má vlastní knihovnu a výsledky. Generují z tvých klíčů na serveru.</p>
    </div>
    <form className="flex items-end gap-3" onSubmit={(event) => {
      event.preventDefault();
      const wanted = name.trim();
      void run(async () => { const invite = await createUser(wanted); setShared({ name: wanted, invite }); setName(''); });
    }}>
      <label className="mn-field min-w-0 flex-1"><span>Jméno nového uživatele</span><input value={name} maxLength={30} autoComplete="off" onChange={(e) => setName(e.target.value)} /></label>
      <button type="submit" className="mn-quiet-button" disabled={busy || name.trim().length < 2}>Přidat</button>
    </form>
    {error && <p role="alert" className="mn-field-error">{error}</p>}
    {shared && <InviteLink name={shared.name} invite={shared.invite} onToast={props.onToast} />}
    {!users ? !error && <p role="status" className="text-sm text-[var(--text-secondary)]">Načítám uživatele…</p>
      : !users.length ? <p className="text-sm text-[var(--text-secondary)]">Zatím tu nikdo další není.</p>
      : <ul className="divide-y divide-[var(--border-color)]">{users.map((user) => <li key={user.id} className="flex flex-wrap items-center gap-3 py-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{user.name}</p>
          <p className="text-xs text-[var(--text-secondary)]">{user.ready ? 'Má nastavený PIN' : user.inviteExpiresAt && user.inviteExpiresAt > Date.now() ? `Pozvánka platí do ${new Date(user.inviteExpiresAt).toLocaleDateString('cs-CZ')}` : 'Pozvánka vypršela'}</p>
        </div>
        <button type="button" className="mn-quiet-button" disabled={busy} aria-label={`Nový odkaz pro ${user.name}`} onClick={() => {
          if (!window.confirm(`Vytvořit nový odkaz pro ${user.name}? Starý PIN přestane platit a odhlásí se na všech zařízeních. Fotky zůstanou.`)) return;
          void run(async () => { setShared({ name: user.name, invite: await reinviteUser(user.id) }); });
        }}>Nový odkaz</button>
        <button type="button" className="mn-quiet-button" disabled={busy} aria-label={`Odebrat uživatele ${user.name}`} onClick={() => {
          if (!window.confirm(`Odebrat uživatele ${user.name}? Ztratí přístup. Jeho soubory v úložišti se nesmažou, ale v aplikaci je už neotevřeš.`)) return;
          void run(async () => { await deleteUser(user.id); setShared(null); });
        }}>Odebrat</button>
      </li>)}</ul>}
  </section>;
}

function OwnerPin(props: { account: BankAccount; pinSet: boolean; onSaved: () => void; onToast: (toast: { message: string; type: ToastType }) => void }) {
  const [name, setName] = useState(props.account.name);
  const [pin, setPin] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  return <form className="max-w-xs space-y-4" onSubmit={async (event) => {
    event.preventDefault();
    const problem = pinProblem(pin, repeat);
    if (problem) { setError(problem); return; }
    if (!window.confirm('Uložit nový PIN? Všechna ostatní zařízení se odhlásí.')) return;
    setBusy(true); setError('');
    try {
      await setOwnerPin(name, pin);
      setPin(''); setRepeat('');
      props.onSaved();
      props.onToast({ message: 'Nový PIN je uložený. Ostatní zařízení jsou odhlášená.', type: 'success' });
    } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  }}>
    <h3 className="text-base font-bold">{props.pinSet ? 'Změnit můj PIN' : 'Nastav si vlastní PIN'}</h3>
    <p className="text-sm text-[var(--text-secondary)]">{props.pinSet
      ? 'Po uložení se všechna ostatní zařízení odhlásí.'
      : 'Dokud ho nenastavíš, platí starý společný PIN a zařízení, která se jím přihlásila, vidí tvoji knihovnu. Uložením je odhlásíš.'}</p>
    <label className="mn-field"><span>Moje přihlašovací jméno</span><input value={name} maxLength={30} autoComplete="username" onChange={(e) => setName(e.target.value)} /></label>
    <PinFields pin={pin} repeat={repeat} onPin={setPin} onRepeat={setRepeat} />
    {error && <p role="alert" className="mn-field-error">{error}</p>}
    <button type="submit" className="mn-action-primary" disabled={busy || !pin || !repeat}>{busy ? 'Ukládám…' : 'Uložit PIN'}</button>
  </form>;
}

export function AccountPanel(props: { onToast: (toast: { message: string; type: ToastType }) => void }) {
  const [overview, setOverview] = useState<{ user: BankAccount; ownerPinSet: boolean } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    setError('');
    accountOverview().then(setOverview, (failure) => setError(message(failure)));
  }, []);
  useEffect(load, [load]);

  if (error) return <div className="m-auto space-y-4 p-6"><p role="alert" className="mn-field-error">{error}</p><button type="button" className="mn-quiet-button" onClick={load}>Zkusit znovu</button></div>;
  if (!overview) return <p role="status" className="m-auto text-sm text-[var(--text-secondary)]">Načítám účet…</p>;
  const owner = overview.user.role === 'owner';

  return <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-8 custom-scrollbar">
    <div className="mx-auto max-w-3xl space-y-8">
      <div className="flex flex-wrap items-center gap-4 border-b border-[var(--border-color)] pb-5">
        <div className="min-w-0 flex-1">
          <h2 className="mn-account-title truncate">{overview.user.name}</h2>
          <p className="text-sm text-[var(--text-secondary)]">{owner ? 'Správce' : 'Uživatel'}</p>
        </div>
        <button type="button" className="mn-quiet-button" onClick={bankLogout}>Odhlásit</button>
      </div>
      {owner && <div className="grid gap-10 md:grid-cols-2">
        <OwnerPin account={overview.user} pinSet={overview.ownerPinSet} onSaved={load} onToast={props.onToast} />
        {/* Dokud platí starý společný PIN, přidávání uživatelů by nedávalo oddělený přístup. */}
        {overview.ownerPinSet ? <UserManagement onToast={props.onToast} /> : <p className="text-sm text-[var(--text-secondary)]">Uživatele přidáš hned po nastavení vlastního PINu.</p>}
      </div>}
    </div>
  </div>;
}
