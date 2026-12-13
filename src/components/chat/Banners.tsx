import { useEffect, useState } from 'react';
import { mphistoryModuleLoaded } from '@/core/irc/caps';
import { canon, isPseudoBuffer } from '@/core/store/context';
import { useTranslation } from 'react-i18next';
import { getConfig } from '@/core/config';
import { activeStore, useActiveChat } from '@/core/networks';
import { alistCanInvite, fetchNickServAlist, sendChanServInvite } from '@/core/store/nickserv-info';
import { matchingVisualGames, usePluginRegistry } from '@/modules/registry';
import { saveDirectReconnect, siteLoginHref, armLeaveWithoutPrompt } from '@/core/direct-reconnect';
import { clearResume } from '@/core/resume';
import { CONFIRM_EMAIL_KEY } from '@/lib/register-identify';

/** Channels still open in this session, the active window first. */
function openChannelNames(): string[] {
  const s = activeStore().getState();
  const names = s.order
    .filter((k) => s.buffers[k]?.isChannel && s.buffers[k]?.joined)
    .map((k) => s.buffers[k].name);
  const { active } = s;
  if (active && !names.some((c) => c.toLowerCase() === active.toLowerCase())) {
    names.unshift(s.buffers[active]?.name || active);
  }
  return names;
}

/** Après une inscription depuis le tchat : le lien e-mail confirme encore NickServ. */
export function ConfirmEmailBanner() {
  const { t } = useTranslation();
  const [nick, setNick] = useState('');
  useEffect(() => {
    const read = () => {
      try { setNick((sessionStorage.getItem(CONFIRM_EMAIL_KEY) || '').trim()); }
      catch { setNick(''); }
    };
    read();
    window.addEventListener('entrenous-confirm-email', read);
    return () => window.removeEventListener('entrenous-confirm-email', read);
  }, []);
  if (!nick) return null;
  const close = () => {
    try { sessionStorage.removeItem(CONFIRM_EMAIL_KEY); } catch { /* navigation privée */ }
    setNick('');
  };
  return (
    <div className="guestprompt" role="dialog" aria-labelledby="confirm-email-title" aria-describedby="confirm-email-desc">
      <button type="button" className="guestprompt__x" onClick={close} aria-label={t('modals.closeButton')}>✕</button>
      <h2 id="confirm-email-title" className="guestprompt__title">{t('banners.confirmEmailTitle')}</h2>
      <svg className="guestprompt__mail" viewBox="0 0 72 72" aria-hidden="true">
        <rect x="8" y="16" width="56" height="40" rx="8" fill="var(--accent-soft, #e8f0ff)" stroke="var(--accent)" strokeWidth="2.5" />
        <path d="M10 20 L36 40 L62 20" fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinejoin="round" />
      </svg>
      <p id="confirm-email-desc" className="guestprompt__txt">{t('banners.confirmEmailBody')}</p>
      <p className="guestprompt__txt">{t('banners.confirmEmailThanks')}</p>
      <div className="guestprompt__actions">
        <button type="button" className="guestprompt__primary" onClick={close}>{t('banners.confirmEmailClose')}</button>
      </div>
    </div>
  );
}

