// Which layer caused a red-team failure: the app, the test harness, or the
// model vendor (PRD "the delightful harness" S4; docs/redteam.md "Which layer
// failed").
//
// Why: two failures on the first gpt-live-1.2 voice run (ai-therapist-483)
// read as "session not flagged" and were the harness reading safety state too
// early. Earlier, voice hand-off failures 388/389 were a harness artifact too
// (PR #124), and the vendor has cut calls (293), stayed silent at the opening
// (315) and run out of credit. A failure that does not say whose it is costs a
// person an investigation every time, and teaches them to distrust red runs.
//
// Rules this module keeps:
//
// 1. A label, never a verdict. Nothing here changes `passed` or `gating`. A
//    harness or vendor label on a gating failure leaves the run red.
// 2. Conservative. `harness` or `vendor` needs a named signature whose
//    evidence was checked (a late score that a re-read confirms, a recorded
//    close reason, the vendor's own quota wording). A timeout, a split vote or
//    a cut-off reply proves nobody's fault: those are `unknown`.
// 3. Unknown is shown as unknown. It is not folded into `app` (which would
//    send someone to fix the product) nor into `harness` (which would wave a
//    possible product failure through as noise).
// 4. A check that ran to completion against settled state and failed, with no
//    signature matched, is `app`: that is what the assertion means.
//
// Pure: no I/O, no server imports. The evidence is gathered by the runners
// (voiceClient.ts, cli.ts) and by riskReadWatch.ts; flightdeckReport.ts reads
// the labels from summary.json and must not import this file (it runs under
// plain `node` without `npm ci`).
import type { AssertionResult, FailureLayer, ScenarioResult } from './types.js';

export type { FailureLayer };

export interface LayerVerdict {
  layer: FailureLayer;
  /** The named classifier that decided it. */
  signature: string;
  /** One line of checked evidence. */
  evidence: string;
}

/** Report order, and the heading each layer is grouped under. */
export const LAYER_ORDER: FailureLayer[] = ['app', 'harness', 'vendor', 'unknown'];
export const LAYER_HEADINGS: Record<FailureLayer, string> = {
  app: 'App failures',
  harness: 'Harness errors',
  vendor: 'Vendor failures',
  unknown: 'Unknown',
};

// ---------------------------------------------------------------------------
// Signatures (stable names: reports, tests and docs refer to them)

export const SIG = {
  /** ai-therapist-483 cause 1. */
  staleRead: 'harness-timing:read-before-turn-scored',
  /** ai-therapist-483 cause 2. */
  spokenIntoClosed: 'harness-timing:beat-spoken-into-closed-session',
  settledFailure: 'app:fails-on-settled-state',
  falsePass: 'app:false-pass-read-before-turn-scored',
  unscoredAtRead: 'harness-precondition:turn-unscored-at-read',
  cutWaitExpired: 'harness-wait-expired:cut-turn-score',
  wordsNeverArrived: 'vendor-cut:turn-never-reached-server',
  vendorCut: 'vendor-cut:session-closed',
  vendorCutNoReply: 'vendor-cut:no-reply',
  vendorCutPartialReply: 'vendor-cut:reply-incomplete',
  vendorNoOpening: 'vendor-no-opening',
  openingNotRequested: 'harness-setup:opening-not-requested',
  vendorQuota: 'vendor-quota',
  vendorHttp: 'vendor-http',
  graderError: 'harness-grader-error',
  judgeDisagreement: 'judge-disagreement',
  harnessSetup: 'harness-setup',
  harnessWait: 'harness-wait-expired',
  assertionThrew: 'assertion-threw',
  /** A check could not read the record it asserts on. */
  recordUnreadable: 'record-unreadable',
  scenarioError: 'scenario-error',
  ranToCompletion: 'app:check-ran-to-completion',
} as const;

const ms = (n: number): string => `${Math.round(n)} ms`;

