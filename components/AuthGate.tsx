import React, { useCallback, useEffect, useState } from 'react';
import { accountOverview, BANK_AUTH_EVENT, bankLogin, bankStatus, hasBankToken, type BankStatus, type Invite } from '../services/bankService';
import { BankGate } from './BankScreen';
import { InviteGate } from './AccountScreens';

/** Pozvánka je v části adresy za `#`, takže se neposílá na server ani do jeho záznamů. */
function readInvite(): Invite | null {
  const match = window.location.hash.match(/^#invite=(u[0-9a-f]{12})\.([A-Za-z0-9_-]{10,64})$/);
  return match ? { id: match[1], code: match[2] } : null;
}

/** Bez přihlášení se aplikace vůbec nevykreslí. Data a placená volání dál hlídá server. */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const [authed, setAuthed] = useState(hasBankToken);
  const [invite, setInvite] = useState(readInvite);
  const [status, setStatus] = useState<BankStatus | null>(null);
  const [error, setError] = useState('');

  const clearInvite = useCallback(() => {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    setInvite(null);
  }, []);

  useEffect(() => {
    const auth = () => setAuthed(hasBankToken());
    const hash = () => setInvite(readInvite());
    window.addEventListener(BANK_AUTH_EVENT, auth);
    window.addEventListener('hashchange', hash);
    // Odvolané přihlášení server odmítne a klient se odhlásí; výpadek spojení neodhlašuje.
    if (hasBankToken()) accountOverview().catch(() => undefined);
    return () => {
      window.removeEventListener(BANK_AUTH_EVENT, auth);
      window.removeEventListener('hashchange', hash);
    };
  }, []);

  const needsLogin = !authed && !invite;
  useEffect(() => {
    if (!needsLogin) return;
    bankStatus().then(setStatus, () => setStatus({ configured: false, missing: ['/api/bank'] }));
  }, [needsLogin]);

  // Lokální vývoj bez nakonfigurovaného serveru zůstává použitelný.
  const open = (authed && !invite) || (import.meta.env.DEV && status?.configured === false);
  if (open) return <>{children}</>;

  return (
    <main className="fixed inset-0 flex overflow-y-auto bg-[var(--bg-elevated)] text-[var(--text-primary)]">
      {invite ? <InviteGate invite={invite} onAccepted={clearInvite} onCancel={clearInvite} /> : (
        <BankGate
          status={status}
          error={error}
          onLogin={async (name, pin) => {
            try {
              await bankLogin(name, pin);
              setError('');
            } catch (failure) {
              setError(failure instanceof Error ? failure.message : 'Přihlášení selhalo.');
            }
          }}
        />
      )}
    </main>
  );
}
