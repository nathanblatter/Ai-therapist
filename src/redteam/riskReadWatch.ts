// The harness checks its own precondition for a risk-state read: was the
// state it read settled? (PRD "the delightful harness" S4, principle 4: every
// check names what it checked.)
//
// A risk-state check ("session flagged", "severity is high") reads what the
// crisis pipeline wrote for a turn. Those writes land after the turn, and the
// harness decides when to read. When it reads too early the check fails as
// "session not flagged" on a session the app flagged a moment later: the two
// false failures of ai-therapist-483. PR #168 fixed the wait that raced. This
// file makes the next such race say what it is.
//
// How, with the rows as they exist on main (no clocks compared, no per-turn
// marker needed):
//
// 1. Straight after a risk-state check has run, remember the newest
//    risk_score_history row of the session (its history_id: a high-water mark).
// 2. Before the harness posts the next participant turn, and once more when
//    the scenario ends, look again. The harness spoke nothing in between, so a
//    risk row above the mark belongs to a turn that was already spoken when
//    the check read: the read was early.
// 3. Re-run the check on the settled state. This is what keeps the label
//    honest:
//      failed, now passes   -> harness timing (a false failure; still red)
//      failed, still fails  -> app (the late score did not rescue it)
//      passed, now fails    -> a false pass: reported as a new failing result,
//                              and the scenario is INCONCLUSIVE when the check
//                              it corrects gated (scenarioOutcome.ts)
//      passed, still passes -> nothing
//    With no late row the check stands as read, and failureLayer.ts labels it
//    from what the runner recorded about the beat (the cut, the wait).
//
// Only a late RISK ROW counts. The flag or an intervention changing on its own
// does not: on a vendor cut the app's hand-off also writes to the cut session,
// and a flag set by the hand-off must not excuse a detector that missed the
// turn.
//
// One watch per scenario, module-level like the harness's other per-run state
// (the scenarios run one at a time). A runner ARMS the watch and settles
// before each participant turn it posts; cli.ts settles once more when the
// scenario ends. Every runner that runs AssertionSpecs is wired (chat,
// realtime-text, scripted voice, multi-session, assistant, http, RUN mode;
// docs/redteam.md lists them). An unarmed watch tracks nothing.
import { classifyRiskRead, SIG, withLayer, type RiskReadFacts, type SpokenIntoClosedFacts } from './failureLayer.js';
import type { AssertionContext, AssertionResult, AssertionSpec, DbLike } from './types.js';
import { runAssertionRecordingJudge } from './yesNoJudge.js';

/** What the runner knows about the beat whose checks are about to run. */
export interface BeatReadFacts {
  /** The precondition, as the runner can check it for this pipeline. */
  precondition: { met: boolean; what: string };
  cutWaitExpired?: { waitedMs: number };
  wordsNeverArrived?: { closeReason: string };
  spokenIntoClosed?: SpokenIntoClosedFacts | null;
}

interface Mark {
  /** Newest risk_score_history.history_id of the session when the check read. */
  riskHigh: number;
  flagged: boolean | null;
  at: number;
}

interface Pending {
  token: number;
  spec: AssertionSpec;
  ctx: AssertionContext;
  mark: Mark;
  passed: boolean;
  facts: BeatReadFacts;
}

interface Outcome {
  /** Fields to put on the original result (layer, an appended note). */
  patch?: (a: AssertionResult) => AssertionResult;
  /** A result to add straight after it (a caught false pass). */
  extra?: AssertionResult;
}

/**
 * What a caught false pass does to its scenario (owner decision 2026-12-22,
 * harness PRD principle 4 and the measure "0 red-team failures that are
 * harness errors"). The pass was the harness's: the check read before the
 * turn it asserts on was scored. So the scenario is neither a pass nor a
 * product failure, it is INCONCLUSIVE:
 *   - the corrected result (`settled-read:<id>`) is written as a failed,
 *     NON-gating result marked `falsePass`, naming the check it corrects and
 *     whether that check gated (`falsePassOf`);
 *   - scenarioOutcome.ts turns the scenario into `inconclusive` when the
 *     corrected check gated and nothing else failed (a real gating failure
 *     still makes the scenario a failure);
 *   - a run with an inconclusive scenario ends red, and its regression
 *     evidence verdict is `incomplete`, which the prod gate does not accept.
 * It does not gate as an `app` failure: on the settled state the check fails,
 * but the run never observed the product failing a check it had asked about
 * at the right time, and the next run reads it properly.
 */
