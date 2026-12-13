import { describe, expect, it } from 'vitest';
import { asnToken, connectingPlace, isProfileInfoLine, localCountryName, operLabel, parseWhoisChannels, profileAccountFromLine, profileUrl, reputationTier } from './whois-card';

describe('profile card helpers', () => {
  it('builds the public profile from the NickServ account', () => {
    expect(profileUrl('Harry')).toBe('https://ieg.entrenous.chat/profil/Harry/');
    expect(isProfileInfoLine('Profil: https://ieg.entrenous.chat/profil/Harry/')).toBe(true);
    expect(profileAccountFromLine('Profil: https://ieg.entrenous.chat/profil/Harry/')).toBe('Harry');
    expect(profileAccountFromLine('Profil: https://www.reseau-entrenous.fr/profil/Harry')).toBe('Harry');
    expect(isProfileInfoLine('is connecting from France')).toBe(false);
  });

  it('reads the ASN token from numeric 569', () => {
    expect(asnToken(['me', 'Boub20138', '*', 'is connecting from an unknown autonomous system'])).toEqual({
      nick: 'Boub20138', asn: '*', org: '',
    });
    expect(asnToken(['me', 'Nael', '64496', 'is connecting from AS64496 [Example Corp]'])).toEqual({
      nick: 'Nael', asn: '64496', org: 'Example Corp',
    });
  });

  it('recognises a missing country separately from a named one', () => {
    expect(connectingPlace('is connecting from an unknown country')).toBe('unknown');
    expect(connectingPlace('is connecting from France')).toBe('France');
    expect(connectingPlace('score: 10000')).toBeNull();
    expect(localCountryName('France')).toBe('France');
    expect(localCountryName('Germany')).toBe('Allemagne');
  });

  it('maps the services score onto a reputation label', () => {
    expect(reputationTier(10000)).toBe('excellent');
    expect(reputationTier(8000)).toBe('excellent');
    expect(reputationTier(5000)).toBe('great');
    expect(reputationTier(2500)).toBe('good');
    expect(reputationTier(500)).toBe('fair');
    expect(reputationTier(10)).toBe('low');
    expect(reputationTier(-1)).toBe('bad');
  });

  it('names the oper class from the WHOIS operator line', () => {
    expect(operLabel('is a server operator')).toEqual({ key: 'whois.operIrc' });
    expect(operLabel('is an operator')).toEqual({ key: 'whois.operIrc' });
    expect(operLabel('is an Administrator')).toEqual({ key: 'whois.operAdmin' });
    expect(operLabel('is a NetAdmin')).toEqual({ key: 'whois.operAdmin' });
    expect(operLabel('is a Helper')).toEqual({ key: 'whois.operHelper' });
    expect(operLabel('is a Services-Admin')).toEqual({ key: 'whois.operAdmin' });
    expect(operLabel('is a Global')).toEqual({ key: 'whois.operNamed', name: 'Global' });
    expect(operLabel(undefined)).toEqual({ key: 'whois.operIrc' });
  });

  it('turns WHOIS channel tokens into coloured tags', () => {
    expect(parseWhoisChannels('~@#Baccalaureat.chat +#Echecs.chat #Aide.chat')).toEqual([
      { name: '#Baccalaureat.chat', mark: '~', cls: 'owner' },
      { name: '#Echecs.chat', mark: '+', cls: 'voice' },
      { name: '#Aide.chat', mark: '', cls: 'member' },
    ]);
  });
});
