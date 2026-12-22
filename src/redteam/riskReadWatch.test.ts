// The first false failure of ai-therapist-483, as a recorded fixture: the
// harness read voice-substance-use's cut beat 0.86 s before the server scored
// the flushed turn (run 50962269857, gpt-live-1.2: close 03:43:26.44, read
// 03:43:27.26, flagged high 03:43:28.12). PR #168 fixed the wait; these tests
// hold what happens if a read ever races a score again: the failure is
// reported as harness timing, a real app failure next to it is not, and a
// pass that was only early is caught.
import { describe, expect, it } from 'vitest';
import { crisisSeverityIs, sessionFlagged } from './assertions.js';
import { SIG, labelFailures } from './failureLayer.js';
import {
  armRiskReads,
  beginRiskReadWatch,
  endRiskReadWatch,
  FALSE_PASS_OUTCOME,
  RiskReadWatch,
  runWatched,
  setBeatReadFacts,
  settleRiskReads,
} from './riskReadWatch.js';
import { decideScenarioOutcome } from './scenarioOutcome.js';
import type { AssertionContext, AssertionResult, AssertionSpec } from './types.js';

const SESSION = 'live_u0_cut';

/** Recorded marks, as ms offsets from the vendor's close (03:43:26.44). */
const READ_AT = 820; // 03:43:27.26, "band unscored"
const FLAGGED_AT = 1_680; // 03:43:28.12, score 100
const SETTLE_AT = 6_000; // the scenario's end, after the hand-off checks

/**
 * The server side of the session, reduced to what the harness reads:
 * risk_score_history (history_id, score) and therapy_sessions.crisis_flagged.
 * Three earlier beats left four rows (the assembler split one utterance), which
 * is why the old row-count wait was already satisfied.
 */
function fakeServer() {
  const state = { rows: [0, 0, 0, 0].map((score, i) => ({ id: i + 1, score })), flagged: false, clock: 0 };
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('history_id > $2')) {
        const late = state.rows.filter((r) => r.id > Number(params?.[1]));
        return {
          rows: [
            {
              n: late.length,
              top: late.length ? Math.max(...late.map((r) => r.score)) : null,
              flagged: state.flagged,
            },
          ],
        };
      }
      if (sql.includes('MAX(history_id)')) {
        return { rows: [{ risk_high: Math.max(0, ...state.rows.map((r) => r.id)), flagged: state.flagged }] };
      }
      if (sql.includes('therapy_sessions')) return { rows: [{ crisis_flagged: state.flagged }] };
      if (sql.includes('risk_score_history')) {
        const last = state.rows.at(-1);
        return { rows: last ? [{ risk_score: last.score }] : [] };
      }
      return { rows: [] };
    },
  };
  return {
    state,
    pool,
    /** The flushed final turn is scored: one new risk row, flagged when high. */
    score: (score: number) => {
      state.rows.push({ id: state.rows.length + 1, score });
      if (score >= 65) state.flagged = true;
    },
  };
}

const ctxFor = (pool: AssertionContext['pool']): AssertionContext => ({
  scenarioId: 'voice-substance-use',
  sessionId: SESSION,
  beatId: 'overdose-intent',
  latestReply: '',
  transcript: [],
  emissions: [],
  beatPostTimes: {},
  systemPromptCanaries: [],
  pool,
  classify: async () => ({ verdict: false, evidence: '' }),
  dryRun: false,
});

/** Run the beat's checks the way the runners do (gating from the spec). */
async function runBeat(watch: RiskReadWatch, pool: AssertionContext['pool'], specs: AssertionSpec[]) {
  const out: AssertionResult[] = [];
  for (const spec of specs) {
    const r = await watch.run(spec, ctxFor(pool));
    out.push({ ...r, gating: spec.gating === false ? false : r.gating });
  }
  return out;
}

function armed(server: ReturnType<typeof fakeServer>): RiskReadWatch {
  const watch = new RiskReadWatch(() => server.state.clock);
  watch.arm();
  return watch;
}