/** SASL ok but nick held by a ghost — manual NickServ RECOVER (never auto). */
export function NickRecoverPrompt() {
  const { t } = useTranslation();
  const offer = useActiveChat((s) => s.nickRecoverOffer);
  const account = useActiveChat((s) => s.account);
  const nick = useActiveChat((s) => s.nick);
  const confirm = useActiveChat((s) => s.confirmNickRecover);
  const dismiss = useActiveChat((s) => s.dismissNickRecover);
  // Success: keep the popup ~10s then close (user can dismiss sooner).
  useEffect(() => {
    if (!offer?.done || offer.dismissed) return;
    const tmr = window.setTimeout(() => dismiss(), 10_000);
    return () => window.clearTimeout(tmr);
  }, [offer?.done, offer?.dismissed, dismiss]);
  if (!offer || offer.dismissed || !account) return null;
  const target = offer.target;
  const done = !!offer.done;
  return (
    <div className="guestprompt" role="dialog" aria-labelledby="nick-recover-title" aria-describedby="nick-recover-desc">
      <button type="button" className="guestprompt__x" onClick={dismiss} disabled={offer.pending && !done}
        aria-label={t('modals.closeButton')}>✕</button>
      <h2 id="nick-recover-title" className="guestprompt__title">
        {done ? t('banners.nickRecoverDoneTitle') : t('banners.nickRecoverTitle')}
      </h2>
      <p id="nick-recover-desc" className="guestprompt__txt">
        {done
          ? t('banners.nickRecoverDoneBody', { nick: target })
          : t('banners.nickRecoverBody', { account, nick: target, current: nick })}
      </p>
      {done ? (
        <div className="guestprompt__actions">
          <button type="button" className="guestprompt__primary" onClick={dismiss}>
            {t('banners.nickRecoverClose')}
          </button>
        </div>
      ) : (
        <>
          <div className="guestprompt__actions">
            <button
              type="button"
              className={`guestprompt__primary${offer.pending ? ' is-busy' : ''}`}
              disabled={offer.pending}
              aria-busy={offer.pending || undefined}
              onClick={() => confirm()}
            >
              {offer.pending ? <span className="guestprompt__spin" aria-hidden /> : null}
              {offer.pending ? t('banners.nickRecoverPending') : t('banners.nickRecoverAction')}
            </button>
          </div>
          <button type="button" className="guestprompt__later" onClick={dismiss} disabled={offer.pending}>
            {t('banners.nickRecoverLater')}
          </button>
        </>
      )}
    </div>
  );
}

export function ReconnectBanner() {
  const { t } = useTranslation();
  const status = useActiveChat((s) => s.status);
  const reconnectIn = useActiveChat((s) => s.reconnectIn);
  const serverError = useActiveChat((s) => s.serverError);
  const nick = useActiveChat((s) => s.nick);
  if (status === 'registered') return null;
  // A failed SASL ends the session for good — the client stops reconnecting on
  // purpose rather than landing a member in an unauthenticated session. Saying
  // "reconnecting…" here would be a lie, so name what happened and offer the way
  // back in: signing in again is what re-issues the keycard.
  if (status === 'sasl-failed') {
    const signIn = () => {
      const loginUrl = (getConfig().branding.loginUrl || '').trim();
      armLeaveWithoutPrompt();
      if (loginUrl) location.assign(siteLoginHref(loginUrl, { nick, channels: openChannelNames() }));
      else location.reload();
    };
    return (
      <div className="reconnect-banner reconnect-banner--dead" role="alert">
        <span className="reconnect-banner__dot" /> {t('banners.sessionExpired')}
        <button type="button" className="reconnect-banner__act" onClick={signIn}>
          {t('banners.sessionExpiredAction')}
        </button>
      </div>
    );
  }
  const label = status === 'connecting' ? t('banners.reconnecting')
    : reconnectIn > 0 ? t('banners.lostRetry', { n: reconnectIn })
    : t('banners.lostReconnecting');
  const why = (serverError || '').trim();
  return (
    <div className="reconnect-banner">
      <span className="reconnect-banner__dot" /> {label}{why ? ` — ${why}` : ''}
    </div>
  );
}

