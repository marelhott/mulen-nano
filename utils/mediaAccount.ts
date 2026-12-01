// Čí lokální data tahle stránka drží. Hodnota se čte jen při načtení: po přepnutí účtu se stránka
// načte znovu, aby se obrázky jednoho uživatele nikdy nenahrály do knihovny druhého.

export const OWNER_ACCOUNT = 'owner';
export const ACCOUNT_KEY = 'bank.account';

function readStoredAccount(): string {
  try {
    return localStorage.getItem(ACCOUNT_KEY) || OWNER_ACCOUNT;
  } catch {
    return OWNER_ACCOUNT;
  }
}

export const mediaAccount = readStoredAccount();

/** Zapíše přihlášený účet; vrátí true, když je potřeba stránku načíst znovu. */
export function switchMediaAccount(id: string): boolean {
  localStorage.setItem(ACCOUNT_KEY, id);
  return id !== mediaAccount;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  // Přihlášení jiného účtu v jiném panelu.
  window.addEventListener('storage', (event) => {
    if (event.key === ACCOUNT_KEY && readStoredAccount() !== mediaAccount) window.location.reload();
  });
}
