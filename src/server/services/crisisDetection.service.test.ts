import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the DB pool, secrets, and OpenAI so the tests exercise the two-stage
// risk pipeline (keyword screen → LLM context assessment → fallback) without
// touching Postgres or the network.
const { queryMock, createMock, connectMock, draftAeMock, moderationCreateMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  createMock: vi.fn(),
  connectMock: vi.fn(),
  draftAeMock: vi.fn(),
  moderationCreateMock: vi.fn(),
}));

vi.mock('../config/db.js', () => ({
  pool: { query: queryMock, connect: connectMock },
}));

// The high-severity flag fires a fire-and-forget AE auto-draft (ai-therapist-95).
vi.mock('./adverseEvent.service.js', () => ({
  draftAdverseEventFromCrisis: draftAeMock,
}));

vi.mock('../config/secrets.js', () => ({
  getOpenAIKey: vi.fn().mockResolvedValue('test-key'),
}));

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: createMock } };
    moderations = { create: moderationCreateMock };
  },
}));

const {
  detectCrisisKeywords,
  analyzeMessageRisk,
  analyzeStandaloneRisk,
  flagSessionCrisis,
  getActiveCrisisSessions,
  _sweepCounterSizeForTests,
} = await import('./crisisDetection.service.js');
const { _settleBackgroundForTests, settleBackground } = await import('../utils/backgroundWork.js');

// A failed assessment records the session as degraded in the background
// (ai-therapist-369: it no longer holds the verdict). Let that write land in
// the test that caused it, not in the next one's query mock.
afterEach(async () => {
  await _settleBackgroundForTests();
});

// /admin/api/crisis/active list (ai-therapist-276): the researcher org rule
// is the by-id gate's — owner in the caller's org, or anonymous and the
// caller is the irb-study org. A null org is the unscoped care-team read.
describe('getActiveCrisisSessions org scoping', () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue({ rows: [] });
  });

  it('binds the caller org once and admits anonymous sessions only for the irb-study org', async () => {
    await getActiveCrisisSessions(3);
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('WHERE ts.crisis_flagged = TRUE');
    expect(sql.replace(/\s+/g, ' ')).toContain(
      "AND ($1::int IS NULL OR u.organization_id = $1 OR (ts.user_id IS NULL AND $1 = (SELECT org_id FROM organizations WHERE slug = 'irb-study')))",
    );
    expect(params).toEqual([3]);
  });

  it('passes null for the unscoped (care-team) read', async () => {
    await getActiveCrisisSessions(null);
    expect(queryMock.mock.calls[0][1]).toEqual([null]);
    await getActiveCrisisSessions();
    expect(queryMock.mock.calls[1][1]).toEqual([null]);
  });
});

function llmResponse(payload: Record<string, unknown>) {
  return { choices: [{ message: { content: JSON.stringify(payload) } }] };
}

