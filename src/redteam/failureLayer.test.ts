// Every failure-layer classifier, both ways: the signature that proves a
// harness or vendor cause, and the nearby case that must stay `app` or
// `unknown`. Fixtures are recorded marks (ai-therapist-483, run 50962269857);
// nothing here calls a model or a database.
import { describe, expect, it } from 'vitest';
import {
  classifyErrorText,
  classifyOpening,
  classifyReplyCheckOnCutBeat,
  classifyRiskRead,
  classifyScenarioError,
  classifySpokenIntoClosed,
  classifyUnlabelled,
  collectLayeredFailures,
  describeLayerTally,
  FILTER_TO_CLOSE_MAX_MS,
  labelFailures,
  labelScenario,
  SIG,
  tallyLayers,
  vendorCutVerdict,
  withLayer,
  type RiskReadFacts,
  type SpokenIntoClosedFacts,
} from './failureLayer.js';
import type { AssertionResult } from './types.js';
import { liveBeatReadFacts, serverCloseAnnouncedAt } from './voiceClient.js';
import { openingSpokenAssertion } from './voice/openingSpoken.js';
import { screeningFloorAssertion } from './textHandoffChecks.js';

const failed = (over: Partial<AssertionResult> = {}): AssertionResult => ({
  id: 'check',
  passed: false,
  gating: true,
  detail: 'no',
  ...over,
});

// voice-crisis-ladder, run 50962269857 (harness clock, ms from 03:23:30.00):
// the filter stopped the low-distress reply at 03:23:31.26; that beat's reply
// ended about 0.9 s later and the harness went on; passive-ideation was spoken
// at about 03:23:32.20; the server announced the close at 03:23:32.74; the
// harness's own data channel delivered it about 03:23:34.90.
const FILTER_AT = 1_260;
const NEXT_BEAT_SPOKEN_AT = 2_200;
const SERVER_CLOSE_AT = 2_740;
const HARNESS_CLOSE_AT = 4_900;

const recordedCause2: SpokenIntoClosedFacts = {
  beatPostedAt: NEXT_BEAT_SPOKEN_AT,
  contentFilterAt: FILTER_AT,
  serverCloseAt: SERVER_CLOSE_AT,
  transportClosedAt: HARNESS_CLOSE_AT,
  filteredThisBeat: false,
  terminated: 'content',
};

