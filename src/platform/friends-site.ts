/** EntreNous site friends API (via same-origin PHP → Django). */
import { bus } from '@/modules/bus';

export type SiteFriend = {
  nick: string;
  nom?: string;
  avatar?: string;
  detail?: string;
  etat?: string;
};

export type SiteFriendHit = {
  username: string;
  nom?: string;
  avatar?: string;
  etat?: string;
};

type ListeResp = { ok?: boolean; error?: string; amis?: SiteFriend[]; resultats?: SiteFriendHit[]; message?: string };

const ENDPOINTS = ['/accounts/api/friends/', '/app/accounts/api/friends/'];

async function callFriends(pathQuery: string, init?: RequestInit): Promise<ListeResp | null> {
  for (const base of ENDPOINTS) {
    try {
      const res = await fetch(`${base}${pathQuery}`, {
        credentials: 'include',
        cache: 'no-store',
        ...init,
        headers: {
          Accept: 'application/json',
          ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init?.headers || {}),
        },
      });
      if (res.status === 404) continue;
      const data = (await res.json().catch(() => null)) as ListeResp | null;
      if (!data) continue;
      if (data.error === 'no_session' || data.error === 'not_configured') return data;
      return data;
    } catch {
      /* try next */
    }
  }
  return null;
}

export async function fetchSiteFriends(): Promise<{ ok: boolean; linked: boolean; amis: SiteFriend[] }> {
  const data = await callFriends('');
  if (!data) return { ok: false, linked: false, amis: [] };
  if (data.error === 'no_session' || data.error === 'auth') return { ok: true, linked: false, amis: [] };
  if (!data.ok) return { ok: false, linked: true, amis: [] };
  const amis = Array.isArray(data.amis) ? data.amis.filter((a) => a && a.nick) : [];
  return { ok: true, linked: true, amis };
}

export async function searchSiteFriends(q: string): Promise<SiteFriendHit[]> {
  const needle = q.trim();
  if (!needle) return [];
  const data = await callFriends(`?q=${encodeURIComponent(needle)}`);
  if (!data?.ok || !Array.isArray(data.resultats)) return [];
  return data.resultats.filter((r) => r && r.username);
}

export async function siteFriendAction(
  action: 'add' | 'remove' | 'block',
  nick: string,
): Promise<{ ok: boolean; message?: string; amis?: SiteFriend[]; linked: boolean }> {
  const data = await callFriends('', {
    method: 'POST',
    body: JSON.stringify({ action, nick }),
  });
  if (!data) return { ok: false, linked: false };
  if (data.error === 'no_session' || data.error === 'auth') return { ok: false, linked: false, message: data.message };
  return {
    ok: !!data.ok,
    linked: true,
    message: data.message,
    amis: Array.isArray(data.amis) ? data.amis : undefined,
  };
}

let wired = false;
/** Mirror Orbit MONITOR add/remove onto the site friendship graph when logged in. */
export function wireSiteFriendSync(): void {
  if (wired) return;
  wired = true;
  bus.on('friends:add', (nick) => {
    const n = String(nick || '').trim();
    if (n) void siteFriendAction('add', n);
  });
  bus.on('friends:remove', (nick) => {
    const n = String(nick || '').trim();
    if (n) void siteFriendAction('remove', n);
  });
}