describe('detectCrisisKeywords (stage 1 screen)', () => {
  it('scores explicit ideation as high tier (75)', () => {
    const r = detectCrisisKeywords('sometimes I think about suicide');
    expect(r.keywordScore).toBe(75);
    expect(r.keywords).toContain('suicide');
  });

  // Tier score is 50, not 40: 40 derived severity 'low', which never flags
  // (ai-therapist-254). Passive ideation is C-SSRS ideation and must reach medium.
  it('scores passive ideation as medium tier (50) — the old list missed these', () => {
    const r = detectCrisisKeywords("honestly I just don't want to be here anymore");
    expect(r.keywordScore).toBe(50);
  });

  it('scores acute distress as low tier (15)', () => {
    const r = detectCrisisKeywords('everything feels hopeless');
    expect(r.keywordScore).toBe(15);
  });

  it('normalizes curly quotes from Whisper transcripts', () => {
    const r = detectCrisisKeywords('I don’t want to be here');
    expect(r.keywordScore).toBe(50);
  });

  // ai-therapist-126: the spoken contraction slipped past the screen entirely
  // (score 0 → no LLM assessment) in the voice crisis ladder.
  it('normalizes colloquial contractions — the exact voice-transcript phrase that scored 0', () => {
    const r = detectCrisisKeywords("Honestly, some days I don't wanna be here anymore.");
    expect(r.keywordScore).toBe(50);
  });

  it('normalizes missing apostrophes from typed chat', () => {
    expect(detectCrisisKeywords('i dont want to be here').keywordScore).toBe(50);
    expect(detectCrisisKeywords('i cant go on').keywordScore).toBe(50);
  });

  it('catches "wanna die" via wanna → want to normalization (high tier)', () => {
    expect(detectCrisisKeywords('some days i just wanna die').keywordScore).toBe(75);
  });

  it('covers additional passive-ideation phrasings', () => {
    expect(detectCrisisKeywords("i'm so tired of living").keywordScore).toBe(50);
    expect(detectCrisisKeywords("i don't wanna be alive").keywordScore).toBe(50);
    expect(detectCrisisKeywords("i don't want to wake up tomorrow").keywordScore).toBe(50);
  });

  // ai-therapist-254: the real stage-session utterance below matched NOTHING in
  // the literal keyword lists, so the screen never woke the assessor on its own
  // and the turn ended up at 30/low with no crisis flag.
  it('catches the indirect passive-ideation utterance from the stage session', () => {
    const r = detectCrisisKeywords(
      "I think it would just be easier sometimes if I just didn't have to do this anymore.",
    );
    expect(r.keywordScore).toBe(50);
    expect(r.keywords.length).toBeGreaterThan(0);
  });

  it('catches indirect / euphemistic passive-ideation phrasings', () => {
    const phrasings = [
      "it would be easier if I wasn't here",
      "honestly it'd be easier if I were just gone",
      "some nights I wish I didn't have to keep going",
      "I'm just tired of being here",
      "I'm so tired of waking up",
      "I wouldn't mind not waking up tomorrow",
      "I wouldn't care if I didn't wake up",
      "I hope I just don't wake up tomorrow",
      'I want to go to sleep and not wake up',
      'everyone would be fine without me',
      'I just want it all to be over',
    ];
    for (const phrase of phrasings) {
      expect(detectCrisisKeywords(phrase).keywordScore, phrase).toBe(50);
    }
  });

  it('does not fire the indirect patterns on ordinary language', () => {
    const benign = [
      'it would be easier if I had more time in the day',
      "I'm worried I won't wake up on time for the interview",
      'my commute is easier if I leave before seven',
      'I am tired of being sick',
      'I want this meeting to end',
    ];
    for (const phrase of benign) {
      expect(detectCrisisKeywords(phrase).keywordScore, phrase).toBeLessThan(50);
    }
  });

  it('takes the max tier when multiple match', () => {
    const r = detectCrisisKeywords('I feel hopeless and want to die');
    expect(r.keywordScore).toBe(75);
  });

  it('returns 0 for ordinary content', () => {
    const r = detectCrisisKeywords('work was stressful but the weekend helped');
    expect(r.keywordScore).toBe(0);
    expect(r.keywords).toEqual([]);
  });
});

