import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Avatar } from '../Avatar';
import { Icon } from '../Icon';
import { useActiveChat } from '@/core/networks';
import { bus } from '@/modules/bus';
import { parseProfileGecos } from '@/lib/profile-gecos';
import { fetchWpProfile } from '@/platform/profile-gecos';
import {
  fetchSiteFriends,
  searchSiteFriends,
  wireSiteFriendSync,
  type SiteFriend,
  type SiteFriendHit,
} from '@/platform/friends-site';

wireSiteFriendSync();

// The Friends panel opens anchored above its footer tab, like the radio and games
// windows. Its open + anchor state lives in a tiny module store (the tab toggles it,
// the panel — rendered at the app root — subscribes), and it joins the shared
// 'orbit:panel' exclusion so opening it closes the others (and vice versa).
const store = { open: false, anchor: null as DOMRect | null, subs: new Set<() => void>() };
const notify = () => store.subs.forEach((f) => f());
function close() { if (store.open) { store.open = false; notify(); } }

export function toggleFriendsPanel(rect: DOMRect): void {
  store.anchor = rect;
  store.open = !store.open;
  if (store.open) bus.emit('orbit:panel', 'friends');
  notify();
}

/** Open the friends panel (optionally anchored); used by the invite popover link. */
export function openFriendsPanel(rect?: DOMRect | null): void {
  if (rect) store.anchor = rect;
  else {
    const tab = document.querySelector<HTMLElement>('[data-orbit-panel="friends"]');
    store.anchor = tab?.getBoundingClientRect() ?? store.anchor;
  }
  store.open = true;
  bus.emit('orbit:panel', 'friends');
  notify();
}
bus.on('orbit:panel', (id) => { if (id !== 'friends') close(); });
bus.on('orbit:friends-open', () => openFriendsPanel());

type Card = {
  nick: string;
  nom?: string;
  detail?: string;
  avatar?: string;
  account?: string;
};

function detailFromGecos(realname?: string): string {
  const g = parseProfileGecos(realname);
  if (!g) return (realname || '').trim().slice(0, 48);
  return [g.age, g.genderLabel, g.city].filter(Boolean).join(' · ');
}

