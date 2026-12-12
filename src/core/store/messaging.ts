// PRIVMSG / NOTICE sub-handler — the messaging hot path.
//
// Turns an incoming message/notice into a chat line: server-notice + FILEHOST +
// Cloudflare-challenge special-casing, client-side ignore, plugin message
// filters, CTCP ACTION, host/status-mask routing, services routing (so a *Serv
// PM never opens a query), channel-context, chathistory/multiline batch
// collection, and mention/notify. Split out of handler.ts; the dispatcher calls
// handleMessaging(msg, me) before its command switch.
import i18n from '../i18n';
import { translateUmodeNotice } from '../irc/umode-notices';
import { desktopNotify, blip } from '@/platform/notify';
import { usePluginRegistry } from '@/modules/registry';
import { getConfig } from '../config';
import { isService, isNickServ, isStatusService, maskSecret, routeMessage, hasServiceTag, shouldPopupNickServ } from '../services';
import { mergeMlock, parseMlockNotice } from '../irc/mode-catalog';
import { chanServInfoRevealActive, isChanServInfoNotice, parseChanServInfo } from './chanserv-info';
import { ingestNickServNotice, noteManualNickServQuery, nickServAutoQueryActive } from './nickserv-info';
import { extractFilehostToken, filehostTokenFresh } from './upload';
import {
  SERVER, newId, isupport, canon, isChannelName, isPseudoBuffer, isBouncerServiceNick,
  historyCollect, multilineCollect, inHistoryBatch, inMultilineBatch,
} from './context';
import { resolveNoticeDest, noticeIsChannelEcho, sharedChannelsWith, noticeScopeFor, noticeIsServerOrigin } from './notices';
import { rememberQueryAccount } from './helpers';
import { announcePmOnline } from './pm-presence';
import { shouldHideGardianStatsNotice } from './gardian-stats';
import { stripFormatting } from './text';
import { servicesLoginFromNotice } from '@/lib/register-identify';
import { setActiveOwner } from '@/lib/identity-storage';
import type { ChatMessage, IrcMessage, MessageKind } from '../irc/types';
import type { StoreApi } from 'zustand';
import type { ChatState } from '../store';
import type { StoreHelpers } from './helpers';

// Real networks have a handful of services; the cap only bites a server minting
// endless fake service-tagged nicks to grow the learned set without bound.
const KNOWN_SERVICES_CAP = 256;

/** Refusal notices from MPHISTORY CLEAR, as a settings-row message. */
export function pmHistoryClearFailure(text: string): string | null {
  const line = text.trim();
  if (line === '*** You must be logged into services to clear private history')
    return i18n.t('caps.server.clearHistoryNeedAccount');
  if (/^\*\*\* Usage: MPHISTORY CLEAR\b/i.test(line))
    return i18n.t('caps.server.clearHistoryFailed');
  return null;
}

