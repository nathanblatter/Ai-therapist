// Which flag a first attempt files for, whatever happens to the session before
// it reads the database (ai-therapist-513). The attempts of a session's high
// flags are fire-and-forget: each can read after any later event. Here: every
// sequence of up to four events, every point at which each attempt can read,
// in both orders of landing, against what the version before did: file on the
// session's latest event, one report per event.
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Kind = 'own' | 'third_party' | 'other' | 'stamp';
const KINDS: Kind[] = ['own', 'third_party', 'other', 'stamp'];
const isFlag = (k: Kind) => k === 'own' || k === 'third_party';
const THIRD = 'third party at risk (reported by participant)';

const h = vi.hoisted(() => ({
  /** The events the attempt that is running can see, oldest first. */
  visible: [] as Array<Record<string, unknown>>,
  /** adverse_event_reports: one per crisis event. */
  reports: new Map<number, string>(),
}));
vi.mock('../db/index.js', () => ({
  getLatestCrisisEventId: async () => h.visible.at(-1)?.event_id ?? null,
  getRiskCheckSteps: async () => [],
  getSessionInterventionActions: async () => [],
  getSessionAeSnapshot: async () => ({
    session_id: 's',
    user_id: 1,
    crisis_severity: 'high',
    crisis_risk_score: 80,
    crisis_flagged_at: new Date('2026-12-23T00:00:00Z'),
    is_demo: false,
  }),
  getAeExcerptMessages: async () => [],
  getRecentSessionMessages: async () => [],
  isSandboxAccountSession: async () => false,
  insertAdverseEventDraft: async (d: { crisisEventId: string | number; summary: string }) => {
    const id = Number(d.crisisEventId);
    if (h.reports.has(id)) return null;
    h.reports.set(id, d.summary);
    return id;
  },
}));
vi.mock('./crisisDetection.service.js', () => ({
  getSessionCrisisEvents: async () => [...h.visible].reverse(),
  THIRD_PARTY_FACTOR: 'third party at risk (reported by participant)',
  HARM_TO_OTHERS_FACTOR: 'risk to others (thoughts of harming another person)',
}));
vi.mock('./redaction.service.js', () => ({ redactPHIBatch: vi.fn() }));
vi.mock('./workQueue.service.js', () => ({ enqueueWorkItem: async () => null }));

const { draftAdverseEventFromCrisis } = await import('./adverseEvent.service.js');

/** A crisis_events row; ids as text, the way Postgres returns them. */
const row = (kind: Kind, i: number) => ({
  event_id: String(i + 1),
  created_at: new Date(Date.UTC(2026, 11, 23, 0, i)),
  event_type: kind === 'other' ? 'unflagged' : 'flagged',
  severity: kind === 'other' ? null : 'high',
  risk_score: 80,
  risk_factors: kind === 'third_party' ? [THIRD] : kind === 'stamp' ? ['recovery_continuation'] : ['x'],
});

/** The call flagSessionCrisis makes for this flag (crisisDetection.service.test.ts pins it). */
const firstAttempt = (kind: Kind, i: number) =>
  draftAdverseEventFromCrisis('s', {
    crisisEventId: String(i + 1) as unknown as number,
    ...(kind === 'third_party' ? { subject: 'third_party' as const } : {}),
  });

function sequences(length: number): Kind[][] {
  return length === 0 ? [[]] : sequences(length - 1).flatMap((s) => KINDS.map((k) => [...s, k]));
}
/** For each flag, how many events exist when its attempt reads. */
function readings(events: Kind[]): Array<Array<[flag: number, seen: number]>> {
  let all: Array<Array<[number, number]>> = [[]];
  events.forEach((kind, i) => {
    if (!isFlag(kind)) return;
    all = all.flatMap((r) =>
      Array.from({ length: events.length - i }, (_, k) => [...r, [i, i + 1 + k] as [number, number]]),
    );
  });
  return all;
}

beforeEach(() => {
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
});

describe('first attempts, in every order', () => {
  it.each([
    // events, orderings with a flag, of them: the version before lost a report
    [1, 2, 0],
    [2, 20, 4],
    [3, 184, 72],
    [4, 1904, 1088],
  ])('%i event(s): one report per flag, never fewer than before', async (length, orderings, lostBefore) => {
    let count = 0;
    let lost = 0;
    for (const events of sequences(length)) {
      const rows = events.map(row);
      const flags = events.flatMap((k, i) => (isFlag(k) ? [i] : []));
      if (flags.length === 0) continue;
      for (const reading of readings(events)) {
        count += 1;
        const before = new Set(reading.map(([, seen]) => seen)).size;
        if (before < flags.length) lost += 1;
        for (const landing of [reading, [...reading].reverse()]) {
          h.reports.clear();
          for (const [flag, seen] of landing) {
            h.visible = rows.slice(0, seen);
            await firstAttempt(events[flag], flag);
          }
          const at = JSON.stringify({ events, landing });
          expect(h.reports.size, at).toBeGreaterThanOrEqual(before);
          expect(
            [...h.reports.keys()].sort((a, b) => a - b),
            at,
          ).toEqual(flags.map((i) => i + 1));
          for (const i of flags) {
            expect(h.reports.get(i + 1)!.startsWith('SUBJECT: THIRD PARTY'), at).toBe(events[i] === 'third_party');
          }
        }
      }
    }
    expect([count, lost]).toEqual([orderings, lostBefore]);
  });

  it('a call that names no event files on the latest one, as it always did', async () => {
    h.reports.clear();
    h.visible = (['own', 'other'] as Kind[]).map(row);
    await draftAdverseEventFromCrisis('s');
    expect([...h.reports.keys()]).toEqual([2]);
  });
});