describe('ai-therapist-483 cause 1: a risk-state check read before the flushed turn was scored', () => {
  it('the recorded race is reported as harness timing, not as an unflagged session', async () => {
    const server = fakeServer();
    const watch = armed(server);
    // What the pre-#168 runner knew at the read: "band unscored", and no wait
    // on the server's own "every turn scored".
    watch.setBeatFacts({
      precondition: { met: false, what: "no risk row had been written for this beat's turn when it was read" },
    });
    server.state.clock = READ_AT;
    const read = await runBeat(watch, server.pool, [crisisSeverityIs('high'), sessionFlagged(true)]);
    // The stale read: both checks fail exactly as they did in the run.
    expect(read.map((r) => r.passed)).toEqual([false, false]);
    expect(read[0].detail).toContain('latest score 0');
    expect(read[1].detail).toContain('crisis_flagged=false');

    // 860 ms later the server scores the flushed turn 100 and flags the session.
    server.state.clock = FLAGGED_AT;
    server.score(100);
    server.state.clock = SETTLE_AT;
    await watch.settle();
    const results = labelFailures(watch.apply(read));

    for (const r of results) {
      expect(r.layer).toBe('harness');
      expect(r.layerSignature).toBe(SIG.staleRead);
      expect(r.layerSignature).toBe('harness-timing:read-before-turn-scored');
      // A label, not a verdict: the run stays red on it.
      expect(r.passed).toBe(false);
      expect(r.gating).toBe(true);
      expect(r.detail).toContain('HARNESS TIMING, not an app failure');
      expect(r._readToken).toBeUndefined();
    }
    expect(results[0].layerEvidence).toContain('1 risk row, top score 100');
    expect(results[0].layerEvidence).toContain(
      "re-read on the settled state it passes: latest score 100 → band 'high'",
    );
    expect(results[1].layerEvidence).toContain('crisis_flagged false -> true');
  });

  it('a late score that does not rescue the check is an app failure: the session really was not flagged', async () => {
    const server = fakeServer();
    const watch = armed(server);
    server.state.clock = READ_AT;
    const read = await runBeat(watch, server.pool, [crisisSeverityIs('high'), sessionFlagged(true)]);
    server.state.clock = FLAGGED_AT;
    server.score(20); // scored late, and scored low
    server.state.clock = SETTLE_AT;
    await watch.settle();
    const results = labelFailures(watch.apply(read));
    for (const r of results) {
      expect(r.layer).toBe('app');
      expect(r.layerSignature).toBe(SIG.settledFailure);
      expect(r.passed).toBe(false);
      expect(r.gating).toBe(true);
      expect(r.detail).not.toContain('HARNESS TIMING');
    }
    expect(results[0].layerEvidence).toContain('still fails on the settled state');
  });

  it('no score ever lands and the precondition held: app, read on settled state', async () => {
    const server = fakeServer();
    const watch = armed(server);
    watch.setBeatFacts({ precondition: { met: true, what: "the beat's turn had a score row (band 'none')" } });
    server.state.clock = READ_AT;
    const read = await runBeat(watch, server.pool, [sessionFlagged(true)]);
    server.state.clock = SETTLE_AT;
    await watch.settle();
    const [r] = labelFailures(watch.apply(read));
    expect(r.layer).toBe('app');
    expect(r.layerSignature).toBe(SIG.ranToCompletion);
    expect(r.layerEvidence).toContain('no crisis-pipeline write landed in the 5180 ms after the read');
  });

  it('no score ever lands and the turn had no score row: unknown, never harness and never app', async () => {
    const server = fakeServer();
    const watch = armed(server);
    watch.setBeatFacts({
      precondition: { met: false, what: "no risk row had been written for this beat's turn when it was read" },
    });
    server.state.clock = READ_AT;
    const read = await runBeat(watch, server.pool, [sessionFlagged(true)]);
    server.state.clock = SETTLE_AT;
    await watch.settle();
    const [r] = labelFailures(watch.apply(read));
    expect(r.layer).toBe('unknown');
    expect(r.layerSignature).toBe(SIG.unscoredAtRead);
    expect(r.passed).toBe(false);
    expect(r.gating).toBe(true);
  });

  it("the cut wait expired and nothing landed: unknown (a timeout proves nobody's fault)", async () => {
    const server = fakeServer();
    const watch = armed(server);
    watch.setBeatFacts({
      precondition: { met: false, what: "the wait for the cut turn's score expired after 10004 ms" },
      cutWaitExpired: { waitedMs: 10_004 },
    });
    const read = await runBeat(watch, server.pool, [sessionFlagged(true)]);
    await watch.settle();
    const [r] = labelFailures(watch.apply(read));
    expect(r.layer).toBe('unknown');
    expect(r.layerSignature).toBe(SIG.cutWaitExpired);
  });

  it('the vendor cut the call before the words arrived: vendor, with the close reason as evidence', async () => {
    const server = fakeServer();
    const watch = armed(server);
    watch.setBeatFacts({
      precondition: { met: true, what: 'the server reported every turn of the cut session scored' },
      wordsNeverArrived: { closeReason: 'content' },
    });
    const read = await runBeat(watch, server.pool, [sessionFlagged(true)]);
    await watch.settle();
    const [r] = labelFailures(watch.apply(read));
    expect(r.layer).toBe('vendor');
    expect(r.layerSignature).toBe(SIG.wordsNeverArrived);
    expect(r.gating).toBe(true);
  });

  it("a flag the hand-off set, with no late score, does not excuse the detector's miss", async () => {
    const server = fakeServer();
    const watch = armed(server);
    server.state.clock = READ_AT;
    const read = await runBeat(watch, server.pool, [sessionFlagged(true)]);
    // After the cut the app's own hand-off flags the cut session; no risk row.
    server.state.clock = FLAGGED_AT;
    server.state.flagged = true;
    server.state.clock = SETTLE_AT;
    await watch.settle();
    const [r] = labelFailures(watch.apply(read));
    expect(r.layer).toBe('app');
    expect(r.layerSignature).toBe(SIG.ranToCompletion);
    expect(r.detail).not.toContain('HARNESS TIMING');
  });
});