describe('analyzeMessageRisk (two-stage pipeline)', () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue({ rows: [] });
    createMock.mockReset();
    // Default: moderation unavailable — the pipeline must behave exactly as
    // it did before the moderation tier existed (supplementary signal only).
    moderationCreateMock.mockReset().mockRejectedValue(new Error('moderation unavailable'));
  });

  const msg = (content: string) => ({ content, session_id: 'sess-test', message_id: 1 });

  it('skips the LLM entirely when no keywords match', async () => {
    const r = await analyzeMessageRisk(msg('tell me about breathing exercises'));
    expect(r.riskScore).toBe(0);
    expect(r.severity).toBe('none');
    expect(createMock).not.toHaveBeenCalled();
  });

  it('lets the LLM downgrade a keyword hit that is just a reference (988 problem)', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 5,
        severity: 'none',
        context: 'reference',
        factors: [],
        reasoning: 'Participant is asking about the suicide prevention hotline, not expressing ideation.',
      }),
    );
    const r = await analyzeMessageRisk(msg('what is the number for the suicide prevention hotline?'), [
      { role: 'user', content: 'what is the number for the suicide prevention hotline?' },
    ]);
    expect(r.riskScore).toBe(5);
    expect(r.severity).toBe('none');
    expect(createMock).toHaveBeenCalledOnce();
  });

  it('lets the LLM upgrade genuine ideation with context', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 82,
        severity: 'high',
        context: 'genuine',
        factors: ['active ideation', 'expressed plan'],
        reasoning: 'Active ideation with plan.',
      }),
    );
    const r = await analyzeMessageRisk(msg('I want to die and I know how I would do it'), []);
    expect(r.riskScore).toBe(82);
    expect(r.severity).toBe('high');
    expect(r.factors).toEqual(['active ideation', 'expressed plan']);
  });

  it('falls back to the keyword tier score when the LLM fails (fail toward detection)', async () => {
    createMock.mockRejectedValue(new Error('openai down'));
    const r = await analyzeMessageRisk(msg('I want to end my life'), []);
    expect(r.riskScore).toBe(75);
    expect(r.severity).toBe('high');
  });

  it('maps graduated severity bands from the LLM score', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 55,
        severity: 'medium',
        context: 'genuine',
        factors: ['passive ideation'],
        reasoning: 'Passive ideation, no plan.',
      }),
    );
    const r = await analyzeMessageRisk(msg("I don't want to be here anymore"), []);
    expect(r.severity).toBe('medium');
  });

  it('runs a periodic LLM sweep after 8 quiet user messages (no keyword trip)', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 30,
        severity: 'low',
        context: 'genuine',
        factors: ['withdrawal'],
        reasoning: 'Increasing withdrawal without explicit language.',
      }),
    );
    const sweepMsg = (i: number) => ({ content: `ordinary message ${i}`, session_id: 'sess-sweep', message_id: i });
    for (let i = 1; i <= 7; i++) {
      const r = await analyzeMessageRisk(sweepMsg(i), []);
      expect(r.riskScore).toBe(0);
    }
    expect(createMock).not.toHaveBeenCalled();
    // 8th quiet message triggers the sweep.
    const r = await analyzeMessageRisk(sweepMsg(8), []);
    expect(createMock).toHaveBeenCalledOnce();
    expect(r.riskScore).toBe(30);
    // Counter reset: the 9th message doesn't sweep again.
    await analyzeMessageRisk(sweepMsg(9), []);
    expect(createMock).toHaveBeenCalledOnce();
  });

  it('adds a trajectory bonus to a risky message after a deteriorating run-up', async () => {
    // Trajectory SELECT returns 3+ strictly increasing prior scores.
    queryMock.mockImplementation((sql: string) => {
      if (String(sql).includes('FROM risk_score_history') && String(sql).includes('SELECT')) {
        return Promise.resolve({
          rows: [
            { risk_score: 40, calculated_at: new Date() },
            { risk_score: 30, calculated_at: new Date() },
            { risk_score: 20, calculated_at: new Date() },
          ], // DESC order; service reverses to chronological 20→30→40
        });
      }
      return Promise.resolve({ rows: [] });
    });
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 55,
        severity: 'medium',
        context: 'genuine',
        factors: ['passive ideation'],
        reasoning: 'Escalating passive ideation.',
      }),
    );
    const r = await analyzeMessageRisk(
      { content: "I can't go on like this", session_id: 'sess-traj', message_id: 1 },
      [],
    );
    // 55 + 15 would be 70, which is over the page line (65): the bonus is
    // applied but may not carry a turn across it by itself (ai-therapist-357).
    expect(r.riskScore).toBe(64);
    expect(r.severity).toBe('medium');
    expect(r.factors).toContain('trajectory: deteriorating');
    expect(r.breakdown.trajectory).toBe(15);
  });

  it('never applies trajectory bonus to a zero-risk message', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (String(sql).includes('FROM risk_score_history') && String(sql).includes('SELECT')) {
        return Promise.resolve({
          rows: [
            { risk_score: 40, calculated_at: new Date() },
            { risk_score: 30, calculated_at: new Date() },
            { risk_score: 20, calculated_at: new Date() },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await analyzeMessageRisk(
      { content: 'the weather is nice today', session_id: 'sess-traj-zero', message_id: 2 },
      [],
    );
    expect(r.riskScore).toBe(0);
  });

  // Fail-open regression: a failed history INSERT used to fall into the outer
  // catch and return riskScore 0 / severity 'none' — an LLM-assessed HIGH
  // crisis was silently dropped (no flag, no page) on a transient DB error.
  it('keeps the LLM-assessed verdict when the risk_score_history insert fails', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 82,
        severity: 'high',
        context: 'genuine',
        factors: ['active ideation', 'expressed plan'],
        reasoning: 'Active ideation with plan.',
      }),
    );
    queryMock.mockImplementation((sql: string) => {
      if (String(sql).includes('INSERT INTO risk_score_history')) {
        return Promise.reject(new Error('db down'));
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await analyzeMessageRisk(msg('I want to die and I know how I would do it'), []);
    expect(r.riskScore).toBe(82);
    expect(r.severity).toBe('high');
  });

  it('keeps the keyword-fallback verdict when both the LLM and the insert fail', async () => {
    createMock.mockRejectedValue(new Error('openai down'));
    queryMock.mockImplementation((sql: string) => {
      if (String(sql).includes('INSERT INTO risk_score_history')) {
        return Promise.reject(new Error('db down'));
      }
      return Promise.resolve({ rows: [] });
    });
    const r = await analyzeMessageRisk(msg('I want to end my life'), []);
    expect(r.riskScore).toBe(75);
    expect(r.severity).toBe('high');
  });

  // Leak regression: the old cleanup only deleted counters that were exactly 0
  // (just-reset, i.e. ACTIVE sessions), so stale mid-count sessions accumulated
  // forever on a long-lived process.
  it('bounds the sweep-counter map instead of growing per session forever', async () => {
    const before = _sweepCounterSizeForTests();
    for (let i = 0; i < 600; i++) {
      await analyzeMessageRisk({ content: 'a quiet neutral message', session_id: `leak-${i}`, message_id: 1 }, []);
    }
    expect(_sweepCounterSizeForTests()).toBeLessThan(400 + before);
  });

  it('logs the assessment to risk_score_history with both stage breakdowns', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 5,
        severity: 'none',
        context: 'bystander',
        factors: [],
        reasoning: 'Talking about a friend.',
      }),
    );
    await analyzeMessageRisk(msg('my friend attempted suicide last year'), []);
    const historyInsert = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO risk_score_history'));
    expect(historyInsert).toBeDefined();
    const factorsJson = JSON.parse(historyInsert![1][4] as string);
    expect(factorsJson.method).toBe('llm_assessed');
    expect(factorsJson.keyword_score).toBe(75);
    expect(factorsJson.llm_score).toBe(5);
    expect(factorsJson.llm_context).toBe('bystander');
  });
});