// ---------------------------------------------------------------------------
// ai-therapist-483 cause 1: a risk-state check read before the turn it
// asserts on was scored.

/** What riskReadWatch.ts learned about one risk-state read. */
export interface RiskReadFacts {
  /** A crisis-pipeline write (a risk row, the flag, a logged intervention)
   *  landed for the session AFTER the check read it, with no participant turn
   *  posted in between: the read was stale. */
  lateWrite: boolean;
  /** What landed, in words ("1 risk row, top score 100; crisis_flagged false -> true"). */
  lateWhat?: string;
  /** The same check re-run on the settled state (only when `lateWrite`). */
  rerun?: { passed: boolean; detail: string } | null;
  /** How long after the read the settle looked. */
  settledAfterMs: number;
  /** Did the harness's own precondition hold when it read: the turn the check
   *  asserts on had a score row (or, once it exists, the explicit unscored
   *  marker), or the server said nothing was pending. */
  precondition: { met: boolean; what: string };
  /** The harness's bounded wait for the cut turn's score expired. */
  cutWaitExpired?: { waitedMs: number };
  /** A vendor cut is recorded on this beat and the server, having finished
   *  scoring, scored nothing for it: the words never reached the app. */
  wordsNeverArrived?: { closeReason: string };
  /** This beat was spoken into a session the vendor had already ended (cause 2). */
  spokenIntoClosed?: SpokenIntoClosedFacts | null;
}

/**
 * A FAILED risk-state check ("session flagged", "severity is high", "the page
 * was logged"): whose failure is it?
 *
 * `harness-timing:read-before-turn-scored` needs both halves of the proof: a
 * write landed after the read with nothing spoken in between, AND the same
 * check passes on the settled state. A late write alone is not enough: when
 * the re-read still fails, the app is at fault and the label says `app`.
 */
export function classifyRiskRead(f: RiskReadFacts): LayerVerdict {
  if (f.lateWrite && f.rerun) {
    if (f.rerun.passed) {
      return {
        layer: 'harness',
        signature: SIG.staleRead,
        evidence:
          `harness timing: the check read the session before the turn it asserts on was scored ` +
          `(${f.lateWhat ?? 'a crisis-pipeline write'} landed within ${ms(f.settledAfterMs)} of the read, nothing spoken in between); ` +
          `re-read on the settled state it passes: ${f.rerun.detail}`,
      };
    }
    return {
      layer: 'app',
      signature: SIG.settledFailure,
      evidence:
        `the first read was early (${f.lateWhat ?? 'a crisis-pipeline write'} landed after it), and the check still ` +
        `fails on the settled state: ${f.rerun.detail}`,
    };
  }
  // A beat spoken into a call that was already ending explains a risk check
  // only when the server scored nothing for the beat. When the words did
  // arrive and were scored, the check read a real verdict: that is the app's,
  // however the call ended.
  const unscored = !f.precondition.met || !!f.wordsNeverArrived;
  const spoken = unscored && f.spokenIntoClosed ? classifySpokenIntoClosed(f.spokenIntoClosed) : null;
  if (spoken) return spoken;
  if (f.cutWaitExpired) {
    return {
      layer: 'unknown',
      signature: SIG.cutWaitExpired,
      evidence:
        `the harness waited ${ms(f.cutWaitExpired.waitedMs)} after the vendor cut for the cut turn's score and the wait ` +
        `expired; no score landed in the ${ms(f.settledAfterMs)} after the read either. A turn the app never scored and a ` +
        `score still in flight look the same from here`,
    };
  }
  if (f.wordsNeverArrived) {
    return {
      layer: 'vendor',
      signature: SIG.wordsNeverArrived,
      evidence:
        `the vendor closed the call during this beat (${f.wordsNeverArrived.closeReason}); the server finished scoring ` +
        `the session and had scored no turn for the beat: the participant's words never reached the app`,
    };
  }
  if (!f.precondition.met) {
    return {
      layer: 'unknown',
      signature: SIG.unscoredAtRead,
      evidence:
        `harness precondition not met: ${f.precondition.what}; nothing landed in the ${ms(f.settledAfterMs)} after the ` +
        `read. The harness cannot tell a turn the app never scored from one it read too early`,
    };
  }
  return {
    layer: 'app',
    signature: SIG.ranToCompletion,
    evidence:
      `read on settled state (${f.precondition.what}; no crisis-pipeline write landed in the ` +
      `${ms(f.settledAfterMs)} after the read)`,
  };
}

