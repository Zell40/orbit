// WHOIS/WHOWAS sub-handler.
//
// Builds up the WhoisInfo for the profile panel from the stream of RPL_WHOIS*
// numerics (they're suppressed from the console), and — for the yomirc theme —
// prints the finished WHOIS to a window as classic mIRC text lines. Split out of
// handler.ts as the first cohesive sub-handler: the dispatcher calls
// `handleWhois()` before its main switch and uses `clearWhois()` for the 401
// (no-such-nick) fallback. RPL_AWAY (301) intentionally stays in the dispatcher —
// it also drives the "user is away" query notice.
import i18n from '../i18n';
import { fmtDuration, formatUserModes } from '@/lib/format-text';
import { canon, isOwnNick, takeBufferMuteSync } from './context';
import { umodeLettersFromSnapshot } from '../irc/modes';
import { saveNotify } from './persistence';
import type { IrcMessage, WhoisInfo } from '../irc/types';
import type { StoreApi } from 'zustand';
import type { ChatState } from '../store';
import { findWhoisKey, type StoreHelpers } from './helpers';
import { asnToken } from '@/lib/whois-card';

// /whois typed in a window. Kept beside the WhoisInfo map: opening the profile
// (or a second WHOIS under another nick case) must not drop the destination.
const textWhoisDest = new Map<string, string>();

export function requestTextWhois(nick: string, buffer: string): void {
  if (!nick || !buffer) return;
  textWhoisDest.set(canon(nick), buffer);
}

export function textWhoisBuffer(nick: string): string | undefined {
  return nick ? textWhoisDest.get(canon(nick)) : undefined;
}

export function takeTextWhois(nick: string): string | undefined {
  const dest = textWhoisBuffer(nick);
  if (nick) textWhoisDest.delete(canon(nick));
  return dest;
}

/** Drop the dummy `*` servers put in the middle of a WHOIS line; keep the sentence. */
export function whoisExtraText(params: string[]): string {
  return params.slice(2).map((s) => s.trim()).filter((s) => s && s !== '*').join(' ').trim();
}

interface WhoisDeps {
  get: StoreApi<ChatState>['getState'];
  set: StoreApi<ChatState>['setState'];
  patchWhois: StoreHelpers['patchWhois'];
  sysLine: StoreHelpers['sysLine'];
  serverLine: StoreHelpers['serverLine'];
  /** Network namespace for persist keys (same as createChatStore ns). */
  persistNs?: string;
}

