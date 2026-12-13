import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modals } from './modals/Modals';
import { MessageList } from './chat/MessageList';
import { Composer } from './chat/Composer';
import { TabBar, Sidebar } from './chat/Sidebar';
import { Topbar } from './chat/Topbar';
import { ChannelTopicBanner } from './chat/ChannelTopicBanner';
import { MemberList } from './chat/MemberList';
import { ReconnectBanner, KickToast, FriendToast, NickServAlert, BouncerVisualBanner, JoinDeniedPanel, ConfirmEmailBanner, NickRecoverPrompt, PmHistoryBar, PmHistoryClosePrompt, PmHistoryClearAllPrompt } from './chat/Banners';
import { usePluginRegistry } from '../modules/registry';
import { PluginBoundary } from './PluginBoundary';
import { FriendsPanel } from './chat/FriendsPanel';
import { useActiveChat } from '@/core/networks';
import { bindMobileNavClose } from '@/lib/mobile-nav';

// Opened by clicking a nick, so it stays out of the boot chunk. It used to be
// mounted unconditionally and render null without a profileUser — the gate below
// reproduces that, and its only side effect (an Escape listener) was gated the
// same way.
const ProfileModal = lazy(() => import('./profile/ProfileModal').then((m) => ({ default: m.ProfileModal })));

export function Chat({ locked = false }: { locked?: boolean }) {
  const { t } = useTranslation();
  const [navOpen, setNavOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const isChannel = useActiveChat((s) => {
    const b = s.buffers[s.active];
    return !!b?.isChannel && !b.joinDenied;
  });
  // A plugin-filled bar across the very top (branding + portal links). Nothing
  // renders it by default, so the shell collapses to just the app.
  const ui = usePluginRegistry((s) => s.ui);
  const navbar = ui.filter((u) => u.slot === 'navbar');
  const viaBouncer = useActiveChat((s) => s.viaBouncer);
  const channelName = useActiveChat((s) => s.buffers[s.active]?.name || s.active);
  const visualGames = usePluginRegistry((s) => s.visualGames);
  const hideVisual = viaBouncer && visualGames.some((g) => {
    try { return g.inChannel(channelName); } catch { return false; }
  });
  const visualPlugins = new Set(visualGames.map((g) => g.plugin));
  const joinDenied = useActiveChat((s) => !!s.buffers[s.active]?.joinDenied);
  const profileOpen = useActiveChat((s) => !!s.profileUser);
  // Persistent, root-level home for plugin popovers/panels (see UiSlot 'overlay').
  // Conference sits in the main column under the topbar so chrome stays visible.
  const overlays = ui.filter((u) => u.slot === 'overlay');
  // In-column overlays: conference video + Petit Bac game HUD (under topbar).
  const mainColumnPlugins = new Set(['orbit-conference', 'orbit-petitbac', 'orbit-callerid']);
  const mainBanners = overlays.filter((u) => mainColumnPlugins.has(u.plugin)
    && !(hideVisual && visualPlugins.has(u.plugin)));
  const rootOverlays = overlays.filter((u) => !mainColumnPlugins.has(u.plugin)
    && !(hideVisual && visualPlugins.has(u.plugin)));
  // Stable so the memoized room rows aren't invalidated on every render.
  const closeNav = useCallback(() => setNavOpen(false), []);
  useEffect(() => bindMobileNavClose(closeNav), [closeNav]);
  // PMs / server console have no member list — drop the empty side column.
  useEffect(() => {
    if (!isChannel) setMembersOpen(false);
  }, [isChannel]);
  const setChatCovered = useActiveChat((s) => s.setChatCovered);
  // Petit Bac / Échecs / HP hide `.messages` in full-board mode — treat that as
  // "you're not actually reading the salon" so incoming notices can badge.
  useEffect(() => {
    if (joinDenied) { setChatCovered(false); return; }
    const measure = () => {
      const el = document.querySelector('.main .messages') as HTMLElement | null;
      if (!el) { setChatCovered(false); return; }
      const st = getComputedStyle(el);
      setChatCovered(st.display === 'none' || st.visibility === 'hidden' || el.clientHeight < 40);
    };
    measure();
    const el = document.querySelector('.main .messages');
    const ro = new ResizeObserver(measure);
    if (el) ro.observe(el);
    const mo = new MutationObserver(measure);
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    if (el) mo.observe(el, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => { ro.disconnect(); mo.disconnect(); setChatCovered(false); };
  }, [joinDenied, channelName, setChatCovered]);
  return (
    <div className={`shell${locked ? ' is-booting' : ''}`} inert={locked || undefined} aria-hidden={locked || undefined}>
      {navbar.map((u) => <PluginBoundary key={u.id} render={u.render} label="navbar" />)}
    <div className={`app ${navOpen ? 'nav-open' : ''} ${membersOpen ? 'members-open' : ''} ${isChannel ? '' : 'app--nomembers'}`}>
      <a className="skip-link" href="#orbit-main">{t('a11y.skip')}</a>
      <Sidebar onNavigate={closeNav} />
      <main className="main" id="orbit-main">
        {/* Gallery plugin paints --rg-pic here for a soft room backdrop. */}
        <div className="main__room-bg" aria-hidden="true" />
        <Topbar onMenu={() => setNavOpen(true)} onMembers={() => setMembersOpen(true)} />
        {/* Conference: always under topbar (desktop + mobile), topic stays compact below. */}
        {mainBanners.map((u) => <PluginBoundary key={u.id} render={u.render} label="overlay" />)}
        <BouncerVisualBanner />
        {!joinDenied && <ChannelTopicBanner />}
        {!joinDenied && <PmHistoryBar />}
        {joinDenied ? <JoinDeniedPanel /> : (
          <>
            <MessageList />
            <Composer locked={locked} />
          </>
        )}
      </main>
      {isChannel && <MemberList onNavigate={() => setMembersOpen(false)} />}
      <TabBar variant="desktop" />
      {navOpen && <div className="nav-backdrop" onClick={() => setNavOpen(false)} />}
      {membersOpen && <div className="nav-backdrop" onClick={() => setMembersOpen(false)} />}
      <Modals />
      {profileOpen && <Suspense fallback={null}><ProfileModal /></Suspense>}
      <KickToast />
      <FriendToast />
      <NickServAlert />
      <ConfirmEmailBanner />
      <NickRecoverPrompt />
      <PmHistoryClosePrompt />
      <PmHistoryClearAllPrompt />
      <ReconnectBanner />
    </div>
      {rootOverlays.map((u) => <PluginBoundary key={u.id} render={u.render} label="overlay" />)}
      <FriendsPanel />
    </div>
  );
}
