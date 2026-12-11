export const CONFIRM_EMAIL_KEY = 'entrenous-confirm-email';

export function noteConfirmEmail(username: string): void {
  const name = username.trim().slice(0, 30);
  if (!name) return;
  try { sessionStorage.setItem(CONFIRM_EMAIL_KEY, name); } catch { /* navigation privée */ }
  window.dispatchEvent(new Event('entrenous-confirm-email'));
}
