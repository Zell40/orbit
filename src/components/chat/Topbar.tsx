import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SERVER, isNoticeBuffer, noticeBufferNick, isBouncerServiceNick } from '@/core/store';
import { avatarBg } from '@/lib/format';
import { NotifyMenu } from './NotifyMenu';
import { PinMenu } from './PinMenu';
import { TopbarMore } from './TopbarMore';
import { usePluginRegistry, type PluginUi } from '@/modules/registry';
import { PluginBoundary } from '../PluginBoundary';
import { Icon } from '../Icon';
import { useActiveChat } from '@/core/networks';
import { UmodeBadges } from './UmodeBadges';
import { formatChannelModes } from '@/core/irc/modes';
import { queryPresence } from '@/core/store/pm-presence';
import { resolveQueryAccount } from '@/core/store/helpers';
import { useAvatarUrl } from '@/platform/avatars';

/** Preferred order for left-cluster topbar plugins (invite). */
const TOPBAR_LEAD = ['invite'] as const;
/** Live clock sits immediately left of the close button.
 *  Sandboxed plugins are registered as `sbx:<filename>` (see mountSandboxedPlugin). */
const TOPBAR_CLOCK = ['orbit-clock', 'sbx:orbit-clock.js'] as const;
function isClockPlugin(plugin: string) {
  return plugin === 'orbit-clock' || /(^|[:/])orbit-clock(\.js)?(\?|$)/.test(plugin);
}
/** Video conference + callerid sit after search + notifications. */
const TOPBAR_AFTER_NOTIFY = ['orbit-conference', 'orbit-callerid'] as const;
/** ChanServ sits to the right of room settings (sliders), before channel info. */
const TOPBAR_AFTER_MANAGE = ['orbit-chanserv'] as const;

function sortByPluginOrder(items: PluginUi[], order: readonly string[]) {
  const rank = (p: string) => {
    const i = order.indexOf(p);
    return i === -1 ? order.length : i;
  };
  return [...items].sort((a, b) => rank(a.plugin) - rank(b.plugin));
}

function renderPlugins(items: PluginUi[]) {
  return items.map((u) => <PluginBoundary key={u.id} render={u.render} label="topbar_item" />);
}

