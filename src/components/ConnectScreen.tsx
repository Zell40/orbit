import { useState, useEffect, useRef, type FormEvent } from 'react';
import { escapeHtml } from '../lib/escape';
import { useTranslation } from 'react-i18next';

import { getConfig, pluginListed } from '../core/config';
import { aslFieldOk, aslGate } from '../lib/asl-gate';
import { LANGS, setLang } from '../core/i18n';
import { useActiveChat } from '../core/networks';
import { passkeySupported } from '../core/irc/webauthn';
import { formatProfileGecos } from '../lib/profile-gecos';
import { fetchProfileGecos } from '../platform/profile-gecos';
import { bouncerConnectOpts, loadBouncerPrefs, saveBouncerSession, zncPass } from '../core/bouncer';
import { peekDirectReconnect, clearDirectReconnect } from '../core/direct-reconnect';
import { loadResume } from '../core/resume';
import { usePhoneUi } from '../ui/phone-ui';
import { AccountCreateOverlay } from './AccountCreateFrame';

/** Merge ?query and a hash that was accidentally created by an unencoded `#` in `channel=#salon`. */
function queryBag(): URLSearchParams {
  const p = new URLSearchParams(window.location.search);
  const raw = window.location.hash.replace(/^#/, '');
  if (!raw.includes('&') && !raw.includes('=')) return p;
  const amp = raw.indexOf('&');
  const head = amp === -1 ? raw : raw.slice(0, amp);
  const rest = amp === -1 ? '' : raw.slice(amp + 1);
  if (head && !head.includes('=') && !p.get('channel')) {
    p.set('channel', head.startsWith('#') ? head : `#${head}`);
  }
  new URLSearchParams(rest).forEach((v, k) => {
    if (!p.get(k)) p.set(k, v);
  });
  return p;
}

function param(name: string, fallback: string): string {
  return queryBag().get(name) ?? fallback;
}

/** WordPress handoff uses `sexe=H|F|A` (and sometimes `ville`); the join form uses f/h/a. */
function paramSex(): string {
  const raw = param('sex', param('sexe', '')).trim().toLowerCase();
  if (raw === 'f' || raw === 'femme' || raw === 'female') return 'f';
  if (raw === 'h' || raw === 'm' || raw === 'homme' || raw === 'male') return 'h';
  if (raw === 'a' || raw === 'x' || raw === 'autre' || raw === 'other') return 'a';
  return '';
}

// Ambient chatter for the live-room preview (decorative — aria-hidden, timestamps
// included; no impersonation of real users). Warm, French, IRC-shaped: rendered as
// a genuine transcript (mono nick/timestamp, occasional join line), not chat bubbles.
type Line = { who: string; hue: number; text: string; react?: string; sys?: boolean };
// Names/colours/reactions stay in code; message text is localised (connect.ambient.N)
// so the preview speaks the visitor's language.
const POOL_META: { who: string; hue: number; react?: string }[] = [
  { who: 'Marina', hue: 8 },
  { who: 'Lucas', hue: 205 },
  { who: 'Inès', hue: 322, react: '❤️' },
  { who: 'Théo', hue: 150 },
  { who: 'Jade', hue: 265 },
  { who: 'Naël', hue: 32 },
  { who: 'Sofia', hue: 188, react: '😂' },
  { who: 'Hugo', hue: 96 },
  { who: 'Léa', hue: 340 },
  { who: 'Adam', hue: 228 },
  { who: 'Camille', hue: 50 },
  { who: 'Yanis', hue: 170 },
  { who: 'Manon', hue: 300 },
  { who: 'Eliott', hue: 120 },
];

function fmtClock(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// One "next line" generator shared by the initial batch and the live stream, so
// both follow the exact same rules. `who` and `text` are independent counters:
// coupling them to a single index (e.g. deriving both from one `i % N`) skews
// which ambient line shows up whenever the two moduli's cycles interact, making
// some lines repeat far more than others — keeping them apart guarantees every
// ambient text is seen once per full pass through the pool.
function makeLineGen(t: (key: string, opts?: Record<string, unknown>) => string) {
  let step = 0;
  let textIdx = 0;
  return (): Line => {
    const who = POOL_META[step % POOL_META.length];
    const isJoin = step > 0 && step % 4 === 3;
    step += 1;
    if (isJoin) return { ...who, text: '', sys: true };
    const text = t(`connect.ambient.${textIdx % 14}`);
    textIdx += 1;
    return { ...who, text };
  };
}

// Isolated so the streaming interval never re-renders the join form.
function LiveFeed({ chan }: { chan: string }) {
  const { t } = useTranslation();
  // Build the initial batch with a local counter, never a ref (refs must not be
  // read during render) — and hand the ref its starting value from that same
  // state, so live ticking continues the clock forward instead of jumping back
  // to "now" the moment the first streamed line lands.
  const INITIAL = 10;
  const [seed] = useState(() => {
    const gen = makeLineGen(t);
    let clock = new Date();
    const items = Array.from({ length: INITIAL }, (_, i) => {
      clock = new Date(clock.getTime() + (60_000 + Math.random() * 90_000));
      return { ...gen(), id: i, at: fmtClock(clock) };
    });
    return { items, clock };
  });
  const [msgs, setMsgs] = useState(() => seed.items);
  const [typing, setTyping] = useState('');
  const nextId = useRef(INITIAL);
  const clock = useRef(seed.clock);

  useEffect(() => {
    let alive = true;
    let toMsg = 0;
    let toNext = 0;
    const gen = makeLineGen(t);
    // Fast-forward the generator's internal counters past what the initial
    // batch already consumed, so streaming continues the same sequence rather
    // than restarting it (which would repeat the first few lines verbatim).
    for (let i = 0; i < INITIAL; i++) gen();
    const stamp = () => {
      clock.current = new Date(clock.current.getTime() + (60_000 + Math.random() * 90_000));
      return fmtClock(clock.current);
    };
    const step = () => {
      const next = gen();
      if (!next.sys) setTyping(next.who);
      const id = nextId.current;
      toMsg = window.setTimeout(() => {
        if (!alive) return;
        setTyping('');
        // Keep a CONSTANT number of lines so the stream's height never changes
        // (drop the oldest, append the newest) — this alone stops the feed from
        // re-centering and shifting the layout on every tick (CLS).
        setMsgs((m) => [...m.slice(1), { ...next, id, at: stamp() }]);
        nextId.current += 1;
        toNext = window.setTimeout(step, 1500 + Math.random() * 900);
      }, next.sys ? 150 : 850);
    };
    const start = window.setTimeout(step, 1200);
    return () => { alive = false; clearTimeout(start); clearTimeout(toMsg); clearTimeout(toNext); };
  }, []);

  return (
    <aside className="cfeed" aria-hidden="true">
      <div className="cfeed__head">
        <span className="cfeed__tag">{chan}</span>
        <span className="cfeed__count"><i />{t('connect.live')}</span>
      </div>
      <div className="cfeed__stream">
        {msgs.map((m, i) => {
          // Fixed slots keyed by index → the nodes never move (no per-line CLS);
          // only the newest line is keyed by id so it still plays the entrance
          // animation as it rolls in.
          const key = i === msgs.length - 1 ? `n${m.id}` : `s${i}`;
          return m.sys ? (
            <div className="ctx ctx--sys" key={key}>
              <span className="ctx__t">{m.at}</span>
              <span>{t('connect.joinLine', { who: m.who, chan })}</span>
            </div>
          ) : (
            <div className="ctx" key={key}>
              <span className="ctx__t">{m.at}</span>
              <span className="ctx__nick" style={{ color: `hsl(${m.hue},60%,52%)` }}>{m.who}</span>
              <span className="ctx__txt">{m.text}{m.react && <span className="ctx__react">{m.react}</span>}</span>
            </div>
          );
        })}
        <div className="ccursor">
          {typing && <span>{t('connect.typing', { who: typing })}</span>}
          <span className="ccursor__blink" />
        </div>
      </div>
    </aside>
  );
}

// Aide / FAQ — a polished in-app help overlay reachable from the welcome. `focus`
// pre-opens one entry (e.g. "register" or "forgot" from the welcome links). The
// Q&A text lives in the `faq.*` locale keys; answers carry trusted inline markup.
const FAQ_IDS = ['register', 'forgot', 'free', 'noaccount', 'taken', 'privacy', 'mobile', 'bouncer', 'what'];
function FaqOverlay({ focus, onClose }: { focus: string; onClose: () => void }) {
  const { t } = useTranslation();
  const cfg = getConfig();
  const site = cfg.branding.url.replace(/^https?:\/\//, '');
  const [open, setOpen] = useState(focus);
  const vars = { name: escapeHtml(cfg.branding.name), site: escapeHtml(site), url: escapeHtml(cfg.branding.url), project: escapeHtml(cfg.branding.projectUrl) };
  return (
    <div className="cfaq-scrim" onClick={onClose}>
      <div className="cfaq" role="dialog" aria-label={t('faq.aria')} onClick={(e) => e.stopPropagation()}>
        <div className="cfaq__head">
          <span className="ic"><img src={cfg.branding.icon} alt="" /></span>
          <h2>{t('faq.title')}</h2>
          <button className="cfaq__close" onClick={onClose} aria-label={t('faq.close')}>✕</button>
        </div>
        <div className="cfaq__body">
          {FAQ_IDS.filter((id) => {
            if (!cfg.features.register && (id === 'register' || id === 'forgot')) return false;
            if (id === 'bouncer' && !cfg.features.bouncer) return false;
            return true;
          }).map((id) => (
            <div className={`cfaq__item ${open === id ? 'is-open' : ''}`} key={id}>
              <button className="cfaq__q" onClick={() => setOpen(open === id ? '' : id)}>
                {t(`faq.${id}.q`, vars)}<span className="chev">›</span>
              </button>
              <div className="cfaq__a" dangerouslySetInnerHTML={{ __html: t(`faq.${id}.a`, vars) }} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// Password recovery — a self-contained 3-step overlay for logged-out users:
// account+email → e-mailed code → new password ×2. Talks to the same-origin
// Django endpoints (accounts/api/recover/*); on success it hands the account +
// new password back so the connect screen can log the user straight in. The
// password lives only in local state and is wiped the instant it's submitted.
async function recoverApi(step: string, body: Record<string, string>): Promise<{ status?: string; token?: string; message?: string; code?: string }> {
  const r = await fetch(`/accounts/api/recover/${step}/`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    cache: 'no-store', body: JSON.stringify(body),
  });
  return r.json();
}

function RecoverOverlay({ onClose, onRecovered }: { onClose: () => void; onRecovered: (account: string, password: string) => void }) {
  const { t } = useTranslation();
  const [step, setStep] = useState<'start' | 'code' | 'reset'>('start');
  const [account, setAccount] = useState('');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const [pw1, setPw1] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const run = (fn: () => Promise<void>) => { setErr(''); setBusy(true); fn().catch(() => setErr(t('recover.errNet'))).finally(() => setBusy(false)); };

  const doStart = (e: FormEvent) => { e.preventDefault(); if (!account.trim() || !email.trim()) return; run(async () => {
    await recoverApi('start', { account: account.trim(), email: email.trim() });
    setStep('code');   // always advance — the reply is deliberately generic
  }); };
  const doCode = (e: FormEvent) => { e.preventDefault(); if (code.trim().length < 4) return; run(async () => {
    const res = await recoverApi('verify', { account: account.trim(), code: code.trim() });
    if (res.status === 'ok' && res.token) { setToken(res.token); setStep('reset'); }
    else setErr(t('recover.errCode'));
  }); };
  const doReset = (e: FormEvent) => { e.preventDefault();
    if (pw1.length < 8) { setErr(t('recover.errWeak')); return; }
    if (pw1 !== pw2) { setErr(t('recover.errMatch')); return; }
    run(async () => {
      const res = await recoverApi('reset', { account: account.trim(), token, password: pw1 });
      if (res.status === 'ok') { const acc = account.trim(), pw = pw1; setPw1(''); setPw2(''); onRecovered(acc, pw); }
      else setErr(res.message || t('recover.errCode'));
    });
  };

  return (
    <div className="cfaq-scrim" onClick={onClose}>
      <div className="crec" role="dialog" aria-label={t('recover.title')} onClick={(e) => e.stopPropagation()}>
        <div className="crec__head">
          <h2>{t('recover.title')}</h2>
          <button className="cfaq__close" onClick={onClose} aria-label={t('faq.close')}>✕</button>
        </div>
        <ol className="crec__steps" aria-hidden="true">
          {['start', 'code', 'reset'].map((s, i) => (
            <li key={s} className={step === s ? 'is-on' : (['start', 'code', 'reset'].indexOf(step) > i ? 'is-done' : '')}>{i + 1}</li>
          ))}
        </ol>

        {step === 'start' && (
          <form className="crec__body" onSubmit={doStart}>
            <p className="crec__lead">{t('recover.startLead')}</p>
            <input className="crec__in" autoFocus autoComplete="username" value={account}
              placeholder={t('recover.account')} aria-label={t('recover.account')} onChange={(e) => setAccount(e.target.value)} />
            <input className="crec__in" type="email" autoComplete="email" value={email}
              placeholder={t('recover.email')} aria-label={t('recover.email')} onChange={(e) => setEmail(e.target.value)} />
            {err && <div className="crec__err">{err}</div>}
            <button className="crec__go" type="submit" disabled={busy || !account.trim() || !email.trim()}>
              {busy ? <span className="cjoin__sendspin" /> : t('recover.sendCode')}
            </button>
          </form>
        )}

        {step === 'code' && (
          <form className="crec__body" onSubmit={doCode}>
            <p className="crec__lead">{t('recover.codeLead')}</p>
            <input className="crec__in crec__in--code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus
              value={code} placeholder="••••••" aria-label={t('recover.code')} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
            {err && <div className="crec__err">{err}</div>}
            <button className="crec__go" type="submit" disabled={busy || code.trim().length < 4}>
              {busy ? <span className="cjoin__sendspin" /> : t('recover.verify')}
            </button>
            <button type="button" className="crec__link" onClick={() => { setErr(''); setStep('start'); }}>{t('recover.resend')}</button>
          </form>
        )}

        {step === 'reset' && (
          <form className="crec__body" onSubmit={doReset}>
            <p className="crec__lead">{t('recover.resetLead')}</p>
            <input className="crec__in" type="password" autoComplete="new-password" autoFocus value={pw1}
              placeholder={t('recover.newPassword')} aria-label={t('recover.newPassword')} onChange={(e) => setPw1(e.target.value)} />
            <input className="crec__in" type="password" autoComplete="new-password" value={pw2}
              placeholder={t('recover.confirmPassword')} aria-label={t('recover.confirmPassword')} onChange={(e) => setPw2(e.target.value)} />
            {err && <div className="crec__err">{err}</div>}
            <button className="crec__go" type="submit" disabled={busy || !pw1 || !pw2}>
              {busy ? <span className="cjoin__sendspin" /> : t('recover.finish')}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export function ConnectScreen() {
  const { t, i18n } = useTranslation();
  const cfg = getConfig();
  const phone = usePhoneUi();
  const [faq, setFaq] = useState<string | null>(null);
  const [recover, setRecover] = useState(false);
  const [create, setCreate] = useState(false);
  const connect = useActiveChat((s) => s.connect);
  const status = useActiveChat((s) => s.status);
  const connectFail = useActiveChat((s) => s.connectFail);
  const serverError = useActiveChat((s) => s.serverError);
  const bouncerPrefs = loadBouncerPrefs();
  const lastResume = loadResume();
  const directPref = peekDirectReconnect();
  const [nick, setNick] = useState(param('nick', directPref?.nick || lastResume?.nick || bouncerPrefs?.nick || ''));
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const pwRef = useRef<HTMLInputElement>(null);
  const [profileBusy, setProfileBusy] = useState(false);
  const [viaBouncer, setViaBouncer] = useState(
    !directPref && (param('bouncer', '') === '1' || (!!cfg.features.bouncer && lastResume?.bouncer === true)),
  );
  const [bouncerPass, setBouncerPass] = useState('');
  const [bouncerUser, setBouncerUser] = useState(param('znc_user', ''));
  // The channel(s) to join — a comma-separated list, e.g. "#rencontre,#taverne"
  // (the first is the active/primary one). Prefilled from the URL ?channel= param
  // or config, but editable on the form so the user picks where they land.
  // A bouncer already holds the channels — leave empty to attach without JOIN.
  const [chanField, setChanField] = useState(
    param('channel', directPref?.channels.length
      ? directPref.channels.join(',')
      : (viaBouncer ? '' : cfg.startup.channels.join(','))),
  );
  useEffect(() => { if (directPref) clearDirectReconnect(); }, []);
  useEffect(() => {
    if (showPw && !viaBouncer) pwRef.current?.focus();
  }, [showPw, viaBouncer]);
  const parseChannels = (raw: string) =>
    raw.split(',').map((c) => c.trim()).filter(Boolean)
      .map((c) => (c.startsWith('#') || c.startsWith('&') ? c : `#${c}`));
  const chan = parseChannels(chanField)[0] || cfg.startup.channels[0];
  const suggestions = cfg.startup.suggestions?.length ? cfg.startup.suggestions : cfg.startup.channels;

  // Optional "meet-people" lobby: sex/age/city ride in the realname (shown in
  // WHOIS and on join), and the intent picks which room you land in. The whole
  // block only shows when the deployment configures startup.intents.
  const intents = cfg.startup.intents;
  const [sex, setSex] = useState(paramSex());
  const [age, setAge] = useState(param('age', ''));
  const [city, setCity] = useState(param('city', param('ville', '')));
  const [intent, setIntent] = useState('');
  const [aslTried, setAslTried] = useState(false);
  const intentChans = (i: 'chat' | 'love' | 'play') =>
    (intents?.[i]?.length ? intents[i]! : cfg.startup.channels);
  function pickIntent(i: 'chat' | 'love' | 'play') {
    setIntent(i);
    setChanField(intentChans(i).join(','));
  }
  function realname(): string | undefined {
    // EntreNous GECOS: "40 - Homme - Paris". “Non indiqué” is stored as Autre (A).
    if (sex === 'f' || sex === 'h' || sex === 'a') {
      return formatProfileGecos(age, sex === 'f' ? 'F' : sex === 'h' ? 'H' : 'A', city);
    }
    return undefined;
  }

  const connecting = status === 'connecting' || profileBusy;
  const canBouncer = cfg.features.bouncer && !!(cfg.server.bouncerUrl || '').trim();
  const bouncerReady = bouncerPass.trim().length > 0;
  const aslOn = pluginListed('orbit-asl');
  const showAsl = aslOn || !!intents;
  const aslFields = { sex, age, city };
  // Identified login (NickServ password / passkey): WP profile_gecos fills
  // âge/genre/ville before USER — don't block on the guest ASL fields.
  const identifying = password.trim().length > 0;
  const aslBlock = (!viaBouncer && aslOn && !identifying && !showPw) ? aslGate(cfg.asl, aslFields) : null;
  const aslOk = aslFieldOk(cfg.asl, aslFields);
  const aslMinAge = aslOn && Number(cfg.asl?.minAge) > 0 ? Number(cfg.asl?.minAge) : 13;
  // EntreNous: under 17 is parental. The callerid group is already in the live
  // config, so the gate holds even before asl.parentalUnder is deployed.
  const rawUnder = cfg.asl?.parentalUnder;
  const parentalUnder = typeof rawUnder === 'number' ? rawUnder : (cfg.callerid?.group ? 17 : 0);
  const ageN = parseInt(String(age).trim(), 10);
  const parentalAge = parentalUnder > 0 && Number.isFinite(ageN) && ageN < parentalUnder;
  // Guest or bouncer: no NickServ/passkey login. Password in the field is a services login.
  const guestParental = !viaBouncer && showAsl && !identifying && !showPw && parentalAge;
  const bouncerParental = viaBouncer && parentalAge && !identifying;
  const aslHint = aslBlock === 'gender' ? t('connect.aslNeedGender')
    : aslBlock === 'age' ? t('connect.aslNeedAge')
      : aslBlock === 'city' ? t('connect.aslNeedCity')
        : aslBlock === 'minAge' ? t('connect.aslMinAge', { n: aslMinAge })
          : aslBlock === 'parentalAccount' ? t('connect.parentalAccount')
            : '';
  const parentalStop = guestParental || bouncerParental || aslBlock === 'parentalAccount';
  const blockHint = (aslBlock && aslBlock !== 'parentalAccount')
    ? aslHint
    : (parentalStop ? t('connect.parentalAccount') : '');
  const nickReady = nick.trim().length >= 2 && (!viaBouncer || bouncerReady);
  const wantAuto = param('autoconnect', param('autoconnect', '')) === '1';
  const autoOnce = useRef(false);
  useEffect(() => {
    if (autoOnce.current || !wantAuto || viaBouncer || connecting) return;
    if (!nickReady || aslBlock || parentalStop) {
      if (aslBlock || parentalStop) setAslTried(true);
      return;
    }
    autoOnce.current = true;
    go();
  });
  function aslMark(ok: boolean, required: boolean): string {
    if (!aslOn || viaBouncer) return '';
    if (ok) return ' is-ok';
    if (required && aslTried) return ' is-bad';
    return '';
  }
  const statusErrors: Record<string, string> = {
    error: t('connect.error_error'),
    closed: t('connect.error_closed'),
    'sasl-failed': t('connect.error_sasl'),
  };
  // Prefer sticky connectFail (survives closed-after-sasl) then live server ERROR text.
  const connectErrorText = (connectFail?.message || serverError || statusErrors[status] || '').trim();

  // Passkey sign-in is offered only when the deployment enables it AND the browser
  // supports WebAuthn; the server must also advertise SASL WEBAUTHN (checked live at
  // CAP time — if it doesn't, the connection just proceeds unauthenticated).
  const canPasskey = !viaBouncer && cfg.features.passkeySasl && passkeySupported();

  function toggleBouncer() {
    if (viaBouncer) {
      setViaBouncer(false);
      if (!chanField.trim()) setChanField(cfg.startup.channels.join(','));
    } else {
      setViaBouncer(true);
      setChanField('');
      setShowPw(false);
      setBouncerUser((u) => u.trim() || nick.trim());
    }
  }

  async function go(passkey = false) {
    if (!nickReady || connecting) return;
    if (showPw && !identifying && !passkey) return;
    if (!passkey && (aslBlock || parentalStop)) { setAslTried(true); return; }
    const channels = parseChannels(chanField);
    if (viaBouncer) {
      const url = (cfg.server.bouncerUrl || '').trim();
      const nk = nick.trim();
      const zncUser = (bouncerUser.trim() || nk);
      const serverPassword = zncPass(zncUser, '', bouncerPass);
      saveBouncerSession(url, nk, serverPassword);
      connect(bouncerConnectOpts({
        url,
        nick: nk,
        serverPassword,
        channels,
        realname: realname(),
      }));
      return;
    }
    if (!channels.length) channels.push(...cfg.startup.channels);
    const nk = nick.trim();
    let rn = (passkey || identifying) ? undefined : realname();
    if (passkey || identifying) {
      setProfileBusy(true);
      try {
        rn = await fetchProfileGecos(nk);
      } finally {
        setProfileBusy(false);
      }
    }
    // Same identity as the parked resume → reopen its PM windows.
    const resumeQueries = (() => {
      if (!lastResume?.queries?.length) return undefined;
      const fold = (s: string) => s.toLowerCase();
      const ids = [lastResume.nick, lastResume.account].filter(Boolean).map(fold);
      if (!ids.includes(fold(nk))) return undefined;
      return lastResume.queries;
    })();
    connect({
      url: cfg.server.url,
      nick: nk,
      realname: rn,
      password: passkey ? undefined : (password || undefined),
      passkey: passkey || undefined,
      ...(passkey || identifying ? { saslAuthzid: nk } : {}),
      channels,
      ...(resumeQueries ? { queries: resumeQueries } : {}),
    });
    // Drop ?nick=&channel=&age=… so Jitsi external_api.js (which JSON.parse()s
    // the parent query string) does not treat a nick like "zerfrf" as JSON.
    try { history.replaceState(null, '', window.location.pathname); } catch { /* ignore */ }
  }

  return (
    <div className={`connect${phone ? ' connect--app' : ''}`}>
      <div className="clang">
        <select aria-label={t('settings.appearance.language')} value={i18n.language}
          onChange={(e) => setLang(e.target.value)}>
          {LANGS.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
        </select>
      </div>
      <section className="cjoin">
        <div className="cjoin__brand">
          {cfg.branding.logo
            ? <img className="cjoin__logo" src={cfg.branding.logo} alt={cfg.branding.name} />
            : <>
                <span className="cjoin__mark"><img src={cfg.branding.icon} alt="" /></span>
                <span className="cjoin__name"><span className="at">@</span>{cfg.branding.name}</span>
              </>}
        </div>

        <h1 className="cjoin__title">
          {phone ? <>{t('connect.appTitle')}<br /><em>{cfg.branding.name}</em></>
            : <>{cfg.branding.tagline || t('connect.tagline')}<br />
              <em>{cfg.branding.taglineEm || t('connect.taglineEm')}</em></>}
        </h1>
        <p className="cjoin__sub">{phone ? t('connect.appSubtitle') : (cfg.branding.subtitle || t('connect.subtitle'))}</p>

        <form onSubmit={(e) => { e.preventDefault(); go(); }}>
          <div className="cjoin__composer">
            <span className="cjoin__ava">{nick.trim() ? nick.trim()[0].toUpperCase() : '?'}</span>
            <input
              className="cjoin__input"
              name="nick"
              value={nick}
              maxLength={30}
              autoFocus={!phone}
              autoComplete="nickname"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder={t('connect.pseudoPlaceholder')}
              aria-label={t('connect.nickAria')}
              onChange={(e) => setNick(e.target.value)}
            />
            <button type="submit" className="cjoin__send" disabled={connecting || !nickReady} aria-label={t('connect.enter')}>
              {connecting ? <span className="cjoin__sendspin" /> : <span className="arr">➔</span>}
            </button>
          </div>
          <p className="cjoin__hint">{t('connect.nickHint')}</p>

          {showPw && !viaBouncer && (
            <input
              ref={pwRef}
              className="cjoin__pw"
              type="password"
              name="password"
              value={password}
              autoFocus
              autoComplete="current-password"
              placeholder={t('connect.passwordPlaceholder')}
              aria-label={t('connect.passwordLabel')}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && go()}
            />
          )}

          {showAsl && !viaBouncer && !identifying && !showPw && (
            <div className="cjoin__me">
              <div className={`cjoin__seg${aslMark(aslOk.gender, !!cfg.asl?.requireGender)}`} role="group" aria-label={t('connect.sexAria')}
                aria-invalid={aslTried && !aslOk.gender && !!cfg.asl?.requireGender}>
                <button type="button" className={sex === 'f' ? 'is-on' : ''} aria-pressed={sex === 'f'}
                  onClick={() => setSex(sex === 'f' ? '' : 'f')}>{t('connect.sexF')}</button>
                <button type="button" className={sex === 'h' ? 'is-on' : ''} aria-pressed={sex === 'h'}
                  onClick={() => setSex(sex === 'h' ? '' : 'h')}>{t('connect.sexH')}</button>
                <button type="button" className={sex === 'a' ? 'is-on' : ''} aria-pressed={sex === 'a'}
                  onClick={() => setSex(sex === 'a' ? '' : 'a')}>{t('connect.sexU')}</button>
              </div>
              <input className={`cjoin__mini${aslMark(aslOk.age, !!(cfg.asl?.requireAge || (Number(cfg.asl?.minAge) > 0)))}`}
                type="number" min={aslMinAge} max={99} inputMode="numeric" value={age}
                placeholder={t('connect.agePlaceholder')} aria-label={t('connect.ageAria')}
                aria-invalid={aslTried && !aslOk.age && !!(cfg.asl?.requireAge || (Number(cfg.asl?.minAge) > 0))}
                onChange={(e) => setAge(e.target.value)} />
              <input className={`cjoin__mini cjoin__mini--city${aslMark(aslOk.city, !!cfg.asl?.requireCity)}`}
                value={city} autoComplete="off" maxLength={24}
                placeholder={t('connect.cityPlaceholder')} aria-label={t('connect.cityAria')}
                aria-invalid={aslTried && !aslOk.city && !!cfg.asl?.requireCity}
                onChange={(e) => setCity(e.target.value)} />
            </div>
          )}
          {aslTried && blockHint && (
            <div className="cjoin__err" role="alert">⚠ {blockHint}</div>
          )}

          {!phone && (
            <div className="cjoin__acct cjoin__acct--desk">
              {!viaBouncer && (
                <button type="button" className="cjoin__pw-t" onClick={() => setShowPw((v) => !v)}>
                  {showPw ? t('connect.hidePassword') : t('connect.registered')}
                </button>
              )}
              {canBouncer && (
                <button type="button" className="cjoin__pw-t" onClick={toggleBouncer}>
                  {viaBouncer ? t('connect.bouncerHide') : t('connect.bouncerToggle')}
                </button>
              )}
            </div>
          )}

          {intents && !viaBouncer && (
            <fieldset className="cjoin__envie">
              <legend className="cjoin__envie-lab">{t('connect.wantLabel')}</legend>
              <div className="cjoin__intents">
                {intents.chat && <button type="button" className={intent === 'chat' ? 'is-on' : ''} aria-pressed={intent === 'chat'}
                  onClick={() => pickIntent('chat')}>💬 {t('connect.wantChat')}</button>}
                {intents.love && <button type="button" className={intent === 'love' ? 'is-on' : ''} aria-pressed={intent === 'love'}
                  onClick={() => pickIntent('love')}>💞 {t('connect.wantLove')}</button>}
                {intents.play && <button type="button" className={intent === 'play' ? 'is-on' : ''} aria-pressed={intent === 'play'}
                  onClick={() => pickIntent('play')}>🎮 {t('connect.wantPlay')}</button>}
              </div>
            </fieldset>
          )}

          {phone && viaBouncer && (
            <>
              <input
                className="cjoin__pw"
                name="bouncer-user"
                value={bouncerUser}
                autoComplete="username"
                spellCheck={false}
                autoCapitalize="off"
                placeholder={t('connect.bouncerUserPlaceholder')}
                aria-label={t('connect.bouncerUser')}
                onChange={(e) => setBouncerUser(e.target.value)}
              />
              <input
                className="cjoin__pw"
                type="password"
                name="bouncer-pass"
                value={bouncerPass}
                autoComplete="current-password"
                placeholder={t('connect.bouncerPassPlaceholder')}
                aria-label={t('connect.bouncerPass')}
                onChange={(e) => setBouncerPass(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && go()}
              />
            </>
          )}

          <button type="submit" className="cjoin__go" disabled={connecting || !nickReady}>
            {connecting ? <span className="cjoin__sendspin" /> : t('connect.goChat')}
          </button>

          {!phone && (
            <div className="cjoin__row">
              <label className="cjoin__chan">{viaBouncer ? t('connect.bouncerJoinHint') : t('connect.joinHint')}
                <input className={`cjoin__chan-in${viaBouncer ? ' cjoin__chan-in--wide' : ''}`} value={chanField} spellCheck={false} autoComplete="off"
                  list="cjoin-chans" aria-label={t('connect.channelAria')} onChange={(e) => setChanField(e.target.value)}
                  placeholder={viaBouncer ? t('connect.bouncerJoinPlaceholder') : undefined} />
                <datalist id="cjoin-chans">
                  {suggestions.map((c) => <option key={c} value={c} />)}
                </datalist>
              </label>
            </div>
          )}

          {!phone && viaBouncer && (
            <>
              <input
                className="cjoin__pw"
                name="bouncer-user"
                value={bouncerUser}
                autoComplete="username"
                spellCheck={false}
                autoCapitalize="off"
                placeholder={t('connect.bouncerUserPlaceholder')}
                aria-label={t('connect.bouncerUser')}
                onChange={(e) => setBouncerUser(e.target.value)}
              />
              <p className="cjoin__hint">{t('connect.bouncerUserHint')}</p>
              <input
                className="cjoin__pw"
                type="password"
                name="bouncer-pass"
                value={bouncerPass}
                autoComplete="current-password"
                placeholder={t('connect.bouncerPassPlaceholder')}
                aria-label={t('connect.bouncerPass')}
                onChange={(e) => setBouncerPass(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && go()}
              />
            </>
          )}

          {canPasskey && (
            <button type="button" className="cjoin__passkey" disabled={connecting || !nickReady}
              onClick={() => go(true)} title={t('connect.passkeyHint')}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="10" r="4" /><path d="M10.85 12.15 19 20.5" /><path d="m18 18-2-2" /><path d="m20 16-2-2" />
              </svg>
              {t('connect.passkeyButton')}
            </button>
          )}

          {phone && (
            <div className="cjoin__acct">
              {!viaBouncer && (
                <button type="button" className="cjoin__pw-t" onClick={() => setShowPw((v) => !v)}>
                  {showPw ? t('connect.hidePassword') : t('connect.registered')}
                </button>
              )}
              {canBouncer && (
                <button type="button" className="cjoin__pw-t" onClick={toggleBouncer}>
                  {viaBouncer ? t('connect.bouncerHide') : t('connect.bouncerToggle')}
                </button>
              )}
            </div>
          )}

          {phone && (
            <details className="cjoin__more">
              <summary>{t('connect.moreOptions')}</summary>
              <label className="cjoin__chan">{viaBouncer ? t('connect.bouncerJoinHint') : t('connect.joinHint')}
                <input className={`cjoin__chan-in${viaBouncer ? ' cjoin__chan-in--wide' : ''}`} value={chanField} spellCheck={false} autoComplete="off"
                  list="cjoin-chans-app" aria-label={t('connect.channelAria')} onChange={(e) => setChanField(e.target.value)}
                  placeholder={viaBouncer ? t('connect.bouncerJoinPlaceholder') : undefined} />
                <datalist id="cjoin-chans-app">
                  {suggestions.map((c) => <option key={c} value={c} />)}
                </datalist>
              </label>
            </details>
          )}

          {connectErrorText ? <div className="cjoin__err" role="alert">⚠ {connectErrorText}</div> : null}
        </form>

        <div className="cjoin__links">
          {cfg.features.register && (
            <>
              <button type="button" className="primary" onClick={() => (cfg.branding.registerUrl ? setCreate(true) : setFaq('register'))}>{t('connect.createButton')}</button>
              <span className="d">·</span>
              <button type="button" onClick={() => setRecover(true)}>{t('connect.forgotButton')}</button>
              <span className="d">·</span>
            </>
          )}
          <button type="button" onClick={() => setFaq('')}>{t('connect.helpButton')}</button>
        </div>

        <div className="cjoin__trust">
          <span>🔒 {t('connect.encrypted')}</span>
          <span className="sep">·</span>
          <span>{t('connect.noData')}</span>
          {!phone && <><span className="sep">·</span><span>IRCv3</span></>}
        </div>
      </section>

      {!phone && <LiveFeed chan={chan} />}

      {faq !== null && <FaqOverlay focus={faq} onClose={() => setFaq(null)} />}
      {create && (
        <AccountCreateOverlay
          nick={nick}
          onClose={() => setCreate(false)}
          onCreated={(name, password) => {
            setNick(name);
            if (!password) return;
            const channels = parseChannels(chanField);
            if (!channels.length) channels.push(...cfg.startup.channels);
            void fetchProfileGecos(name).then((rn) => {
              connect({ url: cfg.server.url, nick: name, password, saslAuthzid: name, realname: rn, channels });
            });
          }}
        />
      )}
      {recover && (
        <RecoverOverlay
          onClose={() => setRecover(false)}
            onRecovered={(account, pw) => {
            setRecover(false);
            setNick(account);
            const channels = parseChannels(chanField);
            if (!channels.length) channels.push(...cfg.startup.channels);
            void fetchProfileGecos(account).then((rn) => {
              connect({ url: cfg.server.url, nick: account, password: pw, saslAuthzid: account, realname: rn, channels });
            });
          }}
        />
      )}
    </div>
  );
}