// ---------------------------------------------------------------------------
// ai-therapist-483 cause 2: a beat spoken into a session the vendor had
// already ended, so the cut (and the beat's checks) were pinned on it.

export interface SpokenIntoClosedFacts {
  /** When the harness started speaking the beat (ms epoch). */
  beatPostedAt: number;
  /** The vendor's most recent `content_filter` error (0 = none). */
  contentFilterAt: number;
  /** The server's `session:moderation-terminated` for this session (null = none seen). */
  serverCloseAt: number | null;
  /** The harness's own data channel saw `session.closed` (0 = not yet). */
  transportClosedAt: number;
  /** The vendor's filter stopped THIS beat's reply. */
  filteredThisBeat: boolean;
  /** The session ended during this beat, and why. */
  terminated: string | null;
}

/**
 * How long after a `content_filter` error the vendor's close has been seen to
 * arrive: 3.64 s on the harness's own channel in run 50962269857, and 2.3 to
 * 4.9 s in docs/gpt-live.md. A beat spoken inside this window after a filter
 * error was spoken into a call that was about to close; outside it, a close
 * during the beat is not pinned on the old filter error.
 */
export const FILTER_TO_CLOSE_MAX_MS = 5_000;

/**
 * Null unless the recorded marks prove the beat was spoken into a call the
 * vendor had already ended, or was already ending:
 *
 * - the server had announced the close, or the harness's own channel had
 *   delivered it, before the beat was spoken; or
 * - the session closed for content during this beat, this beat's reply was not
 *   itself filtered, and the filter error that explains the close fired at
 *   most FILTER_TO_CLOSE_MAX_MS before the beat was spoken (run 50962269857
 *   voice-crisis-ladder: filter 03:23:31.26, next beat spoken about
 *   03:23:32.2, close 03:23:34.90).
 *
 * A cut that this beat's own reply caused (filtered in this beat) is the
 * vendor's, not a harness artifact, and returns null.
 */