/** Channel chrome: title + modes + action icons. Topic / setter live in ChannelTopicBanner. */
export function Topbar({ onMenu, onMembers }: { onMenu: () => void; onMembers: () => void }) {
  const { t } = useTranslation();
  const bname = useActiveChat((s) => s.buffers[s.active]?.name);
  const isChannel = useActiveChat((s) => !!s.buffers[s.active]?.isChannel);
  const modes = useActiveChat((s) => s.buffers[s.active]?.modes ?? '');
  const modeParams = useActiveChat((s) => s.buffers[s.active]?.modeParams);
  const showChannelModes = useActiveChat((s) => s.prefs.showChannelModes);
  const showExtendedModes = useActiveChat((s) => s.prefs.showExtendedModes);
  const members = useActiveChat((s) => s.buffers[s.active]?.members);
  const search = useActiveChat((s) => s.search);
  const setSearch = useActiveChat((s) => s.setSearch);
  const setModal = useActiveChat((s) => s.setModal);
  const closeBuffer = useActiveChat((s) => s.closeBuffer);
  const openUser = useActiveChat((s) => s.openUser);
  const myPrefix = useActiveChat((s) => { const b = s.buffers[s.active]; const m = b?.members[s.nick]; return m?.prefixes || m?.prefix || ''; });
  const amOp = /[~&@!%]/.test(myPrefix);
  const myNick = useActiveChat((s) => s.nick);
  const myUmodes = useActiveChat((s) => s.umodes);
  const serverName = useActiveChat((s) => s.serverName);
  // Unread outside the active buffer — badge the mobile hamburger so new mail is visible.
  // Status (server console) only counts when the user opted to show that page.
  const otherUnread = useActiveChat((s) =>
    Object.entries(s.buffers).reduce((n, [k, b]) => {
      if (k === s.active && !s.chatCovered) return n;
      if (k === SERVER && !s.prefs.showStatus) return n;
      return n + (b.unread || 0);
    }, 0));
  const noticeAlert = useActiveChat((s) => !!s.chatCovered && ((s.buffers[s.active]?.unread || 0) > 0 || !!s.buffers[s.active]?.highlight));
  // PM only: en ligne / hors ligne next to the nick. Unknown until MONITOR or a 401.
  const peerPresence = useActiveChat((s) => {
    const b = s.buffers[s.active];
    if (!b || b.isChannel) return '';
    return queryPresence(b.name, s.friendsOnline, s.buffers);
  });
  // PM photo of the other person, never the account using Orbit.
  const peerAccount = useActiveChat((s) => {
    const b = s.buffers[s.active];
    if (!b || b.isChannel || b.name === SERVER || isNoticeBuffer(b.name)) return '';
    return resolveQueryAccount(b, b.name, s.nick, s.account, s.whois[b.name]);
  });
  const peerAvatar = useAvatarUrl(peerAccount || null);
  const topbarItems = usePluginRegistry((s) => s.ui);
  const [searching, setSearching] = useState(false);
  const menuBtn = (
    <button className={`nav-toggle${noticeAlert ? ' nav-toggle--alert' : ''}`} onClick={onMenu} aria-label={t('sidebar.channels')}>
      <Icon name="menu" size={20} />
      {otherUnread > 0 && <span className="nav-toggle__badge">{otherUnread > 99 ? '99+' : otherUnread}</span>}
    </button>
  );
  if (!bname) return <div className="topbar">{menuBtn}</div>;
  const n = members ? Object.keys(members).length : 0;
  const plug = topbarItems.filter((u) => u.slot === 'topbar_item');
  const leadNames = new Set<string>(TOPBAR_LEAD);
  const afterNotifyNames = new Set<string>(TOPBAR_AFTER_NOTIFY);
  const afterManageNames = new Set<string>(TOPBAR_AFTER_MANAGE);
  const plugLead = sortByPluginOrder(plug.filter((u) => leadNames.has(u.plugin)), TOPBAR_LEAD);
  const plugClock = sortByPluginOrder(plug.filter((u) => isClockPlugin(u.plugin)), TOPBAR_CLOCK);
  const plugAfterNotify = sortByPluginOrder(plug.filter((u) => afterNotifyNames.has(u.plugin)), TOPBAR_AFTER_NOTIFY);
  const plugAfterManage = sortByPluginOrder(plug.filter((u) => afterManageNames.has(u.plugin)), TOPBAR_AFTER_MANAGE);
  const plugRest = plug.filter((u) =>
    !leadNames.has(u.plugin) && !isClockPlugin(u.plugin)
    && !afterNotifyNames.has(u.plugin) && !afterManageNames.has(u.plugin));
  const plugEnd = topbarItems.filter((u) => u.slot === 'topbar_end');
  const manageBadges = topbarItems.filter((u) => u.slot === 'chanadmin_badge');
  const showManage = isChannel && amOp;
  // Channel info (i) when not managing the room.
  const showInfo = isChannel && !amOp;
  const isServer = bname === SERVER;
  const isNotices = isNoticeBuffer(bname);
  const noticeNick = noticeBufferNick(bname);
  const label = isServer ? 'Status' : isNotices ? (noticeNick || t('sidebar.notices')) : bname.replace(/^#/, '');
  const statusTitle = `Status: ${myNick || '…'}${myUmodes ? ` [+${myUmodes}]` : ''}${serverName ? ` on ${serverName}` : ''}`;
  if (searching || search) {
    return (
      <div className="topbar topbar--search">
        {menuBtn}
        <span className="topbar__searchicon"><Icon name="search" size={16} /></span>
        <input className="topbar__searchinput" name="message-search" type="search" autoComplete="off" autoFocus placeholder={t('topbar.searchIn', { label })}
          value={search} onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') { setSearch(''); setSearching(false); } }} />
        <button className="topbar__searchclose" onClick={() => { setSearch(''); setSearching(false); }} aria-label={t('topbar.closeSearch')}><Icon name="close" size={16} /></button>
      </div>
    );
  }
  return (
    <div className={`topbar ${isServer ? 'topbar--console' : ''} ${isNotices ? 'topbar--notices' : ''} ${isChannel ? 'topbar--channel' : ''}`}>
      {menuBtn}
      {isServer
        ? <span className="term-lights"><i /><i /><i /></span>
        : <span className={`topbar__av${!isChannel && peerAvatar ? ' topbar__av--photo' : ''}`} style={(!isChannel && peerAvatar) || (isNotices && !noticeNick) ? undefined : { background: avatarBg(bname) }} data-notices={isNotices || undefined}>{!isChannel && peerAvatar ? <img className="topbar__av-img" src={peerAvatar} alt="" /> : isChannel ? '#' : isNotices && !noticeNick ? '!' : label[0]?.toUpperCase()}</span>}
      <div className="topbar__meta">
        <span className="topbar__title">
          <span className="topbar__name">{isServer ? statusTitle : label}</span>
          {peerPresence && (
            <span className={`topbar__presence${peerPresence === 'on' ? ' is-on' : ' is-off'}`}>
              <span className="dot" aria-hidden="true" />
              {peerPresence === 'on' ? t('whois.online') : t('whois.offline')}
            </span>
          )}
          {!isServer && isChannel && showChannelModes && modes && modes !== '+' && (
            <span className="topbar__modes" title={t('topbar.modes')}>
              {formatChannelModes(modes, showExtendedModes ? modeParams : undefined)}
            </span>
          )}
        </span>
        {isServer && (
          <div className="topbar__sub">
            <span className="topbar__topic topbar__topic--muted">{t('topbar.serverTerminal')}</span>
          </div>
        )}
        {isNotices && (
          <div className="topbar__sub">
            <span className="topbar__topic topbar__topic--muted">{t('sidebar.noticesSub')}</span>
          </div>
        )}
        {!isServer && !isNotices && !isChannel && (
          <div className="topbar__sub">
            <span className="topbar__topic topbar__topic--muted">{t('sidebar.privateMessage')}</span>
          </div>
        )}
      </div>
      {/* invite → search → notifications → camera → pin / manage / ChanServ → info → members → clock → close */}
      {plugLead.length > 0 && <span className="topbar__plugins topbar__hide-mobile">{renderPlugins(plugLead)}</span>}
      <UmodeBadges />
      {!isServer && <button className="topbar__search topbar__hide-mobile" title={t('topbar.search')} aria-label={t('topbar.search')} onClick={() => setSearching(true)}><Icon name="search" size={19} /></button>}
      {isChannel && <NotifyMenu />}
      {/* Camera: desktop topbar only — mobile uses the ⋮ menu (topbar_more_item). */}
      {plugAfterNotify.length > 0 && <span className="topbar__plugins topbar__hide-mobile">{renderPlugins(plugAfterNotify)}</span>}
      {plugRest.length > 0 && <span className="topbar__plugins topbar__hide-mobile">{renderPlugins(plugRest)}</span>}
      {isChannel && <PinMenu />}
      {isChannel && showManage && (
        <button className="topbar__search topbar__hide-mobile topbar__manage" title={t('topbar.manage')} aria-label={t('topbar.manage')} onClick={() => setModal('chanadmin')}>
          <Icon name="sliders" size={19} />
          {manageBadges.map((u) => <PluginBoundary key={u.id} render={u.render} label="chanadmin_badge" />)}
        </button>
      )}
      {plugAfterManage.length > 0 && <span className="topbar__plugins topbar__hide-mobile">{renderPlugins(plugAfterManage)}</span>}
      {showInfo && (
        <button className="topbar__search topbar__hide-mobile topbar__manage" title={t('topbar.channelInfo')} aria-label={t('topbar.channelInfo')} onClick={() => setModal('chaninfo')}>
          <Icon name="info" size={19} />
        </button>
      )}
      {isChannel && <button className="topbar__pill" onClick={onMembers} title={t('topbar.membersTitle')} aria-label={t('topbar.members')}><span className="dot" />{n}</button>}
      {!isServer && !isNotices && !isChannel && bname && !isBouncerServiceNick(bname) && (
        <button className="topbar__search" title={t('topbar.userInfo', { nick: label })}
          aria-label={t('topbar.userInfo', { nick: label })} onClick={() => openUser(bname)}>
          <Icon name="user" size={19} />
        </button>
      )}
      {/* Visio-away alert, etc. — immediately left of leave (desktop) / ⋮ (mobile). */}
      {plugEnd.map((u) => <PluginBoundary key={u.id} render={u.render} label="topbar_end" />)}
      {plugClock.length > 0 && <span className="topbar__plugins topbar__clock">{renderPlugins(plugClock)}</span>}
      {!isServer && (
        <button className="topbar__leave topbar__hide-mobile" onClick={() => closeBuffer(bname)}
          title={isChannel ? t('sidebar.leaveRoom') : t('sidebar.closeConversation')}
          aria-label={isChannel ? t('sidebar.leaveRoom') : t('sidebar.closeConversation')}><Icon name="close" size={18} /></button>
      )}
      {!isServer && <TopbarMore bname={bname} isChannel={isChannel} isNotices={isNotices} amOp={amOp} showManage={showManage} showInfo={showInfo} onSearch={() => setSearching(true)} />}
    </div>
  );
}
