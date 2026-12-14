/*
 * Orbit invite / add-friend — topbar popover (same chrome as the bell menu).
 *
 * • Share a room invite link (WhatsApp, Discord…).
 * • Autocomplete members of the active channel to add as friends.
 * • « Voir mes amis » opens the footer Friends panel.
 */
Orbit.plugin('invite', (orbit, log) => {
  const { useState, useEffect, useRef, useMemo } = orbit.React;
  const html = orbit.html;

  const store = { open: false, subs: new Set() };
  const notify = () => store.subs.forEach((f) => f());
  function useOpen() {
    const [, set] = useState(0);
    useEffect(() => {
      const f = () => set((x) => x + 1);
      store.subs.add(f);
      return () => store.subs.delete(f);
    }, []);
    return store.open;
  }
  function setOpen(next) {
    store.open = !!next;
    if (store.open) orbit.emit('orbit:panel', 'invite');
    notify();
  }
  orbit.on('orbit:panel', (id) => {
    if (id !== 'invite' && store.open) { store.open = false; notify(); }
  });

  const origin = () => window.location.origin;
  const brandName = () => {
    const b = orbit.config().branding;
    return (b && b.name) || 'Orbit';
  };
  function activeChannel() {
    const a = orbit.state.active();
    return a && a[0] === '#' ? a : '';
  }
  const salonKey = (chan) => String(chan || '').replace(/^#+/, '');
  const me = () => (orbit.state.nick() || '').trim();
  const roomLink = (chan) =>
    `${origin()}/i/${encodeURIComponent(salonKey(chan))}/?de=${encodeURIComponent(me())}`;

  async function share(url, title, onDone) {
    try {
      if (navigator.share) {
        await navigator.share({ title, text: title, url });
        onDone('shared');
        return;
      }
    } catch (_) { /* cancelled → clipboard */ }
    try {
      await navigator.clipboard.writeText(url);
      onDone('copied');
    } catch (e) {
      onDone('manual');
      log('clipboard blocked', e);
    }
  }

  function hue(nick) {
    let h = 0;
    const s = String(nick || '');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h % 360;
  }

  function parseInfo(realname) {
    const raw = String(realname || '').trim();
    if (!raw) return '';
    const m = raw.match(/^(\d{1,3})\s*[-–·]\s*([^-–·]+?)\s*[-–·]\s*(.+)$/);
    if (m) return `${m[1]} · ${m[2].trim()} · ${m[3].trim()}`;
    const kiwi = raw.match(/\[?\s*(\d{1,3})\s*\/\s*([HFAhfauU?])\s*\/\s*([^\]]+?)\s*\]?$/);
    if (kiwi) {
      const g = /f/i.test(kiwi[2]) ? 'Femme' : /h|m/i.test(kiwi[2]) ? 'Homme' : kiwi[2];
      return `${kiwi[1]} · ${g} · ${kiwi[3].trim()}`;
    }
    return raw.length > 42 ? `${raw.slice(0, 40)}…` : raw;
  }

  function listMembers(chan) {
    const st = orbit.state.get();
    const buf = st.buffers && st.buffers[chan];
    if (!buf || !buf.members) return [];
    return Object.values(buf.members);
  }

  function isFriend(nick) {
    const friends = orbit.state.get().friends || [];
    const key = String(nick || '').toLowerCase();
    return friends.some((f) => String(f).toLowerCase() === key);
  }

  function Avatar({ nick, account, urls }) {
    const src = account ? urls[String(account).toLowerCase()] : null;
    const h = hue(nick);
    if (src) {
      return html`<span className="oinv__av oinv__av--img" aria-hidden="true">
        <img src=${src} alt="" width="32" height="32" loading="lazy" decoding="async" />
      </span>`;
    }
    return html`<span className="oinv__av" aria-hidden="true"
      style=${{ background: `linear-gradient(140deg, hsl(${h},78%,60%), hsl(${(h + 40) % 360},72%,48%))` }}>
      ${(nick || '?')[0].toUpperCase()}
    </span>`;
  }

  function Panel({ onClose }) {
    const chan = activeChannel();
    const [q, setQ] = useState('');
    const [done, setDone] = useState({ how: '', url: '' });
    const [urls, setUrls] = useState({});
    const [tick, setTick] = useState(0);
    const inputRef = useRef(null);

    useEffect(() => {
      const t = setTimeout(() => inputRef.current && inputRef.current.focus(), 40);
      return () => clearTimeout(t);
    }, []);

    // Refresh member list while the panel is open (joins / parts).
    useEffect(() => {
      const id = setInterval(() => setTick((n) => n + 1), 2500);
      return () => clearInterval(id);
    }, []);

    const needle = q.trim().toLowerCase();
    const self = me().toLowerCase();
    const matches = useMemo(() => {
      void tick;
      if (!chan || !needle) return [];
      return listMembers(chan)
        .filter((m) => {
          const nick = String(m.nick || '');
          if (!nick || nick.toLowerCase() === self) return false;
          const hay = `${nick} ${m.realname || ''}`.toLowerCase();
          return hay.includes(needle);
        })
        .sort((a, b) => String(a.nick).localeCompare(String(b.nick), 'fr', { sensitivity: 'base' }))
        .slice(0, 8);
    }, [chan, needle, self, tick]);

    useEffect(() => {
      const accounts = matches
        .map((m) => String(m.account || '').trim().toLowerCase())
        .filter((a) => a && urls[a] === undefined);
      if (!accounts.length) return undefined;
      let dead = false;
      fetch('/accounts/api/avatars/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accounts }),
      })
        .then((r) => (r.ok ? r.json() : { avatars: {} }))
        .then((d) => {
          if (dead) return;
          const map = (d && d.avatars) || {};
          setUrls((prev) => {
            const next = { ...prev };
            for (const a of accounts) next[a] = map[a] ?? null;
            return next;
          });
        })
        .catch(() => {
          if (dead) return;
          setUrls((prev) => {
            const next = { ...prev };
            for (const a of accounts) next[a] = null;
            return next;
          });
        });
      return () => { dead = true; };
    }, [matches, urls]);

    function add(nick) {
      const n = String(nick || '').trim();
      if (!n) return;
      const st = orbit.state.get();
      if (typeof st.addFriend === 'function') st.addFriend(n);
      setTick((x) => x + 1);
    }

    function goShare() {
      if (!chan) return;
      const url = roomLink(chan);
      const title = orbit.i18n.t('plugins.invite.roomShare', { chan, brand: brandName() });
      share(url, title, (how) => setDone({ how, url }));
    }

    function seeFriends() {
      onClose();
      orbit.emit('orbit:friends-open');
    }

    return html`<div className="nmenu__pop nmenu__pop--invite" role="menu" aria-label=${orbit.i18n.t('plugins.invite.panelTitle')}>
      <div className="nmenu__head">${orbit.i18n.t('plugins.invite.panelTitle')}</div>

      <div className="oinv__search">
        <input
          ref=${inputRef}
          className="oinv__in"
          type="search"
          autoComplete="off"
          spellCheck=${false}
          placeholder=${orbit.i18n.t('plugins.invite.search')}
          value=${q}
          onInput=${(e) => setQ(e.target.value)}
          onKeyDown=${(e) => {
            if (e.key === 'Escape') onClose();
            if (e.key === 'Enter' && matches[0]) { e.preventDefault(); add(matches[0].nick); }
          }}
        />
      </div>

      ${needle && matches.length === 0
        ? html`<div className="oinv__empty">${orbit.i18n.t('plugins.invite.noMatch')}</div>`
        : null}

      ${matches.length > 0 ? html`<ul className="oinv__list" role="listbox">
        ${matches.map((m) => {
          const friend = isFriend(m.nick);
          const info = parseInfo(m.realname);
          return html`<li key=${m.nick} className="oinv__row" role="option">
            <${Avatar} nick=${m.nick} account=${m.account} urls=${urls} />
            <button type="button" className="oinv__who" onClick=${() => add(m.nick)} disabled=${friend}>
              <b>${m.nick}</b>
              ${info ? html`<span>${info}</span>` : null}
            </button>
            <button
              type="button"
              className=${`oinv__add${friend ? ' is-on' : ''}`}
              disabled=${friend}
              title=${friend ? orbit.i18n.t('plugins.invite.already') : orbit.i18n.t('plugins.invite.add')}
              onClick=${() => add(m.nick)}
            >${friend ? '✓' : '+'}</button>
          </li>`;
        })}
      </ul>` : null}

      ${chan ? html`<button type="button" className="nmenu__item oinv__share" role="menuitem" onClick=${goShare}>
        <span className="nmenu__ic" aria-hidden="true">🔗</span>
        <span className="nmenu__txt">
          <b>${orbit.i18n.t('plugins.invite.inRoom', { chan })}</b>
          <span>${orbit.i18n.t('plugins.invite.inRoomSub')}</span>
        </span>
      </button>` : null}

      ${done.how ? html`<div className="oinv__done">
        <div className="oinv__done-msg">${done.how === 'shared'
          ? orbit.i18n.t('plugins.invite.shared')
          : done.how === 'copied'
            ? orbit.i18n.t('plugins.invite.copied')
            : orbit.i18n.t('plugins.invite.copyThis')}</div>
        <input readOnly value=${done.url} onClick=${(e) => e.target.select()} className="oinv__link" />
      </div>` : null}

      <button type="button" className="oinv__friends" role="menuitem" onClick=${seeFriends}>
        ${orbit.i18n.t('plugins.invite.seeFriends')}
      </button>
    </div>`;
  }

  function InviteButton() {
    const open = useOpen();
    const ref = useRef(null);

    useEffect(() => {
      if (!open) return undefined;
      const onDoc = (e) => {
        if (ref.current && !ref.current.contains(e.target)) setOpen(false);
      };
      const onEsc = (e) => { if (e.key === 'Escape') setOpen(false); };
      document.addEventListener('mousedown', onDoc);
      document.addEventListener('keydown', onEsc);
      return () => {
        document.removeEventListener('mousedown', onDoc);
        document.removeEventListener('keydown', onEsc);
      };
    }, [open]);

    return html`<div className="nmenu" ref=${ref}>
      <button
        type="button"
        className=${`topbar__search${open ? ' is-on' : ''}`}
        title=${orbit.i18n.t('plugins.invite.tip')}
        aria-label=${orbit.i18n.t('plugins.invite.tip')}
        aria-haspopup="menu"
        aria-expanded=${open}
        onClick=${() => setOpen(!open)}
      >
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <line x1="19" x2="19" y1="8" y2="14" />
          <line x1="22" x2="16" y1="11" y2="11" />
        </svg>
      </button>
      ${open ? html`<${Panel} onClose=${() => setOpen(false)} />` : null}
    </div>`;
  }

  orbit.addUi('topbar_item', () => orbit.h(InviteButton));
  log('invite ready');
});