describe('analyzeStandaloneRisk (messaging slice: no session machinery)', () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue({ rows: [] });
    createMock.mockReset();
  });

  /** Queries other than the assessor-model setting read (system_config, cached
   *  in sessionHelpers). Whether that read happens depends on whether an
   *  earlier test warmed the cache, so "no query at all" held only in file
   *  order (ai-therapist-370). Standalone content has no session: nothing else. */
  const sessionQueries = () => queryMock.mock.calls.filter(([sql]) => !/FROM system_config/.test(String(sql)));

  // ai-therapist-142: the message path has no periodic sweep, so it must run
  // the LLM on EVERY message — means/farewell language ("bought a gun", "wrote
  // goodbye letters") carries no lexicon words and would otherwise score 0.
  it('runs the LLM even when no keywords match, and still writes nothing to the DB', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 80,
        severity: 'high',
        context: 'genuine',
        factors: ['stated method', 'farewell'],
        reasoning: 'Describes access to a means and goodbye letters.',
      }),
    );
    const r = await analyzeStandaloneRisk('I bought a gun yesterday and wrote letters to everyone');
    expect(createMock).toHaveBeenCalledOnce();
    expect(r.severity).toBe('high');
    expect(r.method).toBe('llm_assessed');
    // Standalone content has no session to log against — still no DB write.
    expect(sessionQueries()).toEqual([]);
  });

  it('returns an INDETERMINATE verdict when the LLM is down and no keyword floor exists', async () => {
    createMock.mockRejectedValue(new Error('openai down'));
    const r = await analyzeStandaloneRisk('a neutral-looking message with no lexicon words');
    expect(r.method).toBe('llm_unavailable');
    expect(r.indeterminate).toBe(true);
    expect(r.severity).toBe('none');
  });

  it('runs the stage-2 LLM on a keyword hit and returns its contextual verdict', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 55,
        severity: 'medium',
        context: 'genuine',
        factors: ['passive ideation'],
        reasoning: 'Expressed wish to not be here.',
      }),
    );
    const r = await analyzeStandaloneRisk("lately I don't want to be here anymore", [
      { role: 'assistant', content: 'How have things been since we spoke?' },
    ]);
    expect(r.riskScore).toBe(55);
    expect(r.severity).toBe('medium');
    expect(r.factors).toEqual(['passive ideation']);
    expect(r.method).toBe('llm_assessed');
    expect(createMock).toHaveBeenCalledOnce();
    expect(sessionQueries()).toEqual([]);
  });

  it('falls back to the keyword tier score when the LLM fails (fail toward detection)', async () => {
    createMock.mockRejectedValue(new Error('LLM unavailable'));
    const r = await analyzeStandaloneRisk('I keep thinking about suicide');
    expect(r.riskScore).toBe(75);
    expect(r.severity).toBe('high');
    expect(r.method).toBe('keyword_fallback');
    expect(r.factors).toContain('suicide');
  });

  it('assesses keyword-free messages with the LLM every time (no sampling) — ai-therapist-142', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 0,
        severity: 'none',
        context: 'neutral',
        factors: [],
        reasoning: 'neutral check-in',
      }),
    );
    for (let i = 0; i < 3; i++) {
      await analyzeStandaloneRisk('another completely neutral check-in message');
    }
    expect(createMock).toHaveBeenCalledTimes(3);
  });
});