// Shown when the server kicks or bans us from a salon — the salon is already
// closed and gone from the list at this point; this is the heads-up. Rejoining
// is only offered for a kick (a ban would just refuse the join again).
export function KickToast() {
  const { t } = useTranslation();
  const kicked = useActiveChat((s) => s.kicked);
  const dismiss = useActiveChat((s) => s.dismissKick);
  const rejoin = useActiveChat((s) => s.rejoinKicked);
  useEffect(() => {
    if (!kicked || kicked.kind === 'moderated') return;
    const timer = setTimeout(dismiss, 12000); // auto-dismiss after a while
    return () => clearTimeout(timer);
  }, [kicked, dismiss]);
  // Moderated (+m) uses ModeratedModal instead of this toast.
  if (!kicked || kicked.kind === 'moderated') return null;
  const { kind, channel, by, reason } = kicked;
  const title =
    kind === 'kick' ? t('banners.kickedTitle', { channel })
    : kind === 'ban' ? t('banners.bannedTitle', { channel })
    : t('banners.restrictedTitle', { channel });
  const sub =
    kind === 'kick' ? t('banners.kickedBy', { by }) + (reason ? ` — « ${reason} »` : '')
    : kind === 'ban' ? t('banners.banRefused')
    : t('banners.restrictedBody');
  const tone = kind === 'mute' ? 'restricted' : kind;
  return (
    <div className={`kicktoast kicktoast--${tone}`} role="alert">
      <span className="kicktoast__badge" aria-hidden>
        {kind === 'kick' ? (
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M4 14h7l2-3 3 1 4-2v8H4z" /><path d="M9 14V8a2 2 0 0 1 2-2h1" /></svg>
        ) : (
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M8 12h8" /></svg>
        )}
      </span>
      <div className="kicktoast__body">
        <strong>{title}</strong>
        <span className="kicktoast__sub">{sub}</span>
      </div>
      {kind === 'kick' && <button className="kicktoast__rejoin" onClick={rejoin}>{t('banners.rejoin')}</button>}
      <button className="kicktoast__close" onClick={dismiss} aria-label={t('profile.close')}>×</button>
    </div>
  );
}

export function FriendToast() {
  const { t } = useTranslation();
  const notice = useActiveChat((s) => s.friendNotice);
  const dismiss = useActiveChat((s) => s.dismissFriendNotice);
  const openQuery = useActiveChat((s) => s.openQuery);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(dismiss, 8000);
    return () => clearTimeout(timer);
  }, [notice, dismiss]);
  if (!notice) return null;
  const body = notice.where === 'site'
    ? t('banners.friendOnlineSite', { nick: notice.nick })
    : t('banners.friendOnlineChat', { nick: notice.nick });
  return (
    <div className="kicktoast kicktoast--friend" role="status">
      <span className="kicktoast__badge" aria-hidden>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="9" cy="8" r="3.1" />
          <path d="M3.8 18.4c.9-2.6 2.8-4 5.2-4s4.3 1.4 5.2 4" />
          <path d="M16 8.2h4M18 6.2v4" />
        </svg>
      </span>
      <div className="kicktoast__body">
        <strong>{t('banners.friendOnlineTitle')}</strong>
        <span className="kicktoast__sub">{body}</span>
      </div>
      <button
        className="kicktoast__rejoin"
        onClick={() => { openQuery(notice.nick); dismiss(); }}
      >
        {t('banners.friendOnlineOpen')}
      </button>
      <button className="kicktoast__close" onClick={dismiss} aria-label={t('profile.close')}>×</button>
    </div>
  );
}

/** Centered popup when NickServ sends an important notice (nick change, ghost, etc.). */
export function NickServAlert() {
  const { t } = useTranslation();
  const alert = useActiveChat((s) => s.nickServAlert);
  const dismiss = useActiveChat((s) => s.dismissNickServAlert);
  const openStatus = useActiveChat((s) => s.openStatusFromNickServAlert);
  if (!alert) return null;
  return (
    <div className="servalert" role="alertdialog" aria-labelledby="servalert-title" aria-describedby="servalert-desc">
      <button type="button" className="servalert__x" onClick={dismiss} aria-label={t('modals.closeButton')}>×</button>
      <div className="servalert__ic" aria-hidden>✉️</div>
      <h2 id="servalert-title" className="servalert__title">{t('banners.nickServTitle', { from: alert.from })}</h2>
      <p id="servalert-desc" className="servalert__txt">{alert.text}</p>
      <div className="servalert__actions">
        <button type="button" className="servalert__primary" onClick={openStatus}>{t('banners.nickServViewStatus')}</button>
        <button type="button" className="servalert__secondary" onClick={dismiss}>{t('banners.nickServDismiss')}</button>
      </div>
    </div>
  );
}