/** Server confirmed `MPHISTORY CLEAR`. No nick means `CLEAR *` (every PM). */
function mphistoryCleared(text: string): { n: number; nick?: string } | null {
  const m = /^\*\*\* Cleared (\d+) private history lines?(?: with (\S+))?$/.exec(text.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const nick = m[2];
  if (nick && (nick === '*' || nick.startsWith('#') || nick.startsWith('&'))) return null;
  return nick ? { n, nick } : { n };
}

/** Client tags plugins may read (skip tags already mapped to first-class fields). */
function clientTagsForPlugins(tags: Record<string, string>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) {
    if (!k.startsWith('+')) continue;
    if (k === '+draft/reply' || k === '+draft/channel-context') continue;
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

interface MessagingDeps {
  get: StoreApi<ChatState>['getState'];
  set: StoreApi<ChatState>['setState'];
  knownServices: Set<string>;
  filehost: {
    resolve: ((token: string) => void) | null;
    reject: ((err: Error) => void) | null;
    timer: ReturnType<typeof setTimeout> | null;
    lateToken?: string | null;
    lateAt?: number;
    awaitingLate?: boolean;
  };
  helpers: StoreHelpers;
  /** canon channel → expiry ms for a ChanServ INFO/MODE query we issued. */
  mlockAsked?: Map<string, number>;
}

export function makeMessaging({ get, set, knownServices, filehost, helpers, mlockAsked }: MessagingDeps) {
  const { addMessage, patchBuffer, ensureBuffer, serverLine, announceLine, sysLine, tsOf } = helpers;
  const asked = mlockAsked ?? new Map<string, number>();

  function mlockQueryActive(): boolean {
    const now = Date.now();
    let active = false;
    for (const [k, exp] of asked) {
      if (now > exp) asked.delete(k);
      else active = true;
    }
    return active;
  }

  let csInfoChan = '';
  let csInfoAt = 0;

  function applyChanServPublic(text: string): void {
    const parsed = parseChanServInfo(text);
    if (parsed.chan) { csInfoChan = parsed.chan; csInfoAt = Date.now(); }
    const chan = parsed.chan || (Date.now() - csInfoAt < 12_000 ? csInfoChan : '');
    if (!chan || !isChannelName(chan)) return;
    if (!parsed.founder && !parsed.description && parsed.official === undefined
      && parsed.topicLock === undefined) return;
    ensureBuffer(chan);
    patchBuffer(chan, (b) => ({
      ...b,
      ...(parsed.founder ? { csFounder: parsed.founder } : {}),
      ...(parsed.description ? { csDescription: parsed.description } : {}),
      ...(parsed.official !== undefined ? { csOfficial: parsed.official } : {}),
      ...(parsed.topicLock !== undefined ? { csTopicLock: parsed.topicLock } : {}),
    }));
  }

  function applyChanServMlock(text: string): void {
    const parsed = parseMlockNotice(text);
    if (!parsed?.mlock) return;
    let chan = parsed.chan || '';
    if (!chan) {
      const pending = [...asked.keys()].filter((k) => (asked.get(k) || 0) > Date.now());
      if (pending.length === 1) chan = pending[0];
    }
    if (!chan || !isChannelName(chan)) return;
    ensureBuffer(chan);
    patchBuffer(chan, (b) => ({ ...b, mlock: mergeMlock(b.mlock, parsed.mlock) }));
  }

  // Handle a PRIVMSG/NOTICE. Returns true when it was one (and handled). `me` is
  // the client's current nick.
  function handleMessaging(msg: IrcMessage, me: string): boolean {
    if (msg.command !== 'PRIVMSG' && msg.command !== 'NOTICE') return false;
    const target = msg.params[0];
    let text = msg.params[1] ?? '';
    const self = msg.nick === me;
    if (msg.command === 'NOTICE') {
      const loggedIn = servicesLoginFromNotice(text, me);
      if (loggedIn && (get().account || '').toLowerCase() !== loggedIn.toLowerCase()) {
        set({ account: loggedIn });
        setActiveOwner(loggedIn, me);
        get().refreshNickRecoverOffer?.();
      }
    }

    // FILEHOST token / help — may arrive as a bare server NOTICE *or* from a
    // services-looking nick!user@host. Always intercept before normal routing so
    // an in-flight upload never times out waiting for a swallowed/misrouted line.
    if (msg.command === 'NOTICE' && /FILEHOST|file hosting|\/upload\?[^ \t]*token=/i.test(text)) {
      // CHATHISTORY / +H replay is not a reply to the upload we just asked for.
      if (inHistoryBatch(msg)) return true;
      const tok = extractFilehostToken(text);
      if (tok) {
        if (filehost.resolve) {
          // Reply to the FILEHOST we just sent — accept even if claims look odd.
          if (filehost.timer) clearTimeout(filehost.timer);
          const r = filehost.resolve; filehost.resolve = null; filehost.reject = null;
          filehost.awaitingLate = false;
          r(tok);
        } else if (filehost.awaitingLate && filehostTokenFresh(tok)) {
          // NOTICE after our wait timed out — keep a fresh JWT for the retry.
          if (filehost.timer) clearTimeout(filehost.timer);
          filehost.lateToken = tok;
          filehost.lateAt = Date.now();
          filehost.awaitingLate = false;
        }
        // else: unsolicited / stale replay — swallow, do not stash
      } else if (/must be logged in|not (logged|identif|authentic)|identifi|compte (enregistré|NickServ)/i.test(text)) {
        if (filehost.timer) clearTimeout(filehost.timer);
        const rj = filehost.reject; filehost.resolve = null; filehost.reject = null;
        rj?.(new Error('not_identified'));
      }
      return true; // swallow all FILEHOST service notices
    }

    // Server-originated NOTICE (to "*", or a server-name prefix) → console.
    // A nick-only prefix (ChanServ, Operateur) is a user/service, not the ircd.
    if (msg.command === 'NOTICE' && noticeIsServerOrigin(msg)) {
      const cleared = mphistoryCleared(text);
      if (cleared) {
        if (!cleared.nick) {
          for (const [key, buf] of Object.entries(get().buffers)) {
            if (buf && !buf.isChannel && buf.mphistoryReplay)
              patchBuffer(key, (b) => (b.mphistoryReplay ? { ...b, mphistoryReplay: false } : b));
          }
          set({ pmHistoryClearAll: { phase: 'done', n: cleared.n } });
          return true;
        }
        // The PM may already be gone (close + delete). Don't recreate the tab.
        // One confirmation per click: a second notice for the same nick is dropped.
        const key = canon(cleared.nick);
        const buf = get().buffers[key];
        if (buf) {
          const clearing = get().pmHistoryClearing || {};
          const show = !!buf.mphistoryReplay || !!clearing[key];
          patchBuffer(cleared.nick, (b) => (b.mphistoryReplay ? { ...b, mphistoryReplay: false } : b));
          if (clearing[key]) {
            const next = { ...clearing };
            delete next[key];
            set({ pmHistoryClearing: next });
          }
          if (show) sysLine(cleared.nick, i18n.t('system.mphistoryCleared', { nick: cleared.nick }), 'info');
        }
        return true;
      }
      // Guest or bad target: the ircd refuses CLEAR. Show it on the settings option.
      const clearFail = pmHistoryClearFailure(text);
      if (clearFail) {
        const patch: { pmHistoryClearing: Record<string, true>; pmHistoryClearAll?: null; pmHistoryClearError?: string } = {
          pmHistoryClearing: {},
        };
        if (get().pmHistoryClearAll) {
          patch.pmHistoryClearAll = null;
          patch.pmHistoryClearError = clearFail;
        }
        set(patch);
        return true;
      }
      // Cloudflare/Turnstile anti-bot gate during REGISTER → surface it in the
      // account UI instead of dumping the raw challenge link in the console.
      const inReg = get().reg.busy || !!get().reg.challengeUrl;
      const challenge = text.match(/(https?:\/\/\S+\/cloudflare\/verify\/\S+)/i);
      if (challenge && /ctx=register/i.test(challenge[1])) {
        set({ reg: { ...get().reg, step: 'code', busy: false, error: '', challengeUrl: challenge[1],
          info: i18n.t('reg.antibotInfo') } });
        return true; // swallow — shown as a button in the Connexion tab
      }
      if (inReg && /défi anti-robot|code de vérification vous sera envoyé/i.test(text)) {
        return true; // swallow the companion turnstile lines
      }
      const umodeNote = translateUmodeNotice(text, get().nick);
      if (umodeNote !== null) {
        if (umodeNote) serverLine(umodeNote, 'info');
        return true; // recognised (+D/+d) — hide raw / avoid wrong polarity
      }
      serverLine(text, 'info');
      return true;
    }
    // Client-side ignore: drop messages from ignored nicks (not our own).
    if (!self && msg.nick) {
      const lc = msg.nick.toLowerCase();
      if (get().ignored.some((n) => n.toLowerCase() === lc)) return true;
    }
    // Gardian login stats: once per session (RPC identify must not re-show it).
    if (msg.command === 'NOTICE' && shouldHideGardianStatsNotice(msg.nick || '', text)) {
      return true;
    }
    // NickServ auto-probes (Compte) — swallow echo so Status stays clean.
    // ChanServ INFO reveal is armed only from slash handlers in commands.ts:
    // echo-message of plugin probes (orbit-chanserv RegisterWatch / panel) must
    // NOT open a reveal window, or the dump lands in the salon.
    if (self && msg.command === 'PRIVMSG' && /^nickserv$/i.test(target || '')) {
      if (nickServAutoQueryActive()) return true;
      noteManualNickServQuery(text);
    }
    // ChanServ INFO/MODE (MLOCK) — capture for UI; hide auto-probes (orbit-chanserv / RPC fallback).
    if (msg.command === 'NOTICE' && /^chanserv$/i.test(msg.nick || '')) {
      applyChanServMlock(text);
      applyChanServPublic(text);
      if (mlockQueryActive()) return true;
      // Auto INFO dumps must not land in the salon; only a manual INFO reveals them.
      if (isChanServInfoNotice(text) && !chanServInfoRevealActive()) return true;
    }
    if (msg.command === 'NOTICE' && /^nickserv$/i.test(msg.nick || '')) {
      if (ingestNickServNotice(text) || nickServAutoQueryActive()) return true;
    }
    // Plugin message filters: a plugin can hide a message from the chat
    // display (e.g. a service's machine-readable control lines). The plugin
    // still receives it via on('raw').
    const mfilters = usePluginRegistry.getState().messageFilters;
    // A plugin filter that throws must not abort handling of the message.
    const filtered = mfilters.some((f) => {
      try { return f.fn({ nick: msg.nick || '', command: msg.command, target, text, tags: clientTagsForPlugins(msg.tags) }); }
      catch (e) { console.error('[plugins] message filter threw', e); return false; }
    });
    if (filtered) return true;
    let kind: MessageKind = msg.command === 'NOTICE' ? 'notice' : 'privmsg';
    // CTCP ACTION
    if (text.startsWith('\x01ACTION ') && text.endsWith('\x01')) {
      text = text.slice(8, -1);
      kind = 'action';
    } else if (text.startsWith('\x01') && text.endsWith('\x01')) {
      return true; // other CTCP — ignore for now
    }
    // Host/server-mask broadcast ("$*" / "$$host" / "$#server", oper/services):
    // show in the active buffer so users actually see the announce.
    if (target && target[0] === '$') {
      announceLine(
        `📢 ${i18n.t('system.broadcast', { nick: msg.nick || '?', target, msg: text })}`,
        'info',
      );
      if (get().prefs.sound) blip();
      return true;
    }
    // STATUSMSG: a target like "@#chan" / "+#chan" addresses only members at
    // that status. Strip the prefix, route to the channel, and tag the line.
    let chanTarget = target;
    let statusTag = '';
    if (target && isupport.statusPrefixes.includes(target[0]) && isChannelName(target.slice(1))) {
      const lvl = target[0];
      chanTarget = target.slice(1);
      statusTag = lvl === '+' ? '🔉 voix+ · ' : lvl === '%' ? '🛡 halfops+ · ' : '🔒 ops · ';
    }
    // The report service (ReportServ) is not a conversation: route both our own
    // "REPORT …" command echo and its replies to the Status window, so filing a
    // report never spawns a ReportServ PM buffer.
    const reportSvc = (getConfig().report.service || '').toLowerCase();
    const otherParty = (self ? chanTarget : msg.nick) || '';
    const isChan = isChannelName(chanTarget);
    const toReportSvc = !!reportSvc && !isChan && otherParty.toLowerCase() === reportSvc;
    // Some ircds tag anything from a U-lined services pseudo-client,
    // delivered on the message-tags cap — authoritative and name-agnostic. Remember
    // the nick so our own later messages to it (which carry no tag) route the same,
    // and fall back to the *Serv name convention when neither tag nor memory apply.
    if (!self && hasServiceTag(msg.tags) && msg.nick && knownServices.size < KNOWN_SERVICES_CAP) knownServices.add(canon(msg.nick));
    const svcParty = !isChan && !!otherParty &&
      (hasServiceTag(msg.tags) || isService(otherParty) || knownServices.has(canon(otherParty)));
    const nickServParty = !isChan && isNickServ(self ? chanTarget : (msg.nick || ''));
    const statusParty = !isChan && isStatusService(self ? chanTarget : (msg.nick || ''));
    // Notices are not a conversation: they land in an open PM with the sender,
    // a channel we share, or the window you are looking at — never a new tab.
    const route = routeMessage({
      isChannel: isChan, reportService: toReportSvc, nickServParty,
      statusService: statusParty, serviceParty: svcParty, isNotice: kind === 'notice',
    });
    const toActive = route === 'active';
    const chanCtx = !isChan ? msg.tags['+draft/channel-context'] : undefined;
    let bufferName = route === 'channel'
      ? chanTarget
      : route === 'report'
        ? SERVER
        : route === 'active'
          ? (get().active || SERVER)
          : (self ? chanTarget : msg.nick);
    let noticeScope: ChatMessage['noticeScope'];
    if (kind === 'notice' && !self && !isChan && route === 'active') {
      const s = get();
      const echoOpts = {
        sender: msg.nick || '',
        text,
        ts: tsOf(msg),
        buffers: s.buffers || {},
        order: s.order || [],
      };
      // Bac (and similar bots) PRIVMSG the channel AND NOTICE the player the same
      // lines. Don't paste the NOTICE copy into the salon — that splits one intro
      // into privmsg + notice bubbles.
      if (noticeIsChannelEcho(echoOpts)) return true;
      const shared = sharedChannelsWith(echoOpts.sender, echoOpts.buffers, echoOpts.order);
      bufferName = resolveNoticeDest({
        sender: echoOpts.sender,
        active: s.active || '',
        channelContext: chanCtx,
        buffers: echoOpts.buffers,
        order: echoOpts.order,
      });
      noticeScope = noticeScopeFor({
        sender: echoOpts.sender,
        dest: bufferName,
        shared,
        channelTarget: false,
        service: svcParty || isService(echoOpts.sender),
      });
    } else if (kind === 'notice' && isChan) {
      noticeScope = 'room';
    }
    // One we send shows the recipient; one we receive shows the sender.
    const noticeText = toActive && self ? `→ ${chanTarget} : ${text}` : statusTag + text;
    const cm: ChatMessage = {
      id: msg.tags['msgid'] || newId(),
      msgid: msg.tags['msgid'] || undefined,
      bufferName, from: msg.nick, account: msg.tags['account'],
      // Mask passwords in our own services-auth commands even now that they land in
      // the active window rather than a dedicated services buffer.
      text: self && (svcParty || isService(bufferName)) ? maskSecret(noticeText) : noticeText, ts: tsOf(msg), kind, self,
      replyTo: msg.tags['+draft/reply'],
      channelContext: chanCtx,
      noticeScope,
      tags: clientTagsForPlugins(msg.tags),
    };
    const acct = cm.account || (self ? get().account : undefined);
    if (acct) rememberQueryAccount(patchBuffer, bufferName, msg.nick, acct);
    if (self && get().account) rememberQueryAccount(patchBuffer, bufferName, me, get().account);
    // Remember an incoming PM's channel context so our replies carry it back
    // (a one-off notice isn't a thread we reply into, so it doesn't seed this).
    if (chanCtx && !self && kind !== 'notice' && isChannelName(chanCtx)) {
      const s = get();
      if (s.pmContext[canon(msg.nick)] !== chanCtx)
        set({ pmContext: { ...s.pmContext, [canon(msg.nick)]: chanCtx } });
    }
    // chathistory replay: collect into the batch (prepended on BATCH close),
    // don't append live or notify.
    const histRef = inHistoryBatch(msg);
    if (histRef) { (historyCollect[histRef] ||= []).push(cm); return true; }
    // draft/multiline: gather the lines to render as one message at batch close.
    const mlRef = inMultilineBatch(msg);
    if (mlRef) {
      const concat = msg.tags['draft/multiline-concat'] !== undefined;
      const slot = (multilineCollect[mlRef] ||= { base: cm, lines: [] });
      slot.lines.push({ text, concat });
      return true;
    }
    // m_ircv3_mphistory_v2 tags replayed history only — live PRIVMSG never has it.
    // Status and notice inboxes are not private conversations: drop the replay
    // instead of offering "delete history" on the console.
    const replayedPm = !isChan && (kind === 'privmsg' || kind === 'action')
      && msg.tags['+entrenous/mphistory'] !== undefined;
    if (replayedPm && isPseudoBuffer(bufferName)) return true;
    // Peer messaged an open PM after a QUIT → CONNEXION (fallback if MONITOR missed).
    if (!self && kind !== 'notice' && !isChannelName(bufferName) && !histRef) {
      announcePmOnline(get().buffers, sysLine, msg.nick, cm.ts);
    }
    addMessage(bufferName, cm);
    if (replayedPm) {
      patchBuffer(bufferName, (b) => (b.mphistoryReplay ? b : { ...b, mphistoryReplay: true }));
    }
    // Peer "seen" without Orbit TAGMSG: a live reply (channel or DM) from someone
    // else advances peerReadTs so our earlier ticks go ✓✓. Orbit clients still
    // send +entrenous/displayed when they open the PM (earlier, without reply);
    // non-Orbit clients never do — a PRIVMSG/ACTION is the only signal we get.
    if (!self && (kind === 'privmsg' || kind === 'action')
        && !isPseudoBuffer(bufferName) && !isService(bufferName)
        && !isBouncerServiceNick(bufferName)) {
      const seenAt = cm.ts;
      patchBuffer(bufferName, (b) => (seenAt > (b.peerReadTs || 0) ? { ...b, peerReadTs: seenAt } : b));
    }
    if (nickServParty && !self && shouldPopupNickServ(text)) {
      set({ nickServAlert: { from: msg.nick || 'NickServ', text: statusTag + text, ts: Date.now() } });
    }
    // Notifications honour the per-channel level: 'all' alerts on every line,
    // 'mentions' (default) only on your nick / a highlight word, 'mute' never.
    // A mention = your nick OR any of your highlight words; PMs always alert.
    if (!self && kind !== 'notice') {
      const isPM = !isChannelName(chanTarget) && route === 'query';
      const level = isPM ? 'all' : (get().notifyLevel[canon(bufferName)] || 'mentions');
      const lc = text.toLowerCase();
      const mention = (me.length > 1 && lc.includes(me.toLowerCase()))
        || get().highlightWords.some((w) => lc.includes(w.toLowerCase()));
      const inactive = document.hidden || !get().isActive || canon(bufferName) !== get().active;
      if (mention && level !== 'mute') patchBuffer(bufferName, (b) => ({ ...b, highlight: true }));
      const wants = level === 'all' || (level === 'mentions' && mention);
      if (inactive && wants) {
        const plain = stripFormatting(text).replace(/\s+/g, ' ').trim();
        desktopNotify(
          isPM ? i18n.t('system.pmNotif', { nick: msg.nick }) : `${msg.nick} · ${bufferName}`,
          plain.slice(0, 120),
        );
        if (get().prefs.sound) blip();
      }
    }
    return true;
  }

  return { handleMessaging };
}