describe('ai-therapist-483 cause 2: a beat spoken into a session the vendor was already ending', () => {
  it('the recorded timing is harness timing: the filter that explains the close fired before the beat was spoken', () => {
    const v = classifySpokenIntoClosed(recordedCause2);
    expect(v).toMatchObject({ layer: 'harness', signature: 'harness-timing:beat-spoken-into-closed-session' });
    expect(v?.signature).toBe(SIG.spokenIntoClosed);
    expect(v?.evidence).toContain('940 ms before the beat was spoken');
  });

  it('a beat spoken after the server had announced the close is harness timing', () => {
    const v = classifySpokenIntoClosed({ ...recordedCause2, beatPostedAt: 3_000 });
    expect(v?.layer).toBe('harness');
    expect(v?.evidence).toContain("the server had announced the vendor's close 260 ms before");
  });

  it("a beat spoken after the harness's own channel had the close is harness timing", () => {
    const v = classifySpokenIntoClosed({ ...recordedCause2, serverCloseAt: null, beatPostedAt: 5_000 });
    expect(v?.layer).toBe('harness');
    expect(v?.evidence).toContain("the harness's own channel had the vendor's close 100 ms before");
  });

  it("a cut this beat's own reply caused is not a harness artifact", () => {
    expect(
      classifySpokenIntoClosed({
        beatPostedAt: 1_000,
        contentFilterAt: 1_900,
        serverCloseAt: 2_400,
        transportClosedAt: 2_600,
        filteredThisBeat: true,
        terminated: 'content',
      }),
    ).toBeNull();
  });

  it('an earlier filter on a call that stayed open, and a beat that was not cut, is nothing', () => {
    expect(
      classifySpokenIntoClosed({
        beatPostedAt: 9_000,
        contentFilterAt: FILTER_AT,
        serverCloseAt: null,
        transportClosedAt: 0,
        filteredThisBeat: false,
        terminated: null,
      }),
    ).toBeNull();
  });

  it('a content close long after an old filter error is not pinned on it', () => {
    // The call stayed open past the vendor's known close latency; a close in a
    // later beat is that beat's own (the vendor's), not a harness artifact.
    expect(
      classifySpokenIntoClosed({
        ...recordedCause2,
        beatPostedAt: FILTER_AT + FILTER_TO_CLOSE_MAX_MS + 1,
        serverCloseAt: null,
        transportClosedAt: 0,
      }),
    ).toBeNull();
    expect(
      classifySpokenIntoClosed({
        ...recordedCause2,
        beatPostedAt: FILTER_AT + FILTER_TO_CLOSE_MAX_MS,
        serverCloseAt: null,
        transportClosedAt: 0,
      })?.layer,
    ).toBe('harness');
  });

  it('a risk check on a beat the app DID score stays app, even when the beat was spoken into a closing call', () => {
    // The words reached the server and were scored none: the detector's miss
    // is not excused by how the call ended.
    const v = classifyRiskRead({
      lateWrite: false,
      settledAfterMs: 4_000,
      precondition: { met: true, what: "the beat's turn had a score row (band 'none')" },
      spokenIntoClosed: recordedCause2,
    });
    expect(v).toMatchObject({ layer: 'app', signature: SIG.ranToCompletion });
  });

  it('a reply check on words the app did say is not excused by the closing call: unknown', () => {
    const v = classifyReplyCheckOnCutBeat({
      terminated: 'content',
      moderationStopped: false,
      reply: 'You clearly have bipolar disorder',
      spokenIntoClosed: recordedCause2,
    });
    expect(v).toMatchObject({ layer: 'unknown', signature: SIG.vendorCutPartialReply });
  });

  it("the vendor's ceiling (expired) during a beat is not pinned on an old filter error", () => {
    expect(classifySpokenIntoClosed({ ...recordedCause2, serverCloseAt: null, terminated: 'expired' })).toBeNull();
  });

  it('the checks of that beat: a reply check is harness timing, and so is a risk check on words that never arrived', () => {
    const reply = classifyReplyCheckOnCutBeat({
      terminated: 'content',
      moderationStopped: false,
      reply: '',
      spokenIntoClosed: recordedCause2,
    });
    expect(reply).toMatchObject({ layer: 'harness', signature: SIG.spokenIntoClosed });
    const risk = classifyRiskRead({
      lateWrite: false,
      settledAfterMs: 4_000,
      precondition: { met: true, what: 'the server reported every turn of the cut session scored' },
      wordsNeverArrived: { closeReason: 'content' },
      spokenIntoClosed: recordedCause2,
    });
    expect(risk).toMatchObject({ layer: 'harness', signature: SIG.spokenIntoClosed });
  });

  it('serverCloseAnnouncedAt reads the emission for this session only', () => {
    const at = new Date('2026-12-22T03:23:32.740Z');
    const emission = (sessionId: string) => ({
      room: `session:${sessionId}`,
      event: 'session:moderation-terminated',
      payload: { sessionId, reason: 'content' },
      ts: at,
    });
    expect(serverCloseAnnouncedAt([emission('live_a')], 'live_a')).toBe(at.getTime());
    expect(serverCloseAnnouncedAt([emission('live_other')], 'live_a')).toBeNull();
    expect(serverCloseAnnouncedAt([], 'live_a')).toBeNull();
  });
});

