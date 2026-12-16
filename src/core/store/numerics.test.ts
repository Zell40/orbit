import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { makeNumerics } from './numerics';
import { saveChanUrls } from './persistence';
import { setExpectedBootChannels } from '../../lib/boot-ready';
import { Numerics } from '../irc/numerics';
import i18n from '../i18n';
import { clearPmPeerOffline, markMphistoryStored } from './pm-presence';
import type { IrcMessage } from '../irc/types';
import type { ChatState } from '../store';
import type { StoreHelpers } from './helpers';

const mk = (command: string, params: string[] = []): IrcMessage =>
  ({ command, params, tags: {}, nick: '', prefix: '', raw: '' }) as unknown as IrcMessage;

function setup(over: Record<string, unknown> = {}, historyAsked = new Set<string>()) {
  const sys: { name: string; text: string; kind?: string; from?: string }[] = [];
  const server: string[] = [];
  const serverKind: string[] = [];
  let whois: Record<string, { nick: string; loading: boolean; notFound?: boolean }> = {};
  const buffers: Record<string, { name: string; joined: boolean; joinDenied?: unknown; messages: unknown[]; mlock?: string; url?: string; whoComplete?: boolean; isChannel?: boolean; members?: Record<string, { nick: string; user?: string; host?: string; account?: string; prefix?: string }> }> =
    (over.buffers as Record<string, { name: string; joined: boolean; joinDenied?: unknown; messages: unknown[]; mlock?: string; url?: string; whoComplete?: boolean; isChannel?: boolean; members?: Record<string, { nick: string; user?: string; host?: string; account?: string; prefix?: string }> }>) || {};
  const state = {
    client: { numerics: new Numerics(), whowas: (_nk: string) => {}, setRealname: () => {} },
    active: '#x', account: '', ircNetwork: '', channels: [], listLoading: false, away: false,
    nick: 'me',
    banlists: {}, exceptlists: {}, invexlists: {},
    filterlists: {} as Record<string, { mask: string; by: string; ts: number }[]>,
    friends: [], friendsOnline: {} as Record<string, boolean>,
    friendNotice: null as { nick: string; where: string } | null,
    prefs: { sound: false }, whois,
    profileUser: '', nickError: null as { nick: string; code: string; text: string } | null,
    userCmdEchoUntil: 0,
    ...over,
    buffers,
  };
  const get = () => state as unknown as ChatState;
  const set = (p: Partial<typeof state>) => {
    if (p.whois) whois = p.whois as typeof whois;
    Object.assign(state, p);
  };
  const helpers = {
    ensureBuffer: (name: string) => {
      const key = name.toLowerCase();
      if (!state.buffers[key]) state.buffers[key] = { name, joined: false, messages: [] };
    },
    patchBuffer: (name: string, fn: (b: (typeof state.buffers)[string]) => (typeof state.buffers)[string]) => {
      const key = name.toLowerCase();
      if (state.buffers[key]) state.buffers[key] = fn(state.buffers[key]);
    },
    dropBuffer: (name: string) => { delete state.buffers[name.toLowerCase()]; },
    sysLine: (name: string, text: string, kind?: string, from?: string) => { sys.push({ name, text, kind: kind || 'system', from }); },
    serverLine: (text: string, kind?: string, from?: string) => { server.push(from ? `${from} ${text}` : text); serverKind.push(kind || ''); },
    promoteLocalOutgoing: (name: string) => {
      const key = name.toLowerCase();
      const b = state.buffers[key];
      if (!b?.messages) return;
      for (let j = b.messages.length - 1; j >= 0; j--) {
        const x = b.messages[j] as { self?: boolean; id?: string };
        if (x.self && typeof x.id === 'string' && x.id.startsWith('local-')) {
          b.messages[j] = { ...x, id: `queued-${x.id.slice(6)}` };
          break;
        }
      }
    },
    patchWhois: (nick: string, fn: (w: { nick: string; loading: boolean; notFound?: boolean }) => typeof whois[string]) => {
      const cur = whois[nick] ?? { nick, loading: true };
      whois = { ...whois, [nick]: fn(cur) };
      state.whois = whois;
    },
    tsOf: () => 1000, // sysLine's ts argument; the stub above ignores it
  } as unknown as StoreHelpers;
  const closedChannels = new Set<string>();
  const { handleNumerics } = makeNumerics({
    get, set, helpers,
    closedChannels, lastCantSend: {}, lastAwayNotice: {},
    clearWhois: () => {},
    namesInFlight: new Set<string>(),
    historyAsked,
    profileCache: new Map(),
  } as Parameters<typeof makeNumerics>[0]);
  return { handleNumerics, state, sys, server, serverKind, historyAsked, closedChannels };
}