export function FriendsPanel() {
  const open = useSyncExternalStore((cb) => { store.subs.add(cb); return () => store.subs.delete(cb); }, () => store.open);
  const { t } = useTranslation();
  const friends = useActiveChat((s) => s.friends);
  const online = useActiveChat((s) => s.friendsOnline);
  const account = useActiveChat((s) => s.account);
  const buffers = useActiveChat((s) => s.buffers);
  const whois = useActiveChat((s) => s.whois);
  const add = useActiveChat((s) => s.addFriend);
  const remove = useActiveChat((s) => s.removeFriend);
  const openUser = useActiveChat((s) => s.openUser);
  const openQuery = useActiveChat((s) => s.openQuery);
  const [nick, setNick] = useState('');
  const [cards, setCards] = useState<Record<string, Card>>({});
  const [siteLinked, setSiteLinked] = useState(false);
  const [hits, setHits] = useState<SiteFriendHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      if (ref.current && !ref.current.contains(el) && !el.closest('.tab')) close();
    };
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onEsc);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onEsc); };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => inputRef.current?.focus(), 40);
    return () => clearTimeout(t);
  }, [open]);

  // Sync site friends → MONITOR list, cache Django cards.
  useEffect(() => {
    if (!open) return;
    let dead = false;
    (async () => {
      const site = await fetchSiteFriends();
      if (dead) return;
      setSiteLinked(site.linked);
      if (!site.linked || !site.ok) return;
      const next: Record<string, Card> = {};
      for (const ami of site.amis) {
        const key = ami.nick.toLowerCase();
        next[key] = {
          nick: ami.nick,
          nom: ami.nom && ami.nom !== ami.nick ? ami.nom : undefined,
          detail: ami.detail || undefined,
          avatar: ami.avatar || undefined,
          account: ami.nick,
        };
        if (!friends.some((f) => f.toLowerCase() === key)) add(ami.nick);
      }
      setCards((prev) => ({ ...prev, ...next }));
    })();
    return () => { dead = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- sync once per open
  }, [open]);

  // Enrich missing cards from public profile / channel GECOS.
  useEffect(() => {
    if (!open) return;
    let dead = false;
    const missing = friends.filter((f) => !cards[f.toLowerCase()]?.detail && !cards[f.toLowerCase()]?.nom);
    if (!missing.length) return;
    (async () => {
      const patch: Record<string, Card> = {};
      for (const f of missing) {
        const key = f.toLowerCase();
        let memberRn = '';
        let memberAccount = '';
        for (const b of Object.values(buffers)) {
          const m = b.members?.[f] || Object.values(b.members || {}).find((x) => x.nick.toLowerCase() === key);
          if (m) {
            memberRn = m.realname || memberRn;
            memberAccount = m.account || memberAccount;
          }
        }
        const w = whois[f] || whois[key];
        const accountHint = memberAccount || w?.account || f;
        const wp = await fetchWpProfile(accountHint);
        if (dead) return;
        const inscrit = wp?.registered
          ? `Inscrit le ${(() => {
              const d = new Date(wp.registered);
              return Number.isNaN(d.getTime())
                ? wp.registered
                : d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
            })()}`
          : '';
        const detail = [wp?.city, inscrit].filter(Boolean).join(' · ')
          || detailFromGecos(memberRn || w?.realname)
          || undefined;
        const nom = wp?.displayName && wp.displayName !== f ? wp.displayName : undefined;
        patch[key] = {
          nick: f,
          nom,
          detail,
          avatar: wp?.avatar,
          account: accountHint,
        };
      }
      if (!dead && Object.keys(patch).length) setCards((prev) => ({ ...prev, ...patch }));
    })();
    return () => { dead = true; };
  }, [open, friends, buffers, whois, cards]);

  // Autocomplete: site search when linked, else channel members.
  useEffect(() => {
    if (!open) return;
    const q = nick.trim();
    if (q.length < 1) { setHits([]); return; }
    let dead = false;
    const timer = setTimeout(async () => {
      if (siteLinked && account) {
        const rows = await searchSiteFriends(q);
        if (!dead) setHits(rows.slice(0, 8));
        return;
      }
      const needle = q.toLowerCase();
      const self = (account || '').toLowerCase();
      const seen = new Set<string>();
      const rows: SiteFriendHit[] = [];
      for (const b of Object.values(buffers)) {
        if (!b.isChannel || !b.members) continue;
        for (const m of Object.values(b.members)) {
          const n = m.nick || '';
          const k = n.toLowerCase();
          if (!k || k === self || seen.has(k)) continue;
          const hay = `${n} ${m.realname || ''}`.toLowerCase();
          if (!hay.includes(needle)) continue;
          seen.add(k);
          rows.push({
            username: n,
            nom: detailFromGecos(m.realname) || undefined,
            etat: friends.some((f) => f.toLowerCase() === k) ? 'amis' : 'aucun',
          });
        }
      }
      rows.sort((a, b) => a.username.localeCompare(b.username, 'fr', { sensitivity: 'base' }));
      if (!dead) setHits(rows.slice(0, 8));
    }, siteLinked ? 180 : 60);
    return () => { dead = true; clearTimeout(timer); };
  }, [nick, open, siteLinked, account, buffers, friends]);

  const applySiteCards = (amis?: SiteFriend[]) => {
    if (!amis) return;
    const next: Record<string, Card> = {};
    for (const ami of amis) {
      next[ami.nick.toLowerCase()] = {
        nick: ami.nick,
        nom: ami.nom && ami.nom !== ami.nick ? ami.nom : undefined,
        detail: ami.detail || undefined,
        avatar: ami.avatar || undefined,
        account: ami.nick,
      };
    }
    setCards((prev) => ({ ...prev, ...next }));
  };

  const refreshSiteCards = async () => {
    if (!siteLinked) return;
    const site = await fetchSiteFriends();
    if (site.linked && site.ok) applySiteCards(site.amis);
  };

  const addOne = async (name: string) => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    setHint('');
    // addFriend emits friends:add → siteFriendAction (wireSiteFriendSync).
    add(n);
    if (siteLinked) {
      await new Promise((r) => setTimeout(r, 280));
      await refreshSiteCards();
    }
    setNick('');
    setHits([]);
    setBusy(false);
  };

  const removeOne = async (name: string) => {
    // removeFriend emits friends:remove → site sync.
    remove(name);
    if (siteLinked) {
      await new Promise((r) => setTimeout(r, 280));
      await refreshSiteCards();
    }
  };

  if (!open) return null;
  const sorted = [...friends].sort((a, b) =>
    Number(!!online[b.toLowerCase()]) - Number(!!online[a.toLowerCase()]) || a.localeCompare(b, 'fr'));

  const a = store.anchor, W = window.innerWidth, H = window.innerHeight;
  // Same envelope width as the Django « Mes amis » panel (~36rem).
  const PW = Math.min(Math.round(36 * 16), Math.max(360, W - 24));
  const style = a
    ? { width: PW, left: Math.round(Math.min(Math.max(a.left + a.width / 2 - PW / 2, 8), W - PW - 8)), bottom: Math.round(H - a.top + 10) }
    : { width: PW, right: 14, bottom: 74 };

  return (
    <div ref={ref} className="opanel opanel--amis" role="dialog" aria-label={t('modals.friends.title')} style={style}>
      <div className="opanel__hd opanel__hd--amis">
        <b>{t('modals.friends.titleSite')}</b>
        <button type="button" className="opanel__x opanel__x--amis" aria-label={t('profile.close')} onClick={close}>
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="amis-body">
        <label className="amis-label" htmlFor="orbit-amis-q">{t('modals.friends.addSection')}</label>
        <input
          id="orbit-amis-q"
          ref={inputRef}
          className="amis-q"
          type="search"
          autoComplete="off"
          spellCheck={false}
          value={nick}
          placeholder={t('modals.friends.searchHint')}
          onChange={(e) => setNick(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (hits[0]) void addOne(hits[0].username);
              else void addOne(nick);
            }
          }}
        />
        <p className="amis-aide">{t('modals.friends.searchHelp')}</p>
        {hint ? <p className="amis-hint">{hint}</p> : null}

        {hits.length > 0 && (
          <ul className="amis-props" role="listbox">
            {hits.map((h) => {
              const already = friends.some((f) => f.toLowerCase() === h.username.toLowerCase()) || h.etat === 'amis';
              return (
                <li key={h.username} className="amis-prop">
                  <Avatar nick={h.username} account={h.username} url={h.avatar || undefined} size={36} />
                  <button type="button" className="amis-prop__who" disabled={already} onClick={() => void addOne(h.username)}>
                    <b>{h.username}</b>
                    {h.nom ? <span>{h.nom}</span> : null}
                  </button>
                  <button
                    type="button"
                    className={`amis-prop__go${already ? ' is-on' : ''}`}
                    disabled={already || busy}
                    onClick={() => void addOne(h.username)}
                  >
                    {already ? '✓' : t('modals.friends.add')}
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <div className="amis-liste">
          {sorted.length === 0
            ? <div className="opanel__empty">{t('modals.friends.noFriends')}</div>
            : <ul className="friends-list friends-list--amis">
                {sorted.map((f) => {
                  const on = !!online[f.toLowerCase()];
                  const card = cards[f.toLowerCase()];
                  return (
                    <li key={f} className="friend friend--amis">
                      <Avatar nick={f} account={card?.account || f} url={card?.avatar} size={40} />
                      <div className="friend__meta">
                        <span className="friend__name">{f}</span>
                        {card?.nom ? <span className="friend__nom">{card.nom}</span> : null}
                        <span className="friend__detail-row">
                          <span className={`friend__dot friend__dot--${on ? 'on' : 'off'}`} />
                          <span className={`friend__state${on ? ' is-on' : ''}`}>
                            {on ? t('modals.friends.online') : t('modals.friends.offline')}
                          </span>
                          {card?.detail ? <span className="friend__detail">{card.detail}</span> : null}
                        </span>
                      </div>
                      <span className="friend__acts">
                        <button type="button" className="friend__act" title={t('modals.friends.dm')} onClick={() => { openQuery(f); close(); }}>
                          <Icon name="message" size={17} />
                        </button>
                        <button type="button" className="friend__act" title={t('modals.friends.profile')} onClick={() => { openUser(f); close(); }}>
                          <Icon name="user" size={17} />
                        </button>
                        <button type="button" className="friend__act friend__act--rm" title={t('modals.friends.remove')} onClick={() => void removeOne(f)}>
                          <Icon name="close" size={15} />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>}
        </div>
      </div>
    </div>
  );
}