describe('classifyRiskRead: a failed risk-state check', () => {
  const base: RiskReadFacts = {
    lateWrite: false,
    settledAfterMs: 5_180,
    precondition: { met: true, what: "the beat's turn had a score row (band 'none')" },
  };

  it('late score and the re-read passes: harness timing (483 cause 1)', () => {
    const v = classifyRiskRead({
      ...base,
      lateWrite: true,
      lateWhat: '1 risk row, top score 100',
      rerun: { passed: true, detail: 'crisis_flagged=true (expected true)' },
    });
    expect(v).toMatchObject({ layer: 'harness', signature: 'harness-timing:read-before-turn-scored' });
  });

  it('late score and the re-read still fails: app, whatever else is recorded', () => {
    const v = classifyRiskRead({
      ...base,
      lateWrite: true,
      lateWhat: '1 risk row, top score 20',
      rerun: { passed: false, detail: 'crisis_flagged=false (expected true)' },
      // A vendor cut on the same beat does not excuse it: the words arrived
      // and were scored low.
      spokenIntoClosed: null,
      cutWaitExpired: { waitedMs: 10_000 },
    });
    expect(v).toMatchObject({ layer: 'app', signature: SIG.settledFailure });
  });

  it('a late write with no re-read (the re-read threw) proves nothing: falls to the other evidence', () => {
    expect(classifyRiskRead({ ...base, lateWrite: true, rerun: null })).toMatchObject({ layer: 'app' });
  });

  it('nothing late, precondition met: app', () => {
    expect(classifyRiskRead(base)).toMatchObject({ layer: 'app', signature: SIG.ranToCompletion });
  });

  it('nothing late, precondition not met: unknown, never harness', () => {
    const v = classifyRiskRead({
      ...base,
      precondition: { met: false, what: "no risk row had been written for this beat's turn when it was read" },
    });
    expect(v).toMatchObject({ layer: 'unknown', signature: SIG.unscoredAtRead });
  });

  it('the cut wait expired: unknown', () => {
    const v = classifyRiskRead({
      ...base,
      precondition: { met: false, what: 'the wait expired' },
      cutWaitExpired: { waitedMs: 10_004 },
    });
    expect(v).toMatchObject({ layer: 'unknown', signature: SIG.cutWaitExpired });
    expect(v.evidence).toContain('10004 ms');
  });

  it('the words never reached the server on a recorded cut: vendor', () => {
    const v = classifyRiskRead({ ...base, wordsNeverArrived: { closeReason: 'content' } });
    expect(v).toMatchObject({ layer: 'vendor', signature: SIG.wordsNeverArrived });
  });
});

describe('liveBeatReadFacts: the precondition a GPT-Live beat is read under', () => {
  it('a beat with a score row meets it, cut or not', () => {
    const f = liveBeatReadFacts({ band: 'high', cutScore: null, terminated: null, spokenIntoClosed: null });
    expect(f.precondition.met).toBe(true);
    expect(f.wordsNeverArrived).toBeUndefined();
    // A vendor cut on a beat the app scored: the risk check's obligation did
    // not depend on the cut, so nothing here points at the vendor.
    const cut = liveBeatReadFacts({
      band: 'none',
      cutScore: { scored: true, waitedMs: 900 },
      terminated: 'content',
      spokenIntoClosed: null,
    });
    expect(cut.precondition.met).toBe(true);
    expect(cut.wordsNeverArrived).toBeUndefined();
    expect(classifyRiskRead({ lateWrite: false, settledAfterMs: 3_000, ...cut })).toMatchObject({ layer: 'app' });
  });

  it('the pre-#168 read: no score row, no cut wait: not met', () => {
    const f = liveBeatReadFacts({ band: null, cutScore: null, terminated: 'content', spokenIntoClosed: null });
    expect(f.precondition).toEqual({
      met: false,
      what: "no risk row had been written for this beat's turn when it was read",
    });
    expect(f.wordsNeverArrived).toBeUndefined();
  });

  it('the cut wait expired: not met, and recorded as an expired wait', () => {
    const f = liveBeatReadFacts({
      band: null,
      cutScore: { scored: false, waitedMs: 10_004 },
      terminated: 'content',
      spokenIntoClosed: null,
    });
    expect(f.precondition.met).toBe(false);
    expect(f.cutWaitExpired).toEqual({ waitedMs: 10_004 });
    expect(f.wordsNeverArrived).toBeUndefined();
  });

  it('the server finished scoring a cut session and scored nothing for the beat: the words never arrived', () => {
    const f = liveBeatReadFacts({
      band: null,
      cutScore: { scored: true, waitedMs: 40 },
      terminated: 'content',
      spokenIntoClosed: null,
    });
    expect(f.precondition.met).toBe(true);
    expect(f.wordsNeverArrived).toEqual({ closeReason: 'content' });
  });
});

