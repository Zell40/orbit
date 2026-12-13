import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchAvatar } from './avatars';
import { fetchProfileGecos, fetchWpProfile } from './profile-gecos';

describe('fetchProfileGecos', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('reads the public WordPress profile before any PHP proxy', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (String(url).includes('compte/profil.json')) {
        return { ok: true, json: async () => ({ exists: true, age: 40, sexe: ['Homme'], ville: 'Paris' }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetch);
    await expect(fetchProfileGecos('Jessie')).resolves.toBe('40 - Homme - Paris');
    expect(String(fetch.mock.calls[0]![0])).toContain('compte/profil.json');
    expect(String(fetch.mock.calls[0]![0])).toContain('account=Jessie');
  });

  it('falls back to the same-origin proxy when WP is unreachable', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (String(url).includes('compte/profil.json')) throw new Error('cors');
      if (String(url).includes('/accounts/api/profile_gecos/')) {
        return { ok: true, json: async () => ({ ok: true, realname: '41 - Femme - Lyon' }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetch);
    await expect(fetchProfileGecos('OtherNick')).resolves.toBe('41 - Femme - Lyon');
  });

  it('returns undefined when no source has GECOS', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ exists: false, realname: null }),
    })));
    await expect(fetchProfileGecos('Nobody')).resolves.toBeUndefined();
  });

  it('reads WordPress account fields from the public profile API', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (String(url).includes('compte/profil.json')) {
        return {
          ok: true,
          json: async () => ({
            exists: true,
            login: 'Zell',
            display_name: 'Zell',
            age: 40,
            sexe: 'Homme',
            ville: 'Paris',
            profile_url: 'https://ieg.entrenous.chat/profil/zell/',
            registered: '2012-03-14',
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetch);
    await expect(fetchWpProfile('Zell')).resolves.toEqual({
      exists: true,
      login: 'Zell',
      displayName: 'Zell',
      age: '40',
      gender: 'Homme',
      city: 'Paris',
      profileUrl: 'https://ieg.entrenous.chat/profil/zell/',
      registered: '2012-03-14',
    });
  });

  it('publishes the profile photo for the member list and the footer', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('compte/profil.json')) {
        return {
          ok: true,
          json: async () => ({
            exists: true,
            login: 'Zell',
            avatar: 'https://cdn.example/zell-new.jpg',
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    }));
    await fetchWpProfile('ZellPhoto');
    await expect(fetchAvatar('ZellPhoto')).resolves.toBe('https://cdn.example/zell-new.jpg');
    await expect(fetchAvatar('Zell')).resolves.toBe('https://cdn.example/zell-new.jpg');
  });

  it('reads the site banner, citation and friend count', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('compte/profil.json')) {
        return {
          ok: true,
          json: async () => ({
            exists: true,
            login: 'Jessie',
            cover: 'https://cdn.example/jessie-banner.jpg',
            about: 'Une citation.',
            friends: 12,
            gender_label: 'Non indiqué',
            registered: '2014-06-02',
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    }));
    await expect(fetchWpProfile('JessieBanner')).resolves.toEqual({
      exists: true,
      login: 'Jessie',
      cover: 'https://cdn.example/jessie-banner.jpg',
      about: 'Une citation.',
      friends: 12,
      gender: 'Non indiqué',
      registered: '2014-06-02',
    });
  });

  it('fills ASL from the same-origin proxy realname', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (String(url).includes('compte/profil.json')) throw new Error('cors');
      if (String(url).includes('/accounts/api/profile_gecos/')) {
        return { ok: true, json: async () => ({ ok: true, exists: true, realname: '33 - Femme - Lyon' }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetch);
    await expect(fetchWpProfile('ProxyNick')).resolves.toEqual({
      exists: true,
      age: '33',
      gender: 'Femme',
      city: 'Lyon',
    });
  });
});
