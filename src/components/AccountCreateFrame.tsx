import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getConfig } from '@/core/config';
import { useThemeStore } from '@/themes';
import { identifyNewAccount, noteConfirmEmail, rememberRegisterPassword } from '@/lib/register-identify';

const SITE_ORIGIN = 'https://ieg.entrenous.chat';
const THEME_VARS = ['--bg', '--bg-soft', '--bg-soft-2', '--ink', '--muted', '--accent', '--accent-d', '--accent-soft', '--border', '--border-2'];

function orbitThemeVars(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const vars: Record<string, string> = {};
  for (const name of THEME_VARS) {
    const value = cs.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }
  return vars;
}

export const SITE_ACCOUNT_KEY = 'entrenous-site-account';
export const ACCOUNT_TAB_KEY = 'entrenous-account-tab';

export function isPlaceholderNick(nick: string): boolean {
  const name = nick.trim();
  return !name || /^enuser\|/i.test(name) || /^guest/i.test(name);
}

export function rememberSiteAccount(username: string): string {
  const name = username.trim().slice(0, 30);
  if (!name) return '';
  try { sessionStorage.setItem(SITE_ACCOUNT_KEY, name); } catch { /* navigation privée */ }
  return name;
}

export function readSiteAccount(): string {
  try { return (sessionStorage.getItem(SITE_ACCOUNT_KEY) || '').trim().slice(0, 30); }
  catch { return ''; }
}

export function forgetSiteAccount(): void {
  try { sessionStorage.removeItem(SITE_ACCOUNT_KEY); } catch { /* navigation privée */ }
}

export function accountCreateUrl(nick: string): string {
  const base = (getConfig().branding.registerUrl || `${SITE_ORIGIN}/compte/creer/`).trim();
  const url = new URL(base, window.location.href);
  url.searchParams.set('embed', '1');
  const name = nick.trim();
  if (name && !isPlaceholderNick(name)) url.searchParams.set('username', name.slice(0, 150));
  return url.toString();
}

type RegisterMessage = { type?: string; status?: string; username?: string; password?: string; identify?: boolean };

/** Le formulaire Django. Le mot de passe ne sert qu'à l'IDENTIFY NickServ, puis il est oublié. */
export function AccountCreateFrame({
  nick, onAlready, onForm, onEmail, visible = true,
}: {
  nick: string;
  onAlready?: (username: string) => void;
  onForm?: () => void;
  /** Compte Django + Anope créés. Le second argument est le mot de passe s'il faut ouvrir la session IRC. */
  onEmail?: (username: string, password: string) => void;
  visible?: boolean;
}) {
  const { t } = useTranslation();
  const [src, setSrc] = useState('');
  const [ready, setReady] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const sawAlready = useRef(false);
  const onAlreadyRef = useRef(onAlready);
  const onFormRef = useRef(onForm);
  const onEmailRef = useRef(onEmail);
  onAlreadyRef.current = onAlready;
  onFormRef.current = onForm;
  onEmailRef.current = onEmail;
  const theme = useThemeStore((s) => s.theme);
  const sendTheme = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage(
      { type: 'entrenous-theme', vars: orbitThemeVars() },
      SITE_ORIGIN,
    );
  }, []);
  useEffect(() => { sendTheme(); }, [theme, sendTheme]);
  useLayoutEffect(() => {
    sawAlready.current = false;
    setReady(false);
    function onMessage(ev: MessageEvent) {
      if (ev.origin !== SITE_ORIGIN) return;
      const data = ev.data as RegisterMessage | null;
      if (!data) return;
      if (data.type === 'entrenous-theme-request') {
        sendTheme();
        return;
      }
      if (data.type === 'entrenous-register-cred') {
        if (typeof data.username === 'string' && typeof data.password === 'string') {
          rememberRegisterPassword(data.username, data.password);
        }
        return;
      }
      if (data.type !== 'entrenous-register') return;
      const name = typeof data.username === 'string' ? data.username : '';
      if (data.status === 'email' || data.status === 'created') {
        const shown = rememberSiteAccount(name);
        if (!shown || data.identify === false) return;
        const password = identifyNewAccount(shown);
        if (password === null) return;
        noteConfirmEmail(shown);
        onEmailRef.current?.(shown, password);
        return;
      }
      if (data.status !== 'already') return;
      const known = rememberSiteAccount(name);
      if (!known) return;
      sawAlready.current = true;
      onAlreadyRef.current?.(known);
    }
    window.addEventListener('message', onMessage);
    setSrc(accountCreateUrl(nick));
    return () => window.removeEventListener('message', onMessage);
  }, [nick, sendTheme]);
  return (
    <iframe
      ref={frameRef}
      className="account-create__frame"
      src={src || undefined}
      title={t('connect.createButton')}
      referrerPolicy="origin"
      style={visible && ready ? undefined : { display: 'none' }}
      onLoad={() => {
        if (!src) return;
        sendTheme();
        if (sawAlready.current) return;
        setReady(true);
        onFormRef.current?.();
      }}
    />
  );
}

export function AccountCreateOverlay({
  nick, onClose, onCreated,
}: {
  nick: string;
  onClose: () => void;
  onCreated?: (username: string, password?: string) => void;
}) {
  const { t } = useTranslation();
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="account-create" onClick={onClose}>
      <div className="account-create__box" role="dialog" aria-modal="true" aria-label={t('connect.createButton')} onClick={(e) => e.stopPropagation()}>
        <div className="account-create__head">
          <h2>{t('connect.createButton')}</h2>
          <button type="button" className="account-create__close" onClick={onClose} aria-label={t('faq.close')}>✕</button>
        </div>
        <AccountCreateFrame nick={nick} onEmail={(name, password) => onCreated?.(name, password)} />
      </div>
    </div>
  );
}
