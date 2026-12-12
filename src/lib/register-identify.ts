import { activeStore } from '@/core/networks';
import { setActiveOwner } from '@/lib/identity-storage';
import { stripFormatting } from '@/core/store/text';

export const CONFIRM_EMAIL_KEY = 'entrenous-confirm-email';

const SITE_ORIGIN = 'https://ieg.entrenous.chat';

/** Anope log relayé par InfoReseau : la session IRC est identifiée, sans numeric 900. */
export function servicesLoginFromNotice(text: string, ourNick: string): string | null {
  const plain = stripFormatting(String(text || ''));
  const match = plain.match(/USERS:\s*([^\s!]+)![^\s]+\s+is now identified as\s+(\S+)/i);
  if (!match) return null;
  const nick = match[1].trim();
  const account = match[2].replace(/[.,;:]+$/, '').trim();
  if (!nick || !account || nick.toLowerCase() !== ourNick.trim().toLowerCase()) return null;
  return account.slice(0, 30);
}

/** Le tchat sait maintenant que cette session est identifiée à ce compte NickServ. */
export function noteIdentifiedAccount(account: string): void {
  const name = String(account || '').trim().slice(0, 30);
  if (!name || name === '*') return;
  const store = activeStore();
  const state = store.getState();
  if (!state || state.status !== 'registered') return;
  if ((state.account || '').toLowerCase() === name.toLowerCase()) return;
  store.setState({ account: name });
  setActiveOwner(name, state.nick);
  state.refreshNickRecoverOffer?.();
}

let identifyListenerInstalled = false;

export function installIdentifiedAccountListener(): void {
  if (identifyListenerInstalled || typeof window === 'undefined') return;
  identifyListenerInstalled = true;
  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.origin !== SITE_ORIGIN) return;
    const data = ev.data as { type?: string; status?: string; username?: string; identified?: boolean } | null;
    if (!data || data.type !== 'entrenous-register' || data.identified !== true) return;
    if (data.status !== 'email' && data.status !== 'created') return;
    noteIdentifiedAccount(String(data.username || ''));
  });
}

export function noteConfirmEmail(username: string): void {
  const name = username.trim().slice(0, 30);
  if (!name) return;
  try { sessionStorage.setItem(CONFIRM_EMAIL_KEY, name); } catch { /* navigation privée */ }
  window.dispatchEvent(new Event('entrenous-confirm-email'));
}
