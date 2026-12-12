import { describe, it, expect, beforeEach } from 'vitest';
import i18n from '../i18n';
import { makeMessaging } from './messaging';
import { parseLine } from '../irc/parser';
import { SERVER } from './context';
import { resetChanServInfoNoticeState } from './chanserv-info';
import type { ChatMessage } from '../irc/types';
import type { ChatState } from '../store';
import type { StoreHelpers } from './helpers';

beforeEach(() => { resetChanServInfoNoticeState(); });

function dummyJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64({ alg: 'HS256' })}.${b64(claims)}.sig`;
}

function setup(over: Partial<Record<string, unknown>> = {}, mlockAsked?: Map<string, number>) {
  const state = {
    active: '#x', isActive: true, ignored: [] as string[],
    reg: { busy: false, challengeUrl: '' }, notifyLevel: {} as Record<string, string>,
    highlightWords: [] as string[], prefs: { sound: false }, pmContext: {} as Record<string, string>,
    nickServAlert: null as { from: string; text: string; ts: number } | null,
    account: '' as string,
    buffers: {} as Record<string, { isChannel: boolean; joined: boolean; members: Record<string, { nick: string }>; messages?: Array<{ kind: string; from: string; text: string; ts: number }> }>,
    order: [] as string[],
    ...over,
  };
  const added: { name: string; m: ChatMessage }[] = [];
  const serverLines: string[] = [];
  const announceLines: { dest: string; text: string }[] = [];
  const get = () => state as unknown as ChatState;
  const set = (p: Partial<typeof state>) => Object.assign(state, p);
  const helpers = {
    addMessage: (name: string, m: ChatMessage) => { added.push({ name, m }); },
    patchBuffer: (name: string, fn: (b: { peerReadTs?: number; mlock?: string }) => { peerReadTs?: number; mlock?: string }) => {
      const k = name.toLowerCase();
      const cur = (state.buffers[k] as { peerReadTs?: number; mlock?: string } | undefined) ?? { peerReadTs: 0 };
      state.buffers[k] = { ...cur, ...fn(cur) } as (typeof state.buffers)[string];
    },
    ensureBuffer: (name: string) => {
      const k = name.toLowerCase();
      if (!state.buffers[k]) state.buffers[k] = { isChannel: true, joined: true, members: {} };
    },
    serverLine: (text: string) => { serverLines.push(text); },
    sysLine: (name: string, text: string, kind: ChatMessage['kind']) => {
      added.push({
        name,
        m: { id: 'sys', bufferName: name, from: '', text, ts: 1000, kind, self: false },
      });
    },
    announceLine: (text: string) => {
      const dest = state.active || SERVER;
      announceLines.push({ dest, text });
      helpers.ensureBuffer(dest);
      added.push({
        name: dest,
        m: { id: 'a', bufferName: dest, from: '', text, ts: 1000, kind: 'info', self: false },
      });
    },
    tsOf: () => 1000,
  } as unknown as StoreHelpers;
  const { handleMessaging } = makeMessaging({
    get, set, knownServices: new Set<string>(),
    filehost: { resolve: null, reject: null, timer: null }, helpers,
    mlockAsked,
  } as Parameters<typeof makeMessaging>[0]);
  const on = (line: string, me = 'me') => handleMessaging(parseLine(line), me);
  return { on, added, serverLines, announceLines, state };
}

describe('messaging (PRIVMSG/NOTICE)', () => {
  it('routes a channel message to the channel buffer', () => {
    const { on, added } = setup();
    on(':bob!u@h PRIVMSG #x :hello');
    expect(added).toHaveLength(1);
    expect(added[0].name).toBe('#x');
    expect(added[0].m).toMatchObject({ from: 'bob', text: 'hello', kind: 'privmsg', self: false });
  });

  it('advances channel peerReadTs on a live reply from someone else', () => {
    const { on, state } = setup();
    on(':bob!u@h PRIVMSG #x :hello');
    expect((state.buffers['#x'] as { peerReadTs?: number }).peerReadTs).toBe(1000);
  });

  it('opens a query for a PM from another user', () => {
    const { on, added } = setup();
    on(':bob!u@h PRIVMSG me :hi there');
    expect(added[0].name).toBe('bob'); // PM buffer keyed by sender
  });

  it('marks a query when mphistory replays a stored line', () => {
    const { on, state } = setup();
    on('@+entrenous/mphistory=replay :bob!u@h PRIVMSG me :hier');
    expect((state.buffers['bob'] as { mphistoryReplay?: boolean }).mphistoryReplay).toBe(true);
  });

  it('does not replay private history into the status console', () => {
    const { on, added, state } = setup();
    on('@+entrenous/mphistory=replay :NickServ!s@services PRIVMSG me :ancien message');
    on('@+entrenous/mphistory=replay :ChanServ!s@services PRIVMSG me :ancien message');
    expect(added).toEqual([]);
    expect((state.buffers[SERVER] as { mphistoryReplay?: boolean } | undefined)?.mphistoryReplay).toBeFalsy();
  });

  it('does not mark a live PM as replayed history', () => {
    const { on, state } = setup();
    on(':bob!u@h PRIVMSG me :now');
    expect((state.buffers['bob'] as { mphistoryReplay?: boolean } | undefined)?.mphistoryReplay).toBeUndefined();
  });

  it('does not recreate a PM that was already closed when history clear is confirmed', () => {
    const { on, added, serverLines, state } = setup();
    on(':irc.example.com NOTICE me :*** Cleared 1 private history line with Bob');
    expect(added).toEqual([]);
    expect(serverLines).toEqual([]);
    expect(state.buffers['bob']).toBeUndefined();
  });

  it('confirms MPHISTORY CLEAR * and drops replay flags on queries only', () => {
    const { on, added, serverLines, state } = setup({
      buffers: {
        bob: { isChannel: false, joined: false, members: {}, mphistoryReplay: true },
        '#x': { isChannel: true, joined: true, members: {}, mphistoryReplay: true },
      },
    });
    on(':irc.example.com NOTICE me :*** Cleared 4 private history lines');
    expect(added).toEqual([]);
    expect(serverLines).toEqual([]);
    expect((state.buffers['bob'] as { mphistoryReplay?: boolean }).mphistoryReplay).toBe(false);
    expect((state.buffers['#x'] as { mphistoryReplay?: boolean }).mphistoryReplay).toBe(true);
    expect((state as { pmHistoryClearAll?: { phase: string; n: number } }).pmHistoryClearAll)
      .toEqual({ phase: 'done', n: 4 });
  });

  it('closes a pending full clear when the server requires identification', () => {
    const { on, serverLines, state } = setup({ pmHistoryClearAll: { phase: 'pending' } });
    on(':irc.example.com NOTICE me :*** You must be logged into services to clear private history');
    expect(serverLines).toEqual([]);
    expect((state as { pmHistoryClearAll?: unknown }).pmHistoryClearAll).toBeNull();
    expect((state as { pmHistoryClearError?: string }).pmHistoryClearError)
      .toBe(i18n.t('caps.server.clearHistoryNeedAccount'));
  });

  it('clears the PM history flag when the server confirms MPHISTORY CLEAR', () => {
    const { on, state, added, serverLines } = setup({
      buffers: {
        bob: { isChannel: false, joined: false, members: {}, mphistoryReplay: true },
      },
    });
    on(':irc.example.com NOTICE me :*** Cleared 2 private history lines with Bob');
    on(':irc.example.com NOTICE me :*** Cleared 2 private history lines with Bob');
    expect((state.buffers['bob'] as { mphistoryReplay?: boolean }).mphistoryReplay).toBe(false);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      name: 'Bob',
      m: { text: i18n.t('system.mphistoryCleared', { nick: 'Bob' }), kind: 'info' },
    });
    expect(serverLines).toEqual([]);
  });

  it('advances DM peerReadTs on a live reply (non-Orbit implicit read)', () => {
    const { on, state } = setup({
      buffers: {
        bob: {
          isChannel: false, joined: false, members: {},
          peerReadTs: 0,
          messages: [
            { kind: 'privmsg', from: 'me', text: "T'es par la ?", ts: 500, self: true },
          ],
        },
      },
    });
    on(':bob!u@h PRIVMSG me :Ouep');
    expect((state.buffers['bob'] as { peerReadTs?: number }).peerReadTs).toBe(1000);
  });

  it('opens a query for a U-lined HelpServ PRIVMSG instead of the active channel', () => {
    const { on, added } = setup({ active: '#entrenous.chat' });
    on('@entrenous.chat/service :EcoutE!hs@services PRIVMSG me :Le ticket #2 est maintenant ouvert.');
    expect(added[0].name).toBe('EcoutE');
    expect(added[0].m).toMatchObject({ from: 'EcoutE', kind: 'privmsg' });
  });

  it('keeps a HelpServ NOTICE in the salon you are looking at, not a query tab', () => {
    const { on, added } = setup({
      active: '#entrenous.chat',
      order: ['#entrenous.chat', 'ecoute'],
      buffers: {
        '#entrenous.chat': {
          isChannel: true, joined: true,
          members: { EcoutE: { nick: 'EcoutE' }, Jessie: { nick: 'Jessie' } },
        },
        ecoute: { isChannel: false, joined: false, members: {}, name: 'EcoutE' },
      },
    });
    on(':EcoutE!hs@services NOTICE me :Le ticket #2 est maintenant ouvert.');
    expect(added[0].name).toBe('#entrenous.chat');
    expect(added[0].m).toMatchObject({ from: 'EcoutE', kind: 'notice', noticeScope: 'room' });
  });

  it('drops a message from an ignored nick', () => {
    const { on, added } = setup({ ignored: ['bad'] });
    on(':bad!u@h PRIVMSG #x :spam');
    expect(added).toHaveLength(0);
  });

  it('parses CTCP ACTION into an action line', () => {
    const { on, added } = setup();
    on(':bob!u@h PRIVMSG #x :\x01ACTION waves\x01');
    expect(added[0].m).toMatchObject({ kind: 'action', text: 'waves' });
  });

  it('ignores other CTCP requests', () => {
    const { on, added } = setup();
    on(':bob!u@h PRIVMSG #x :\x01VERSION\x01');
    expect(added).toHaveLength(0);
  });

  it('sends a server NOTICE (to *) to the console', () => {
    const { on, added, serverLines } = setup();
    on(':irc.server NOTICE * :the MOTD');
    expect(added).toHaveLength(0);
    expect(serverLines).toContain('the MOTD');
  });

  it('marks us identified when InfoReseau relays an Anope login', () => {
    const { on, state, added } = setup({ nick: 'Boub723', account: '' });
    on(':InfoReseau!s@services NOTICE $* :USERS: Boub723!Boub723@host is now identified as Boub723', 'Boub723');
    expect(state.account).toBe('Boub723');
    expect(added.length).toBeGreaterThan(0);
  });

  it('ignores an Anope login notice for someone else', () => {
    const { on, state } = setup({ nick: 'Boub723', account: '' });
    on(':InfoReseau!s@services NOTICE $* :USERS: Alice!a@h is now identified as Alice', 'Boub723');
    expect(state.account).toBe('');
  });

  it('routes $*/$$host broadcasts to the active buffer', () => {
    const { on, added, announceLines, serverLines } = setup({ active: '#accueil' });
    on(':InfoReseau!s@services NOTICE $* :Mise a jour imminente');
    expect(serverLines).toHaveLength(0);
    expect(announceLines).toHaveLength(1);
    expect(announceLines[0].dest).toBe('#accueil');
    expect(added[0].name).toBe('#accueil');
    expect(added[0].m.text).toMatch(/InfoReseau/);
    expect(added[0].m.text).toMatch(/Mise a jour imminente/);
  });

  it('captures +draft/channel-context off a service notice', () => {
    const { on, added } = setup({
      order: ['#x', '#ops'],
      buffers: {
        '#x': { isChannel: true, joined: true, members: {} },
        '#ops': { isChannel: true, joined: true, members: { ChanServ: { nick: 'ChanServ' } } },
      },
    });
    on('@+draft/channel-context=#ops :ChanServ!s@services NOTICE me :bob removed your access to #ops');
    expect(added).toHaveLength(1);
    expect(added[0].name).toBe('#ops');
    expect(added[0].m).toMatchObject({ kind: 'notice', channelContext: '#ops' });
  });

  it('routes NickServ notices to the status console', () => {
    const { on, added, state } = setup({ active: '#chan' });
    on(':NickServ!s@services NOTICE me :GHOST succeeded — nick changed.');
    expect(added).toHaveLength(1);
    expect(added[0].name).toBe(SERVER);
    expect(state.nickServAlert).toBeNull();
  });

  it('does not popup routine NickServ IDENTIFY acks', () => {
    const { on, state } = setup();
    on(':NickServ!s@services NOTICE me :Password accepted — you are now recognized.');
    expect(state.nickServAlert).toBeNull();
  });

  it('does not popup Anope guest-register notices', () => {
    const { on, state } = setup();
    on(':NickServ!s@services NOTICE me :https://www.reseau-entrenous.fr/register pour l\'enregistrer immédiatement!');
    expect(state.nickServAlert).toBeNull();
  });

  it('dumps an orphan notice into the active window', () => {
    const { on, added } = setup({ active: '#x', prefs: { sound: false } });
    on(':Operateur!o@h NOTICE me :INFO rules');
    expect(added[0].name).toBe('#x');
  });

  it('shows a ChanServ notice in the current window instead of a Notices tab', () => {
    const { on, added } = setup();
    on(':ChanServ!s@services NOTICE me :hello');
    expect(added[0].name).toBe('#x');
    expect(added[0].m).toMatchObject({ kind: 'notice', noticeScope: 'direct' });
  });

  it('stores MLOCK from a ChanServ INFO notice and swallows the query reply', () => {
    const asked = new Map<string, number>([['#entrenous.chat', Date.now() + 8000]]);
    const { on, added, state } = setup({
      buffers: { '#entrenous.chat': { isChannel: true, joined: true, members: {} } },
    }, asked);
    on(':ChanServ!s@services NOTICE me :Mode lock: +PtTVn');
    expect(added).toHaveLength(0);
    expect((state.buffers['#entrenous.chat'] as { mlock?: string }).mlock).toBe('PtTVn');
  });

  it('swallows auto ChanServ INFO dumps in the salon', () => {
    const { on, added } = setup({
      buffers: { '#entrenous.chat': { isChannel: true, joined: true, members: {} } },
    });
    on(':ChanServ!s@services NOTICE me :Informations à propos du salon #entrenous.chat :');
    on(':ChanServ!s@services NOTICE me :Fondateurice : Zell');
    on(':ChanServ!s@services NOTICE me :Paix, Persistant, Privé, Sécurité de fondateurice, Sécurité des OPs, Verrouillage du topic');
    expect(added).toHaveLength(0);
  });

  it('shows ChanServ INFO after a manual INFO command', async () => {
    const { noteManualChanServInfoCommand } = await import('./chanserv-info');
    const { on, added } = setup({ nick: 'me', active: '#entrenous.chat' });
    // Reveal is armed by slash handlers (/cs, /msg), not by echo-message of probes.
    noteManualChanServInfoCommand('INFO #entrenous.chat');
    on(':ChanServ!s@services NOTICE me :Informations à propos du salon #entrenous.chat :');
    expect(added.some((a) => a.m.kind === 'notice' && /Informations/i.test(a.m.text))).toBe(true);
  });

  it('sends ChanServ notices to Status instead of opening a PM', () => {
    const { on, added } = setup({
      active: 'chanserv',
      order: ['#entrenous.chat', 'chanserv'],
      buffers: {
        '#entrenous.chat': {
          isChannel: true, joined: true,
          members: { ChanServ: { nick: 'ChanServ' }, Jessie: { nick: 'Jessie' } },
        },
        chanserv: { isChannel: false, joined: false, members: {}, name: 'ChanServ' },
      },
    });
    on(':ChanServ!s@services NOTICE me :AIDE: …');
    expect(added[0].name).toBe(SERVER);
    expect(added[0].m).toMatchObject({ kind: 'notice', from: 'ChanServ', noticeScope: 'direct' });
  });

  it('does not dump a nick-only ChanServ NOTICE into a ChanServ PM', () => {
    const { on, added, serverLines } = setup({ active: 'chanserv' });
    on(':ChanServ NOTICE me :Synopsys de AIDE');
    expect(serverLines).toHaveLength(0);
    expect(added[0].name).toBe(SERVER);
    expect(added[0].m).toMatchObject({ kind: 'notice', from: 'ChanServ' });
  });

  it('does not open a ChanServ query for our own PRIVMSG echo', () => {
    const { on, added } = setup({ nick: 'me', active: '#entrenous.chat' });
    on(':me!u@h PRIVMSG ChanServ :TOPICHISTORY #entrenous.chat LIST', 'me');
    expect(added[0].name).toBe(SERVER);
    expect(added[0].m).toMatchObject({ self: true, kind: 'privmsg' });
  });

  it('shows an unhandled bot notice in the window you are looking at', () => {
    const { on, added } = setup({
      active: '#entrenous.chat',
      order: ['#entrenous.chat', '#baccalaureat.chat'],
      buffers: {
        '#entrenous.chat': { isChannel: true, joined: true, members: { Jessie: { nick: 'Jessie' } } },
        '#baccalaureat.chat': { isChannel: true, joined: true, members: { Bac: { nick: 'Bac' }, Jessie: { nick: 'Jessie' } } },
      },
    });
    on(':Bac!bot@host NOTICE me :Une partie est en cours !');
    expect(added[0].name).toBe('#entrenous.chat');
    expect(added[0].m).toMatchObject({ kind: 'notice', from: 'Bac', noticeScope: 'direct' });
  });

  it('drops a user NOTICE that copies a recent channel PRIVMSG from the same nick', () => {
    const { on, added } = setup({
      active: '#baccalaureat.chat',
      order: ['#baccalaureat.chat'],
      buffers: {
        '#baccalaureat.chat': {
          isChannel: true,
          joined: true,
          members: { Bac: { nick: 'Bac' } },
          messages: [{ kind: 'privmsg', from: 'Bac', text: '• Une lettre est tirée au sort.', ts: 1000 }],
        },
      },
    });
    on(':Bac!bot@host NOTICE me :• Une lettre est tirée au sort.');
    expect(added).toHaveLength(0);
  });

  it('keeps a channel-targeted NOTICE on that channel', () => {
    const { on, added } = setup({ active: '#entrenous.chat' });
    on(':Bac!bot@host NOTICE #baccalaureat.chat :go');
    expect(added[0].name).toBe('#baccalaureat.chat');
  });

  it('returns false for a non-message command', () => {
    const { on } = setup();
    expect(on(':bob!u@h JOIN #x')).toBe(false);
  });

  it('extracts a FILEHOST token from a services nick NOTICE (not only bare server notices)', () => {
    let token = '';
    const state = {
      active: '#x', isActive: true, ignored: [] as string[],
      reg: { busy: false, challengeUrl: '' }, notifyLevel: {} as Record<string, string>,
      highlightWords: [] as string[], prefs: { sound: false }, pmContext: {} as Record<string, string>,
    };
    const helpers = {
      addMessage: () => {},
      patchBuffer: () => {},
      serverLine: () => {},
      tsOf: () => 1000,
    } as unknown as StoreHelpers;
    const filehost = {
      resolve: ((t: string) => { token = t; }) as ((token: string) => void) | null,
      reject: null as ((err: Error) => void) | null,
      timer: null as ReturnType<typeof setTimeout> | null,
    };
    const { handleMessaging } = makeMessaging({
      get: () => state as unknown as ChatState,
      set: (p) => Object.assign(state, p),
      knownServices: new Set<string>(),
      filehost, helpers,
    } as Parameters<typeof makeMessaging>[0]);
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJGSUxFSE9TVCJ9.sig';
    const ok = handleMessaging(parseLine(
      `:FileHost!fh@services NOTICE me :FILEHOST https://webchat.example/app/upload?token=${jwt}`,
    ), 'me');
    expect(ok).toBe(true);
    expect(token).toBe(jwt);
  });

  it('stashes a FILEHOST token when no upload is waiting (late NOTICE)', () => {
    const now = Math.floor(Date.now() / 1000);
    const jwt = dummyJwt({ iss: 'FILEHOST', iat: now, exp: now + 3600 });
    const filehost = {
      resolve: null as ((token: string) => void) | null,
      reject: null as ((err: Error) => void) | null,
      timer: null as ReturnType<typeof setTimeout> | null,
      lateToken: null as string | null,
      lateAt: 0,
      awaitingLate: true,
    };
    const { handleMessaging } = makeMessaging({
      get: () => ({
        active: '#x', isActive: true, ignored: [] as string[],
        reg: { busy: false, challengeUrl: '' }, notifyLevel: {} as Record<string, string>,
        highlightWords: [] as string[], prefs: { sound: false }, pmContext: {} as Record<string, string>,
      }) as unknown as ChatState,
      set: () => {},
      knownServices: new Set<string>(),
      filehost, helpers: { addMessage: () => {}, patchBuffer: () => {}, serverLine: () => {}, tsOf: () => 1000 } as unknown as StoreHelpers,
    } as Parameters<typeof makeMessaging>[0]);
    handleMessaging(parseLine(`:FileHost!fh@services NOTICE me :FILEHOST https://x/upload?token=${jwt}`), 'me');
    expect(filehost.lateToken).toBe(jwt);
    expect(filehost.lateAt).toBeGreaterThan(0);
  });

  it('does not stash a FILEHOST NOTICE replayed after connect (no upload waiting)', () => {
    const now = Math.floor(Date.now() / 1000);
    const jwt = dummyJwt({ iss: 'FILEHOST', iat: now, exp: now + 3600 });
    const filehost = {
      resolve: null as ((token: string) => void) | null,
      reject: null as ((err: Error) => void) | null,
      timer: null as ReturnType<typeof setTimeout> | null,
      lateToken: null as string | null,
      lateAt: 0,
      awaitingLate: false,
    };
    const { handleMessaging } = makeMessaging({
      get: () => ({
        active: '#x', isActive: true, ignored: [] as string[],
        reg: { busy: false, challengeUrl: '' }, notifyLevel: {} as Record<string, string>,
        highlightWords: [] as string[], prefs: { sound: false }, pmContext: {} as Record<string, string>,
      }) as unknown as ChatState,
      set: () => {},
      knownServices: new Set<string>(),
      filehost, helpers: { addMessage: () => {}, patchBuffer: () => {}, serverLine: () => {}, tsOf: () => 1000 } as unknown as StoreHelpers,
    } as Parameters<typeof makeMessaging>[0]);
    handleMessaging(parseLine(`:FileHost!fh@services NOTICE me :FILEHOST https://x/upload?token=${jwt}`), 'me');
    expect(filehost.lateToken).toBeNull();
  });

  it('accepts a FILEHOST NOTICE while an upload is waiting even if iat looks old', () => {
    let token = '';
    const stale = dummyJwt({ iss: 'FILEHOST', iat: 1_000_000_000, exp: 1_000_003_600 });
    const filehost = {
      resolve: ((t: string) => { token = t; }) as ((token: string) => void) | null,
      reject: null as ((err: Error) => void) | null,
      timer: null as ReturnType<typeof setTimeout> | null,
      lateToken: null as string | null,
      lateAt: 0,
    };
    const { handleMessaging } = makeMessaging({
      get: () => ({
        active: '#x', isActive: true, ignored: [] as string[],
        reg: { busy: false, challengeUrl: '' }, notifyLevel: {} as Record<string, string>,
        highlightWords: [] as string[], prefs: { sound: false }, pmContext: {} as Record<string, string>,
      }) as unknown as ChatState,
      set: () => {},
      knownServices: new Set<string>(),
      filehost, helpers: { addMessage: () => {}, patchBuffer: () => {}, serverLine: () => {}, tsOf: () => 1000 } as unknown as StoreHelpers,
    } as Parameters<typeof makeMessaging>[0]);
    handleMessaging(parseLine(`:FileHost!fh@services NOTICE me :FILEHOST https://x/upload?token=${stale}`), 'me');
    expect(token).toBe(stale);
    expect(filehost.resolve).toBeNull();
  });
});
