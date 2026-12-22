import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  regionOfCountry, countriesOf, countriesNotOf, parseDelegations, lookupRegion,
  regionOfAddress, warmRegionData, _setRegionTableForTests, _setRegionFetchForTests,
} from '../../src/lib/relayRegions.js';

const FILES = [
  [
    '2|ripencc|20261221|1|19830705|20261220|+0100',
    'ripencc|*|ipv4|*|2|summary',
    'ripencc|DE|ipv4|203.0.113.0|128|20100101|allocated|a',
    'ripencc|FR|ipv4|203.0.113.128|128|20100101|allocated|b',
    'ripencc||ipv4|203.0.114.0|256||available|',
    'ripencc|NL|ipv6|2a00::|12|20100101|allocated|c',
  ].join('\n'),
  [
    'arin|US|ipv4|198.51.100.0|256|20100101|assigned|d',
    'arin|CA|ipv4|198.51.101.0|256|20100101|allocated|e',
    'arin|US|ipv6|2600::|12|20100101|allocated|f',
  ].join('\n'),
  [
    'apnic|JP|ipv4|192.0.2.0|256|20100101|allocated|g',
    'apnic|AU|ipv6|2001:db8:1200::|40|20100101|allocated|h',
    'apnic|ZZ|ipv4|192.0.3.0|256|20100101|reserved|',
  ].join('\n'),
];

afterEach(() => {
  _setRegionFetchForTests(null, join(tmpdir(), 'never-written-relay-regions.json'));
  _setRegionTableForTests(null);
});

describe('countries', () => {
  it('the americas are us, asia and oceania asia, everything else eu; unknown codes none', () => {
    expect(regionOfCountry('US')).toBe('us');
    expect(regionOfCountry('br')).toBe('us');
    expect(regionOfCountry('JP')).toBe('asia');
    expect(regionOfCountry('AU')).toBe('asia');
    expect(regionOfCountry('IN')).toBe('asia');
    expect(regionOfCountry('DE')).toBe('eu');
    expect(regionOfCountry('ZA')).toBe('eu');
    expect(regionOfCountry('AE')).toBe('eu');
    for (const c of ['', 'ZZ', 'EU', 'AP', 'USA', null]) expect(regionOfCountry(c)).toBeNull();
  });

  it('europe in a search is "not the other two"', () => {
    expect(countriesOf('eu')).toEqual([]);
    expect(countriesNotOf('eu')).toEqual(expect.arrayContaining(['US', 'BR', 'JP', 'SG']));
    expect(countriesNotOf('eu')).not.toContain('DE');
    expect(countriesNotOf('us')).toEqual(expect.arrayContaining(['JP']));
    expect(countriesNotOf('us')).not.toContain('US');
  });
});

describe('addresses', () => {
  const t = parseDelegations(FILES);

  it('reads the registry lines, merges neighbours of one region and skips headers, summaries and free blocks', () => {
    // DE + FR side by side: one eu range; US + CA likewise one us range.
    expect(t.v4.start.length).toBe(3);
    expect(lookupRegion(t, '203.0.113.5')).toBe('eu');
    expect(lookupRegion(t, '203.0.113.200')).toBe('eu');
    expect(lookupRegion(t, '203.0.114.1')).toBeNull();
    expect(lookupRegion(t, '198.51.100.255')).toBe('us');
    expect(lookupRegion(t, '198.51.101.0')).toBe('us');
    expect(lookupRegion(t, '192.0.2.77')).toBe('asia');
    expect(lookupRegion(t, '192.0.3.1')).toBeNull();
  });

  it('IPv6 by prefix, IPv4-mapped IPv6, and nothing for private or broken addresses', () => {
    expect(lookupRegion(t, '2a01:4f9:c010::1')).toBe('eu');
    expect(lookupRegion(t, '2604:2dc0:101:200::161f')).toBe('us');
    expect(lookupRegion(t, '2001:db8:1234::1')).toBe('asia');
    expect(lookupRegion(t, '2001:db8:1300::1')).toBeNull();
    expect(lookupRegion(t, '::ffff:198.51.100.1')).toBe('us');
    for (const a of ['10.0.0.1', '127.0.0.1', '::1', 'fe80::1%eth0', 'nonsense', '', null, '1.2.3.4.5']) {
      expect(lookupRegion(t, a)).toBeNull();
    }
  });

  it('before the data is loaded every address is unknown; with it, known', () => {
    _setRegionTableForTests(null);
    expect(regionOfAddress('198.51.100.1')).toBeNull();
    _setRegionTableForTests(t);
    expect(regionOfAddress('198.51.100.1')).toBe('us');
  });

  it('downloads the five registries once, keeps them in a cache file, and survives a registry that is down', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-regions-'));
    // The cache folder is made when missing, for the service user only.
    const file = join(dir, 'cache', 'hangouts', 'regions.json');
    try {
      const big = Array.from({ length: 1200 }, (_, i) => `arin|US|ipv4|${10 + Math.floor(i / 256)}.${i % 256}.0.0|256|20100101|allocated|x`).join('\n');
      const urls: string[] = [];
      _setRegionFetchForTests((async (url: string) => {
        urls.push(String(url));
        return new Response(String(url).includes('arin') ? big : FILES[0]);
      }) as typeof fetch, file);
      await warmRegionData();
      expect(urls).toHaveLength(5);
      expect(regionOfAddress('10.1.0.9')).toBe('us');
      expect(regionOfAddress('203.0.113.9')).toBe('eu');
      expect(existsSync(file)).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'cache', 'hangouts')).mode & 0o777).toBe(0o700);
      expect(readdirSync(join(dir, 'cache', 'hangouts'))).toEqual(['regions.json']);
      // A fresh process reads the cache file, no downloads.
      urls.length = 0;
      _setRegionFetchForTests((async () => { throw new Error('offline'); }) as typeof fetch, file);
      await warmRegionData();
      expect(urls).toEqual([]);
      expect(regionOfAddress('10.1.0.9')).toBe('us');
      // No cache and a registry down: nothing loaded, no throw.
      _setRegionFetchForTests((async () => new Response('', { status: 503 })) as typeof fetch, join(dir, 'none.json'));
      await warmRegionData();
      expect(regionOfAddress('10.1.0.9')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
