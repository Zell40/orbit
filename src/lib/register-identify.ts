import { activeStore } from '@/core/networks';

export const CONFIRM_EMAIL_KEY = 'entrenous-confirm-email';

type Cred = { user: string; pass: string };
let pending: Cred | null = null;

function claim(username: string): boolean {
  const key = username.trim().toLowerCase();
  if (!key) return false;
  const win = window as Window & { __orbitIdentifiedFor?: string };
  if (win.__orbitIdentifiedFor === key) return false;
  win.__orbitIdentifiedFor = key;
  return true;
}

export function rememberRegisterPassword(username: string, password: string): void {
  const user = username.trim().slice(0, 30);
  const pass = password.replace(/[\r\n\0]/g, '');
  if (!user || !pass) return;
  pending = { user, pass };
}

export function noteConfirmEmail(username: string): void {
  const name = username.trim().slice(0, 30);
  if (!name) return;
  try { sessionStorage.setItem(CONFIRM_EMAIL_KEY, name); } catch { /* navigation privée */ }
  window.dispatchEvent(new Event('entrenous-confirm-email'));
}

/**
 * NickServ IDENTIFY si la session IRC est ouverte.
 * `null` : pas de mot de passe tout juste saisi (réouverture du formulaire).
 * `''` : IDENTIFY envoyé, ou déjà pris par l’autre écouteur.
 * Sinon : mot de passe à passer en SASL, la session n’est pas encore ouverte.
 */
export function identifyNewAccount(username: string): string | null {
  const user = username.trim().slice(0, 30);
  const pass = pending && pending.user.toLowerCase() === user.toLowerCase() ? pending.pass : '';
  pending = null;
  if (!user || !pass) return null;
  if (!claim(user)) return '';
  const state = activeStore().getState();
  if (state.status === 'registered' && state.client) {
    state.client.privmsg('NickServ', `IDENTIFY ${user} ${pass}`);
    return '';
  }
  return pass;
}
