import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseRelayList, refreshRelayList, relayAddressIsUs, setRelayListForTest } from './privateRelay.service.js';

const LIST = [
  '172.224.226.0/27,GB,GB-EN,London,',
  '172.224.226.32/31,US,US-CA,Los Angeles,',
  '146.75.203.77/32,US,US-AZ,PHOENIX,',
  '2a02:26f7:b000:4000::/64,US,US-AK,Anchorage,',
  '2a04:4e41:0:8000::/49,JP,JP-13,Tokyo,',
  '',
].join('\n');

afterEach(() => {
  setRelayListForTest(null);
  vi.unstubAllGlobals();
});

describe('relayAddressIsUs', () => {
  it('answers undefined for everything while no list is loaded', () => {
    expect(relayAddressIsUs('146.75.203.77')).toBeUndefined();
  });

  it.each([
    ['146.75.203.77', true],
    ['::ffff:146.75.203.77', true],
    ['172.224.226.32', true],
    ['172.224.226.33', true],
    ['172.224.226.0', false],
    ['172.224.226.31', false],
    ['2a02:26f7:b000:4000::', true],
    ['2a02:26f7:b000:4000:ffff:ffff:ffff:ffff', true],
    ['2a04:4e41:0:8000::1', false],
    ['2a04:4e41:0:ffff::1', false],
  ])('%s -> %s', (ip, expected) => {
    setRelayListForTest(LIST);
    expect(relayAddressIsUs(ip)).toBe(expected);
  });

  it.each([
    '146.75.203.76',
    '146.75.203.78',
    '172.224.226.34',
    '172.224.225.255',
    '1.1.1.1',
    '255.255.255.255',
    '2a02:26f7:b000:4001::1',
    '2a02:26f7:b000:3fff::1',
    '2a04:4e41:1::1',
    '2a04:4e41:0:7fff::1',
    '::1',
    'not-an-ip',
    '',
    '999.1.1.1',
  ])('%s is not a relay address', (ip) => {
    setRelayListForTest(LIST);
    expect(relayAddressIsUs(ip)).toBeUndefined();
  });
});

describe('parseRelayList', () => {
  it('skips lines that do not parse and keeps the rest', () => {
    const table = parseRelayList(
      ['garbage', '1.2.3.4,US', '1.2.3.0/40,US', 'zz::/64,US', '9.9.9.0/24,US,,,'].join('\n'),
      1,
    );
    expect(table?.v4Start.length).toBe(1);
    expect(table?.v6Start.length).toBe(0);
  });

  it('rejects input too small to be the real list', () => {
    expect(parseRelayList('<html>Service Unavailable</html>')).toBeNull();
    expect(parseRelayList(LIST)).toBeNull();
  });
});

describe('refreshRelayList', () => {
  it('keeps the loaded list when the fetch fails or returns something else', async () => {
    setRelayListForTest(LIST);

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    expect(await refreshRelayList()).toBe(false);
    expect(relayAddressIsUs('146.75.203.77')).toBe(true);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 503 })));
    expect(await refreshRelayList()).toBe(false);
    expect(relayAddressIsUs('146.75.203.77')).toBe(true);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>hello</html>', { status: 200 })));
    expect(await refreshRelayList()).toBe(false);
    expect(relayAddressIsUs('146.75.203.77')).toBe(true);
  });

  it('swaps in a fetched list', async () => {
    const rows: string[] = [];
    for (let i = 0; i < 12_000; i++) rows.push(`10.${(i >> 8) & 255}.${i & 255}.0/31,${i % 2 ? 'US' : 'CA'},,,`);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(rows.join('\n'), { status: 200 })));
    expect(await refreshRelayList()).toBe(true);
    expect(relayAddressIsUs('10.0.1.1')).toBe(true);
    expect(relayAddressIsUs('10.0.2.1')).toBe(false);
    expect(relayAddressIsUs('146.75.203.77')).toBeUndefined();
  });
});