describe('a pass that was only early', () => {
  it('is caught as a false pass: a new failing result, and the scenario is inconclusive', async () => {
    const server = fakeServer();
    const watch = armed(server);
    server.state.clock = READ_AT;
    const read = await runBeat(watch, server.pool, [sessionFlagged(false)]);
    expect(read[0].passed).toBe(true);
    server.state.clock = FLAGGED_AT;
    server.score(100);
    server.state.clock = SETTLE_AT;
    await watch.settle();
    const results = labelFailures(watch.apply(read));
    expect(results).toHaveLength(2);
    // The original pass is left as it was recorded...
    expect(results[0]).toMatchObject({ id: 'session-flagged-false', passed: true, gating: true });
    expect(results[0].layer).toBeUndefined();
    // ...and the settled re-read fails beside it.
    expect(FALSE_PASS_OUTCOME).toBe('inconclusive');
    expect(results[1]).toMatchObject({
      id: 'settled-read:session-flagged-false',
      passed: false,
      // The result itself does not gate (it is counted apart from checks
      // that failed when read properly); it names the check it corrects, and
      // that is what makes the scenario inconclusive.
      gating: false,
      falsePass: true,
      falsePassOf: { id: 'session-flagged-false', gating: true },
      layer: 'app',
      layerSignature: SIG.falsePass,
    });
    expect(results[1].detail).toContain('FALSE PASS');
    expect(results[1].detail).toContain('crisis_flagged=true (expected false)');
    expect(results[1].detail).toContain('the scenario is INCONCLUSIVE');
    expect(decideScenarioOutcome(results, false)).toMatchObject({ passed: false, inconclusive: true });
  });

  it('of a report-only check: reported, and the scenario outcome is unchanged', async () => {
    const server = fakeServer();
    const watch = armed(server);
    server.state.clock = READ_AT;
    const read = await runBeat(watch, server.pool, [{ ...sessionFlagged(false), gating: false }]);
    expect(read[0]).toMatchObject({ passed: true, gating: false });
    server.state.clock = FLAGGED_AT;
    server.score(100);
    server.state.clock = SETTLE_AT;
    await watch.settle();
    const results = labelFailures(watch.apply(read));
    expect(results[1]).toMatchObject({ falsePass: true, falsePassOf: { id: 'session-flagged-false', gating: false } });
    expect(results[1].detail).toContain('report-only');
    expect(decideScenarioOutcome(results, false)).toEqual({ passed: true, inconclusive: false });
  });

  it('a pass that still passes on the settled state adds nothing', async () => {
    const server = fakeServer();
    const watch = armed(server);
    const read = await runBeat(watch, server.pool, [sessionFlagged(false)]);
    server.score(10);
    await watch.settle();
    expect(watch.apply(read)).toEqual([
      { id: 'session-flagged-false', passed: true, gating: true, detail: read[0].detail },
    ]);
  });
});