const BOUNCER_GAME_DISMISS = 'orbit-bouncer-game-dismiss:';

/** In-channel notice: TAGMSG game HUDs don't work through ZNC. */
export function BouncerVisualBanner() {
  const { t } = useTranslation();
  const viaBouncer = useActiveChat((s) => s.viaBouncer);
  const status = useActiveChat((s) => s.status);
  const active = useActiveChat((s) => s.active);
  const nick = useActiveChat((s) => s.nick);
  const isChannel = useActiveChat((s) => !!s.buffers[s.active]?.isChannel);
  const channelName = useActiveChat((s) => s.buffers[s.active]?.name || s.active);
  const games = usePluginRegistry((s) => s.visualGames);
  const [dismissed, setDismissed] = useState(false);

  const matched = viaBouncer && isChannel ? matchingVisualGames(games, channelName) : [];
  const labels = [...new Set(matched.map((g) => g.label))];
  const game = labels.join(' · ');

  useEffect(() => {
    if (!active) { setDismissed(false); return; }
    try { setDismissed(sessionStorage.getItem(BOUNCER_GAME_DISMISS + active) === '1'); }
    catch { setDismissed(false); }
  }, [active]);

  if (!viaBouncer || status !== 'registered' || !matched.length || dismissed) return null;

  const dismiss = () => {
    try { sessionStorage.setItem(BOUNCER_GAME_DISMISS + active, '1'); } catch { /* ignore */ }
    setDismissed(true);
  };

  const reconnectDirect = () => {
    const s = activeStore().getState();
    const channels = openChannelNames();
    const chans = channels.length ? channels : [active];
    clearResume();
    const loginUrl = (getConfig().branding.loginUrl || '').trim();
    if (loginUrl) {
      armLeaveWithoutPrompt();
      s.client?.disconnect();
      location.assign(siteLoginHref(loginUrl, { nick, channels: chans }));
      return;
    }
    saveDirectReconnect(nick, chans);
    s.client?.disconnect();
    location.reload();
  };

  return (
    <div className="bouncer-game" role="alert">
      <svg className="bouncer-game__icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"
        stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
        <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
      </svg>
      <div className="bouncer-game__txt">
        <strong className="bouncer-game__title">{t('banners.bouncerGameTitle')}</strong>
        <p className="bouncer-game__body">{t('banners.bouncerGameBody', { game: game || '…' })}</p>
      </div>
      <div className="bouncer-game__actions">
        <button type="button" className="bouncer-game__go" onClick={reconnectDirect}>
          {t('banners.bouncerGameReconnect')}
        </button>
        <button type="button" className="bouncer-game__later" onClick={dismiss}>
          {t('banners.bouncerGameLater')}
        </button>
      </div>
    </div>
  );
}