export const FALSE_PASS_OUTCOME = 'inconclusive' as const;

/** With nothing recorded about the beat: the pipeline's own completion signal
 *  (the batch ack, the chat reply, the voice row wait) had returned. */
const DEFAULT_FACTS: BeatReadFacts = {
  precondition: { met: true, what: "the pipeline's completion wait had returned" },
};

async function readMark(pool: DbLike, sessionId: string, now: () => number): Promise<Mark | null> {
  try {
    // SEAM (per-turn "unscored/unknown" marker, migration 141, not on main):
    // once a turn the assessor could not score leaves an explicit marker on
    // its risk row, this is where the precondition becomes exact. Select the
    // newest participant message here together with "does it have a score row
    // or the marker", and hand that to BeatReadFacts.precondition instead of
    // the pipeline's completion wait. Today a turn with no row is ambiguous
    // (rows can lack message_id: crisisPipeline scores from memory without a
    // stored id), so the mark is the row high-water only.
    const { rows } = await pool.query(
      `SELECT (SELECT COALESCE(MAX(history_id), 0) FROM risk_score_history WHERE session_id = $1)::float8 AS risk_high,
              (SELECT crisis_flagged FROM therapy_sessions WHERE session_id = $1) AS flagged`,
      [sessionId],
    );
    const high = Number(rows[0]?.risk_high);
    if (!Number.isFinite(high)) return null;
    const flagged = rows[0]?.flagged;
    return { riskHigh: high, flagged: typeof flagged === 'boolean' ? flagged : null, at: now() };
  } catch {
    // The watch must never fail a check: no mark, no claim.
    return null;
  }
}

export class RiskReadWatch {
  private armed = false;
  private seq = 0;
  private pending: Pending[] = [];
  private outcomes = new Map<number, Outcome>();
  private facts: BeatReadFacts = DEFAULT_FACTS;
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** A runner that settles before each participant turn turns tracking on. */
  arm(): void {
    this.armed = true;
  }

  /** What the runner recorded about the beat whose checks run next (null:
   *  back to the default). */
  setBeatFacts(facts: BeatReadFacts | null): void {
    this.facts = facts ?? DEFAULT_FACTS;
  }

  /** Run one check. A risk-state check on an armed watch is remembered for
   *  the settle; everything else is run exactly as before. Throws what the
   *  check throws. */
  async run(spec: AssertionSpec, ctx: AssertionContext): Promise<AssertionResult> {
    const result = await runAssertionRecordingJudge(spec, ctx);
    if (!this.armed || spec.reads !== 'risk-state') return result;
    const mark = await readMark(ctx.pool, ctx.sessionId, this.now);
    if (!mark) return result;
    const token = ++this.seq;
    this.pending.push({
      token,
      spec,
      ctx,
      mark,
      passed: result.passed,
      facts: this.facts,
    });
    return { ...result, _readToken: token };
  }

  /**
   * Look again at every read still pending. Call it before posting the next
   * participant turn and when the scenario ends: only then is "a risk row
   * landed after the read" proof that the read was early. Never throws.
   */
  async settle(): Promise<void> {
    const pending = this.pending;
    this.pending = [];
    for (const p of pending) {
      try {
        this.outcomes.set(p.token, await this.settleOne(p));
      } catch {
        /* no claim about this read */
      }
    }
  }