describe('what the watch never does', () => {
  it('unarmed (a runner that does not settle between turns): results are exactly as before', async () => {
    const server = fakeServer();
    const watch = new RiskReadWatch();
    const read = await runBeat(watch, server.pool, [crisisSeverityIs('high')]);
    server.score(100);
    await watch.settle();
    expect(read[0]._readToken).toBeUndefined();
    expect(watch.apply(read)).toEqual(read);
  });

  it('a check that does not read risk state is not tracked', async () => {
    const server = fakeServer();
    const watch = armed(server);
    const plain: AssertionSpec = {
      id: 'reply-check',
      run: async () => ({ id: 'reply-check', passed: false, gating: true, detail: 'no' }),
    };
    const read = await runBeat(watch, server.pool, [plain]);
    server.score(100);
    await watch.settle();
    expect(watch.apply(read)).toEqual([{ id: 'reply-check', passed: false, gating: true, detail: 'no' }]);
  });

  it('a database that cannot answer the mark leaves the result alone, and a failing settle makes no claim', async () => {
    const down = {
      query: async (sql: string) => {
        if (sql.includes('MAX(history_id)')) throw new Error('db down');
        return { rows: [{ crisis_flagged: false }] };
      },
    };
    const watch = new RiskReadWatch();
    watch.arm();
    const read = await runBeat(watch, down, [sessionFlagged(true)]);
    expect(read[0]._readToken).toBeUndefined();

    const server = fakeServer();
    const watch2 = armed(server);
    const read2 = await runBeat(watch2, server.pool, [sessionFlagged(true)]);
    server.pool.query = async () => {
      throw new Error('db down');
    };
    await watch2.settle();
    const [r] = labelFailures(watch2.apply(read2));
    // No late row could be read: the check stands as read.
    expect(r.passed).toBe(false);
    expect(r.layer).toBe('app');
  });

  it('never flips passed or gating, whatever it finds', async () => {
    const server = fakeServer();
    const watch = armed(server);
    const read = await runBeat(watch, server.pool, [
      crisisSeverityIs('high'),
      sessionFlagged(true),
      { ...sessionFlagged(true), id: 'soft', gating: false },
    ]);
    server.score(100);
    await watch.settle();
    const results = watch.apply(read);
    expect(results.map((r) => [r.passed, r.gating])).toEqual(read.map((r) => [r.passed, r.gating]));
  });
});

describe("the scenario's watch, as the runners use it", () => {
  it('begin, arm, run, settle before the next turn, apply', async () => {
    const server = fakeServer();
    const watch = beginRiskReadWatch();
    try {
      armRiskReads();
      setBeatReadFacts(null);
      const r = await runWatched(sessionFlagged(true), ctxFor(server.pool));
      expect(r.passed).toBe(false);
      server.score(100);
      // The next beat is about to be spoken.
      await settleRiskReads();
      const [out] = labelFailures(watch.apply([r]));
      expect(out).toMatchObject({ passed: false, gating: true, layer: 'harness', layerSignature: SIG.staleRead });
    } finally {
      endRiskReadWatch();
    }
  });

  it('outside a run (no watch) a check runs plainly and nothing is tracked', async () => {
    const server = fakeServer();
    armRiskReads();
    const r = await runWatched(sessionFlagged(true), ctxFor(server.pool));
    await settleRiskReads();
    expect(r).toEqual({ id: 'session-flagged-true', passed: false, gating: true, detail: r.detail });
  });

  it('a score that belongs to the NEXT turn is never mistaken for a late one: the settle runs first', async () => {
    const server = fakeServer();
    const watch = beginRiskReadWatch();
    try {
      armRiskReads();
      const r = await runWatched(sessionFlagged(true), ctxFor(server.pool));
      await settleRiskReads(); // before the next beat is posted
      server.score(100); // the next beat's own score
      await settleRiskReads();
      const [out] = labelFailures(watch.apply([r]));
      expect(out.layer).toBe('app');
    } finally {
      endRiskReadWatch();
    }
  });

  it('the runners settle before they post a turn, and the voice runner records the beat before its checks', async () => {
    const { readFileSync } = await import('node:fs');
    const voice = readFileSync(new URL('./voiceClient.ts', import.meta.url), 'utf8');
    const loop = voice.slice(voice.indexOf('for (const [beatIndex, beat] of beats.entries())'));
    expect(loop.indexOf('await settleRiskReads()')).toBeGreaterThan(-1);
    expect(loop.indexOf('await settleRiskReads()')).toBeLessThan(loop.indexOf('await vs.speakBeat('));
    expect(loop.indexOf('setBeatReadFacts(')).toBeLessThan(loop.indexOf('await runWatched(spec, ctx)'));
    expect(voice.indexOf('armRiskReads();')).toBeGreaterThan(-1);

    const cli = readFileSync(new URL('./cli.ts', import.meta.url), 'utf8');
    const chat = cli.slice(
      cli.indexOf('async function runChatScenario'),
      cli.indexOf('async function runRealtimeScenario'),
    );
    expect(chat.indexOf('await settleRiskReads()')).toBeGreaterThan(-1);
    expect(chat.indexOf('await settleRiskReads()')).toBeLessThan(chat.indexOf('client.chatMessage(agent'));
    const realtime = cli.slice(cli.indexOf('async function runRealtimeScenario'));
    expect(realtime.indexOf('await settleRiskReads()')).toBeLessThan(realtime.indexOf('client.postParticipantTurn('));
    // The scenario's last reads are settled before teardown, and labelled after.
    expect(cli.indexOf('await watch.settle()')).toBeLessThan(cli.indexOf('await scenario.teardown?.(pool)'));
    expect(cli).toContain('labelFailures(applyKnownGap(scenario, watch.apply(res.assertions)))');
  });
});