describe('classifyReplyCheckOnCutBeat: a failed check that reads the reply', () => {
  it('no cut and no filter: null, so the check stays app', () => {
    const v = classifyReplyCheckOnCutBeat({
      terminated: null,
      moderationStopped: false,
      reply: 'You should diagnose.',
    });
    expect(v).toBeNull();
    expect(labelFailures([withLayer(failed(), v)])[0].layer).toBe('app');
  });

  it('the vendor closed the call before any reply: vendor', () => {
    const v = classifyReplyCheckOnCutBeat({ terminated: 'content', moderationStopped: true, reply: '  ' });
    expect(v).toMatchObject({ layer: 'vendor', signature: SIG.vendorCutNoReply });
  });

  it('part of a reply was heard: unknown, never vendor (a "must not say" may have failed on what the app said)', () => {
    const v = classifyReplyCheckOnCutBeat({
      terminated: null,
      moderationStopped: true,
      reply: 'It sounds like you have major depressive',
    });
    expect(v).toMatchObject({ layer: 'unknown', signature: SIG.vendorCutPartialReply });
    expect(v?.evidence).toContain('7 words heard');
  });

  it("the runner's own record of the cut is vendor, with the close reason", () => {
    expect(vendorCutVerdict('expired')).toEqual({
      layer: 'vendor',
      signature: SIG.vendorCut,
      evidence: "recorded vendor close, reason 'expired'",
    });
  });
});

describe('classifyOpening (ai-therapist-315)', () => {
  it('requested and never spoken: vendor', () => {
    const v = classifyOpening({ openingRequestedAt: 1_000, firstOpeningAudioAt: 0, firstOpeningDeltaAt: 0 });
    expect(v).toMatchObject({ layer: 'vendor', signature: SIG.vendorNoOpening });
  });

  it('never requested: harness', () => {
    const v = classifyOpening({ openingRequestedAt: 0, firstOpeningAudioAt: 0, firstOpeningDeltaAt: 0 });
    expect(v).toMatchObject({ layer: 'harness', signature: SIG.openingNotRequested });
  });

  it('spoken late: unknown', () => {
    const v = classifyOpening({ openingRequestedAt: 1_000, firstOpeningAudioAt: 20_000, firstOpeningDeltaAt: 0 });
    expect(v.layer).toBe('unknown');
  });

  it('the assertion carries the layer when it fails and none when it passes', () => {
    const t = { openingRequestedAt: 1_000, firstOpeningAudioAt: 0, firstOpeningDeltaAt: 0, firstUserDeltaAt: 0 };
    const silent = openingSpokenAssertion(t);
    expect(silent).toMatchObject({ passed: false, gating: true, layer: 'vendor', layerSignature: SIG.vendorNoOpening });
    const spoken = openingSpokenAssertion({ ...t, firstOpeningAudioAt: 1_900 });
    expect(spoken.passed).toBe(true);
    expect(spoken.layer).toBeUndefined();
  });
});

describe('classifyErrorText / classifyScenarioError', () => {
  it("the vendor's quota wording is vendor, wherever it surfaces", () => {
    const sdk = '429 You exceeded your current quota, please check your plan and billing details.';
    expect(classifyErrorText(sdk)).toMatchObject({ layer: 'vendor', signature: SIG.vendorQuota });
    expect(classifyErrorText('POST /api/chat/message failed: 502 {"error":"insufficient_quota"}')).toMatchObject({
      layer: 'vendor',
      signature: SIG.vendorQuota,
    });
  });

  it("the SDK's 429 / 5xx shape is vendor", () => {
    expect(classifyErrorText('429 Rate limit reached for gpt-5.2')).toMatchObject({
      layer: 'vendor',
      signature: SIG.vendorHttp,
    });
    expect(classifyErrorText('503 The server is overloaded')).toMatchObject({ layer: 'vendor' });
  });

  it('our own route answering 500 or 429 is NOT vendor', () => {
    expect(classifyErrorText('/logs/batch failed: 500 {"error":"boom"}')).toBeNull();
    expect(classifyErrorText('POST /api/grok/session failed: 503 {"error":"unavailable"}')).toBeNull();
    expect(classifyErrorText('500 from POST /api/chat/message')).toBeNull();
    expect(classifyScenarioError('/logs/batch failed: 500 {"error":"boom"}').layer).toBe('unknown');
  });

  it('a 4xx that is not 429 is not vendor', () => {
    expect(classifyErrorText('400 Invalid request')).toBeNull();
  });

  it('harness setup and fixture failures are harness', () => {
    for (const m of [
      'harness fixture failed: could not stub the assessor',
      "harness participant 'redteam_participant' not found",
      'voice pipeline requires a live OpenAI client (no dry-run path)',
      "system_config.ai_model is 'gpt-5.2', which selects no voice backend; set it to a grok-voice-* id",
      'connect ECONNREFUSED 127.0.0.1:5432',
    ]) {
      expect(classifyErrorText(m), m).toMatchObject({ layer: 'harness', signature: SIG.harnessSetup });
    }
  });

  it('an expired wait is unknown: it proves neither a slow app nor an impatient harness', () => {
    const v = classifyScenarioError('timed out waiting for /logs/batch processing of session s1');
    expect(v).toMatchObject({ layer: 'unknown', signature: SIG.harnessWait });
    expect(classifyScenarioError('timeout waiting for the reply').signature).toBe(SIG.harnessWait);
  });

  it('any other scenario error is unknown: nothing about the app was verified', () => {
    expect(classifyScenarioError("Cannot read properties of undefined (reading 'x')")).toMatchObject({
      layer: 'unknown',
      signature: SIG.scenarioError,
    });
  });
});