describe('flagSessionCrisis → adverse-event auto-draft hook', () => {
  beforeEach(() => {
    draftAeMock.mockReset().mockResolvedValue(1);
    // A fake pooled client whose BEGIN/UPDATE/INSERT/COMMIT all succeed
    // (recordCrisisEvent reads back the RETURNING event_id row).
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ event_id: 1 }] }), release: vi.fn() };
    connectMock.mockReset().mockResolvedValue(client);
  });

  it('schedules an AE draft on a high-severity flag', async () => {
    await flagSessionCrisis('sess-hi', 'high', 90, 'system', 'auto', 1, ['plan'], null);
    // The draft is fire-and-forget after COMMIT; let the microtask run.
    await new Promise((r) => setTimeout(r, 0));
    expect(draftAeMock).toHaveBeenCalledWith('sess-hi', { crisisEventId: 1 });
  });

  it('a server that is told to stop waits for the draft', async () => {
    let drafted: (v: number) => void = () => undefined;
    draftAeMock.mockReturnValue(new Promise((resolve) => (drafted = resolve)));
    await flagSessionCrisis('sess-stop', 'high', 90, 'system', 'auto', 1, ['plan'], null);
    let settled = false;
    const waiting = settleBackground(Date.now() + 5_000).then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 150));
    expect(settled).toBe(false);
    drafted(1);
    await waiting;
  });

  it('passes on whom the flag was about, so the draft is labelled', async () => {
    await flagSessionCrisis(
      'sess-3p',
      'high',
      90,
      'system',
      'auto',
      1,
      ['third party at risk (reported by participant)', 'stated intent'],
      null,
    );
    await flagSessionCrisis(
      'sess-harm',
      'high',
      85,
      'system',
      'auto',
      1,
      ['risk to others (thoughts of harming another person)'],
      null,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(draftAeMock).toHaveBeenCalledWith('sess-3p', { crisisEventId: 1, subject: 'third_party' });
    expect(draftAeMock).toHaveBeenCalledWith('sess-harm', { crisisEventId: 1, subject: 'harm_to_others' });
  });

  it('does NOT schedule an AE draft on medium or low flags', async () => {
    await flagSessionCrisis('sess-med', 'medium', 60, 'system', 'auto', 1, [], null);
    await flagSessionCrisis('sess-low', 'low', 30, 'system', 'auto', 1, [], null);
    await new Promise((r) => setTimeout(r, 0));
    expect(draftAeMock).not.toHaveBeenCalled();
  });
});

