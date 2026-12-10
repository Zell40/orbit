import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getConfig } from '@/core/config';
import { useThemeStore } from '@/themes';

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

export function accountCreateUrl(nick: string): string {
  const base = (getConfig().branding.registerUrl || `${SITE_ORIGIN}/compte/creer/`).trim();
  const url = new URL(base, window.location.href);
  url.searchParams.set('embed', '1');
  const name = nick.trim();
  if (name) url.searchParams.set('username', name.slice(0, 150));
  return url.toString();
}

/** Le formulaire Django, tel quel. Le mot de passe ne sort pas de l'iframe. */
export function AccountCreateFrame({ nick }: { nick: string }) {
  const { t } = useTranslation();
  const [src] = useState(() => accountCreateUrl(nick));
  const frameRef = useRef<HTMLIFrameElement>(null);
  const theme = useThemeStore((s) => s.theme);
  const sendTheme = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage(
      { type: 'entrenous-theme', vars: orbitThemeVars() },
      SITE_ORIGIN,
    );
  }, []);
  useEffect(() => { sendTheme(); }, [theme, sendTheme]);
  useEffect(() => {
    function onMessage(ev: MessageEvent) {
      if (ev.origin !== SITE_ORIGIN) return;
      const data = ev.data as { type?: string } | null;
      if (data?.type === 'entrenous-theme-request') sendTheme();
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [sendTheme]);
  return (
    <iframe
      ref={frameRef}
      className="account-create__frame"
      src={src}
      title={t('connect.createButton')}
      referrerPolicy="origin"
      onLoad={sendTheme}
    />
  );
}

export function AccountCreateOverlay({
  nick, onClose, onCreated,
}: {
  nick: string;
  onClose: () => void;
  onCreated?: (username: string) => void;
}) {
  const { t } = useTranslation();
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    function onMessage(ev: MessageEvent) {
      if (ev.origin !== SITE_ORIGIN) return;
      const data = ev.data as { type?: string; status?: string; username?: string } | null;
      if (!data || data.type !== 'entrenous-register') return;
      const username = typeof data.username === 'string' ? data.username.trim() : '';
      if (username && (data.status === 'created' || data.status === 'parent')) onCreated?.(username);
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('message', onMessage);
    };
  }, [onClose, onCreated]);

  return (
    <div className="account-create" onClick={onClose}>
      <div className="account-create__box" role="dialog" aria-modal="true" aria-label={t('connect.createButton')} onClick={(e) => e.stopPropagation()}>
        <div className="account-create__head">
          <h2>{t('connect.createButton')}</h2>
          <button type="button" className="account-create__close" onClick={onClose} aria-label={t('faq.close')}>✕</button>
        </div>
        <AccountCreateFrame nick={nick} />
      </div>
    </div>
  );
}