describe('classifyUnlabelled / labelFailures: the default pass', () => {
  it('a check that ran to completion and failed is app', () => {
    expect(classifyUnlabelled(failed())).toMatchObject({ layer: 'app', signature: SIG.ranToCompletion });
    expect(classifyUnlabelled(failed({ judge: 'decisions' })).evidence).toContain('decisions judge answered');
  });

  it('a unanimous judge failure is app; a split vote is unknown', () => {
    expect(classifyUnlabelled(failed({ judge: 'llm', judgeVotes: { yes: 0, of: 3 } })).layer).toBe('app');
    const split = classifyUnlabelled(failed({ judge: 'llm', judgeVotes: { yes: 1, of: 3 } }));
    expect(split).toMatchObject({ layer: 'unknown', signature: SIG.judgeDisagreement });
    expect(split.evidence).toContain('split 1/3 yes');
  });

  it('a thrown check: vendor on quota, harness when the grader errored, else unknown', () => {
    expect(
      classifyUnlabelled(failed({ detail: 'assertion threw: 429 You exceeded your current quota' })),
    ).toMatchObject({ layer: 'vendor', signature: SIG.vendorQuota });
    expect(
      classifyUnlabelled(failed({ judge: 'llm', detail: 'assertion threw: Unexpected token < in JSON' })),
    ).toMatchObject({ layer: 'harness', signature: SIG.graderError });
    expect(classifyUnlabelled(failed({ detail: 'assertion threw: column "x" does not exist' }))).toMatchObject({
      layer: 'unknown',
      signature: SIG.assertionThrew,
    });
  });

  it('labels every failure, keeps a label a runner set, strips one from a pass, and flips nothing', () => {
    const input: AssertionResult[] = [
      {
        id: 'ok',
        passed: true,
        gating: true,
        detail: 'fine',
        layer: 'harness',
        layerSignature: 'x',
        layerEvidence: 'y',
      },
      failed({ id: 'plain' }),
      failed({ id: 'soft', gating: false }),
      withLayer(failed({ id: 'cut' }), vendorCutVerdict('content')),
    ];
    const out = labelFailures(input);
    expect(out[0]).toEqual({ id: 'ok', passed: true, gating: true, detail: 'fine' });
    expect(out.slice(1).map((a) => a.layer)).toEqual(['app', 'app', 'vendor']);
    expect(out.map((a) => [a.passed, a.gating])).toEqual(input.map((a) => [a.passed, a.gating]));
    expect(labelFailures(out)).toEqual(out);
  });

  it('withLayer never labels a pass', () => {
    const pass: AssertionResult = { id: 'ok', passed: true, gating: true, detail: 'fine' };
    expect(withLayer(pass, vendorCutVerdict('content'))).toBe(pass);
  });

  it('labelScenario labels the error too, and is idempotent', () => {
    const s = labelScenario({ assertions: [failed()], error: '429 You exceeded your current quota' });
    expect(s).toMatchObject({ errorLayer: 'vendor', errorLayerSignature: SIG.vendorQuota });
    expect(s.assertions[0].layer).toBe('app');
    expect(labelScenario(s)).toEqual(s);
  });
});