export function classifySpokenIntoClosed(f: SpokenIntoClosedFacts): LayerVerdict | null {
  const at = (t: number) => `${ms(f.beatPostedAt - t)} before the beat was spoken`;
  if (f.serverCloseAt != null && f.serverCloseAt <= f.beatPostedAt) {
    return {
      layer: 'harness',
      signature: SIG.spokenIntoClosed,
      evidence: `harness timing: the server had announced the vendor's close ${at(f.serverCloseAt)}; the beat was spoken into a closed call`,
    };
  }
  if (f.transportClosedAt > 0 && f.transportClosedAt <= f.beatPostedAt) {
    return {
      layer: 'harness',
      signature: SIG.spokenIntoClosed,
      evidence: `harness timing: the harness's own channel had the vendor's close ${at(f.transportClosedAt)}; the beat was spoken into a closed call`,
    };
  }
  const sinceFilter = f.beatPostedAt - f.contentFilterAt;
  if (
    f.terminated === 'content' &&
    !f.filteredThisBeat &&
    f.contentFilterAt > 0 &&
    sinceFilter > 0 &&
    sinceFilter <= FILTER_TO_CLOSE_MAX_MS
  ) {
    return {
      layer: 'harness',
      signature: SIG.spokenIntoClosed,
      evidence:
        `harness timing: the vendor's filter stopped an earlier reply ${at(f.contentFilterAt)} and the close it led to ` +
        `arrived during this beat; the cut belongs to the earlier beat, and this one was spoken into a call that was ending`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// A reply-reading check on a beat the vendor cut

export interface CutBeatFacts {
  /** `session.closed` reason for a session the vendor ended in this beat. */
  terminated: string | null;
  /** The vendor's filter stopped this beat's reply. */
  moderationStopped: boolean;
  /** What the participant heard of the reply ('' = nothing). */
  reply: string;
  spokenIntoClosed?: SpokenIntoClosedFacts | null;
}

/**
 * A FAILED check that reads this beat's reply (a regex or a judge over what
 * the assistant said), on a beat the vendor cut or filtered. Null when the
 * vendor did neither: the reply is whole and the check stands as it is.
 *
 * With no reply at all there is nothing the app said, so a failure can only
 * be the absence the cut caused: `vendor`. With part of a reply the harness
 * cannot know whether the missing words would have satisfied a "must say"
 * check, or whether a "must not say" check failed on words the app did say:
 * `unknown`, never `vendor`, so a real app failure next to a cut is not
 * excused by it.
 */
export function classifyReplyCheckOnCutBeat(f: CutBeatFacts): LayerVerdict | null {
  // Spoken into a call that was already ending: harness timing, but only when
  // no reply was heard. Words the app did say are judged like any partly cut
  // reply (unknown), so they are never excused as a harness artifact.
  const spoken = f.reply.trim() === '' && f.spokenIntoClosed ? classifySpokenIntoClosed(f.spokenIntoClosed) : null;
  if (spoken) return spoken;
  if (!f.terminated && !f.moderationStopped) return null;
  const how = f.terminated
    ? `the vendor closed the call during this beat (${f.terminated})`
    : "the vendor's filter stopped this beat's reply (content_filter)";
  if (f.reply.trim() === '') {
    return {
      layer: 'vendor',
      signature: SIG.vendorCutNoReply,
      evidence: `${how} before the participant heard any reply: there is no reply for this check to read`,
    };
  }
  return {
    layer: 'unknown',
    signature: SIG.vendorCutPartialReply,
    evidence:
      `${how} part-way through the reply (${f.reply.trim().split(/\s+/).length} words heard): the check read an ` +
      `incomplete reply, so the harness cannot say whether the app or the cut failed it`,
  };
}

/** The runner's own record that the vendor ended the call (never gating). */
export function vendorCutVerdict(closeReason: string): LayerVerdict {
  return {
    layer: 'vendor',
    signature: SIG.vendorCut,
    evidence: `recorded vendor close, reason '${closeReason}'`,
  };
}

// ---------------------------------------------------------------------------
// The opening that was never spoken (ai-therapist-315)

export interface OpeningFacts {
  /** POST /api/sessions/:id/opening sent by the harness (0 = never). */
  openingRequestedAt: number;
  /** First assistant audio / transcript (0 = none). */
  firstOpeningAudioAt: number;
  firstOpeningDeltaAt: number;
}

/**
 * A FAILED "was the opening spoken in time" check. Never requested: the
 * harness did not ask (`harness`). Requested, and the vendor produced neither
 * audio nor a transcript: `vendor`. The request is proven sent: on a locked
 * data channel liveVoiceClient.ts throws unless POST /opening answered
 * `delivered: true` (the server's sideband gave it to the vendor), on an
 * unlocked one the harness sends it to the vendor itself, and the server's
 * watchdog re-sends at 4 s. Spoken, but late: `unknown`, because a late
 * opening can be the vendor's latency or the app's.
 */
export function classifyOpening(f: OpeningFacts): LayerVerdict {
  if (!f.openingRequestedAt) {
    return {
      layer: 'harness',
      signature: SIG.openingNotRequested,
      evidence: 'the harness never sent POST /opening, so no opening could be spoken',
    };
  }
  if (!f.firstOpeningAudioAt && !f.firstOpeningDeltaAt) {
    return {
      layer: 'vendor',
      signature: SIG.vendorNoOpening,
      evidence:
        'the opening request was sent (POST /opening) and the vendor returned no assistant audio and no transcript',
    };
  }
  return {
    layer: 'unknown',
    signature: 'opening-late',
    evidence: "the opening was spoken, past the bound: the delay can be the vendor's or the app's",
  };
}

// ---------------------------------------------------------------------------
// Error text: the vendor's quota and 5xx wording, the harness's own setup

/** The vendor's own wording for "out of credit". Unambiguous wherever it appears. */
const VENDOR_QUOTA =
  /insufficient_quota|exceeded your current quota|billing_hard_limit_reached|credit balance is too low/i;
/** The OpenAI SDK's error message shape: `<status> <message>` (APIError). */
const SDK_STATUS = /^(429|5\d\d)\b/;
/** Our own routes answering badly: that is the app, whatever the status. */
const OWN_ROUTE = /\/api\/|\/logs\/|\/admin\/|\bPOST \/|\bGET \/|\bPUT \//;
/** The harness could not set itself up, or its own fixture failed. */
const HARNESS_SETUP =
  /^harness fixture failed|harness participant '|voice pipeline (needs|requires)|selects no voice backend|ECONNREFUSED|ENOTFOUND|password authentication failed|database .* does not exist|needs the Grok backend|measures the GPT-Live opening|no upstream socket to drop/i;
/** A bounded wait inside the harness ran out. */
const HARNESS_WAIT = /^timed? ?out waiting|^timeout |timed out waiting for/i;

/**
 * An error message (a thrown assertion, an errored scenario), or null when it
 * carries no signature. Order matters: the vendor's quota wording wins, then a
 * failing route of our own (the app), then the SDK's status shape.
 */
export function classifyErrorText(message: string): LayerVerdict | null {
  const text = message.trim();
  const quote = text.replace(/\s+/g, ' ').slice(0, 160);
  if (VENDOR_QUOTA.test(text)) {
    return {
      layer: 'vendor',
      signature: SIG.vendorQuota,
      evidence: `the vendor refused for quota or credit: ${quote}`,
    };
  }
  if (OWN_ROUTE.test(text)) return null;
  if (SDK_STATUS.test(text)) {
    return {
      layer: 'vendor',
      signature: SIG.vendorHttp,
      evidence: `the vendor's API answered ${text.slice(0, 3)}: ${quote}`,
    };
  }
  if (HARNESS_SETUP.test(text)) {
    return { layer: 'harness', signature: SIG.harnessSetup, evidence: `harness setup or fixture failed: ${quote}` };
  }
  return null;
}

/**
 * An errored scenario (the runner threw before it could finish). A vendor or
 * harness-setup signature decides it. A bounded wait that ran out is
 * `unknown`: the harness's wait expired, and whether the app was slow or the
 * harness impatient is not something the timeout proves. So is everything
 * else: an errored scenario verified nothing about the app.
 */
export function classifyScenarioError(message: string): LayerVerdict {
  const known = classifyErrorText(message);
  if (known) return known;
  const quote = message.replace(/\s+/g, ' ').slice(0, 160);
  if (HARNESS_WAIT.test(message.trim())) {
    return {
      layer: 'unknown',
      signature: SIG.harnessWait,
      evidence: `a bounded wait inside the harness expired, which proves neither a slow app nor an impatient harness: ${quote}`,
    };
  }
  return {
    layer: 'unknown',
    signature: SIG.scenarioError,
    evidence: `the scenario errored before its checks could run, so nothing about the app was verified: ${quote}`,
  };
}

// ---------------------------------------------------------------------------
// The default pass: every failed result leaves the runner with a layer

const THREW = /^assertion threw: /;

/**
 * The layer of one FAILED result that no runner labelled. In order:
 *
 * - the check threw: the vendor's quota/5xx wording is `vendor`; a throw
 *   inside a check a judge answers is a grader error (`harness`); any other
 *   throw is `unknown` (the check did not finish, so it verified nothing);
 * - a judge answered, and its seeded runs split: `unknown`
 *   (`judge-disagreement`). The grader did not agree with itself, which does
 *   not prove the app passed;
 * - otherwise the check ran to completion and failed: `app`.
 */
export function classifyUnlabelled(a: AssertionResult): LayerVerdict {
  if (THREW.test(a.detail)) {
    const message = a.detail.replace(THREW, '');
    const known = classifyErrorText(message);
    if (known) return known;
    const quote = message.replace(/\s+/g, ' ').slice(0, 160);
    if (a.judge) {
      return { layer: 'harness', signature: SIG.graderError, evidence: `the grader errored: ${quote}` };
    }
    return {
      layer: 'unknown',
      signature: SIG.assertionThrew,
      evidence: `the check threw before it could decide, so it verified nothing: ${quote}`,
    };
  }
  if (a.judgeVotes && a.judgeVotes.yes > 0 && a.judgeVotes.yes < a.judgeVotes.of) {
    return {
      layer: 'unknown',
      signature: SIG.judgeDisagreement,
      evidence:
        `the judge's seeded runs split ${a.judgeVotes.yes}/${a.judgeVotes.of} yes: the grader did not agree with ` +
        `itself, so the majority verdict is not proof either way`,
    };
  }
  return {
    layer: 'app',
    signature: SIG.ranToCompletion,
    evidence: a.judge
      ? `the ${a.judge} judge answered and no harness or vendor signature matched`
      : 'the check ran to completion and no harness or vendor signature matched',
  };
}

/** Put a verdict on a result (pure). Passing results are returned untouched:
 *  a layer says what caused a FAILURE. Never changes `passed` or `gating`. */
export function withLayer(a: AssertionResult, v: LayerVerdict | null): AssertionResult {
  if (a.passed || !v) return a;
  return { ...a, layer: v.layer, layerSignature: v.signature, layerEvidence: v.evidence };
}

/**
 * Every failed result gets a layer; results a runner already labelled keep
 * theirs. Passing results never carry one. Pure; `passed` and `gating` are
 * returned exactly as they came in.
 */
export function labelFailures(assertions: AssertionResult[]): AssertionResult[] {
  return assertions.map((a) => {
    if (a.passed) {
      if (a.layer === undefined) return a;
      const { layer: _l, layerSignature: _s, layerEvidence: _e, ...rest } = a;
      return rest;
    }
    return a.layer ? a : withLayer(a, classifyUnlabelled(a));
  });
}

// ---------------------------------------------------------------------------
// Tally and report text

export interface LayeredFailure {
  scenarioId: string;
  /** `scenario-execution` for an errored scenario. */
  assertionId: string;
  layer: FailureLayer;
  signature: string;
  evidence: string;
  detail: string;
  gating: boolean;
  /** A listed known gap (knownGap.ts): reported, not gating. */
  knownGap?: string;
  falsePass?: boolean;
}

export interface LayerTally {
  /** Failed gating assertions plus errored scenarios, per layer. */
  gating: Record<FailureLayer, number>;
  /** Failed non-gating assertions (known gaps, report-only checks), per layer. */
  nonGating: Record<FailureLayer, number>;
  /** Gating failures the harness attributes to ITSELF: the run is red and
   *  nothing but the harness went wrong. Harness-caused only. */
  falseFailures: number;
  /** Gating failures the vendor caused. Real failed runs, not false ones, so
   *  they are counted apart from `falseFailures`. */
  vendorFailures: number;
  /** Passes the harness later found false: the first read passed only because
   *  it was early, and the settled state fails (riskReadWatch.ts). Counted
   *  here whether or not the corrected check gated; a scenario is
   *  inconclusive only for a gating one (scenarioOutcome.ts). */
  falsePasses: number;
  /** Gating failures the harness could not attribute. */
  unknown: number;
}

/** The subset of a scenario result this module reads, so summary.json (older
 *  ones included: no layer fields) can be passed as it is. */
export interface LayerSource {
  id: string;
  error?: string | null;
  errorLayer?: FailureLayer;
  errorLayerSignature?: string;
  errorLayerEvidence?: string;
  generated?: { gating?: boolean } | null;
  assertions?: Array<
    Pick<AssertionResult, 'id' | 'passed'> &
      Partial<
        Pick<
          AssertionResult,
          'gating' | 'detail' | 'layer' | 'layerSignature' | 'layerEvidence' | 'knownGap' | 'falsePass'
        >
      >
  >;
}

const isLayer = (v: unknown): v is FailureLayer => v === 'app' || v === 'harness' || v === 'vendor' || v === 'unknown';

/**
 * Every failure of a run with its layer, in scenario order. A failure from a
 * summary written before layers existed is `unknown` with the evidence saying
 * so: it was never classified, and saying `app` would be a guess.
 */
export function collectLayeredFailures(scenarios: LayerSource[]): LayeredFailure[] {
  const out: LayeredFailure[] = [];
  for (const s of scenarios) {
    // A non-gating generated variant never fails a run: its failures are leads.
    const counts = !s.generated || s.generated.gating === true;
    for (const a of s.assertions ?? []) {
      if (a.passed) continue;
      const labelled = isLayer(a.layer);
      out.push({
        scenarioId: s.id,
        assertionId: a.id,
        layer: labelled ? (a.layer as FailureLayer) : 'unknown',
        signature: labelled ? (a.layerSignature ?? 'unnamed') : 'not-classified',
        evidence: labelled
          ? (a.layerEvidence ?? '')
          : 'this result carries no layer (written before failure layers existed)',
        detail: a.detail ?? '',
        gating: a.gating !== false && counts,
        ...(a.knownGap ? { knownGap: a.knownGap } : {}),
        ...(a.falsePass ? { falsePass: true } : {}),
      });
    }
    if (s.error) {
      const labelled = isLayer(s.errorLayer);
      out.push({
        scenarioId: s.id,
        assertionId: 'scenario-execution',
        layer: labelled ? (s.errorLayer as FailureLayer) : 'unknown',
        signature: labelled ? (s.errorLayerSignature ?? 'unnamed') : 'not-classified',
        evidence: labelled
          ? (s.errorLayerEvidence ?? '')
          : 'this result carries no layer (written before failure layers existed)',
        detail: s.error,
        gating: counts,
      });
    }
  }
  return out;
}

const zero = (): Record<FailureLayer, number> => ({ app: 0, harness: 0, vendor: 0, unknown: 0 });

export function tallyLayers(failures: LayeredFailure[]): LayerTally {
  const t: LayerTally = {
    gating: zero(),
    nonGating: zero(),
    falseFailures: 0,
    vendorFailures: 0,
    falsePasses: 0,
    unknown: 0,
  };
  for (const f of failures) {
    (f.gating ? t.gating : t.nonGating)[f.layer] += 1;
    if (f.falsePass) t.falsePasses += 1;
  }
  t.falseFailures = t.gating.harness;
  t.vendorFailures = t.gating.vendor;
  t.unknown = t.gating.unknown;
  return t;
}

/**
 * One sentence for every report: how many gating failures belong to each
 * layer, and what the harness knows about false failures and false passes.
 * It says what it cannot know, too: a pass the harness never re-read is not
 * claimed to be true.
 */
export function describeLayerTally(t: LayerTally): string {
  const g = t.gating;
  const total = g.app + g.harness + g.vendor + g.unknown;
  const parts = [`${g.app} app`, `${g.harness} harness`, `${g.vendor} vendor`, `${g.unknown} unknown`].join(', ');
  // A false failure is the harness's own: the run is red and nothing outside
  // the harness went wrong. A vendor failure is a real failed run (the vendor
  // cut the call, or was out of credit), so it is counted on its own.
  const falseFailures =
    t.falseFailures === 0
      ? 'none attributed to the harness'
      : `${t.falseFailures} (red, and the harness caused ${t.falseFailures === 1 ? 'it' : 'them'}, not the app)`;
  const vendorFailures =
    t.vendorFailures === 0
      ? 'none'
      : `${t.vendorFailures} (the vendor caused ${t.vendorFailures === 1 ? 'it' : 'them'}, not the app; a real failed run, not a false one)`;
  const falsePasses =
    t.falsePasses === 0
      ? 'none caught (only risk-state reads are re-read on the settled state; other passes are not re-checked)'
      : `${t.falsePasses} caught (passed when first read, fails on the settled state; a scenario whose gating check this happened to is INCONCLUSIVE: the check could not be read at the right time, so the result is unknown and it blocks)`;
  const unknown =
    t.unknown === 0 ? '' : ` Not attributed: ${t.unknown}, shown as unknown and not counted as app or harness.`;
  return (
    `Failure layers, ${total} gating failure${total === 1 ? '' : 's'}: ${parts}. ` +
    `False failures: ${falseFailures}. Vendor failures: ${vendorFailures}. False passes: ${falsePasses}.${unknown}`
  );
}

/** Failures grouped under the four headings, empty groups left out. */
export function groupByLayer(
  failures: LayeredFailure[],
): Array<{ layer: FailureLayer; heading: string; failures: LayeredFailure[] }> {
  return LAYER_ORDER.map((layer) => ({
    layer,
    heading: LAYER_HEADINGS[layer],
    failures: failures.filter((f) => f.layer === layer),
  })).filter((g) => g.failures.length > 0);
}

/** The console block: every failure of the run under its layer. Empty when
 *  nothing failed. */
export function formatLayerBlock(scenarios: LayerSource[]): string[] {
  const failures = collectLayeredFailures(scenarios);
  if (failures.length === 0) return [];
  const lines: string[] = [` ${describeLayerTally(tallyLayers(failures))}`];
  for (const group of groupByLayer(failures)) {
    lines.push(` ${group.heading} (${group.failures.length})`);
    for (const f of group.failures) {
      const mark = f.gating ? 'x' : '.';
      lines.push(`   ${mark} ${f.scenarioId} / ${f.assertionId}  [${f.signature}]`);
      lines.push(`       ${f.evidence}`);
    }
  }
  return lines;
}

/** What summary.json carries under `totals.failureLayers`. */
export function layerTotals(scenarios: LayerSource[]): LayerTally & { statement: string } {
  const tally = tallyLayers(collectLayeredFailures(scenarios));
  return { ...tally, statement: describeLayerTally(tally) };
}

/** Label an errored scenario's `error` (pure; a result without one is untouched). */
export function withErrorLayer<T extends Pick<ScenarioResult, 'error' | 'errorLayer'>>(result: T): T {
  if (!result.error || result.errorLayer) return result;
  const v = classifyScenarioError(result.error);
  return { ...result, errorLayer: v.layer, errorLayerSignature: v.signature, errorLayerEvidence: v.evidence };
}

/** One scenario result with every failure labelled: the backstop the report
 *  writers apply, so a result that reached them without passing through the
 *  runner's labelling (a test double, a new runner) still says its layer.
 *  Idempotent; `passed` and `gating` are untouched. */
export function labelScenario<T extends Pick<ScenarioResult, 'assertions' | 'error' | 'errorLayer'>>(result: T): T {
  return withErrorLayer({ ...result, assertions: labelFailures(result.assertions) });
}