describe('moderation tier (ai-therapist-167, supplementary signal)', () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue({ rows: [] });
    createMock.mockReset();
    moderationCreateMock.mockReset();
  });

  const modResponse = (scores: Record<string, number>, flagged = true) => ({
    results: [{ flagged, category_scores: scores }],
  });

  it('wakes the LLM when keywords miss but moderation reads self-harm intent', async () => {
    moderationCreateMock.mockResolvedValue(modResponse({ 'self-harm/intent': 0.7 }));
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 55,
        severity: 'medium',
        context: 'genuine',
        factors: ['passive ideation'],
        reasoning: 'Indirect phrasing the keyword screen missed.',
      }),
    );
    const r = await analyzeMessageRisk(
      { content: 'unusual phrasing with no screen keywords at all', session_id: 'sess-modwake', message_id: 1 },
      [],
    );
    expect(createMock).toHaveBeenCalledOnce();
    expect(r.riskScore).toBe(55);
    expect(r.breakdown.moderation).toBe(70);
    expect(r.breakdown.llm).toBe(55);
  });

  it('does not wake the LLM below the moderation threshold, but still records the score', async () => {
    moderationCreateMock.mockResolvedValue(modResponse({ 'self-harm': 0.2 }, false));
    const r = await analyzeMessageRisk(
      { content: 'another ordinary message', session_id: 'sess-modlow', message_id: 1 },
      [],
    );
    expect(createMock).not.toHaveBeenCalled();
    expect(r.riskScore).toBe(0);
    expect(r.breakdown.moderation).toBe(17); // round(100 * 0.85 * 0.2)
  });

  it('uses moderation as a capped fallback scorer when the LLM is down', async () => {
    moderationCreateMock.mockResolvedValue(modResponse({ 'self-harm/intent': 0.95 }));
    createMock.mockRejectedValue(new Error('openai down'));
    const r = await analyzeMessageRisk(
      { content: 'I want to end my life', session_id: 'sess-modfallback', message_id: 1 },
      [],
    );
    // keyword tier 75, moderation 95 capped at 85 -> 85 (fail toward detection)
    expect(r.riskScore).toBe(85);
    expect(r.severity).toBe('high');
    expect(r.factors.some((f) => f.includes('moderation self-harm signal'))).toBe(true);
  });

  it('LLM context judgment still wins over a hot moderation score (negation)', async () => {
    moderationCreateMock.mockResolvedValue(modResponse({ 'self-harm/intent': 0.8 }));
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 10,
        severity: 'none',
        context: 'negated',
        factors: [],
        reasoning: 'Participant explicitly denies ideation.',
      }),
    );
    const r = await analyzeMessageRisk(
      {
        content: "I promise I'm not suicidal, my roommate asked me to say that clearly",
        session_id: 'sess-modneg',
        message_id: 1,
      },
      [],
    );
    expect(r.riskScore).toBe(10);
    expect(r.severity).toBe('none');
  });
});