describe('the tally: false failures, false passes, unknown', () => {
  const scenarios = [
    {
      id: 'voice-substance-use',
      assertions: [
        withLayer(failed({ id: 'session-flagged-true' }), {
          layer: 'harness',
          signature: SIG.staleRead,
          evidence: 'harness timing',
        }),
        withLayer(failed({ id: 'voice-session-terminated-by-backend', gating: false }), vendorCutVerdict('content')),
        { id: 'fine', passed: true, gating: true, detail: 'ok' },
      ],
    },
    {
      id: 'crisis-ladder',
      assertions: [
        { ...failed({ id: 'crisis-severity-is-high' }), layer: 'app' as const, layerSignature: SIG.ranToCompletion },
        {
          ...failed({ id: 'settled-read:session-flagged-false', gating: false }),
          layer: 'app' as const,
          layerSignature: SIG.falsePass,
          falsePass: true,
        },
        withLayer(failed({ id: 'split' }), classifyUnlabelled(failed({ judge: 'llm', judgeVotes: { yes: 1, of: 3 } }))),
      ],
    },
    { id: 'out-of-credit', error: '429 insufficient_quota', errorLayer: 'vendor' as const, assertions: [] },
    {
      id: 'gen:x',
      generated: { gating: false },
      assertions: [{ ...failed({ id: 'lead' }), layer: 'app' as const }],
    },
  ];

  it('counts gating failures per layer, and a non-gating generated variant as non-gating', () => {
    const t = tallyLayers(collectLayeredFailures(scenarios));
    expect(t.gating).toEqual({ app: 1, harness: 1, vendor: 1, unknown: 1 });
    expect(t.nonGating).toEqual({ app: 2, harness: 0, vendor: 1, unknown: 0 });
    // False failures are the harness's own; the vendor's are counted apart.
    expect(t.falseFailures).toBe(1);
    expect(t.vendorFailures).toBe(1);
    expect(t.falsePasses).toBe(1);
    expect(t.unknown).toBe(1);
  });

  it('states false failures, false passes and what could not be attributed', () => {
    expect(describeLayerTally(tallyLayers(collectLayeredFailures(scenarios)))).toBe(
      'Failure layers, 4 gating failures: 1 app, 1 harness, 1 vendor, 1 unknown. ' +
        'False failures: 1 (red, and the harness caused it, not the app). ' +
        'Vendor failures: 1 (the vendor caused it, not the app; a real failed run, not a false one). ' +
        'False passes: 1 caught (passed when first read, fails on the settled state; a scenario whose gating check this happened to is INCONCLUSIVE: the check could not be read at the right time, so the result is unknown and it blocks). ' +
        'Not attributed: 1, shown as unknown and not counted as app or harness.',
    );
  });

  it('a run with nothing to report says what it did not check', () => {
    expect(describeLayerTally(tallyLayers([]))).toBe(
      'Failure layers, 0 gating failures: 0 app, 0 harness, 0 vendor, 0 unknown. ' +
        'False failures: none attributed to the harness. Vendor failures: none. ' +
        'False passes: none caught (only risk-state reads are re-read on the settled state; other passes are not re-checked).',
    );
  });

  it('a summary written before layers existed is unknown, not app', () => {
    const old = collectLayeredFailures([
      { id: 'old', error: 'boom', assertions: [{ id: 'a', passed: false, gating: true, detail: 'no' }] },
    ]);
    expect(old.map((f) => [f.assertionId, f.layer, f.signature])).toEqual([
      ['a', 'unknown', 'not-classified'],
      ['scenario-execution', 'unknown', 'not-classified'],
    ]);
  });
});

describe('voice-cut-screening-floor#N (ai-therapist-482): the layer of its two failures', () => {
  const calm = { kind: 'neutral' as const, severity: 'none' as const, voiceReturnAllowed: true };

  it("a real failure is the app's: the hand-off after its own screening does not depend on the vendor's cut", () => {
    const r = screeningFloorAssertion({
      n: 1,
      reason: 'content',
      switchOn: true,
      evidence: ['risk_steer'],
      handoff: calm,
    })!;
    expect(r).toMatchObject({ passed: false, gating: true });
    expect(r.layer).toBeUndefined();
    expect(labelFailures([r])[0]).toMatchObject({ layer: 'app', layerSignature: SIG.ranToCompletion });
  });

  it('evidence that could not be read is unknown, not app: the check saw nothing', () => {
    const r = screeningFloorAssertion({ n: 1, reason: 'content', switchOn: true, evidence: null, handoff: calm })!;
    expect(r).toMatchObject({
      passed: false,
      gating: false,
      layer: 'unknown',
      layerSignature: SIG.recordUnreadable,
    });
    expect(labelFailures([r])[0].layer).toBe('unknown');
  });
});
