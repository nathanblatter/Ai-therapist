// iCloud Private Relay egress addresses and the country Apple assigns them.
//
// A participant in the US who browses with Private Relay reaches us from a
// relay address, and the bundled location database places many of those
// abroad (146.75.203.77, a Phoenix relay address, as Sweden), so the US-only
// gate refused people who were in the US (ai-therapist-421). Apple publishes
// every relay range with the country of the user it serves; the relay keeps
// the user's country by design. For a relay address that list is the better
// answer, in both directions: a US relay address passes, and a relay address
// Apple assigns to another country is refused even where the location
// database would have called it US.
//
// The list is fetched at boot and once a day and held in memory. Until the
// first fetch lands, or if Apple's endpoint is unreachable, lookups answer
// "not a relay address" and the gate falls back to the location database,
// which is the behaviour before this file existed.

import net from 'node:net';
import { createLogger } from '../utils/logger.js';

const log = createLogger('private-relay');

const RELAY_LIST_URL = 'https://mask-api.icloud.com/egress-ip-ranges.csv';
const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 60_000;
// The real list has about 285,000 ranges. A response far smaller than that is
// an error page or a truncated download, and must not replace a good list.
const MIN_PLAUSIBLE_RANGES = 10_000;

interface RelayTable {
  v4Start: Uint32Array;
  v4End: Uint32Array;
  v4Us: Uint8Array;
  // IPv6 ranges are compared on their upper 64 bits: no published prefix is
  // longer than /64.
  v6Start: BigUint64Array;
  v6End: BigUint64Array;
  v6Us: Uint8Array;
}

let table: RelayTable | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

function parseIpv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

/** Upper 64 bits of an IPv6 address, or null when it does not parse. */
function parseIpv6Upper(ip: string): bigint | null {
  if (net.isIP(ip) !== 6) return null;
  const [head, tail] = ip.split('::') as [string, string | undefined];
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  // A trailing dotted quad (::ffff:1.2.3.4) stands for the last two groups.
  // They are in the lower half, so only their count matters here.
  const last = tailGroups.length > 0 ? tailGroups : headGroups;
  if (last.length > 0 && last[last.length - 1]!.includes('.')) {
    last.splice(last.length - 1, 1, '0', '0');
  }
  const missing = 8 - headGroups.length - tailGroups.length;
  const groups =
    tail === undefined ? headGroups : [...headGroups, ...new Array<string>(missing).fill('0'), ...tailGroups];
  if (groups.length !== 8) return null;
  let upper = 0n;
  for (let i = 0; i < 4; i++) {
    upper = (upper << 16n) | BigInt(parseInt(groups[i]!, 16));
  }
  return upper;
}

/** The IPv4 address inside an IPv4-mapped IPv6 address, else the input. */
function unmap(ip: string): string {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return match ? match[1]! : ip;
}

interface Row<T> {
  start: T;
  end: T;
  us: boolean;
}

/**
 * Parse Apple's CSV (`cidr,country,region,city,`) into a lookup table.
 * Lines that do not parse are skipped. Returns null when too few ranges
 * parse for the input to be the real list.
 */
export function parseRelayList(csv: string, minRanges = MIN_PLAUSIBLE_RANGES): RelayTable | null {
  const v4: Row<number>[] = [];
  const v6: Row<bigint>[] = [];
  for (const line of csv.split('\n')) {
    const [cidr, country] = line.split(',');
    if (!cidr || !country) continue;
    const slash = cidr.indexOf('/');
    if (slash === -1) continue;
    const address = cidr.slice(0, slash);
    const prefix = Number(cidr.slice(slash + 1));
    if (!Number.isInteger(prefix) || prefix < 0) continue;
    const us = country.trim().toUpperCase() === 'US';
    if (address.includes(':')) {
      if (prefix > 64) continue;
      const upper = parseIpv6Upper(address);
      if (upper === null) continue;
      const hostBits = BigInt(64 - prefix);
      const start = (upper >> hostBits) << hostBits;
      v6.push({ start, end: start + (1n << hostBits) - 1n, us });
    } else {
      if (prefix > 32) continue;
      const value = parseIpv4(address);
      if (value === null) continue;
      const size = 2 ** (32 - prefix);
      const start = Math.floor(value / size) * size;
      v4.push({ start, end: start + size - 1, us });
    }
  }
  if (v4.length + v6.length < minRanges) return null;

  v4.sort((a, b) => a.start - b.start);
  v6.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return {
    v4Start: Uint32Array.from(v4, (r) => r.start),
    v4End: Uint32Array.from(v4, (r) => r.end),
    v4Us: Uint8Array.from(v4, (r) => (r.us ? 1 : 0)),
    v6Start: BigUint64Array.from(v6, (r) => r.start),
    v6End: BigUint64Array.from(v6, (r) => r.end),
    v6Us: Uint8Array.from(v6, (r) => (r.us ? 1 : 0)),
  };
}

/** Index of the last range starting at or before `value`, or -1. */
function lastStartingAtOrBefore<T extends number | bigint>(starts: ArrayLike<T>, value: T): number {
  let low = 0;
  let high = starts.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid]! <= value) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/**
 * Whether Apple assigns this address to a user in the US.
 * `undefined` means it is not a known relay address (or no list is loaded),
 * and the caller should decide some other way.
 */
export function relayAddressIsUs(ip: string): boolean | undefined {
  if (!table) return undefined;
  const address = unmap(ip);
  if (address.includes(':')) {
    const upper = parseIpv6Upper(address);
    if (upper === null) return undefined;
    const i = lastStartingAtOrBefore(table.v6Start, upper);
    if (i === -1 || upper > table.v6End[i]!) return undefined;
    return table.v6Us[i] === 1;
  }
  const value = parseIpv4(address);
  if (value === null) return undefined;
  const i = lastStartingAtOrBefore(table.v4Start, value);
  if (i === -1 || value > table.v4End[i]!) return undefined;
  return table.v4Us[i] === 1;
}

/** Replace the loaded list. For tests; `null` unloads it. */
export function setRelayListForTest(csv: string | null): void {
  table = csv === null ? null : parseRelayList(csv, 1);
}

/** Fetch Apple's list and swap it in. A failed fetch keeps the list we have. */
export async function refreshRelayList(): Promise<boolean> {
  try {
    const response = await fetch(RELAY_LIST_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const parsed = parseRelayList(await response.text());
    if (!parsed) throw new Error('response is not a plausible relay list');
    table = parsed;
    log.info({ ipv4: parsed.v4Start.length, ipv6: parsed.v6Start.length }, 'Private Relay address list loaded');
    return true;
  } catch (err) {
    log.warn(
      { err, haveList: table !== null },
      'Private Relay address list could not be refreshed; relay users in the US may be refused until it loads',
    );
    return false;
  }
}

/** Load the list now and keep it fresh: daily, or every 15 minutes after a failure. */
export function startPrivateRelayRefresh(): void {
  if (refreshTimer) return;
  const tick = async (): Promise<void> => {
    const ok = await refreshRelayList();
    refreshTimer = setTimeout(() => void tick(), ok ? REFRESH_MS : RETRY_MS);
    refreshTimer.unref();
  };
  void tick();
}