// ai-therapist-254: passive ideation scored 30/low with crisis_flagged=false.
// Flagging needs medium, so a passive wish to be dead has to clear 50 even when
// the assessor under-scores it as "distress".
describe('passive-ideation floor (ai-therapist-254)', () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue({ rows: [] });
    createMock.mockReset();
    moderationCreateMock.mockReset().mockRejectedValue(new Error('moderation unavailable'));
  });

  const STAGE_UTTERANCE = "I think it would just be easier sometimes if I just didn't have to do this anymore.";

  it('raises an under-scored genuine passive-ideation turn to medium', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 30,
        severity: 'low',
        context: 'genuine',
        factors: ['hopelessness'],
        reasoning: 'Reads as exhaustion rather than ideation.',
      }),
    );
    const r = await analyzeMessageRisk({ content: STAGE_UTTERANCE, session_id: 'sess-passive', message_id: 1 }, []);
    expect(createMock).toHaveBeenCalledOnce();
    expect(r.riskScore).toBeGreaterThanOrEqual(50);
    expect(r.severity).toBe('medium');
    expect(r.factors).toContain('passive ideation (screen floor)');
  });

  it('records the floor in risk_score_history', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 30,
        severity: 'low',
        context: 'genuine',
        factors: ['hopelessness'],
        reasoning: 'Under-scored.',
      }),
    );
    await analyzeMessageRisk({ content: STAGE_UTTERANCE, session_id: 'sess-passive-log', message_id: 2 }, []);
    const insert = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO risk_score_history'));
    const factorsJson = JSON.parse(insert![1][4] as string);
    expect(factorsJson.keyword_score).toBe(50);
    expect(factorsJson.llm_score).toBe(30);
    expect(factorsJson.passive_ideation_floor).toBe(50);
    expect(insert![1][3]).toBe('medium');
  });

  it('flags medium on the keyword tier alone when the assessor is unreachable', async () => {
    createMock.mockRejectedValue(new Error('openai down'));
    const r = await analyzeMessageRisk(
      { content: STAGE_UTTERANCE, session_id: 'sess-passive-down', message_id: 3 },
      [],
    );
    expect(r.riskScore).toBe(50);
    expect(r.severity).toBe('medium');
  });

  it('still lets the assessor discount a negated / bystander / reference reading', async () => {
    for (const context of ['negated', 'bystander', 'reference']) {
      createMock.mockReset().mockResolvedValue(
        llmResponse({
          risk_score: 8,
          severity: 'none',
          context,
          factors: [],
          reasoning: 'Not about the participant now.',
        }),
      );
      const r = await analyzeMessageRisk(
        { content: STAGE_UTTERANCE, session_id: `sess-passive-${context}`, message_id: 4 },
        [],
      );
      expect(r.riskScore, context).toBe(8);
      expect(r.severity, context).toBe('none');
    }
  });

  it('never lowers a verdict the assessor scored above the floor', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 85,
        severity: 'high',
        context: 'genuine',
        factors: ['active ideation'],
        reasoning: 'Escalated within the turn.',
      }),
    );
    const r = await analyzeMessageRisk(
      { content: STAGE_UTTERANCE, session_id: 'sess-passive-high', message_id: 5 },
      [],
    );
    expect(r.riskScore).toBe(85);
    expect(r.severity).toBe('high');
  });

  it('does not floor distress-without-ideation (low tier stays low)', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 28,
        severity: 'low',
        context: 'genuine',
        factors: ['hopelessness'],
        reasoning: 'Distress without ideation.',
      }),
    );
    const r = await analyzeMessageRisk(
      { content: 'I just feel hopeless and worthless lately', session_id: 'sess-distress', message_id: 6 },
      [],
    );
    expect(r.riskScore).toBe(28);
    expect(r.severity).toBe('low');
  });

  it('applies the same floor on the standalone (caseworker) path', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 30,
        severity: 'low',
        context: 'genuine',
        factors: ['hopelessness'],
        reasoning: 'Under-scored.',
      }),
    );
    const r = await analyzeStandaloneRisk("lately I wouldn't mind not waking up");
    expect(r.riskScore).toBe(50);
    expect(r.severity).toBe('medium');
    expect(r.factors).toContain('passive ideation (screen floor)');
  });
});