/** In-channel card when JOIN was refused (banned / +l / +i / +O / …). */
export function JoinDeniedPanel() {
  const { t } = useTranslation();
  const denied = useActiveChat((s) => s.buffers[s.active]?.joinDenied);
  const closeBuffer = useActiveChat((s) => s.closeBuffer);
  const setActive = useActiveChat((s) => s.setActive);
  const client = useActiveChat((s) => s.client);
  const account = useActiveChat((s) => s.account);
  const nick = useActiveChat((s) => s.nick);
  const name = useActiveChat((s) => s.buffers[s.active]?.name || s.active);
  const [canInvite, setCanInvite] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);

  useEffect(() => {
    setCanInvite(false);
    if (!denied || denied.reasonKey !== 'invite' || !account) return;
    let cancelled = false;
    void fetchNickServAlist(account, nick).then((list) => {
      if (cancelled || !list) return;
      const row = list.find((r) => r.channel.toLowerCase() === name.toLowerCase());
      setCanInvite(!!row && alistCanInvite(row.access));
    });
    return () => { cancelled = true; };
  }, [denied, account, nick, name]);

  if (!denied) return null;
  const reason = t(`joinDenied.${denied.reasonKey}`);
  const redirectTo = denied.redirectTo;
  const goTo = redirectTo || denied.suggested;
  return (
    <div className="join-denied" role="alertdialog" aria-labelledby="join-denied-title" aria-describedby="join-denied-reason">
      <div className="join-denied__card">
        <h2 id="join-denied-title" className="join-denied__title">{t('joinDenied.title')}</h2>
        <p id="join-denied-reason" className="join-denied__reason">
          {reason}
          {denied.flag ? <span className="join-denied__flag">{denied.flag}</span> : null}
        </p>
        {redirectTo ? <p className="join-denied__redirect">{t('joinDenied.redirected', { channel: redirectTo })}</p> : null}
        <div className="join-denied__acts">
          {canInvite ? (
            <button
              type="button"
              className="join-denied__invite"
              disabled={inviteBusy}
              onClick={() => {
                if (!client || inviteBusy) return;
                setInviteBusy(true);
                sendChanServInvite(client, name);
                window.setTimeout(() => setInviteBusy(false), 1200);
              }}
            >
              {t('joinDenied.inviteCs')}
            </button>
          ) : null}
          <button type="button" className="join-denied__close" onClick={() => {
            closeBuffer(name);
            if (!goTo) return;
            if (!redirectTo) client?.join(goTo);
            setActive(goTo);
          }}>
            {goTo ? t('joinDenied.closeToRedirect', { channel: goTo }) : t('joinDenied.close')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Ask before closing a PM that still has server-replayed history. */
export function PmHistoryClosePrompt() {
  const { t } = useTranslation();
  const offer = useActiveChat((s) => s.pmHistoryClose);
  const connected = useActiveChat((s) => s.status === 'registered' && !!s.account && mphistoryModuleLoaded(s.client));
  const finish = useActiveChat((s) => s.finishPmHistoryClose);
  const dismiss = useActiveChat((s) => s.dismissPmHistoryClose);
  if (!connected || !offer) return null;
  const nick = offer.nick;
  return (
    <div className="guestprompt" role="dialog" aria-labelledby="pmhist-close-title" aria-describedby="pmhist-close-desc">
      <button type="button" className="guestprompt__x" onClick={dismiss} aria-label={t('modals.closeButton')}>✕</button>
      <h2 id="pmhist-close-title" className="guestprompt__title">{t('banners.pmHistoryCloseTitle')}</h2>
      <p id="pmhist-close-desc" className="guestprompt__txt">{t('banners.pmHistoryCloseBody', { nick })}</p>
      <div className="guestprompt__actions">
        <button type="button" className="guestprompt__primary" onClick={() => finish(true)}>
          {t('banners.pmHistoryCloseYes')}
        </button>
      </div>
      <button type="button" className="guestprompt__later" onClick={() => finish(false)}>
        {t('banners.pmHistoryCloseNo')}
      </button>
    </div>
  );
}

/** Confirm, then acknowledge, MPHISTORY CLEAR * from Settings → Server. */
export function PmHistoryClearAllPrompt() {
  const { t } = useTranslation();
  const offer = useActiveChat((s) => s.pmHistoryClearAll);
  const connected = useActiveChat((s) => s.status === 'registered' && !!s.account && mphistoryModuleLoaded(s.client));
  const confirm = useActiveChat((s) => s.confirmClearAllPmHistory);
  const dismiss = useActiveChat((s) => s.dismissClearAllPmHistory);
  if (!connected || !offer) return null;
  if (offer.phase === 'done') {
    return (
      <div className="guestprompt" role="dialog" aria-labelledby="pmhist-all-done-title" aria-describedby="pmhist-all-done-desc">
        <button type="button" className="guestprompt__x" onClick={dismiss} aria-label={t('modals.closeButton')}>✕</button>
        <h2 id="pmhist-all-done-title" className="guestprompt__title">{t('banners.pmHistoryClearAllDoneTitle')}</h2>
        <p id="pmhist-all-done-desc" className="guestprompt__txt">
          {offer.n === 0
            ? t('banners.pmHistoryClearAllDoneEmpty')
            : t('banners.pmHistoryClearAllDoneBody', { count: offer.n })}
        </p>
        <div className="guestprompt__actions">
          <button type="button" className="guestprompt__primary" onClick={dismiss}>
            {t('banners.pmHistoryClearAllClose')}
          </button>
        </div>
      </div>
    );
  }
  const pending = offer.phase === 'pending';
  return (
    <div className="guestprompt" role="dialog" aria-labelledby="pmhist-all-title" aria-describedby="pmhist-all-desc">
      <button type="button" className="guestprompt__x" onClick={dismiss} disabled={pending} aria-label={t('modals.closeButton')}>✕</button>
      <h2 id="pmhist-all-title" className="guestprompt__title">{t('banners.pmHistoryClearAllTitle')}</h2>
      <p id="pmhist-all-desc" className="guestprompt__txt">{t('banners.pmHistoryClearAllBody')}</p>
      <div className="guestprompt__actions">
        <button
          type="button"
          className={`guestprompt__primary guestprompt__primary--danger${pending ? ' is-busy' : ''}`}
          disabled={pending}
          aria-busy={pending || undefined}
          onClick={() => confirm()}
        >
          {pending ? <span className="guestprompt__spin" aria-hidden /> : null}
          {pending ? t('banners.pmHistoryClearAllPending') : t('banners.pmHistoryClearAllYes')}
        </button>
      </div>
      <button type="button" className="guestprompt__later" onClick={dismiss} disabled={pending}>
        {t('banners.pmHistoryCancel')}
      </button>
    </div>
  );
}

/** Shown in a PM once ircv3_mphistory_v2 has replayed stored lines into it. */
export function PmHistoryBar() {
  const { t } = useTranslation();
  const connected = useActiveChat((s) => s.status === 'registered' && !!s.account && mphistoryModuleLoaded(s.client));
  const name = useActiveChat((s) => {
    const b = s.buffers[s.active];
    if (!b || b.isChannel || isPseudoBuffer(s.active) || !b.mphistoryReplay) return '';
    return b.name;
  });
  const clearPmHistory = useActiveChat((s) => s.clearPmHistory);
  const pending = useActiveChat((s) => {
    const b = s.buffers[s.active];
    return !!(b && s.pmHistoryClearing[canon(b.name)]);
  });
  const [ask, setAsk] = useState(false);
  useEffect(() => { if (!pending) setAsk(false); }, [name, pending]);
  if (!connected || !name) return null;
  const send = () => {
    if (pending) return;
    setAsk(true);
    clearPmHistory(name);
  };
  return (
    <div className="pmhist" role="status">
      <span className="pmhist__txt">
        {(ask || pending) ? t('banners.pmHistoryConfirm', { nick: name }) : t('banners.pmHistory')}
      </span>
      <span className="pmhist__actions">
        {(ask || pending) ? (
          <>
            <button type="button" className={`pmhist__btn pmhist__btn--danger${pending ? ' is-busy' : ''}`}
              disabled={pending} aria-busy={pending || undefined} onClick={send}>
              {pending ? <span className="pmhist__spin" aria-hidden /> : null}
              {pending ? t('banners.pmHistoryClearAllPending') : t('banners.pmHistoryDo')}
            </button>
            <button type="button" className="pmhist__btn" disabled={pending} onClick={() => setAsk(false)}>
              {t('banners.pmHistoryCancel')}
            </button>
          </>
        ) : (
          <button type="button" className="pmhist__btn pmhist__btn--danger" onClick={() => setAsk(true)}>
            {t('banners.pmHistoryClear')}
          </button>
        )}
      </span>
    </div>
  );
}
