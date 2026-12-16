import i18n from '../i18n';
import { desktopNotify, blip } from '@/platform/notify';
import { unregisterPushOnAccountLogout } from '@/platform/push';
import type { IrcMessage, Member } from '../irc/types';
import { buildModeContext, parseModeChanges, applyChannelFlag, umodeLettersFrom221 } from '../irc/modes';
import { looksLikeMlock, mergeMlock, mlockLetters } from '../irc/mode-catalog';
import { translateUmodeNotice } from '../irc/umode-notices';
import { SERVER, canon, isChannelName, isPseudoBuffer, isBouncerServiceNick } from './context';
import { getExpectedBootChannels, normChan } from '../../lib/boot-ready';
import { prefetchLatestHistory } from './history-prefetch';
import { prefetchJoinedBufferMutes } from './mute-prefetch';
import type { StoreApi } from 'zustand';
import type { ChatState, KickInfo } from '../store';
import { findMemberKey, findWhoisKey, type StoreHelpers } from './helpers';
import { takeTextWhois } from './whois';
import { loadChanUrls, saveChanUrls } from './persistence';
import {
  announcePmOnline,
  isPmPeerOffline,
  markPmPeerOffline,
  noteOfflineAlreadyAnnounced,
  queryBufferKey,
  showMphistoryStoredHint,
  showOfflinePeerWarn,
  takeMphistoryStored,
} from './pm-presence';
import { setActiveOwner } from '@/lib/identity-storage';
import { asnToken } from '@/lib/whois-card';

interface NumericsDeps {
  get: StoreApi<ChatState>['getState'];
  set: StoreApi<ChatState>['setState'];
  helpers: StoreHelpers;
  closedChannels: Set<string>;
  lastCantSend: Record<string, number>;
  lastAwayNotice: Record<string, number>;
  clearWhois: (nick: string) => void;
  namesInFlight: Set<string>;
  historyAsked: Set<string>;
  muteAsked?: Set<string>;
  profileCache?: Map<string, { realname?: string; account?: string }>;
  persistNs?: string;
  pruneAutoJoin?: (ch: string) => void;
}

// Numerics that are handled elsewhere (this switch, switch-2 in handler.ts, or the
// client/server-info layer) and so must NOT be dumped by the generic fallback below.
const HANDLED_NUMERICS = new Set(['005', '328', '332', '333', '353', '366', '381', '396', '491', '900', '901', '321', '322', '323', '354', '372', '375', '376', '422', '451', '432', '433', '403', '405', '470', '471', '473', '474', '475', '476', '477', '489', '519', '520', '742', '926']);

const JOIN_DENIED: Record<string, { flag: string; reasonKey: string }> = {
  '403': { flag: '', reasonKey: 'nosuch' },
  '405': { flag: '', reasonKey: 'toomany' },
  '471': { flag: '+l', reasonKey: 'full' },
  '473': { flag: '+i', reasonKey: 'invite' },
  '474': { flag: '+b', reasonKey: 'banned' },
  '475': { flag: '+k', reasonKey: 'key' },
  '476': { flag: '', reasonKey: 'badmask' },
  '477': { flag: '+r', reasonKey: 'registered' },
  '489': { flag: '+z', reasonKey: 'tls' },
  '519': { flag: '', reasonKey: 'admin' },
  '520': { flag: '+O', reasonKey: 'oper' },
  '926': { flag: '', reasonKey: 'cban' },
};

function findWhois(table: ChatState['whois'], nick: string): ChatState['whois'][string] | undefined {
  const key = findWhoisKey(table, nick);
  return key ? table[key] : undefined;
}

function findSelfMember(buf: ChatState['buffers'][string] | undefined, nick: string): Member | undefined {
  if (!buf) return undefined;
  if (buf.members[nick]) return buf.members[nick];
  const folded = canon(nick);
  for (const [k, m] of Object.entries(buf.members)) {
    if (canon(k) === folded) return m;
  }
  return undefined;
}

function canSpeak(member: Member | undefined): boolean {
  const p = member?.prefixes || member?.prefix || '';
  return /[~&@%+]/.test(p);
}

/** InspIRCd/Anope 742: <me> <chan> <letter> <mlock> :Mode cannot be changed… */
function parseMlockRestricted(params: string[]): { chan: string; letter: string; mlock: string } | null {
  const chanIdx = params.findIndex((p) => isChannelName(p));
  if (chanIdx < 0) return null;
  const chan = params[chanIdx];
  const after = params.slice(chanIdx + 1);
  const letter = (after[0] || '').replace(/[^A-Za-z]/g, '').slice(0, 1);
  const raw = after[1] || '';
  const mlock = (looksLikeMlock(raw) ? mlockLetters(raw) : '') || letter;
  if (!mlock) return null;
  return { chan, letter, mlock };
}

