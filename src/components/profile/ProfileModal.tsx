import { useState, useEffect, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { IRCOP_COLOR, hashHue, fmtDuration, formatUserModes } from '@/lib/format';
import { Avatar } from '../Avatar';
import { GenderBadge } from '../GenderBadge';
import { usePluginRegistry } from '@/modules/registry';
import { PluginBoundary } from '../PluginBoundary';
import { useActiveChat } from '@/core/networks';
import { findWhoisKey } from '@/core/store/helpers';
import { GENDER_COLOR, genderFromLabel, parseProfileGecos, type ProfileGecos } from '@/lib/profile-gecos';
import { fetchWpProfile, type WpProfile } from '@/platform/profile-gecos';
import { connectingPlace, isProfileInfoLine, localCountryName, operLabel, parseWhoisChannels, profileAccountFromLine, profileUrl, reputationTier } from '@/lib/whois-card';

// Which info rows take the full width — keyed by stable id (not the translated label).
const PM_WIDE_KEYS = new Set(['identifier', 'server', 'channels', 'certfp', 'info', 'country', 'umodes', 'bio', 'url']);

function siteAsl(wp: WpProfile | undefined): ProfileGecos | null {
  if (!wp?.exists) return null;
  const age = wp.age?.trim() || '';
  const city = wp.city?.trim() || '';
  const raw = wp.gender?.trim() || '';
  if (!age && !city && !raw) return null;
  const gender = raw ? genderFromLabel(raw) : 'u';
  const genderLabel = !raw ? undefined
    : gender === 'm' ? 'Homme'
    : gender === 'f' ? 'Femme'
    : gender === 'x' ? 'Autre'
    : raw;
  return {
    gender,
    ...(age ? { age } : {}),
    ...(city ? { city } : {}),
    ...(genderLabel ? { genderLabel } : {}),
  };
}

function joinedLabel(raw: string, locale: string): string {
  const d = new Date(raw.length <= 10 ? `${raw}T12:00:00` : raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
}

function coverImage(url: string | undefined): string | undefined {
  if (!url || /["'()\\\s]/.test(url)) return undefined;
  return url;
}

/* Wide horizontal profile card — pops over a blurred "nebula" of the app */
export function ProfileModal() {
  const { t, i18n } = useTranslation();
  const nick = useActiveChat((s) => s.profileUser);
  const info = useActiveChat((s) => {
    const n = s.profileUser;
    if (!n) return undefined;
    const key = findWhoisKey(s.whois, n);
    return key ? s.whois[key] : undefined;
  });
  const me = useActiveChat((s) => s.nick);
  const openQuery = useActiveChat((s) => s.openQuery);
  const setActive = useActiveChat((s) => s.setActive);
  const client = useActiveChat((s) => s.client);
  const buffers = useActiveChat((s) => s.buffers);
  const refreshUser = useActiveChat((s) => s.refreshUser);
  const close = useActiveChat((s) => s.closeProfile);
  const activeChan = useActiveChat((s) => s.active); // channel this profile was opened from (for +draft/channel-context)
  const ignored = useActiveChat((s) => s.ignored);
  const toggleIgnore = useActiveChat((s) => s.toggleIgnore);
  const reportUser = useActiveChat((s) => s.reportUser);
  const friends = useActiveChat((s) => s.friends);
  const addFriend = useActiveChat((s) => s.addFriend);
  const removeFriend = useActiveChat((s) => s.removeFriend);
  const modKick = useActiveChat((s) => s.modKick);
  const modBan = useActiveChat((s) => s.modBan);
  const modSetMode = useActiveChat((s) => s.modSetMode);
  const active = useActiveChat((s) => s.active);
  const myPrefix = useActiveChat((s) => s.buffers[s.active]?.members[s.nick]?.prefixes || s.buffers[s.active]?.members[s.nick]?.prefix || '');
  const targetMember = useActiveChat((s) => s.buffers[s.active]?.members[s.profileUser]);
  const isBot = !!(info?.bot || targetMember?.bot);
  const myUmodes = useActiveChat((s) => s.umodes);
  const userActions = usePluginRegistry((s) => s.userActions);
  const [spinning, setSpinning] = useState(false);
  const [site, setSite] = useState<WpProfile | undefined>();
  const linkedAccount = (info?.account
    || (info?.special ?? []).map(profileAccountFromLine).find(Boolean)
    || '').trim();

  useEffect(() => {
    setSite(undefined);
    if (!linkedAccount) return;
    let cancel = false;
    void fetchWpProfile(linkedAccount).then((p) => {
      if (!cancel) setSite(p && p.exists ? p : undefined);
    });
    return () => { cancel = true; };
  }, [linkedAccount]);

  const doRefresh = () => {
    setSpinning(true);
    refreshUser(nick);
    window.setTimeout(() => setSpinning(false), 700); // guaranteed-visible spin even if WHOIS is instant
  };

  useEffect(() => {
    if (!nick) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nick, close]);

  if (!nick) return null;
  const isMe = nick === me;
  const notFound = !!info?.notFound;
  const hue = hashHue(nick);
  const isIgnored = ignored.some((n) => n.toLowerCase() === nick.toLowerCase());
  const isFriend = friends.some((f) => f.toLowerCase() === nick.toLowerCase());
  const amOp = /[~&@%]/.test(myPrefix);
  const targetIsOp = /[~&@]/.test(targetMember?.prefixes || targetMember?.prefix || '');
  const canModerate = !isMe && amOp && !!targetMember && (active.startsWith('#') || active.startsWith('&'));

  // [icon, stable key id, value] — the label is translated from the key at render.
  const rows: Array<[string, string, ReactNode]> = [];
  const profileEarly = parseProfileGecos(info?.realname || targetMember?.realname);
  const siteProfile = siteAsl(site);
  if (typeof site?.friends === 'number') rows.push(['👥', 'friends', String(site.friends)]);
  if (site?.registered) rows.push(['📅', 'joined', joinedLabel(site.registered, i18n.language)]);
  // Structured age/sexe/ville is shown under the nick; keep raw GECOS only when it
  // doesn't match the EntreNous "40 - Homme - Paris" shape.
  if (info?.realname && !profileEarly) rows.push(['📝', 'realname', info.realname]);
  // draft/metadata-2 account profile — published by services from the website.
  if (info?.meta?.pronouns) rows.push(['🗣️', 'pronouns', info.meta.pronouns]);
  if (info?.meta?.bio) rows.push(['📖', 'bio', info.meta.bio]);
  if (info?.meta?.timezone) rows.push(['🕰️', 'timezone', info.meta.timezone]);
  if (info?.meta?.url) rows.push(['🔗', 'url',
    <a className="pm-link" href={info.meta.url} target="_blank" rel="noopener noreferrer nofollow">{info.meta.url}</a>]);
  if (info?.user || info?.host) rows.push(['🪪', 'identifier', `${info?.user ?? '?'}@${info?.host ?? '?'}`]);
  if (info?.server) rows.push(['🛰️', 'server', info.server + (info.serverInfo ? ` · ${info.serverInfo}` : '')]);
  if (info?.channels) {
    const tags = parseWhoisChannels(info.channels);
    const openChan = (name: string) => {
      const already = Object.values(buffers).some((b) => b.isChannel && b.joined && b.name.toLowerCase() === name.toLowerCase());
      if (!already) client?.join(name);
      setActive(name, { keepProfile: true });
    };
    rows.push(['#️⃣', 'channels', tags.length
      ? <span className="pm-chans">{tags.map((c) => (
          <button type="button" className={`pm-chantag pm-chantag--${c.cls}`} key={`${c.mark}${c.name}`}
            title={t('whois.openChannel', { chan: c.name })}
            onClick={() => openChan(c.name)}>
            {c.mark ? <span className={`role-${c.cls}`}>{c.mark}</span> : null}{c.name}
          </button>
        ))}</span>
      : info.channels]);
  }
  if (info?.signon) rows.push(['🕓', 'signon', new Date(info.signon * 1000).toLocaleString()]);
  if (info?.idle != null) rows.push(['💤', 'idle', fmtDuration(info.idle)]);
  if (info?.secure) rows.push(['🔒', 'connection', t('whois.secureTls')]);
  const shownModes = info?.modes || (isMe ? myUmodes : '');
  if (shownModes) rows.push(['⚙️', 'umodes', formatUserModes(shownModes)]);
  if (info?.certfp) rows.push(['🔑', 'certfp', <code className="pm-fp">{info.certfp}</code>]);
  if (info?.asn) {
    const num = info.asn.replace(/^AS/i, '');
    rows.push(['🌐', 'asn', /^\d+$/.test(num) ? t('whois.asnValue', { asn: num }) : t('whois.asnUnknown')]);
  }
  const seenInfo = new Set<string>();
  let sawScore = false;
  let sawGroups = false;
  let sawCountry = false;
  let sawVerified = false;
  for (const line of info?.special ?? []) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '*' || isProfileInfoLine(trimmed)) continue;
    const place = connectingPlace(trimmed);
    const verif = trimmed.match(/verified\s+(\S+)\s+account\s*\(([^)]+)\)/i);
    const groups = trimmed.match(/security groups?:?\s*(.+)/i);
    const score = trimmed.match(/score:?\s*([\d.]+)/i);
    if (place) {
      if (sawCountry) continue;
      sawCountry = true;
      rows.push(['🌍', 'country', place === 'unknown'
        ? t('whois.connectingUnknown')
        : t('whois.connectingFrom', { country: localCountryName(place) })]);
    } else if (verif) {
      if (sawVerified) continue;
      sawVerified = true;
      rows.push(['✅', 'verified',
        <span className="pm-verif"><span className="pm-check pm-check--inline">✓</span>{verif[2]}<span className="pm-verif__net"> · {verif[1]}</span></span>]);
    } else if (groups) {
      if (sawGroups) continue;
      sawGroups = true;
      rows.push(['🛡️', 'groups',
        <span className="pm-groups">{groups[1].split(/[\s,]+/).filter(Boolean).map((g) => <span className="pm-grouptag" key={g}>{g}</span>)}</span>]);
    } else if (score) {
      if (sawScore) continue;
      sawScore = true;
      const n = Number(score[1]);
      const tier = reputationTier(Number.isFinite(n) ? n : 0);
      rows.push(['📊', 'score',
        <span className={`pm-rep pm-rep--${tier}`}>{t(`whois.reputation${tier[0].toUpperCase()}${tier.slice(1)}`)}<span className="pm-rep__n">({score[1]})</span></span>]);
    } else {
      const key = trimmed.toLowerCase();
      if (seenInfo.has(key)) continue;
      seenInfo.add(key);
      rows.push(['ℹ️', 'info', trimmed]);
    }
  }

  const profileAccount = info?.account
    || (info?.special ?? []).map(profileAccountFromLine).find(Boolean)
    || '';
  const statusText = info?.offline ? t('whois.offline') : info?.away ? t('whois.away') : t('whois.online');
  const statusKey = !info?.offline && !info?.away ? 'on' : 'away';
  const chCount = info?.channels?.trim() ? info.channels.trim().split(/\s+/).length : null;
  const profile = profileEarly || siteProfile;
  const genderColor = profile?.genderLabel ? GENDER_COLOR[profile.gender] : undefined;
  const banner = coverImage(site?.cover);
  const operKind = info?.oper ? operLabel(info.operLine) : undefined;
  const operTip = operKind ? t(operKind.key, { name: operKind.name || '' }) : '';
  const photo = site?.avatar || info?.meta?.avatar;

  return (
    <div className="pm-backdrop" onClick={close}>
      <div className="pm-neb pm-neb--1" /><div className="pm-neb pm-neb--2" />
      <div className="pm-card" style={{
        ['--hue' as string]: String(hue),
        ...(genderColor ? { ['--gender' as string]: genderColor, boxShadow: `0 0 0 2px color-mix(in srgb, ${genderColor} 35%, transparent), var(--shadow-pop, 0 20px 50px rgba(0,0,0,.35))` } : {}),
      } as CSSProperties} onClick={(e) => e.stopPropagation()}>
        <button className="pm-x" onClick={close} aria-label={t('profile.close')}>✕</button>
        {notFound ? (
          <>
            <div className="pm-cover"><span className="pm-cover__glow" /></div>
            <div className="pm-hero pm-hero--missing">
              <div className="pm-avwrap">
                <span className="pm-avring" />
                <Avatar nick={nick} size={92} />
              </div>
              <div className="pm-id">
                <div className="pm-name">{nick}</div>
                <p className="pm-notfound">{t('whois.notFound')}</p>
              </div>
            </div>
          </>
        ) : (
          <>
        <div className={`pm-cover${banner ? ' pm-cover--photo' : ''}`} style={banner
          ? { backgroundImage: `url("${banner}")`, backgroundSize: 'cover', backgroundPosition: 'center' }
          : (genderColor ? { background: `linear-gradient(135deg, color-mix(in srgb, ${genderColor} 55%, transparent), transparent 70%)` } : undefined)}>
          <span className="pm-cover__glow" />
        </div>
        <div className="pm-hero">
        <div className="pm-avwrap">
          <span className="pm-avring" style={genderColor ? { boxShadow: `0 0 0 3px ${genderColor}` } : undefined} />
          <Avatar nick={nick} size={92} account={info?.account} url={photo} ring={genderColor} bot={isBot} />
          <span className={`pm-presence pm-presence--${statusKey}`} />
          {profile?.genderLabel && <span className="pm-gender"><GenderBadge gender={profile.gender} size="md" /></span>}
        </div>
        <div className="pm-id">
          <div className="pm-name" style={info?.oper ? { color: IRCOP_COLOR } : genderColor ? { color: genderColor } : undefined}>
            {info?.nick || nick}
            {info?.account && <span className="pm-check" title={t('whois.registeredTitle', { account: info.account })}>✓</span>}
            {info?.oper && (
              <span className="pm-oper" title={operTip} aria-label={operTip}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.2 4.5 5.2v6.2c0 4.6 3.1 8.2 7.5 9.6 4.4-1.4 7.5-5 7.5-9.6V5.2L12 2.2z"/></svg>
              </span>
            )}
          </div>
          <div className="pm-handle">{info?.loading && !info?.user ? t('whois.loading') : (info?.account ? `@${info.account}` : t('whois.visitor'))}</div>
          {profile && (profile.age || profile.genderLabel || profile.city) && (
            <div className="pm-profile-gecos">
              {profile.age && <span>{profile.age} ans</span>}
              {profile.genderLabel && <span>{profile.genderLabel}</span>}
              {profile.city && <span>{profile.city}</span>}
            </div>
          )}
          {site?.about && <p className="pm-quote">{site.about}</p>}
        </div>
        </div>

        {(info?.bot || info?.away) && (
          <div className="pm-meta">
            {info?.bot && (
              <div className="pm-badges">
                <span className="pm-badge pm-badge--bot">🤖 BOT</span>
              </div>
            )}
            {info?.away && <div className="pm-away">💤 {info.away}</div>}
          </div>
        )}

        <div className="pm-stats">
          <div className="pm-stat">
            <span className="pm-stat__val"><i className={`pm-dot pm-dot--${statusKey}`} />{statusText}</span>
            <span className="pm-stat__key">{t('whois.statStatus')}</span>
          </div>
          <div className="pm-stat">
            <span className="pm-stat__val">{chCount ?? '—'}</span>
            <span className="pm-stat__key">{t('whois.statCommon')}</span>
          </div>
          <div className="pm-stat">
            <span className="pm-stat__val">{info?.secure ? '🔒' : info?.loading ? '…' : '—'}</span>
            <span className="pm-stat__key">{info?.secure ? t('whois.statSecure') : t('whois.connection')}</span>
          </div>
        </div>

        {(!isMe || profileAccount) && (
          <div className="pm-actions">
            {!isMe && <button className="pm-btn pm-btn--primary" onClick={() => { openQuery(nick, activeChan.startsWith('#') ? activeChan : undefined); close(); }}>💬 {t('whois.dm')}</button>}
            {profileAccount && (
              <a className="pm-btn" href={profileUrl(profileAccount)} target="_blank" rel="noopener noreferrer">{t('whois.viewProfile')}</a>
            )}
            {!isMe && <button className={`pm-btn pm-btn--icon ${spinning ? 'is-spinning' : ''}`} onClick={doRefresh} disabled={spinning} title={t('profile.refresh')} aria-label={t('profile.refresh')}><span className="pm-spin">↻</span></button>}
          </div>
        )}

        {!isMe && (
          <div className="pm-modrow">
            <button className={`pm-chip ${isFriend ? 'is-on' : ''}`} onClick={() => isFriend ? removeFriend(nick) : addFriend(nick)}>
              {isFriend ? `⭐ ${t('whois.friend')}` : `☆ ${t('whois.friendAdd')}`}
            </button>
            <button className={`pm-chip ${isIgnored ? 'is-on' : ''}`} onClick={() => toggleIgnore(nick)}>
              {isIgnored ? `🔔 ${t('whois.unignore')}` : `🔕 ${t('whois.ignore')}`}
            </button>
            <button className="pm-chip pm-chip--warn" onClick={() => { reportUser(nick); close(); }}>🚩 {t('whois.report')}</button>
          </div>
        )}

        {!isMe && userActions.length > 0 && (
          <div className="pm-modrow">
            {userActions.map((a) => <PluginBoundary key={a.id} render={() => a.render({ nick, close })} label="user_action" />)}
          </div>
        )}

        {canModerate && (
          <div className="pm-modrow pm-modrow--ops">
            <span className="pm-modrow__lbl">🛡 {t('whois.moderation')}</span>
            <div className="pm-modbtns">
              <button className="pm-chip" onClick={() => modKick(nick)}>👢 {t('whois.kick')}</button>
              <button className="pm-chip pm-chip--warn" onClick={() => modBan(nick)}>🚫 {t('whois.ban')}</button>
              <button className="pm-chip" onClick={() => modSetMode(nick, 'o', !targetIsOp)}>{targetIsOp ? `➖ ${t('whois.opRemove')}` : `➕ ${t('whois.opAdd')}`}</button>
              <button className="pm-chip" onClick={() => modSetMode(nick, 'v', true)}>🔊 {t('whois.voice')}</button>
            </div>
          </div>
        )}

        <div className="pm-info">
          {rows.length > 0 && <div className="pm-section">{t('whois.section')}</div>}
          {info?.loading && rows.length === 0 && (
            <div className="pm-skeleton"><i /><i /><i /></div>
          )}
          {rows.map(([icon, k, v], i) => (
            <div className={`pm-row ${PM_WIDE_KEYS.has(k) ? 'pm-row--wide' : ''} ${k === 'channels' ? 'pm-row--top' : ''}`} key={`${k}-${i}`}>
              <span className="pm-row__ic">{icon}</span>
              <div className="pm-row__txt">
                <div className="pm-row__k">{t('whois.' + k)}</div>
                <div className="pm-row__v">{v}</div>
              </div>
            </div>
          ))}
          {!info?.loading && rows.length === 0 && <div className="pm-empty">{t('profile.noInfo')}</div>}
        </div>
          </>
        )}
      </div>
    </div>
  );
}