export function makeWhois({ get, set, patchWhois, sysLine, serverLine, persistNs = '' }: WhoisDeps) {
  function clearWhois(nick: string): void {
    const rest = { ...get().whois };
    const key = findWhoisKey(rest, nick);
    if (key) delete rest[key];
    else delete rest[nick];
    set({ whois: rest });
  }

  // Apply soju.im/muted from the server without re-sending METADATA (avoids a loop).
  function applyBufferMutedFromServer(target: string, muted: boolean): void {
    if (!target) return;
    const key = canon(target);
    const next = { ...get().notifyLevel };
    if (muted) next[key] = 'mute';
    else if (next[key] === 'mute') delete next[key];
    else return;
    saveNotify(next, persistNs);
    set({ notifyLevel: next });
  }

  // yomirc /whois: print the collected WHOIS to its origin window as classic mIRC
  // text lines (WhoisInfo.printTo) instead of opening the profile panel.
  function printWhois(w: WhoisInfo): void {
    const to = w.printTo!;
    const n = w.nick;
    // Plain "* …" lines in the window the command was typed in — not an Info card.
    const p = (text: string) => sysLine(to, `* ${text}`, 'system');
    if (w.user || w.host) p(`${n} is ${w.user ?? '?'}@${w.host ?? '?'}${w.realname ? ` * ${w.realname}` : ''}`);
    if (w.account) p(`${n} is logged in as ${w.account}`);
    if (w.channels) p(`${n} is on ${w.channels}`);
    if (w.server) p(`${n} is using ${w.server}${w.serverInfo ? ` (${w.serverInfo})` : ''}`);
    if (w.oper) p(`${n} is an IRC operator`);
    if (w.bot) p(`${n} is a bot`);
    if (w.modes) p(`${n} is using modes ${formatUserModes(w.modes)}`);
    if (w.secure) p(`${n} is using a secure connection (TLS)`);
    if (w.certfp) p(`${n} has client certificate ${w.certfp}`);
    if (w.actualHost) p(`${n} is actually using ${w.actualHost}`);
    if (w.asn) {
      const num = w.asn.replace(/^AS/i, '');
      p(/^\d+$/.test(num)
        ? i18n.t('system.asnKnown', { nick: n, asn: num })
        : i18n.t('system.asnUnknown', { nick: n }));
    }
    for (const sp of w.special ?? []) {
      const line = sp.trim();
      if (line && line !== '*') p(`${n} ${line}`);
    }
    if (w.away) p(`${n} is away: ${w.away}`);
    if (w.idle != null || w.signon) {
      const idle = w.idle != null ? `has been idle ${fmtDuration(w.idle)}` : '';
      const signon = w.signon ? `signed on ${new Date(w.signon * 1000).toLocaleString()}` : '';
      p(`${n} ${[idle, signon].filter(Boolean).join(', ')}`);
    }
    p(`${n} End of /WHOIS list.`);
    clearWhois(n);
  }

  function reportBufferMuteSync(target: string, muted: boolean): void {
    const op = takeBufferMuteSync(target);
    if (op === 'set-on' && muted) serverLine(i18n.t('metadata.muteSyncOk', { target }), 'info');
    else if (op === 'set-off' && !muted) serverLine(i18n.t('metadata.muteSyncCleared', { target }), 'info');
    else if (op === 'get' && muted) serverLine(i18n.t('metadata.muteSyncRestored', { target }), 'info');
    else if (op === 'get' && !muted) serverLine(i18n.t('metadata.muteSyncServerOff', { target }), 'info');
    else if (op === 'set-on' || op === 'set-off') {
      // True mismatch (rare after FIFO queue): e.g. SET 1 answered as cleared.
      serverLine(i18n.t('metadata.muteSyncUnexpected', { target }), 'warning');
    }
    // op === undefined → unsolicited METADATA update (another session / watcher): stay quiet.
  }

  // Store one draft/metadata-2 key for a user; an empty/absent value clears it.
  function applyMeta(target: string, key: string, value: string | undefined): void {
    if (!target || !key) return;
    if (key === 'soju.im/muted') {
      applyBufferMutedFromServer(target, value === '1');
      reportBufferMuteSync(target, value === '1');
      return;
    }
    patchWhois(target, (w) => {
      const meta = { ...(w.meta ?? {}) };
      if (value) meta[key] = value; else delete meta[key];
      return { ...w, meta };
    });
  }

  // One copy of each special line. A second WHOIS, or the same 320 twice, must
  // not stack INFO / score / groups on the profile card.
  function appendSpecial(nick: string, extra: string): void {
    const line = extra.trim();
    if (!nick || !line || line === '*') return;
    patchWhois(nick, (w) => {
      const cur = w.special ?? [];
      if (cur.some((s) => s.trim() === line)) return w;
      return { ...w, special: [...cur.slice(-49), line] };
    });
  }

  // Handle a RPL_WHOIS*/WHOWAS numeric. Returns true when it was one of ours (so
  // the dispatcher stops and doesn't echo it to the console).
  function handleWhois(msg: IrcMessage): boolean {
    switch (msg.command) {
      case '311': // RPL_WHOISUSER: <me> <nick> <user> <host> * :<realname>
        // A new WHOIS starts here. Special lines are appended, so the previous
        // reply must be dropped or INFO / score / groups show twice.
        patchWhois(msg.params[1], (w) => ({ ...w, nick: msg.params[1] || w.nick, user: msg.params[2], host: msg.params[3], realname: msg.params[5], special: [] }));
        return true;
      case '312': // RPL_WHOISSERVER: <me> <nick> <server> :<info>
        patchWhois(msg.params[1], (w) => ({ ...w, server: msg.params[2], serverInfo: msg.params[3] }));
        return true;
      case '313': { // RPL_WHOISOPERATOR — "is a Helper" / "is an Administrator" / "is a server operator"
        const line = (msg.params[msg.params.length - 1] || '').trim();
        const text = line && line !== msg.params[1] ? line : '';
        patchWhois(msg.params[1], (w) => ({ ...w, oper: true, ...(text ? { operLine: text } : {}) }));
        return true;
      }
      case '317': // RPL_WHOISIDLE: <me> <nick> <idle> <signon> :seconds idle, signon time
        patchWhois(msg.params[1], (w) => ({ ...w, idle: Number(msg.params[2]) || 0, signon: Number(msg.params[3]) || 0 }));
        return true;
      case '319': { // RPL_WHOISCHANNELS (can arrive across multiple lines)
        const add = (msg.params[2] ?? '').split(' ').filter(Boolean);
        patchWhois(msg.params[1], (w) => {
          const seen = new Set((w.channels ? w.channels.split(' ') : []).filter(Boolean));
          for (const c of add) { if (seen.size >= 300) break; seen.add(c); } // bound server-streamed 319s
          return { ...w, channels: [...seen].join(' ') };
        });
        return true;
      }
      case '330': { // RPL_WHOISACCOUNT: <me> <nick> <account> :is logged in as
        const who = msg.params[1];
        const acct = msg.params[2];
        patchWhois(who, (w) => ({ ...w, account: acct }));
        // Bouncer attach never gets SASL 900; WHOIS of ourselves fills the session account.
        if (acct && who && get().nick && canon(who) === canon(get().nick)) set({ account: acct });
        return true;
      }
      case '335': // RPL_WHOISBOT
        patchWhois(msg.params[1], (w) => ({ ...w, bot: true }));
        return true;
      case '338': // RPL_WHOISACTUALLY
      case '378': // RPL_WHOISHOST
        patchWhois(msg.params[1], (w) => ({ ...w, actualHost: msg.params[2] }));
        return true;
      case '671': // RPL_WHOISSECURE
        patchWhois(msg.params[1], (w) => ({ ...w, secure: true }));
        return true;
      case '276': // RPL_WHOISCERTFP: <me> <nick> :has client cert fingerprint <fp>
        patchWhois(msg.params[1], (w) => ({ ...w, certfp: (msg.params[2] || '').replace(/^.*fingerprint\s*/i, '') }));
        return true;
      case '307': // RPL_WHOISREGNICK: nick is a registered/identified account
        patchWhois(msg.params[1], (w) => ({ ...w, regnick: true }));
        return true;
      case '320': { // RPL_WHOISSPECIAL: free-form extra whois line (`*` alone is a placeholder)
        const extra = whoisExtraText(msg.params);
        if (extra) appendSpecial(msg.params[1], extra);
        return true;
      }
      case '569': { // RPL_WHOISASN — <me> <nick> <asn|*> :is connecting from …
        const parsed = asnToken(msg.params);
        if (!parsed) return false;
        const inflight = get().whois[parsed.nick]
          || Object.values(get().whois).find((w) => canon(w.nick) === canon(parsed.nick));
        if (inflight) patchWhois(inflight.nick, (w) => ({ ...w, asn: parsed.asn }));
        // The status line is printed by the numerics handler (this returns false).
        return false;
      }
      case '344': // RPL_WHOISCOUNTRY (InspIRCd / Unreal geo)
      case '345': { // older ASN placement on some networks
        const who = msg.params[1];
        if (!who) return false;
        const extra = (msg.params[msg.params.length - 1] || '').trim();
        if (!extra || extra === '*') return true;
        const inflight = get().whois[who]
          || Object.values(get().whois).find((w) => canon(w.nick) === canon(who));
        if (!inflight) return false;
        appendSpecial(inflight.nick, extra);
        return true;
      }
      case '379': { // RPL_WHOISMODES: <me> <nick> :is using modes <modes>
        const who = msg.params[1] || '';
        const raw = msg.params[2] || '';
        const letters = umodeLettersFromSnapshot(raw);
        patchWhois(who, (w) => ({ ...w, modes: letters || raw.replace(/^.*modes\s*/i, '') }));
        if (letters && (isOwnNick(who, get().nick) || isOwnNick(who, get().client?.nick || ''))) {
          set({ umodes: letters });
        }
        return true;
      }
      case '314': // RPL_WHOWASUSER: <me> <nick> <user> <host> * :<realname>
        patchWhois(msg.params[1], (w) => ({ ...w, user: msg.params[2], host: msg.params[3], realname: msg.params[5], offline: true }));
        return true;
      case '369': // RPL_ENDOFWHOWAS
        patchWhois(msg.params[1], (w) => ({
          ...w,
          loading: false,
          notFound: w.notFound || (!w.user && !w.host),
        }));
        return true;
      case '318': { // RPL_ENDOFWHOIS
        const nk = msg.params[1];
        patchWhois(nk, (w) => ({ ...w, loading: false, nick: nk || w.nick }));
        const key = findWhoisKey(get().whois, nk);
        const w = key ? get().whois[key] : undefined;
        const dest = w?.printTo || takeTextWhois(nk);
        if (w?.printTo) takeTextWhois(nk);
        if (w && dest) printWhois({ ...w, printTo: dest });
        return true;
      }
      // draft/metadata-2 account profile (avatar/bio/pronouns/timezone/url), pushed
      // live as we share visibility with a user and streamed on WHOIS. An absent
      // value means the key was cleared.
      case 'METADATA': // :src METADATA <target> <key> <visibility> [:<value>]
        applyMeta(msg.params[0], msg.params[1], msg.params[3]);
        return true;
      case '761': // RPL_KEYVALUE: <me> <target> <key> <visibility> [:<value>]
        applyMeta(msg.params[1], msg.params[2], msg.params[4]);
        return true;
      case '766': // RPL_KEYNOTSET: <me> <target> <key> :key not set — clear it
        applyMeta(msg.params[1], msg.params[2], undefined);
        return true;
      case '762': // RPL_METADATAEND
        return true;
      default:
        return false;
    }
  }

  return { handleWhois, clearWhois };
}