/** InspIRCd/Unreal 470: <me> <from> <to> :You cannot join #from (…) so you are transferred to #to. */
function parseLinkChannel(params: string[]): { from: string; to: string; detail: string } | null {
  const names = params.filter((p) => isChannelName(p));
  if (!names.length) return null;
  const from = names[0];
  let to = names.find((n) => canon(n) !== canon(from)) || '';
  const last = params[params.length - 1] || '';
  const detail = isChannelName(last) && names.includes(last) ? '' : last;
  if (!to) {
    const m = detail.match(/(?:transferred|redirect(?:ed)?)\s+to\s+([#&]\S+)/i);
    if (m) to = m[1].replace(/[.,;!?]+$/, '');
  }
  return { from, to, detail };
}

function redirectDeniedMeta(detail: string): { flag: string; reasonKey: string } {
  const t = detail.toLowerCase();
  if (/extban|banned/.test(t)) return { flag: '+b', reasonKey: 'banned' };
  if (/invite/.test(t)) return { flag: '+i', reasonKey: 'invite' };
  if (/limit/.test(t)) return { flag: '+l', reasonKey: 'full' };
  if (/\bkey\b/.test(t)) return { flag: '+k', reasonKey: 'key' };
  return { flag: '+L', reasonKey: 'redirect' };
}

function suggestedChannel(from: string, text: string): string | undefined {
  const names = text.match(/[#&][^\s,.:;!?]+/g) || [];
  return names.find((n) => isChannelName(n) && canon(n) !== canon(from));
}

/** Split ERR_CANNOTSENDTOCHAN into calm +m vs ban/quiet — never conflate the two. */
function classifyCannotSend(ch: string, trailing: string, get: StoreApi<ChatState>['getState']): Extract<KickInfo['kind'], 'moderated' | 'mute'> {
  const text = trailing.toLowerCase();
  const banish = /\(\+[bq]\)|\bbanned\b|\bban(?:ned)?\b|\bquiet(?:ed)?\b|\bsilenced?\b/.test(text);
  const moderated = /\(\+m\)|\bmoderat|\bno.?voice|\bneed.?voice|\bonly\s+oper|\bvoices?\s+only/.test(text);
  if (banish && !moderated) return 'mute';
  if (moderated) return 'moderated';

  const buf = get().buffers[canon(ch)];
  const modes = buf?.modes || '';
  if (modes.includes('m') && !canSpeak(findSelfMember(buf, get().nick))) return 'moderated';
  if (modes.includes('m') && canSpeak(findSelfMember(buf, get().nick))) return 'mute';
  if (banish) return 'mute';
  // No clear signal: prefer the calmer +m reading when the channel is moderated.
  if (modes.includes('m')) return 'moderated';
  return 'mute';
}

// Numeric replies (RPL_*/ERR_*), split out of handler.ts. Returns true when the
// numeric was consumed. Every 3-digit reply is either handled by name here or
// routed by the generic fallback (errors → a ⚠ line where the user is looking,
// info → the server console), so nothing is ever dumped unlabelled.
export function makeNumerics({ get, set, helpers, closedChannels, lastCantSend, lastAwayNotice, clearWhois, namesInFlight, historyAsked, muteAsked = new Set(), profileCache, persistNs = '', pruneAutoJoin }: NumericsDeps) {
  const { ensureBuffer, patchBuffer, sysLine, serverLine, patchWhois } = helpers;
  // LIST: keep the previous catalogue on screen while a refresh is in flight
  // (wiping it on 321 made Explore look empty/stuck). Live-append only when
  // there was nothing to show yet.
  let listAcc: { name: string; users: number; topic: string }[] | null = null;
  let listLive = false;

  function applyJoinDenied(ch: string, code: string, detail: string, extra?: { flag?: string; reasonKey?: string; redirectTo?: string; suggested?: string }): void {
    const key = canon(ch);
    const existing = get().buffers[key];
    // Already refused — ignore further JOIN errors (no blip / sysLine spam).
    if (existing?.joinDenied) return;
    closedChannels.delete(key);
    pruneAutoJoin?.(ch);
    ensureBuffer(ch);
    const meta = JOIN_DENIED[code] || { flag: '', reasonKey: 'fallback' };
    const flag = extra?.flag ?? meta.flag;
    const reasonKey = extra?.reasonKey ?? meta.reasonKey;
    const redirectTo = extra?.redirectTo?.trim();
    const suggested = extra?.suggested?.trim();
    patchBuffer(ch, (b) => ({
      ...b,
      joined: false,
      joinDenied: {
        code, flag, reasonKey, detail: detail.trim(),
        ...(redirectTo && isChannelName(redirectTo) ? { redirectTo } : {}),
        ...(suggested && isChannelName(suggested) ? { suggested } : {}),
      },
    }));
    if (get().active !== key) set({ active: key });
    if (get().prefs.sound) blip();
  }

  function handleNumerics(msg: IrcMessage): boolean {
    switch (msg.command) {
      case '301': { // RPL_AWAY: <me> <nick> :<away message>
        const who = msg.params[1];
        const reason = msg.params[2] || '';
        patchWhois(who, (w) => ({ ...w, away: reason }));
        // If we have a query open with them (i.e. we just messaged them), tell us
        // they're away — throttled so it isn't repeated on every line.
        const key = canon(who);
        if (get().buffers[key] && Date.now() - (lastAwayNotice[key] || 0) > 60000) {
          lastAwayNotice[key] = Date.now();
          sysLine(who, i18n.t('system.userAway', { who, reason: reason ? `: ${reason}` : '' }), 'info');
        }
        return true;
      }
      case '352': { // RPL_WHOREPLY: <me> <chan> <user> <host> <server> <nick> <flags> :<hop> <real>
        const chan = msg.params[1];
        const who = msg.params[5];
        const flags = msg.params[6] ?? '';
        if (isChannelName(chan)) {
          patchBuffer(chan, (b) => {
            const mk = findMemberKey(b.members, who) || who;
            const m = b.members[mk];
            if (!m) return b;
            return { ...b, members: { ...b.members, [mk]: { ...m, user: msg.params[2] || m.user, host: msg.params[3] || m.host, oper: flags.includes('*'), bot: flags.includes('B'), away: flags.startsWith('G') } } };
          });
        }
        return true;
      }
      case '354': {
        // RPL_WHOSPCRPL (WHOX). IRCv3 sends requested fields in a *fixed* order
        // (t c u i h s n f d l a o r), not the order of letters in `%…`.
        // We ask `%tcnuhfar,152` → <me> <t> <c> <u> <h> <n> <f> <a> [:<r>]
        if (msg.params[1] !== '152') break; // not our query
        const chan = msg.params[2];
        const user = msg.params[3] || undefined;
        const host = msg.params[4] || undefined;
        const who = msg.params[5];
        const flags = msg.params[6] ?? '';
        const account = msg.params[7] && msg.params[7] !== '0' ? msg.params[7] : undefined;
        const realname = msg.params[8]?.trim() || undefined;
        if (isChannelName(chan)) {
          patchBuffer(chan, (b) => {
            const mk = findMemberKey(b.members, who) || who;
            const m = b.members[mk];
            if (!m) return b;
            return {
              ...b,
              members: {
                ...b.members,
                [mk]: {
                  ...m,
                  ...(user ? { user } : {}),
                  ...(host ? { host } : {}),
                  oper: flags.includes('*'),
                  bot: flags.includes('B'),
                  away: flags.startsWith('G'),
                  account,
                  ...(realname ? { realname } : {}),
                },
              },
            };
          });
        }
        if (realname && who === get().nick) get().client?.setRealname(realname);
        if (account && who === get().nick && !get().account) {
          set({ account });
          setActiveOwner(account, who);
        }
        if (profileCache && (realname || account)) {
          const prev = profileCache.get(canon(who)) || {};
          profileCache.set(canon(who), {
            realname: realname || prev.realname,
            account: account || prev.account,
          });
        }
        return true;
      }
      case '315': { // RPL_ENDOFWHO — nicklist ASL (GECOS) + account flags are in
        const whoTarget = msg.params[1];
        if (isChannelName(whoTarget)) {
          ensureBuffer(whoTarget);
          patchBuffer(whoTarget, (b) => (b.whoComplete ? b : { ...b, whoComplete: true }));
        }
        return true;
      }
      case '366': { // RPL_ENDOFNAMES → pull WHO (oper/away flags) + the channel modes
        const chan = msg.params[1];
        if (isChannelName(chan)) {
          namesInFlight.delete(canon(chan));
          ensureBuffer(chan);
          patchBuffer(chan, (b) => ({
            ...b,
            whoComplete: false,
            sessionJoinedAt: b.sessionJoinedAt || Date.now(),
          }));
          const home = (getExpectedBootChannels()[0] || '').trim();
          const looking = (get().active || '').trim();
          const urgent = (!!home && normChan(chan) === normChan(home))
            || (!!looking && normChan(chan) === normChan(looking));
          const client = get().client;
          client?.who(chan, { urgent });
          client?.queryChannelModes?.(chan, { urgent });
          // Join is complete here — CAP is ACK'd even if the server autojoin JOIN
          // raced ahead of draft/chathistory (or arrived without a self-JOIN).
          prefetchLatestHistory(get, historyAsked, chan);
        }
        return true;
      }
      case '742': { // ERR_MLOCKRESTRICTED: <me> <chan> <letter> <mlock> :<reason>
        const parsed = parseMlockRestricted(msg.params);
        if (!parsed) return true;
        ensureBuffer(parsed.chan);
        patchBuffer(parsed.chan, (b) => ({ ...b, mlock: mergeMlock(b.mlock, parsed.mlock + parsed.letter) }));
        const text = i18n.t('numerics.742', { mode: parsed.letter || parsed.mlock[0], mlock: parsed.mlock });
        serverLine(`⚠️ ${text}`, 'system');
        return true;
      }
      case '324': { // RPL_CHANNELMODEIS: <me> <chan> <modes> [params…]
        const chan = msg.params[1];
        if (!isChannelName(chan)) return true;
        ensureBuffer(chan);
        // Parse the modes + their params (key/limit) the same way as a live MODE.
        const client = get().client;
        const ctx = buildModeContext(client?.server.isupport ?? {}, client?.server.prefixModeToChar ?? {});
        const changes = parseModeChanges(msg.params[2] ?? '', msg.params.slice(3), ctx);
        let modes = '', modeParams: Record<string, string> = {};
        for (const c of changes) {
          if (c.kind === 'param' || c.kind === 'flag') ({ modes, modeParams } = applyChannelFlag(modes, modeParams, c));
        }
        patchBuffer(chan, (b) => ({ ...b, modes, modeParams }));
        return true;
      }
      case '329': { // RPL_CREATIONTIME: <me> <chan> <unixtime> — store it, don't spam the console
        const chan = msg.params[1];
        const ts = Number(msg.params[2]) || 0;
        if (isChannelName(chan)) { ensureBuffer(chan); patchBuffer(chan, (b) => ({ ...b, createdAt: ts })); }
        return true;
      }
      case '328': { // RPL_CHANNEL_URL / channel homepage
        const chan = msg.params[1];
        const url = (msg.params[2] || '').trim();
        if (isChannelName(chan) && url) {
          ensureBuffer(chan);
          const key = canon(chan);
          const buf = get().buffers[key];
          const stored = loadChanUrls(persistNs)[key] || '';
          const same = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
          const already = same(buf?.url || '', url)
            || same(stored, url)
            || !!buf?.messages.some((m) => m.kind === 'url' && same(m.text, url));
          patchBuffer(chan, (b) => (b.url === url ? b : { ...b, url }));
          // First sighting only — reconnect / page refresh re-sends 328.
          if (!already) sysLine(chan, url, 'url');
          if (!same(stored, url)) saveChanUrls({ ...loadChanUrls(persistNs), [key]: url }, persistNs);
        }
        return true;
      }
      case '321': { // RPL_LISTSTART
        listAcc = [];
        listLive = get().channels.length === 0;
        set({ listLoading: true, ...(listLive ? { channels: [] } : {}) });
        return true;
      }
      case '322': { // RPL_LIST: <me> <channel> <#users> :<topic>
        const name = msg.params[1];
        if (isChannelName(name)) {
          const entry = { name, users: Number(msg.params[2]) || 0, topic: (msg.params[3] || '').replace(/^\[\+[^\]]*\]\s*/, '') };
          if (listAcc) {
            if (listAcc.length < 50000) listAcc.push(entry);
            if (listLive) set({ channels: listAcc.slice() });
          } else {
            const cur = get().channels;
            if (cur.length < 50000) set({ channels: [...cur, entry] });
          }
        }
        return true;
      }
      case '323': // RPL_LISTEND
        set({ channels: listAcc ?? get().channels, listLoading: false });
        listAcc = null;
        listLive = false;
        return true;
      case '900': { // RPL_LOGGEDIN: <me> <nick!user@host> <account> :You are now logged in as …
        const account = msg.params[2] || '';
        set({ account });
        setActiveOwner(account, get().nick);
        // SASL ok under a 433-suffixed nick → offer manual NickServ RECOVER.
        get().refreshNickRecoverOffer?.();
        // JOIN can race SASL: mute GET was skipped while we were a guest.
        prefetchJoinedBufferMutes(get, muteAsked);
        return true;
      }
      case '901': { // RPL_LOGGEDOUT
        const prevAccount = get().account;
        set({ account: '' });
        setActiveOwner('', get().nick);
        if (prevAccount && get().client) void unregisterPushOnAccountLogout(get().client!, prevAccount);
        void import('../resume').then((m) => m.clearSaslResume());
        return true;
      }
      case '221': // RPL_UMODEIS: <me> <modestring> — our current user modes
        set({ umodes: umodeLettersFrom221(msg.params) });
        return true;
      case '396': { // RPL_HOSTHIDDEN: <me> <host> :is now your displayed host
        const host = (msg.params[1] || '').trim();
        if (host && !host.includes(' ')) set({ displayedHost: host });
        return true;
      }
      case '004': // RPL_MYINFO: <me> <servername> … — the ircd's own hostname
        set({ serverName: msg.params[1] || get().serverName });
        return true;
      case '005': { // RPL_ISUPPORT — NETWORK token is the public network name
        const net = get().client?.server.network;
        if (net) set({ ircNetwork: net });
        return true;
      }
      case '331': { // RPL_NOTOPIC
        const ch = msg.params[1];
        if (isChannelName(ch)) { ensureBuffer(ch); patchBuffer(ch, (b) => ({ ...b, topic: '' })); }
        return true;
      }
      case '333': { // RPL_TOPICWHOTIME: <me> <chan> <setter> <settime> — who set the topic + when
        const ch = msg.params[1];
        if (isChannelName(ch)) {
          ensureBuffer(ch);
          const by = msg.params[2] || ''; // nick!user@host on servers that record the full mask
          const at = Number(msg.params[3]) * 1000 || 0;
          patchBuffer(ch, (b) => ({ ...b, topicBy: by, topicAt: at }));
        }
        return true;
      }
      case '367': { // RPL_BANLIST: <me> <chan> <mask> [<who> <ts>] — collect into state
        const ch = msg.params[1];
        const mask = msg.params[2];
        if (isChannelName(ch) && mask) {
          const key = canon(ch);
          const entry = { mask, by: (msg.params[3] || '').split('!')[0], ts: Number(msg.params[4]) * 1000 || 0 };
          const cur = get().banlists[key] || [];
          if (cur.length < 5000) set({ banlists: { ...get().banlists, [key]: [...cur, entry] } }); // bound a flood of 367s
        }
        return true;
      }
      case '348':   // RPL_EXCEPTLIST (+e)
      case '346': { // RPL_INVEXLIST (+I) — collect into state for the channel panel
        const ch = msg.params[1];
        const mask = msg.params[2];
        if (isChannelName(ch) && mask) {
          const key = canon(ch);
          const entry = { mask, by: (msg.params[3] || '').split('!')[0], ts: Number(msg.params[4]) * 1000 || 0 };
          if (msg.command === '348') {
            const cur = get().exceptlists[key] || [];
            if (cur.length < 5000) set({ exceptlists: { ...get().exceptlists, [key]: [...cur, entry] } });
          } else {
            const cur = get().invexlists[key] || [];
            if (cur.length < 5000) set({ invexlists: { ...get().invexlists, [key]: [...cur, entry] } });
          }
        }
        return true;
      }
      case '941': { // RPL_SPAMFILTER — InspIRCd chanfilter +g list entry
        const ch = msg.params[1];
        const mask = msg.params[2];
        if (isChannelName(ch) && mask) {
          const key = canon(ch);
          const entry = { mask, by: (msg.params[3] || '').split('!')[0], ts: Number(msg.params[4]) * 1000 || 0 };
          const cur = get().filterlists[key] || [];
          if (cur.length < 5000 && !cur.some((e) => e.mask === mask)) {
            set({ filterlists: { ...get().filterlists, [key]: [...cur, entry] } });
          }
        }
        return true;
      }
      case '910': { // RPL_ACCESSLIST — InspIRCd autoop +w
        const ch = msg.params[1];
        const mask = msg.params[2];
        if (isChannelName(ch) && mask) {
          const key = canon(ch);
          const entry = { mask, by: (msg.params[3] || '').split('!')[0], ts: Number(msg.params[4]) * 1000 || 0 };
          const cur = get().autooplists[key] || [];
          if (cur.length < 5000 && !cur.some((e) => e.mask === mask)) {
            set({ autooplists: { ...get().autooplists, [key]: [...cur, entry] } });
          }
        }
        return true;
      }
      case '954': { // RPL_EXEMPTIONLIST — InspIRCd exemptchanops +X
        const ch = msg.params[1];
        const mask = msg.params[2];
        if (isChannelName(ch) && mask) {
          const key = canon(ch);
          const entry = { mask, by: (msg.params[3] || '').split('!')[0], ts: Number(msg.params[4]) * 1000 || 0 };
          const cur = get().exemptlists[key] || [];
          if (cur.length < 5000 && !cur.some((e) => e.mask === mask)) {
            set({ exemptlists: { ...get().exemptlists, [key]: [...cur, entry] } });
          }
        }
        return true;
      }
      case '368': // RPL_ENDOFBANLIST
      case '349': // RPL_ENDOFEXCEPTLIST
      case '347': // RPL_ENDOFINVEXLIST
      case '337': // RPL_ENDOFINVITELIST
      case '940': // RPL_ENDOFSPAMFILTER — InspIRCd chanfilter +g
      case '911': // RPL_ENDOFACCESSLIST — InspIRCd autoop +w
      case '953': // RPL_ENDOFEXEMPTIONLIST — InspIRCd +X
      case '960': // RPL_ENDOFPROPLIST — InspIRCd namedmodes
        return true; // list terminators — nothing to show
      case '961': // RPL_PROPLIST — namedmodes dump; not stored (modes already in buffer)
        return true;
      case '336': // RPL_INVITELIST (a channel you're invited to)
        if (msg.params[1]) serverLine(i18n.t('system.invitePending', { chan: msg.params[1] }));
        return true;
      case '341': { // RPL_INVITING: <me> <nick> <channel> — confirm our invite was sent
        const nick = msg.params[1] || '';
        const chan = msg.params[2] || '';
        if (isChannelName(chan) && get().buffers[canon(chan)]) {
          sysLine(chan, nick, 'invite', get().nick);
        } else {
          serverLine(i18n.t('system.inviteSent', { nick, chan }));
        }
        return true;
      }
      case '381': { // RPL_YOUREOPER — /oper succeeded
        const serverText = msg.params.length > 1 ? msg.params[msg.params.length - 1] : '';
        serverLine(i18n.t('numerics.381', { defaultValue: '' }) || serverText, 'oper');
        return true;
      }
      case '491': { // ERR_NOOPERHOST — /oper refused (no O-line)
        const serverText = msg.params.length > 1 ? msg.params[msg.params.length - 1] : '';
        serverLine(i18n.t('numerics.491', { defaultValue: '' }) || serverText, 'oper');
        if (get().prefs.sound) blip();
        return true;
      }
      case '461': { // ERR_NEEDMOREPARAMS — only intercept OPER (other 461 stay generic)
        if ((msg.params[1] || '').toUpperCase() === 'OPER') {
          const serverText = msg.params.length > 2 ? msg.params[msg.params.length - 1] : '';
          serverLine(i18n.t('numerics.461', { defaultValue: '' }) || serverText, 'oper');
          return true;
        }
        break;
      }
      case '305': // RPL_UNAWAY
        set({ away: false }); serverLine(i18n.t('system.awayOff'));
        return true;
      case '306': // RPL_NOWAWAY
        set({ away: true }); serverLine(i18n.t('system.awayOn'));
        return true;
      case '730': { // RPL_MONONLINE: <me> :<target>[,<target>…] came online
        const targets = (msg.params[1] || '').split(',').map((t) => t.split('!')[0]).filter(Boolean);
        if (!targets.length) return true;
        const online = { ...get().friendsOnline };
        let notice: { nick: string; where: 'tchat' } | null = null;
        for (const t of targets) {
          const key = t.toLowerCase();
          const prev = online[key];
          online[key] = true;
          // First MONITOR snapshot is unknown→online: don't toast everyone already there.
          if (prev === false && get().friends.some((f) => f.toLowerCase() === key)) {
            notice = { nick: t, where: 'tchat' };
            desktopNotify(
              i18n.t('banners.friendOnlineTitle'),
              i18n.t('banners.friendOnlineChat', { nick: t }),
            );
            if (get().prefs.sound) blip();
          }
          // Open PM still waiting for this peer → CONNEXION (even without a shared channel).
          announcePmOnline(get().buffers, helpers.sysLine, t, Date.now());
        }
        set({ friendsOnline: online, ...(notice ? { friendNotice: notice } : {}) });
        return true;
      }
      case '731': { // RPL_MONOFFLINE
        const targets = (msg.params[1] || '').split(',').map((t) => t.split('!')[0]).filter(Boolean);
        if (!targets.length) return true;
        const online = { ...get().friendsOnline };
        for (const t of targets) {
          const wasOnline = online[t.toLowerCase()] === true;
          online[t.toLowerCase()] = false;
          const qKey = queryBufferKey(get().buffers, t);
          if (!qKey || isPmPeerOffline(t)) continue;
          // Transition online→offline (PM-only, no shared-channel QUIT): show QUIT.
          // Initial MONITOR snapshot (session resume / reopen): say they're offline.
          if (wasOnline) {
            helpers.sysLine(qKey, i18n.t('system.quit', { nick: t }), 'quit', t, '', Date.now());
          } else {
            const display = get().buffers[qKey]?.name || t;
            helpers.sysLine(qKey, i18n.t('system.offline', { nick: display }), 'info', display, '', Date.now());
          }
          // MONITOR already told the user — skip a later 401 red triangle (openQuery/MARKREAD).
          noteOfflineAlreadyAnnounced(t);
          markPmPeerOffline(t);
        }
        set({ friendsOnline: online });
        return true;
      }
      case '732': // RPL_MONLIST
      case '733': // RPL_ENDOFMONLIST
        return true;
      case '401': { // ERR_NOSUCHNICK
        const nk = msg.params[1] || '';
        const w = findWhois(get().whois, nk);
        if (w) {
          // yomirc text WHOIS: print the miss to its window and drop the entry.
          const dest = w.printTo || takeTextWhois(nk);
          if (w.printTo) takeTextWhois(nk);
          if (dest) { sysLine(dest, `* ${w.nick} No such nick/channel`, 'system'); clearWhois(w.nick); return true; }
          // Not online — try WHOWAS for last-known info; 406/369 will mark notFound if absent.
          if (canon(get().profileUser) === canon(nk) || canon(get().profileUser) === canon(w.nick)) {
            get().client?.whowas(nk || w.nick);
            return true;
          }
          patchWhois(w.nick, (ww) => ({ ...ww, loading: false }));
          return true;
        }
        // Background 401 (WHOIS/MARKREAD/TAGMSG to an offline nick or the fake
        // $server console). Don't dump it into whatever channel is focused —
        // only a query with that nick (e.g. /msg to someone gone) is user-facing.
        // Notice inboxes (`$notice:Nick`) are local buffers — never treat them as nicks.
        // ZNC module nicks (*status, *sasl) are phantoms — MARKREAD/WHOIS 401 is noise.
        if (isPseudoBuffer(nk) || isBouncerServiceNick(nk)) return true;
        // Open PM: clear the optimistic clock (no echo-message for offline targets).
        if (nk && get().buffers[canon(nk)]) {
          helpers.promoteLocalOutgoing(nk);
          markPmPeerOffline(nk);
          // Soft-hint only when the server confirmed storage (NOTE MPHISTORY_STORED
          // before this 401). CAP alone is not enough — no account → lost message.
          if (takeMphistoryStored(nk)) {
            showMphistoryStoredHint({
              buffers: get().buffers,
              nick: nk,
              sysLine: helpers.sysLine,
            });
            return true;
          }
          // One note per offline spell — a follow-up MARKREAD/TAGMSG 401 is noise.
          // The PM top bar shows hors ligne; don't paint a red error in the transcript.
          showOfflinePeerWarn({ buffers: get().buffers, nick: nk });
          const presence = { ...get().friendsOnline };
          presence[nk.toLowerCase()] = false;
          set({ friendsOnline: presence });
          return true;
        }
        serverLine(nk ? `${nk}: ${i18n.t('numerics.401', { nick: nk })}` : i18n.t('numerics.401'), 'info');
        return true;
      }
      case '451': // ERR_NOTREGISTERED — command sent before 001 (plugin/handshake race)
        return true;
      case '502': // ERR_USERSDONTMATCH — "Can't change mode for other users"
        // Orbit queries `MODE <nick>` after 001; via ZNC the local nick often
        // differs from the ircd nick, so this lands in the focused salon as
        // the untranslated key `numerics.502`. Swallow it — not user-facing.
        return true;
      case '406': { // ERR_WASNOSUCHNICK — WHOWAS miss (nick never seen / no history)
        const nk = msg.params[1];
        const w = findWhois(get().whois, nk);
        if (w) {
          const dest = w.printTo || takeTextWhois(nk);
          if (w.printTo) takeTextWhois(nk);
          if (dest) { sysLine(dest, `* ${w.nick} was never on this network`, 'system'); clearWhois(w.nick); return true; }
          patchWhois(w.nick, (ww) => ({ ...ww, loading: false, notFound: true }));
          return true;
        }
        break;
      }
      case '404': { // ERR_CANNOTSENDTOCHAN — distinguish +m (calm) from ban/quiet (restricted)
        const ch = msg.params[1];
        if (!isChannelName(ch)) return true;
        const now = Date.now();
        if (now - (lastCantSend[ch] || 0) < 12000) return true;
        lastCantSend[ch] = now;
        const trailing = (msg.params[msg.params.length - 1] || '').trim();
        const kind = classifyCannotSend(ch, trailing, get);
        const lineKey = kind === 'moderated' ? 'system.cantWriteModerated' : 'system.cantWriteRestricted';
        const titleKey = kind === 'moderated' ? 'system.cantWriteModeratedTitle' : 'system.cantWriteRestrictedTitle';
        const bodyKey = kind === 'moderated' ? 'system.cantWriteModeratedBody' : 'system.cantWriteRestrictedBody';
        sysLine(ch, i18n.t(lineKey), 'system');
        desktopNotify(i18n.t(titleKey, { ch }), i18n.t(bodyKey));
        if (get().prefs.sound) blip();
        // +m without voice → modal (same shape as CBAN). Ban/quiet → toast.
        set({
          kicked: { channel: ch, by: '', reason: trailing, kind },
          ...(kind === 'moderated' ? { modal: 'moderated' as const } : {}),
        });
        return true;
      }
      case '470': { // ERR_LINKCHANNEL — InspIRCd/Unreal redirect (+L or extban d:)
        const parsed = parseLinkChannel(msg.params);
        if (!parsed) return true;
        const failed = /cannot be redirected|circular/i.test(parsed.detail);
        const meta = redirectDeniedMeta(parsed.detail);
        applyJoinDenied(parsed.from, '470', parsed.detail, {
          flag: meta.flag,
          reasonKey: meta.reasonKey,
          redirectTo: failed ? undefined : parsed.to || undefined,
        });
        return true;
      }
      case '403': { // ERR_NOSUCHCHANNEL — also used for secret/+i refusals on some paths
        const ch = msg.params[1];
        if (isChannelName(ch) && get().buffers[canon(ch)]) {
          applyJoinDenied(ch, '403', msg.params[msg.params.length - 1] || '');
          return true;
        }
        // Unknown channel name (typo /msg etc.) → Status once, not a joinDenied card.
        const text = (i18n.t('numerics.403', { defaultValue: '' }) as string)
          || msg.params[msg.params.length - 1] || '403';
        sysLine(SERVER, `⚠️ ${text}`, 'system');
        if (get().prefs.sound) blip();
        return true;
      }
      case '405': // ERR_TOOMANYCHANNELS
      case '471': // ERR_CHANNELISFULL (+l)
      case '473': // ERR_INVITEONLYCHAN (+i)
      case '474': // ERR_BANNEDFROMCHAN (+b)
      case '475': // ERR_BADCHANNELKEY (+k)
      case '476': // ERR_BADCHANMASK
      case '477': // ERR_NEEDREGGEDNICK (+r) — InspIRCd
      case '489': // ERR_SECUREONLYCHAN (+z)
      case '519': // ERR_ADMONLYCHAN
      case '520': { // ERR_OPERONLYCHAN (+O)
        const ch = msg.params[1];
        if (!isChannelName(ch)) return true;
        applyJoinDenied(ch, msg.command, msg.params[msg.params.length - 1] || '');
        return true;
      }
      case '926': { // ERR_BADCHANNEL (m_cban): join refused — channel is CBANed network-wide
        const ch = msg.params[1] || '';
        if (!isChannelName(ch)) return true;
        const full = msg.params.length > 1 ? msg.params[msg.params.length - 1] : '';
        const reason = full.replace(/^Channel\s+\S+\s+is\s+CBANed:\s*/i, '').trim() || full;
        applyJoinDenied(ch, '926', reason, { suggested: suggestedChannel(ch, reason) });
        return true;
      }
      case '375': // RPL_MOTDSTART — keep the server's ":- <server> Message of the day -" line
        serverLine(msg.params[1] || 'Message of the day', 'motd');
        return true;
      case '372': // RPL_MOTD — body lines (may include mIRC colour codes from InspIRCd)
        serverLine(msg.params[1] || '', 'motd');
        return true;
      case '376': // RPL_ENDOFMOTD — no extra line; the styled block already marks the MOTD
        return true;
      case '422': // ERR_NOMOTD
        serverLine(msg.params[1] || 'No MOTD', 'motd');
        return true;
      case '432': // ERR_ERRONEUSNICKNAME
      case '433': { // ERR_NICKNAMEINUSE — post-handshake NICK (/nick, settings, status menu)
        const wanted = msg.params[1] || '';
        const serverText = msg.params.length > 2 ? msg.params[msg.params.length - 1] : '';
        const text = (i18n.t(`numerics.${msg.command}`, { nick: wanted }) as string) || serverText;
        const offer = get().nickRecoverOffer;
        // Recover only the account nick, and only when that exact nick is refused.
        const account = (get().account || '').trim();
        const owns = msg.command === '433'
          && !!account
          && !!wanted
          && canon(wanted) === canon(account)
          && canon(get().nick) !== canon(wanted);
        set({
          nickError: { nick: wanted, code: msg.command, text },
          ...(owns ? { wantedNick: wanted } : {}),
          // RECOVER then NICK can race the ghost — let the user click again.
          ...(offer?.pending ? { nickRecoverOffer: { ...offer, pending: false, done: false } } : {}),
        });
        if (owns) get().refreshNickRecoverOffer?.();
        sysLine(get().active || SERVER, `⚠️ ${text}`, 'system');
        if (get().prefs.sound) blip();
        return true;
      }
    }

    if (msg.command === '421' && /^MPHISTORY$/i.test(msg.params[1] || '') && get().pmHistoryClearAll) {
      set({
        pmHistoryClearAll: null,
        pmHistoryClearError: i18n.t('caps.server.clearHistoryUnavailable'),
      });
      return true;
    }
    // PINS is ChanServ-only (cs_pins). A stale plugin that still sends a raw
    // client command must not fill Status with "Commande inconnue" + beep.
    if (msg.command === '421' && /^PINS$/i.test(msg.params[1] || '')) {
      return true;
    }

    // Every remaining numeric is recognised (see irc/numerics.ts) and routed:
    // errors → a visible ⚠ line where the user is looking; everything else →
    // the server console. Nothing is ever dumped unlabelled.
    if (/^\d{3}$/.test(msg.command) && !HANDLED_NUMERICS.has(msg.command)) {
      const code = msg.command;
      const numerics = get().client?.numerics;
      const serverText = msg.params.length > 1 ? msg.params[msg.params.length - 1] : '';
      if (numerics?.isError(code)) {
        const ctx = msg.params[1];
        // Prefer the channel named by the numeric (e.g. 482 #salon). Otherwise:
        // a recent composer /command → active buffer (red ⚠ callout); Orbit's own
        // traffic (auto-JOIN, etc.) → Status — dedicated join/kick errors keep
        // their popups via the cases above.
        const namedChan = ctx && isChannelName(ctx) && get().buffers[canon(ctx)] ? ctx : '';
        const manual = Date.now() < (get().userCmdEchoUntil || 0);
        const dest = namedChan || (manual ? (get().active || SERVER) : SERVER);
        const text = i18n.t(`numerics.${code}`, { defaultValue: '' }) || serverText || code;
        sysLine(dest, `⚠️ ${text}`, 'system');
        if (get().prefs.sound) blip();
        return true;
      }
      // Informational numeric Orbit does not name yet → Status, with the code
      // so it can be given a real label later. Known notes stay plain Info.
      const label = numerics?.name(code);
      const umodeNote = translateUmodeNotice(serverText, get().nick);
      if (umodeNote !== null) {
        if (umodeNote) serverLine(umodeNote, 'info');
        return true;
      }
      if (code === '569') {
        const parsed = asnToken(msg.params);
        const nick = parsed?.nick || msg.params[1] || '';
        const asn = (parsed?.asn || '*').replace(/^AS/i, '');
        const org = parsed?.org || '';
        const text = /^\d+$/.test(asn)
          ? (org
            ? i18n.t('system.asnKnownOrg', { nick, asn, org })
            : i18n.t('system.asnKnown', { nick, asn }))
          : i18n.t('system.asnUnknown', { nick });
        serverLine(text, 'info');
        return true;
      }
      if (code === '770') {
        const keys = msg.params.slice(1).join(' ').split(/\s+/).map((k) => k.trim()).filter(Boolean);
        serverLine(keys.length
          ? i18n.t('system.metadataAllowed', { keys: keys.join(', ') })
          : (serverText || code), 'info');
        return true;
      }
      const body = (label && !serverText ? `[${label}]` : msg.params.slice(1).join(' ')).trim();
      // Named replies (001 welcome, 002 your host, 251–266 lusers, …) are plain
      // Info and group into one status card. Only a code Orbit has no name for
      // keeps the "unknown" badge, so it can be labelled later.
      if (label) serverLine(body || label, 'info');
      else serverLine(body || code, 'raw', code);
      return true;
    }

    return false;
  }

  return { handleNumerics };
}