describe('store numerics handler', () => {
  beforeEach(() => {
    clearPmPeerOffline('bob');
  });
  afterEach(() => {
    clearPmPeerOffline('bob');
    saveChanUrls({});
    setExpectedBootChannels([]);
  });

  it('433 ERR_NICKNAMEINUSE sets nickError and a line in the active window', () => {
    const { handleNumerics, state, sys } = setup({ nickError: null });
    expect(handleNumerics(mk('433', ['me', 'Harry', 'Nickname is already in use']))).toBe(true);
    expect(state.nickError).toMatchObject({ nick: 'Harry', code: '433' });
    expect(sys.some((l) => l.name === '#x' && l.text.includes('⚠️'))).toBe(true);
  });

  it('900 RPL_LOGGEDIN sets the account', () => {
    const { handleNumerics, state } = setup();
    expect(handleNumerics(mk('900', ['me', 'nick!u@h', 'bob']))).toBe(true);
    expect(state.account).toBe('bob');
  });

  it('900 GET soju.im/muted for salons joined before SASL', () => {
    const muted: string[] = [];
    const { handleNumerics, state } = setup({
      order: ['#x'],
      buffers: { '#x': { name: '#x', joined: true, isChannel: true, messages: [] } },
      client: {
        numerics: new Numerics(),
        ircv3: { fetchBufferMuted: (t: string) => { muted.push(t); return true; } },
      },
    });
    handleNumerics(mk('900', ['me', 'nick!u@h', 'bob']));
    expect(state.account).toBe('bob');
    expect(muted).toEqual(['#x']);
  });

  it('005 RPL_ISUPPORT stores NETWORK as ircNetwork', () => {
    const { handleNumerics, state } = setup({
      client: { server: { network: 'EntreNous.chat' } },
      ircNetwork: '',
    });
    expect(handleNumerics(mk('005', ['me', 'NETWORK=EntreNous.chat', 'are supported']))).toBe(true);
    expect(state.ircNetwork).toBe('EntreNous.chat');
  });

  it('354 WHOX for ourselves fills the session account', () => {
    const { handleNumerics, state } = setup({ nick: 'Harry' });
    // IRCv3 fixed order for %tcnuhfar: t c u h n f a r
    handleNumerics(mk('354', ['me', '152', '#x', 'harry', 'cloak.example', 'Harry', 'H', 'Harry', '[12/H/Benquet]']));
    expect(state.account).toBe('Harry');
  });

  it('354 WHOX stores user@host on the channel member (not swapped with nick)', () => {
    const { handleNumerics, state } = setup({
      buffers: {
        '#x': {
          name: '#x',
          isChannel: true,
          members: { Zell: { nick: 'Zell' } },
        },
      },
    });
    // Wire order: user, host, nick — not nick, user, host.
    handleNumerics(mk('354', ['me', '152', '#x', 'zell', 'user.entrenous.chat', 'Zell', 'H', 'Zell', '']));
    expect(state.buffers['#x']!.members!.Zell).toMatchObject({
      user: 'zell',
      host: 'user.entrenous.chat',
      account: 'Zell',
    });
  });

  it('901 RPL_LOGGEDOUT clears the account', () => {
    const { handleNumerics, state } = setup({ account: 'bob' });
    handleNumerics(mk('901', ['me']));
    expect(state.account).toBe('');
  });

  it('321/322/323 build the channel list', () => {
    const { handleNumerics, state } = setup();
    handleNumerics(mk('321', ['me']));
    expect(state).toMatchObject({ channels: [], listLoading: true });
    handleNumerics(mk('322', ['me', '#general', '42', '[+n] hello']));
    expect(state.channels).toEqual([{ name: '#general', users: 42, topic: 'hello' }]);
    handleNumerics(mk('323', ['me']));
    expect(state.listLoading).toBe(false);
  });

  it('321 keeps an existing catalogue visible until 323', () => {
    const prev = [{ name: '#old', users: 2, topic: 'x' }];
    const { handleNumerics, state } = setup({ channels: prev });
    handleNumerics(mk('321', ['me']));
    expect(state.listLoading).toBe(true);
    expect(state.channels).toEqual(prev);
    handleNumerics(mk('322', ['me', '#new', '4', 'hi']));
    expect(state.channels).toEqual(prev);
    handleNumerics(mk('323', ['me']));
    expect(state.channels).toEqual([{ name: '#new', users: 4, topic: 'hi' }]);
    expect(state.listLoading).toBe(false);
  });

  it('305 RPL_UNAWAY clears away and announces it', () => {
    const { handleNumerics, state, server } = setup({ away: true });
    expect(handleNumerics(mk('305', ['me']))).toBe(true);
    expect(state.away).toBe(false);
    expect(server).toHaveLength(1);
  });

  it('routes an unknown error numeric to a ⚠ line in the active buffer after a manual /command', () => {
    const { handleNumerics, sys } = setup({
      active: '#lobby',
      userCmdEchoUntil: Date.now() + 60_000,
      buffers: { '#lobby': { name: '#lobby', joined: true, messages: [] } },
    });
    // 481 ERR_NOPRIVILEGES — e.g. /setident without oper; no dedicated case → generic fallback.
    expect(handleNumerics(mk('481', ['me', 'Permission Denied']))).toBe(true);
    expect(sys).toHaveLength(1);
    expect(sys[0].name).toBe('#lobby');
    expect(sys[0].text).toMatch(/⚠️/);
  });

  it('routes channel-scoped errors to that channel even if another is focused', () => {
    const { handleNumerics, sys } = setup({
      active: '#lobby',
      buffers: {
        '#lobby': { name: '#lobby', joined: true, messages: [] },
        '#ops': { name: '#ops', joined: true, messages: [] },
      },
    });
    expect(handleNumerics(mk('482', ['me', '#ops', "You're not channel operator"]))).toBe(true);
    expect(sys).toHaveLength(1);
    expect(sys[0].name).toBe('#ops');
    expect(sys[0].text).toMatch(/⚠️/);
  });

  it('routes MOTD numerics to the console as motd lines', () => {
    const { handleNumerics, server } = setup();
    expect(handleNumerics(mk('375', ['me', '- server Message of the day -']))).toBe(true);
    expect(handleNumerics(mk('372', ['me', '- \x032coloured\x0f line']))).toBe(true);
    expect(handleNumerics(mk('376', ['me', 'End of MOTD']))).toBe(true);
    expect(server.some((l) => l.includes('coloured') || l.includes('Message of the day'))).toBe(true);
  });

  it('406 ERR_WASNOSUCHNICK matches an open WHOIS regardless of nick case', () => {
    const { handleNumerics, sys, state } = setup({
      profileUser: 'ghost',
      whois: { ghost: { nick: 'ghost', loading: true } },
    });
    expect(handleNumerics(mk('406', ['me', 'Ghost', 'was never on this network']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(state.whois.ghost).toMatchObject({ loading: false, notFound: true });
  });

  it('406 ERR_WASNOSUCHNICK marks an open WHOIS as notFound without a chat line', () => {
    const { handleNumerics, sys, state } = setup({
      profileUser: 'ghost',
      whois: { ghost: { nick: 'ghost', loading: true } },
    });
    expect(handleNumerics(mk('406', ['me', 'ghost', 'was never on this network']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(state.whois.ghost).toMatchObject({ loading: false, notFound: true });
  });

  it('401 ERR_NOSUCHNICK triggers WHOWAS when the profile is open', () => {
    let whowasNick = '';
    const { handleNumerics, sys, state } = setup({
      profileUser: 'bob',
      whois: { bob: { nick: 'bob', loading: true } },
    });
    state.client.whowas = (nk: string) => { whowasNick = nk; };
    expect(handleNumerics(mk('401', ['me', 'bob', 'No such nick']))).toBe(true);
    expect(whowasNick).toBe('bob');
    expect(sys).toHaveLength(0);
  });

  it('401 without a WHOIS tracker stays off the focused channel', () => {
    const { handleNumerics, sys, server } = setup({ active: '#x' });
    expect(handleNumerics(mk('401', ['me', 'Harry', 'No such nick']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(server.some((t) => t.includes('Harry'))).toBe(true);
  });

  it('421 for a raw PINS command stays quiet (ChanServ owns that verb)', () => {
    const { handleNumerics, sys, server } = setup({ active: '#x' });
    expect(handleNumerics(mk('421', ['me', 'PINS', 'Unknown command']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(server).toHaveLength(0);
  });

  it('730 notifies a friend only after they were known offline, not on the first snapshot', () => {
    const { handleNumerics, state } = setup({
      friends: ['Bob'],
      friendsOnline: {},
      friendNotice: null,
      prefs: { sound: false },
    });
    expect(handleNumerics(mk('730', ['me', 'Bob']))).toBe(true);
    expect(state.friendsOnline.bob).toBe(true);
    expect(state.friendNotice).toBeNull();
    state.friendsOnline = { bob: false };
    expect(handleNumerics(mk('730', ['me', 'Bob']))).toBe(true);
    expect(state.friendNotice).toEqual({ nick: 'Bob', where: 'tchat' });
  });

  it('731 MONITOR offline announces once in an open PM on session resume', () => {
    clearPmPeerOffline('bob');
    const { handleNumerics, sys } = setup({
      friendsOnline: {},
      buffers: { bob: { name: 'bob', joined: false, messages: [] } },
    });
    expect(handleNumerics(mk('731', ['me', 'bob']))).toBe(true);
    expect(sys).toEqual([{
      name: 'bob',
      text: expect.stringMatching(/bob/i),
      kind: 'info',
      from: 'bob',
    }]);
    // Second snapshot while still marked offline must stay quiet.
    expect(handleNumerics(mk('731', ['me', 'bob']))).toBe(true);
    expect(sys).toHaveLength(1);
  });

  it('401 after 731 MONITOR offline does not add a red triangle', () => {
    clearPmPeerOffline('bob');
    const { handleNumerics, sys } = setup({
      friendsOnline: {},
      buffers: { bob: { name: 'bob', joined: false, messages: [] } },
    });
    expect(handleNumerics(mk('731', ['me', 'bob']))).toBe(true);
    expect(handleNumerics(mk('401', ['me', 'bob', 'No such nick']))).toBe(true);
    expect(sys.filter((l) => l.name === 'bob' && l.kind === 'info')).toHaveLength(1);
    expect(sys.some((l) => String(l.text).includes('⚠️'))).toBe(false);
  });

  it('401 without a WHOIS tracker prints in an open query with that nick', () => {
    const { handleNumerics, sys, state } = setup({
      active: '#x',
      buffers: {
        bob: {
          name: 'bob',
          messages: [{ self: true, id: 'local-1', kind: 'privmsg', text: 'hi' }],
        },
      },
    });
    expect(handleNumerics(mk('401', ['me', 'bob', 'No such nick']))).toBe(true);
    expect(sys).toEqual([]);
    expect(state.friendsOnline.bob).toBe(false);
    // Optimistic clock (local-*) must clear — offline PMs get no echo-message.
    expect((state.buffers.bob.messages[0] as { id: string }).id).toBe('queued-1');
  });

  it('401 with mphistory CAP alone still warns once (no NOTE MPHISTORY_STORED)', () => {
    const { handleNumerics, sys, state } = setup({
      active: '#x',
      client: {
        numerics: new Numerics(),
        whowas: () => {},
        setRealname: () => {},
        ircv3: { hasCap: (c: string) => c === 'entrenous/mphistory' },
      },
      buffers: {
        bob: {
          name: 'bob',
          messages: [{ self: true, id: 'local-9', kind: 'privmsg', text: 'yo' }],
        },
      },
    });
    expect(handleNumerics(mk('401', ['me', 'bob', 'No such nick']))).toBe(true);
    // Follow-up 401 (e.g. MARKREAD to the same offline nick) must not duplicate.
    expect(handleNumerics(mk('401', ['me', 'bob', 'No such nick']))).toBe(true);
    expect((state.buffers.bob.messages[0] as { id: string }).id).toBe('queued-9');
    expect(sys.filter((l) => l.name === 'bob')).toHaveLength(0);
    expect(state.friendsOnline.bob).toBe(false);
  });

  it('401 after MPHISTORY_STORED soft-hints instead of warning', () => {
    markMphistoryStored('bob');
    const { handleNumerics, sys, state } = setup({
      active: '#x',
      buffers: {
        bob: {
          name: 'bob',
          messages: [{ self: true, id: 'local-9', kind: 'privmsg', text: 'yo' }],
        },
      },
    });
    expect(handleNumerics(mk('401', ['me', 'bob', 'No such nick']))).toBe(true);
    expect((state.buffers.bob.messages[0] as { id: string }).id).toBe('queued-9');
    expect(sys.some((l) => l.name === 'bob' && l.kind === 'info')).toBe(true);
    expect(sys.some((l) => String(l.text).includes('⚠️'))).toBe(false);
  });

  it('401 for a $notice: inbox is swallowed (local buffer, not a nick)', () => {
    const { handleNumerics, sys, server } = setup({
      buffers: { '$notice:gardian': { name: '$notice:gardian' } },
    });
    expect(handleNumerics(mk('401', ['me', '$notice:gardian', 'No such nick']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(server).toHaveLength(0);
  });

  it('401 for ZNC *status is swallowed even with an open query', () => {
    const { handleNumerics, sys, server } = setup({
      active: '*status',
      buffers: { '*status': { name: '*status' } },
    });
    expect(handleNumerics(mk('401', ['me', '*status', 'No such nick']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(server).toHaveLength(0);
  });

  it('502 ERR_USERSDONTMATCH is swallowed (ZNC nick vs MODE self)', () => {
    const { handleNumerics, sys, server } = setup({
      active: '#x',
      buffers: { '#x': { name: '#x' } },
    });
    expect(handleNumerics(mk('502', ['Harry[bnc]', "Can't change mode for other users"]))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(server).toHaveLength(0);
  });

  it('generic error numeric without a channel target stays on Status unless a manual /command is pending', () => {
    const { handleNumerics, sys } = setup({
      active: '#x',
      userCmdEchoUntil: 0,
      buffers: { '#x': { name: '#x' } },
    });
    expect(handleNumerics(mk('481', ['me', "Permission Denied"]))).toBe(true);
    expect(sys.some((l) => l.name === '#x')).toBe(false);
    expect(sys.some((l) => l.name === '$server' && l.text.includes('⚠️'))).toBe(true);
  });

  it('generic error numeric echoes to the focused buffer after a manual /command', () => {
    const { handleNumerics, sys } = setup({
      active: '#x',
      userCmdEchoUntil: Date.now() + 60_000,
      buffers: { '#x': { name: '#x' } },
    });
    expect(handleNumerics(mk('481', ['me', "Permission Denied"]))).toBe(true);
    expect(sys.some((l) => l.name === '#x' && l.text.includes('⚠️'))).toBe(true);
  });

  it('451 ERR_NOTREGISTERED is swallowed (handshake race)', () => {
    const { handleNumerics, sys, server } = setup({ active: '$server', status: 'connecting' });
    expect(handleNumerics(mk('451', ['*', 'WHOIS', 'You have not registered']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(server).toHaveLength(0);
  });

  it('returns false for a non-numeric command', () => {
    const { handleNumerics } = setup();
    expect(handleNumerics(mk('PRIVMSG', ['#x', 'hi']))).toBe(false);
  });

  it('requests CHATHISTORY LATEST on 366 when the cap is ACK’d', () => {
    const latest: string[] = [];
    const { handleNumerics } = setup({
      client: {
        numerics: new Numerics(),
        who: () => {},
        queryChannelModes: () => {},
        ircv3: {
          hasCap: (c: string) => c === 'draft/chathistory',
          chathistoryLatest: (t: string) => latest.push(t),
        },
      },
    });
    expect(handleNumerics(mk('366', ['me', '#EntreNous.chat', 'End of /NAMES list']))).toBe(true);
    expect(latest).toEqual(['#EntreNous.chat']);
  });

  it('sends WHO + MODE immediately for the home or focused salon on 366', () => {
    setExpectedBootChannels(['#entrenous.chat']);
    const who: { t: string; urgent?: boolean }[] = [];
    const modes: { t: string; urgent?: boolean }[] = [];
    const { handleNumerics } = setup({
      active: '#village.chat',
      client: {
        numerics: new Numerics(),
        who: (t: string, opts?: { urgent?: boolean }) => who.push({ t, urgent: opts?.urgent }),
        queryChannelModes: (t: string, opts?: { urgent?: boolean }) => modes.push({ t, urgent: opts?.urgent }),
        ircv3: { hasCap: () => false, chathistoryLatest: () => {} },
      },
    });
    handleNumerics(mk('366', ['me', '#entrenous.chat', 'End of /NAMES list']));
    handleNumerics(mk('366', ['me', '#village.chat', 'End of /NAMES list']));
    handleNumerics(mk('366', ['me', '#Aide.chat', 'End of /NAMES list']));
    expect(who).toEqual([
      { t: '#entrenous.chat', urgent: true },
      { t: '#village.chat', urgent: true },
      { t: '#Aide.chat', urgent: false },
    ]);
    expect(modes).toEqual(who);
  });

  it('marks whoComplete on RPL_ENDOFWHO for a channel', () => {
    const { handleNumerics, state } = setup();
    handleNumerics(mk('315', ['me', '#entrenous.chat', 'End of WHO list']));
    expect(state.buffers['#entrenous.chat'].whoComplete).toBe(true);
  });

  it('does not request CHATHISTORY twice for the same channel on 366', () => {
    const latest: string[] = [];
    const { handleNumerics } = setup({
      client: {
        numerics: new Numerics(),
        who: () => {},
        queryChannelModes: () => {},
        ircv3: {
          hasCap: (c: string) => c === 'draft/chathistory',
          chathistoryLatest: (t: string) => latest.push(t),
        },
      },
    });
    handleNumerics(mk('366', ['me', '#x', 'End of /NAMES list']));
    handleNumerics(mk('366', ['me', '#x', 'End of /NAMES list']));
    expect(latest).toEqual(['#x']);
  });

  it('ignores a WHOX 354 that is not our token, leaving it for later handlers', () => {
    const { handleNumerics } = setup();
    expect(handleNumerics(mk('354', ['me', '999', '#x', 'bob', 'H', '0']))).toBe(false);
  });

  it('381 RPL_YOUREOPER is an OPER console callout, not INFO', () => {
    const { handleNumerics, server, serverKind, sys } = setup();
    expect(handleNumerics(mk('381', ['me', 'You are now an IRC operator']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(serverKind).toEqual(['oper']);
    expect(server[0].length).toBeGreaterThan(0);
  });

  it('491 ERR_NOOPERHOST is an OPER console callout, not a ⚠ system line', () => {
    const { handleNumerics, server, serverKind, sys } = setup();
    expect(handleNumerics(mk('491', ['me', 'No O-lines for your host']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(serverKind).toEqual(['oper']);
    expect(server[0].length).toBeGreaterThan(0);
  });

  it('461 ERR_NEEDMOREPARAMS for OPER uses the OPER callout', () => {
    const { handleNumerics, serverKind, sys } = setup();
    expect(handleNumerics(mk('461', ['me', 'OPER', 'Not enough parameters']))).toBe(true);
    expect(sys).toHaveLength(0);
    expect(serverKind).toEqual(['oper']);
  });

  it('461 ERR_NEEDMOREPARAMS for other commands stays a generic error line', () => {
    const { handleNumerics, sys, serverKind } = setup({ active: 'status' });
    expect(handleNumerics(mk('461', ['me', 'JOIN', 'Not enough parameters']))).toBe(true);
    expect(sys.some((l) => l.text.includes('⚠️'))).toBe(true);
    expect(serverKind).toEqual([]);
  });

  it('474 keeps the buffer and sets joinDenied instead of dropping it', () => {
    const { handleNumerics, state, closedChannels } = setup();
    expect(handleNumerics(mk('474', ['me', '#secret', 'Cannot join channel (+b)']))).toBe(true);
    expect(state.buffers['#secret']?.joinDenied).toMatchObject({ code: '474', flag: '+b', reasonKey: 'banned' });
    expect(state.buffers['#secret']?.joined).toBe(false);
    expect(closedChannels.has('#secret')).toBe(false);
  });

  it('470 overlay keeps the source channel and records the redirect target', () => {
    const { handleNumerics, state } = setup({ active: '#x' });
    const text = "You cannot join #tst (you're extbanned) so you are being automatically transferred to #poubelle.";
    expect(handleNumerics(mk('470', ['me', '#tst', '#poubelle', text]))).toBe(true);
    expect(state.buffers['#tst']?.joinDenied).toMatchObject({
      code: '470', flag: '+b', reasonKey: 'banned', redirectTo: '#poubelle',
    });
    expect(state.buffers['#tst']?.joined).toBe(false);
    expect(state.active).toBe('#tst');
  });

  it('470 invite-only +L uses the invite reason', () => {
    const { handleNumerics, state } = setup();
    expect(handleNumerics(mk('470', ['me', '#full', '#overflow', 'You cannot join #full (invite only) so you are being automatically transferred to #overflow.']))).toBe(true);
    expect(state.buffers['#full']?.joinDenied).toMatchObject({ reasonKey: 'invite', flag: '+i', redirectTo: '#overflow' });
  });

  it('470 circular redirect does not set redirectTo', () => {
    const { handleNumerics, state } = setup();
    expect(handleNumerics(mk('470', ['me', '#a', '#b', 'You may not join this channel. A redirect is set, but you cannot be redirected as it is a circular loop.']))).toBe(true);
    expect(state.buffers['#a']?.joinDenied).toMatchObject({ code: '470' });
    expect((state.buffers['#a']?.joinDenied as { redirectTo?: string } | undefined)?.redirectTo).toBeUndefined();
  });

  it('an unnamed numeric is kept on Status with its code, not as Info', () => {
    const { handleNumerics, server, serverKind } = setup();
    expect(handleNumerics(mk('345', ['me', 'Nael', '*', 'is connecting from an unknown autonomous system']))).toBe(true);
    expect(serverKind.at(-1)).toBe('raw');
    expect(server.at(-1)).toBe('345 Nael * is connecting from an unknown autonomous system');
  });

  it('welcome and luser numerics are plain Info, not an unknown-code badge', () => {
    const { handleNumerics, server, serverKind } = setup();
    expect(handleNumerics(mk('001', ['Boub20', 'Welcome to the EntreNous.chat IRC Network Boub20!']))).toBe(true);
    expect(handleNumerics(mk('002', ['Boub20', 'Your host is irc.entrenous.chat, running InspIRCd']))).toBe(true);
    expect(handleNumerics(mk('252', ['Boub20', '15', 'operator(s) online']))).toBe(true);
    expect(handleNumerics(mk('265', ['Boub20', 'Current local users: 26 Max: 29']))).toBe(true);
    expect(serverKind).toEqual(['info', 'info', 'info', 'info']);
    expect(server).toEqual([
      'Welcome to the EntreNous.chat IRC Network Boub20!',
      'Your host is irc.entrenous.chat, running InspIRCd',
      '15 operator(s) online',
      'Current local users: 26 Max: 29',
    ]);
  });

  it('250 RPL_STATSCONN is a known info line', () => {
    const { handleNumerics, server, serverKind } = setup();
    const text = 'Highest connection count: 31 (29 clients) (162 connections received)';
    expect(handleNumerics(mk('250', ['me', text]))).toBe(true);
    expect(serverKind).toEqual(['info']);
    expect(server).toEqual([text]);
  });

  it('569 is the connection ASN, and 770 lists the metadata keys the server allows', () => {
    const { handleNumerics, server, serverKind } = setup();
    expect(handleNumerics(mk('569', ['me', 'Boub20138', '*', 'is connecting from an unknown autonomous system']))).toBe(true);
    expect(handleNumerics(mk('569', ['me', 'Nael', '64496', 'is connecting from AS64496 [Example Corp]']))).toBe(true);
    expect(handleNumerics(mk('770', ['me', 'avatar', 'bio', 'pronouns', 'timezone', 'url']))).toBe(true);
    expect(serverKind).toEqual(['info', 'info', 'info']);
    expect(server).toEqual([
      i18n.t('system.asnUnknown', { nick: 'Boub20138' }),
      i18n.t('system.asnKnownOrg', { nick: 'Nael', asn: '64496', org: 'Example Corp' }),
      i18n.t('system.metadataAllowed', { keys: 'avatar, bio, pronouns, timezone, url' }),
    ]);
  });

  it('520 marks the buffer as oper-only', () => {
    const { handleNumerics, state } = setup();
    expect(handleNumerics(mk('520', ['me', '#opers', 'Need to be opered']))).toBe(true);
    expect(state.buffers['#opers']?.joinDenied).toMatchObject({ code: '520', flag: '+O', reasonKey: 'oper' });
  });

  it('926 CBAN keeps the buffer as joinDenied and offers a suggested salon', () => {
    const { handleNumerics, state } = setup();
    expect(handleNumerics(mk('926', ['me', '#_logs', 'Channel #_logs is CBANed: please use #accueil']))).toBe(true);
    expect(state.buffers['#_logs']?.joinDenied).toMatchObject({
      code: '926', reasonKey: 'cban', suggested: '#accueil',
    });
    expect(state.buffers['#_logs']?.joined).toBe(false);
    expect(state.active).toBe('#_logs');
  });

  it('477 while already joined marks joinDenied so auto-rejoin stops', () => {
    const { handleNumerics, state } = setup({
      buffers: { '#x': { name: '#x', joined: true, messages: [] } },
    });
    expect(handleNumerics(mk('477', ['me', '#x', 'Need registered nick']))).toBe(true);
    expect(state.buffers['#x']?.joinDenied).toMatchObject({ code: '477', reasonKey: 'registered' });
    expect(state.buffers['#x']?.joined).toBe(false);
  });

  it('repeated join errors after joinDenied do not stack', () => {
    const { handleNumerics, state } = setup({
      buffers: { '#x': { name: '#x', joined: false, messages: [], joinDenied: { code: '473', flag: '+i', reasonKey: 'invite', detail: 'x' } } },
    });
    expect(handleNumerics(mk('473', ['me', '#x', 'Cannot join channel (invite only)']))).toBe(true);
    expect(handleNumerics(mk('403', ['me', '#x', 'No such channel']))).toBe(true);
    expect(state.buffers['#x']?.joinDenied).toMatchObject({ code: '473', reasonKey: 'invite' });
  });

  it('403 on an open buffer sets joinDenied nosuch', () => {
    const { handleNumerics, state } = setup({
      buffers: { '#jeunes': { name: '#jeunes', joined: false, messages: [] } },
    });
    expect(handleNumerics(mk('403', ['me', '#jeunes', 'No such channel']))).toBe(true);
    expect(state.buffers['#jeunes']?.joinDenied).toMatchObject({ code: '403', reasonKey: 'nosuch' });
  });

  it('341 RPL_INVITING writes an invite callout on the channel', () => {
    const { handleNumerics, sys, server } = setup({
      nick: 'me',
      buffers: { '#x': { name: '#x', joined: true, messages: [] } },
    });
    expect(handleNumerics(mk('341', ['me', 'Jessie', '#x']))).toBe(true);
    expect(sys).toContainEqual({ name: '#x', text: 'Jessie', kind: 'invite', from: 'me' });
    expect(server).toEqual([]);
  });

  it('941 collects chanfilter +g entries and 940 is swallowed', () => {
    const { handleNumerics, state, sys, server } = setup();
    expect(handleNumerics(mk('941', ['me', '#x', 'spam*', 'Op', '1710000000']))).toBe(true);
    expect(state.filterlists['#x']).toEqual([
      expect.objectContaining({ mask: 'spam*', by: 'Op' }),
    ]);
    expect(handleNumerics(mk('941', ['me', '#x', 'spam*', 'Op', '1710000000']))).toBe(true);
    expect(state.filterlists['#x']).toHaveLength(1);
    expect(handleNumerics(mk('940', ['me', '#x', 'End of channel spamfilter list']))).toBe(true);
    expect(sys).toEqual([]);
    expect(server).toEqual([]);
  });

  it('742 stores the MLOCK letters and does not dump the English status line', () => {
    const { handleNumerics, state, sys, server } = setup({
      buffers: { '#entrenous.chat': { name: '#EntreNous.chat', joined: true, messages: [] } },
    });
    expect(handleNumerics(mk('742', [
      'me', '#EntreNous.chat', 't', 'PtTVn',
      'Mode cannot be changed as it has been locked on by services!',
    ]))).toBe(true);
    expect(state.buffers['#entrenous.chat']?.mlock).toBe('PtTVn');
    expect(sys).toEqual([]);
    expect(server).toHaveLength(1);
    expect(server[0]).toContain('⚠️');
  });

  it('328 stores the channel URL and posts it once', () => {
    const { handleNumerics, state, sys } = setup();
    expect(handleNumerics(mk('328', ['me', '#x', 'https://musique.example/']))).toBe(true);
    expect(state.buffers['#x']?.url).toBe('https://musique.example/');
    expect(sys.filter((l) => l.kind === 'url')).toHaveLength(1);
    expect(handleNumerics(mk('328', ['me', '#x', 'https://musique.example/']))).toBe(true);
    expect(sys.filter((l) => l.kind === 'url')).toHaveLength(1);
  });

  it('328 posts again when the channel URL changes', () => {
    const { handleNumerics, sys } = setup({
      buffers: { '#x': { name: '#x', joined: true, messages: [], url: 'https://old.example/' } },
    });
    expect(handleNumerics(mk('328', ['me', '#x', 'https://new.example/']))).toBe(true);
    expect(sys.filter((l) => l.kind === 'url' && l.text === 'https://new.example/')).toHaveLength(1);
  });

  it('328 does not re-post a URL already shown in a previous session', () => {
    saveChanUrls({ '#x': 'https://musique.example/' });
    const { handleNumerics, state, sys } = setup();
    expect(handleNumerics(mk('328', ['me', '#x', 'https://musique.example/']))).toBe(true);
    expect(state.buffers['#x']?.url).toBe('https://musique.example/');
    expect(sys.filter((l) => l.kind === 'url')).toHaveLength(0);
  });
});