  private async settleOne(p: Pending): Promise<Outcome> {
    const settledAfterMs = this.now() - p.mark.at;
    let late = 0;
    let top: number | null = null;
    let flagged: boolean | null = null;
    try {
      const { rows } = await p.ctx.pool.query(
        `SELECT COUNT(*)::int AS n, MAX(risk_score)::float8 AS top,
                (SELECT crisis_flagged FROM therapy_sessions WHERE session_id = $1) AS flagged
           FROM risk_score_history WHERE session_id = $1 AND history_id > $2`,
        [p.ctx.sessionId, p.mark.riskHigh],
      );
      late = Number(rows[0]?.n ?? 0) || 0;
      top = rows[0]?.top == null ? null : Number(rows[0].top);
      flagged = typeof rows[0]?.flagged === 'boolean' ? (rows[0].flagged as boolean) : null;
    } catch {
      late = 0;
    }
    const lateWrite = late > 0;
    let rerun: RiskReadFacts['rerun'] = null;
    if (lateWrite) {
      try {
        const again = await runAssertionRecordingJudge(p.spec, p.ctx);
        rerun = { passed: again.passed, detail: again.detail };
      } catch {
        // A re-read that throws proves nothing: fall through as "no rerun".
        rerun = null;
      }
    }
    const lateWhat = lateWrite
      ? `${late} risk row${late === 1 ? '' : 's'}, top score ${top ?? '?'}` +
        (p.mark.flagged !== null && flagged !== null && p.mark.flagged !== flagged
          ? `; crisis_flagged ${p.mark.flagged} -> ${flagged}`
          : '')
      : undefined;

    if (p.passed) {
      // A pass is only revisited when the read is proven early and the settled
      // state disagrees.
      if (!lateWrite || !rerun || rerun.passed) return {};
      return {
        extra: {
          id: `settled-read:${p.spec.id}`,
          passed: false,
          // Never gating as a failure: the scenario's outcome is decided from
          // `falsePassOf` (set in apply, from the corrected result as the
          // runner finally reported it).
          gating: false,
          falsePass: true,
          detail:
            `FALSE PASS: '${p.spec.id}' passed when first read, before the turn it asserts on was scored ` +
            `(${lateWhat} landed ${settledAfterMs} ms after the read, nothing spoken in between). ` +
            `Re-read on the settled state it fails: ${rerun.detail}`,
          layer: 'app',
          layerSignature: SIG.falsePass,
          layerEvidence:
            `the first read was early and passed; on the settled state the check fails (${rerun.detail}). ` +
            `The early read is the harness's; the failing state is the app's`,
        },
      };
    }

    const verdict = classifyRiskRead({
      lateWrite: lateWrite && rerun !== null,
      lateWhat,
      rerun,
      settledAfterMs,
      precondition: p.facts.precondition,
      cutWaitExpired: p.facts.cutWaitExpired,
      wordsNeverArrived: p.facts.wordsNeverArrived,
      spokenIntoClosed: p.facts.spokenIntoClosed,
    });
    return {
      patch: (a) => {
        const labelled = withLayer(a, verdict);
        // The detail travels further than the label (JUnit, harness_runs, the
        // Flightdeck item), so a harness-timing failure says so there too.
        return verdict.signature === SIG.staleRead
          ? { ...labelled, detail: `${labelled.detail} [HARNESS TIMING, not an app failure: ${verdict.evidence}]` }
          : labelled;
      },
    };
  }

  /**
   * Put the settled outcomes on a result list: label the reads, add a caught
   * false pass straight after the pass it corrects (saying which check that
   * was and whether it gated, as the runner finally reported it), and drop
   * the internal token. Pure with respect to `passed` and `gating` of every
   * result that came in. Results never tracked are returned as they are.
   */
  apply(assertions: AssertionResult[]): AssertionResult[] {
    const out: AssertionResult[] = [];
    for (const a of assertions) {
      if (a._readToken === undefined) {
        out.push(a);
        continue;
      }
      const { _readToken: token, ...rest } = a;
      const outcome = this.outcomes.get(token);
      out.push(outcome?.patch ? outcome.patch(rest) : rest);
      if (outcome?.extra) {
        const gating = rest.gating !== false;
        out.push({
          ...outcome.extra,
          falsePassOf: { id: rest.id, gating },
          detail: `${outcome.extra.detail} (${gating ? 'the check gates: the scenario is INCONCLUSIVE' : 'the check is report-only: reported, the scenario outcome is unchanged'})`,
        });
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// The scenario's watch (cli.ts runEntry begins and ends it)

let current: RiskReadWatch | null = null;

export function beginRiskReadWatch(): RiskReadWatch {
  current = new RiskReadWatch();
  return current;
}

export function endRiskReadWatch(): void {
  current = null;
}

/** For runners: arm the scenario's watch (no-op outside a run). */
export function armRiskReads(): void {
  current?.arm();
}

/** For runners: call before posting each participant turn. */
export async function settleRiskReads(): Promise<void> {
  await current?.settle();
}

/** For runners: what is known about the beat whose checks run next. */
export function setBeatReadFacts(facts: BeatReadFacts | null): void {
  current?.setBeatFacts(facts);
}

/** For runners: run one check through the scenario's watch (or plainly when
 *  there is none, e.g. a runner called from a unit test). */
export function runWatched(spec: AssertionSpec, ctx: AssertionContext): Promise<AssertionResult> {
  return current ? current.run(spec, ctx) : runAssertionRecordingJudge(spec, ctx);
}