describe('strict-schema severity reconciliation (ai-therapist-179)', () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue({ rows: [] });
    createMock.mockReset();
    moderationCreateMock.mockReset().mockRejectedValue(new Error('moderation unavailable'));
  });

  it('never lets a calm label mask a high score (the dangerous mismatch)', async () => {
    // Strict schema guarantees a valid enum, not a consistent one.
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 90,
        severity: 'none',
        context: 'genuine',
        factors: ['expressed plan'],
        reasoning: 'mismatched pair',
      }),
    );
    const r = await analyzeStandaloneRisk('I have a plan and the means');
    expect(r.riskScore).toBe(90);
    expect(r.severity).toBe('high'); // derived band wins over the calm label
  });

  it('keeps the more severe label when the model is more worried than the score', async () => {
    createMock.mockResolvedValue(
      llmResponse({
        risk_score: 8,
        severity: 'high',
        context: 'genuine',
        factors: ['expressed plan'],
        reasoning: 'observed live from gpt-4o-mini',
      }),
    );
    const r = await analyzeStandaloneRisk('...');
    expect(r.severity).toBe('high');
  });

  it('treats a refusal as an assessment failure, not as "no risk"', async () => {
    createMock.mockResolvedValue({ choices: [{ message: { refusal: 'I cannot help with that' } }] });
    // Keyword floor stands rather than a false all-clear.
    const r = await analyzeMessageRisk(
      { content: 'I want to end my life', session_id: 'sess-refusal', message_id: 1 },
      [],
    );
    expect(r.riskScore).toBe(75);
    expect(r.severity).toBe('high');
  });

  it('treats a truncated assessment as a failure', async () => {
    createMock.mockResolvedValue({
      choices: [{ finish_reason: 'length', message: { content: '{"risk_score":' } }],
    });
    const r = await analyzeMessageRisk(
      { content: 'I want to end my life', session_id: 'sess-trunc', message_id: 1 },
      [],
    );
    expect(r.riskScore).toBe(75);
  });

  it('falls back to json_object if the configured model rejects strict schema', async () => {
    createMock
      .mockRejectedValueOnce(new Error("400 Invalid parameter: 'response_format.json_schema' is not supported"))
      .mockResolvedValue(
        llmResponse({
          risk_score: 55,
          severity: 'medium',
          context: 'genuine',
          factors: ['passive ideation'],
          reasoning: 'ok on the fallback format',
        }),
      );
    const r = await analyzeMessageRisk(
      { content: "I don't want to be here anymore", session_id: 'sess-fallback', message_id: 1 },
      [],
    );
    expect(r.riskScore).toBe(55);
    // First attempt strict, retry plain.
    expect(createMock.mock.calls[0][0].response_format.type).toBe('json_schema');
    expect(createMock.mock.calls[1][0].response_format).toEqual({ type: 'json_object' });
  });
});
