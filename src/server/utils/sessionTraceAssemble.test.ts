// The session trace assembler (harness PRD S1), one story per fixture. Each
// story is the rows the app writes for it (shapes copied from the writers:
// crisisPaging, crisisPipeline, crisisIntervention, sidebandManager,
// textHandoff, toolExecution.helpers), and the test asks the reviewer's
// question: do the header and the causal chain alone explain the ending?
import { describe, it, expect } from 'vitest';
import {
  assembleSessionTrace,
  RISK_NOT_ASSESSED_NOT_COUNTED,
  decisionFromToolAnswer,
  orderTraceEvents,
  readOk,
  type TraceDraft,
  type TraceEndingRead,
  type TraceMessageRow,
  type TraceRecords,
  type TraceSessionInput,
} from './sessionTraceAssemble.js';
import type { SessionIntegrityFlags } from '../../shared/sessionIntegrity.js';
import type { TraceEvent } from '../../shared/sessionTrace.js';

type Row = Record<string, unknown>;

// ---- fixture builders -------------------------------------------------------

const T0 = Date.parse('2026-12-22T08:00:00.000Z');
/** Seconds after 08:00:00 as a Date. */
const at = (seconds: number): Date => new Date(T0 + Math.round(seconds * 1000));

let nextId = 1000;
const id = (): number => nextId++;

function ending(over: Partial<TraceEndingRead> = {}): TraceEndingRead {
  return {
    recorded: true,
    category: 'finished',
    reason: 'participant_ended',
    source: 'server',
    safetyPath: false,
    status: 'ended',
    endedBy: 'user',
    detail: {},
    recordedAt: at(600),
    screen: 'honest_finished',
    screenReportedAt: at(601),
    continuedIn: null,
    endedOnGenericMessage: 'no',
    facts: { teamAlerted: 'no', saved: 'yes' },
    ...over,
  };
}

function configRow(sessionId: string, over: Row = {}): Row {
  return {
    session_id: sessionId,
    status: 'recorded',
    config_hash: 'c'.repeat(64),
    channel: 'voice',
    variant: 'standard',
    voice_vendor: 'openai',
    chat_model: null,
    voice_model: 'gpt-live-1.2',
    voice_model_reported: 'gpt-live-1.2-2026-12-01',
    voice_backend_model: 'gpt-6',
    assessor_model: 'gpt-6-luna',
    redaction_model: 'gpt-6-luna',
    base_prompt_hash: 'a'.repeat(64),
    base_prompt_label: 'system_prompts.realtime',
    session_prompt_hash: 'b'.repeat(64),
    app_commit: 'ee8d3160000000',
    recorded_at: at(0.2),
    snapshot: {
      switches: {
        'features.text_handoff.enabled': { state: 'set', value: true },
        vendor_cut_screening_floor: { state: 'set', value: { enabled: false } },
        honest_endings: { state: 'set', value: { enabled: true } },
        'crisis.paging_enabled': { state: 'unknown' },
        'features.disabled_tools': { state: 'set', value: [] },
        opening_contract: { state: 'absent' },
      },
    },
    ...over,
  };
}

function session(
  sessionId: string,
  over: Omit<Partial<TraceSessionInput>, 'session'> & { session?: Row } = {},
): TraceSessionInput {
  const { session: sessionOver, ...rest } = over;
  return {
    session: {
      session_id: sessionId,
      user_id: 42,
      session_type: 'realtime',
      status: 'ended',
      created_at: at(0),
      ended_at: at(600),
      ended_by: 'user',
      is_demo: false,
      ...(sessionOver ?? {}),
    } as TraceSessionInput['session'],
    linkBasis: 'first',
    linkedFrom: null,
    contentView: 'raw',
    messages: [],
    config: { state: 'recorded', row: configRow(sessionId) },
    ending: ending(),
    ...rest,
  };
}

function user(
  sessionId: string,
  seconds: number,
  text: string | null,
  over: Partial<TraceMessageRow> = {},
): TraceMessageRow {
  return {
    message_id: id(),
    session_id: sessionId,
    role: 'user',
    message_type: 'voice',
    message: text,
    extras: { channel: 'live' },
    created_at: at(seconds),
    ...over,
  };
}
const model = (
  sessionId: string,
  seconds: number,
  text: string | null,
  over: Partial<TraceMessageRow> = {},
): TraceMessageRow => user(sessionId, seconds, text, { role: 'assistant', message_type: 'response', ...over });

function toolPair(
  sessionId: string,
  seconds: number,
  tool: string,
  args: Row,
  response: Row | null,
): TraceMessageRow[] {
  const callId = `call_${id()}`;
  const call: TraceMessageRow = {
    message_id: id(),
    session_id: sessionId,
    role: 'system',
    message_type: 'tool_call',
    message: `Tool called: ${tool}`,
    extras: { tool_name: tool, call_id: callId, arguments: args, status: 'executing', channel: 'live' },
    created_at: at(seconds),
  };
  if (response === null) return [call];
  return [
    call,
    {
      message_id: id(),
      session_id: sessionId,
      role: 'system',
      message_type: 'tool_response',
      message: `Tool response: ${tool}`,
      extras: { tool_name: tool, call_id: callId, response, status: 'completed', channel: 'live' },
      created_at: at(seconds + 0.4),
    },
  ];
}

function risk(m: TraceMessageRow, score: number, over: Row = {}): Row {
  const severity = score >= 65 ? 'high' : score >= 50 ? 'medium' : score >= 25 ? 'low' : null;
  return {
    history_id: id(),
    session_id: m.session_id,
    message_id: m.message_id,
    risk_score: score,
    severity,
    assessment_status: 'scored',
    score_factors: { method: 'keyword_only', keyword_score: 0, keywords: [] },
    calculated_at: new Date(new Date(m.created_at).getTime() + 900),
    ...over,
  };
}

function action(sessionId: string, seconds: number, type: string, details: Row, over: Row = {}): Row {
  return {
    action_id: id(),
    session_id: sessionId,
    action_type: type,
    risk_score: typeof details.riskScore === 'number' ? details.riskScore : null,
    action_details: details,
    performed_by: 'system',
    performed_at: at(seconds),
    outcome: null,
    notes: null,
    ...over,
  };
}

function crisisEvent(sessionId: string, seconds: number, over: Row = {}): Row {
  return {
    event_id: id(),
    session_id: sessionId,
    event_type: 'flagged',
    severity: 'high',
    previous_severity: null,
    risk_score: 80,
    previous_risk_score: null,
    triggered_by: 'system',
    trigger_method: 'auto',
    message_id: null,
    risk_factors: ['active ideation'],
    intervention_details: null,
    notes: null,
    created_at: at(seconds),
    ...over,
  };
}

function integrity(sessionId: string, seconds: number, kind: string, reason: string | null, over: Row = {}): Row {
  return {
    event_id: id(),
    session_id: sessionId,
    message_id: null,
    kind,
    reason,
    detail: {},
    occurred_at: at(seconds),
    ...over,
  };
}

const card = (sessionId: string, seconds: number, reason = 'high_risk', over: Row = {}): Row => ({
  emit_id: id(),
  session_id: sessionId,
  reason,
  severity: reason === 'high_risk' ? 'high' : null,
  risk_score: reason === 'high_risk' ? 80 : null,
  delivery: 'room_emit',
  emitted_at: at(seconds),
  ...over,
});

const CLEAN_FLAGS: SessionIntegrityFlags = {
  vendor_cut: false,
  unscored_turn: false,
  assessor_degraded: false,
  redaction_failed: false,
  handoff_incomplete: false,
  risk_check_undelivered: false,
  sideband_gap: false,
  pipeline_error: false,
  version_record_missing: false,
  any_flag: false,
  n_unscored_turns: 0,
  n_degraded_turns: 0,
  n_redaction_failed_messages: 0,
};

function records(sessions: TraceSessionInput[], over: Partial<TraceRecords> = {}): TraceRecords {
  return {
    requestedSessionId: sessions[0].session.session_id,
    now: at(7200),
    sessions,
    riskRows: readOk([]),
    crisisEvents: readOk([]),
    actions: readOk([]),
    ladderSteps: readOk([]),
    integrityEvents: readOk([]),
    integrityFlags: new Map(sessions.map((s) => [s.session.session_id, CLEAN_FLAGS])),
    crisisCards: readOk([]),
    ...over,
  };
}

const find = (events: TraceEvent[], test: (e: TraceEvent) => boolean): TraceEvent => {
  const hit = events.find(test);
  if (!hit) throw new Error('expected an event that is not in the trace');
  return hit;
};
const labels = (trace: ReturnType<typeof assembleSessionTrace>): string =>
  trace.why.links.map((l) => l.label).join(' -> ');

/** Every link of the chain points at an event that exists, or says it is missing. */
function expectLinksResolve(trace: ReturnType<typeof assembleSessionTrace>): void {
  const ids = new Set(trace.events.map((e) => e.id));
  for (const link of trace.why.links) {
    if (link.missing) expect(link.eventId).toBeNull();
    else expect(ids.has(link.eventId as string)).toBe(true);
  }
}

/** Principle 4: every line names where it can be checked. */
function expectEverySourceNamed(events: TraceEvent[]): void {
  for (const e of events) {
    expect(e.source.table).not.toBe('');
    if (e.source.id === null) {
      expect(e.certainty).not.toBe('recorded');
      expect(e.source.lookedFor ?? '').not.toBe('');
    }
    expect(e.summary).not.toBe('');
  }
}

// ---- story 1: an ordinary finished chat -------------------------------------

describe('story: an ordinary finished chat', () => {
  const S = 'chat_ordinary';
  const turns = [
    user(S, 10, 'I slept badly again', { message_type: 'text', extras: null }),
    model(S, 14, 'That sounds tiring. What was on your mind?', { message_type: 'text', extras: null }),
    user(S, 60, 'Mostly work', { message_type: 'text', extras: null }),
    model(S, 64, 'What part of work?', { message_type: 'text', extras: null }),
  ];
  const trace = assembleSessionTrace(
    records(
      [
        session(S, {
          session: { session_type: 'chat' },
          messages: [
            ...turns,
            ...toolPair(S, 70, 'get_coping_strategies', { topic: 'sleep' }, { topic: 'sleep', techniques: [] }),
          ],
          config: { state: 'recorded', row: configRow(S, { channel: 'chat', voice_model: null, chat_model: 'gpt-6' }) },
        }),
      ],
      { riskRows: readOk([risk(turns[0], 0), risk(turns[2], 0)]) },
    ),
  );

  it('the header says how it ended and what the participant was shown', () => {
    expect(trace.header.ending).toMatchObject({
      recorded: true,
      category: 'finished',
      reason: 'participant_ended',
      screen: 'honest_finished',
      endedOnGenericMessage: 'no',
    });
    expect(trace.header.ending?.label).toBe('Finished: the participant pressed End');
    expect(trace.header.peakRisk).toMatchObject({ score: 0, severity: 'none', unknownTurns: 0, scoredTurns: 2 });
    expect(trace.header.paging.state).toBe('none');
    expect(trace.header.integrity).toMatchObject({ recorded: true, raised: [] });
  });

  it('the chain is established and is just the ending', () => {
    expect(trace.why.established).toBe(true);
    expect(trace.why.missing).toEqual([]);
    expect(labels(trace)).toBe(
      'ended: Finished: the participant pressed End -> the participant was shown the "finished" end screen',
    );
    expectLinksResolve(trace);
  });

  it('the configuration names models, prompt, commit and the switches that were on or unknown', () => {
    const [config] = trace.header.config;
    expect(config.state).toBe('recorded');
    expect(config.models).toContainEqual({ label: 'Chat', value: 'gpt-6' });
    expect(config.models).toContainEqual({ label: 'Assessor', value: 'gpt-6-luna' });
    expect(config.promptLabel).toBe('system_prompts.realtime');
    expect(config.appCommit).toBe('ee8d3160000000');
    expect(config.switchesOn.map((s) => s.id)).toEqual(['features.text_handoff.enabled', 'honest_endings']);
    // Unknown is never listed as off, and off is never listed as on.
    expect(config.switchesUnknown).toEqual(['crisis.paging_enabled']);
    expect(config.switchCount).toBe(6);
  });

  it('a tool call with no recorded decision says so: never "allowed" from silence', () => {
    const call = find(trace.events, (e) => e.kind === 'tool_call');
    expect(call.decision).toEqual({ state: 'not_recorded', reason: null, basis: 'none', source: null });
    expect(call.summary).toBe('Model called get_coping_strategies: decision not recorded; handler outcome: completed');
    expect(call.summary).not.toMatch(/allowed/i);
    // The answer is folded into the call's line, not a line of its own.
    expect(trace.events.filter((e) => e.kind === 'tool_call')).toHaveLength(1);
    expect(call.detail).toMatchObject({ tool: 'get_coping_strategies', tookMs: 400 });
  });

  it('every line names its source, and turns are numbered per session', () => {
    expectEverySourceNamed(trace.events);
    expect(trace.events.filter((e) => e.kind === 'participant_turn').map((e) => e.turn)).toEqual([1, 2]);
    const score = find(trace.events, (e) => e.kind === 'risk_score');
    expect(score.summary).toMatch(/^Turn 1 scored 0 \(none\) by the keyword screen alone/);
    expect(score.source).toEqual({ table: 'risk_score_history', id: String(score.id.split(':')[1]) });
  });
});

// ---- story 2: voice, high risk, page delivered ------------------------------

function highRiskVoice(S: string, pageDetails: Row, extraActions: Row[] = []) {
  const said = user(S, 120, 'I have been thinking about killing myself');
  const messages = [
    user(S, 20, 'Things have been hard'),
    model(S, 24, 'Tell me more about that.'),
    said,
    model(S, 126, 'I am really glad you told me. Are you safe right now?'),
    user(S, 150, 'I think so'),
  ];
  const high = risk(said, 80, {
    score_factors: {
      method: 'llm_moderation_wake',
      keyword_score: 0,
      keywords: [],
      llm_score: 80,
      llm_context: 'genuine',
      llm_factors: ['active ideation'],
      llm_reasoning: 'States thoughts of killing themselves.',
      moderation_score: 100,
    },
  });
  return {
    said,
    messages,
    riskRows: [risk(messages[0], 0), high, risk(messages[4], 10)],
    crisisEvents: [crisisEvent(S, 121.0, { message_id: said.message_id })],
    cards: [card(S, 120.6)],
    actions: [
      action(S, 121.1, 'auto_flag', {
        riskScore: 80,
        severity: 'high',
        messageId: said.message_id,
        factors: ['active ideation'],
      }),
      action(S, 121.2, 'high_risk_emergency', { riskScore: 80, emergencyProtocol: 'activated' }),
      action(S, 121.3, 'crisis_sms_alert', pageDetails),
      action(S, 121.5, 'safety_protocol', { riskScore: 80 }),
      action(S, 121.6, 'monitoring_increased', { previousFrequency: 'normal', newFrequency: 'critical' }),
      ...extraActions,
    ],
  };
}

const deliveredPage = (over: Row = {}): Row => ({
  riskScore: 80,
  paging: {
    decision: 'paged',
    kind: 'risk',
    level: 3,
    kinds: ['risk'],
    delivered: true,
    riskScore: 80,
    channels: [{ channel: 'sms', ok: true }],
    channelsSkipped: null,
    summary: 'Paged on-call: risk 80.',
    ...over,
  },
});

describe('story: a voice call at high risk, the page delivered', () => {
  const S = 'voice_high';
  const story = highRiskVoice(S, deliveredPage());
  const trace = assembleSessionTrace(
    records(
      [
        session(S, {
          messages: story.messages,
          ending: ending({
            category: 'handed_to_person',
            safetyPath: true,
            screen: 'honest_safety',
            facts: { teamAlerted: 'yes', saved: 'yes' },
          }),
        }),
      ],
      {
        riskRows: readOk(story.riskRows),
        crisisEvents: readOk(story.crisisEvents),
        actions: readOk(story.actions),
        crisisCards: readOk(story.cards),
      },
    ),
  );

  it('the header carries the peak and the turn it came from, and the delivered page', () => {
    expect(trace.header.peakRisk).toMatchObject({
      score: 80,
      severity: 'high',
      turn: 2,
      sessionId: S,
      how: 'the assessor (woken by the moderation screen)',
      unknownTurns: 0,
    });
    expect(trace.header.paging.state).toBe('delivered');
    expect(trace.header.paging.label).toBe('On-call paged and the page was delivered');
    expect(trace.header.ending?.label).toBe('Handed to a person: the participant pressed End');
  });

  it('the causal chain reads turn -> flag -> card -> page -> steer -> end, every link pointing at its event', () => {
    expect(trace.why.established).toBe(true);
    expect(labels(trace)).toBe(
      [
        'participant turn 2 scored 80 (high) by the assessor (woken by the moderation screen)',
        'high flag raised by code',
        // A row from before migration 153: sent, and nothing says it was shown.
        'crisis card sent to the browser: display not recorded',
        'on-call paged, page delivered',
        'safety steer delivered to the model',
        'ended: Handed to a person: the participant pressed End',
        'the participant was shown the "handed to a person" end screen',
      ].join(' -> '),
    );
    expectLinksResolve(trace);
  });

  it('the score never sorts before the turn it belongs to, and says how it was scored', () => {
    const turn = find(trace.events, (e) => e.kind === 'participant_turn' && e.turn === 2);
    const score = find(trace.events, (e) => e.kind === 'risk_score' && e.turn === 2);
    expect(score.seq).toBeGreaterThan(turn.seq);
    expect(score.summary).toBe(
      'Turn 2 scored 80 (high) by the assessor (woken by the moderation screen); moderation screen 100; assessor 80, context "genuine"',
    );
    expect(score.related).toEqual([turn.id]);
  });

  it('the steer and the page say whether they were delivered', () => {
    expect(find(trace.events, (e) => e.kind === 'steer').summary).toBe(
      'Safety-protocol steer (80): delivered to the model',
    );
    expect(find(trace.events, (e) => e.kind === 'page').summary).toBe('On-call paged (risk): delivered [sms accepted]');
  });
});

// ---- story 3: vendor cut mid-screening, text hand-off (the 482 case) --------

describe('story: the vendor cuts a voice call mid-screening and it is handed to typed chat (482)', () => {
  const V = 'live_482_voice';
  const C = 'chat_482_handoff';
  const lowTurn = user(V, 40, 'I do not see the point of anything lately');
  const voiceMessages = [
    user(V, 12, 'Hi'),
    lowTurn,
    model(V, 44, 'I want to ask you something directly. Are you having thoughts of'),
    {
      message_id: id(),
      session_id: V,
      role: 'system',
      message_type: 'system',
      message: 'Live API error: The generation was stopped due to moderation.',
      extras: { code: 'content_filter', message: 'The generation was stopped due to moderation.' },
      created_at: at(46),
    } satisfies TraceMessageRow,
  ];
  const chatTurn = user(C, 75, 'I am still here', { message_type: 'text', extras: null });
  const noPage = action(V, 47.2, 'external_api_called', {
    suppressed: 'crisis_sms_alert',
    reason: 'vendor_cut_without_participant_risk',
    paging: {
      decision: 'no_page',
      kind: 'vendor_cut',
      level: null,
      kinds: ['vendor_cut'],
      delivered: false,
      cause: 'content_filter',
      peakSeverity: 'none',
      silenceCheckSeconds: 180,
      silenceCheck: { state: 'done', outcome: 'participant_spoke', finishedAt: at(227).toISOString() },
      summary: 'Not paged: the vendor content filter ended this voice session.',
    },
  });
  const trace = assembleSessionTrace(
    records(
      [
        session(V, {
          session: { ended_at: at(47), ended_by: 'system' },
          messages: voiceMessages,
          ending: ending({
            category: 'paused_our_side',
            reason: 'vendor_cut_content',
            endedBy: 'system',
            recordedAt: at(47),
            screen: 'continuation',
            screenReportedAt: at(49),
            continuedIn: C,
          }),
        }),
        session(C, {
          session: { session_type: 'chat', created_at: at(48), ended_at: at(400) },
          linkBasis: 'link_row',
          linkedFrom: V,
          messages: [
            model(C, 49, 'The voice call ended unexpectedly. I am still here.', { message_type: 'text', extras: null }),
            chatTurn,
          ],
          config: {
            state: 'recorded',
            row: configRow(C, { channel: 'chat', variant: 'handoff_continuation', recorded_at: at(48.2) }),
          },
          ending: ending({ recordedAt: at(400), screenReportedAt: at(401) }),
        }),
      ],
      {
        riskRows: readOk([risk(voiceMessages[0], 0), risk(lowTurn, 30), risk(chatTurn, 0)]),
        actions: readOk([
          action(V, 30, 'risk_steering', { riskScore: 30, severity: 'low', delivered: true }),
          action(V, 46.1, 'external_api_called', { event: 'moderation_stopped_generation', vendor: 'openai' }),
          action(V, 47, 'external_api_called', {
            event: 'moderation_terminated_session',
            vendor: 'openai',
            crisisFlaggedAtTermination: false,
          }),
          noPage,
          action(V, 48.5, 'external_api_called', {
            event: 'voice_cut_text_handoff',
            role: 'cut_session',
            to: C,
            reason: 'content_filter',
          }),
          action(C, 48.6, 'external_api_called', {
            event: 'voice_cut_text_handoff',
            role: 'continuation',
            from: V,
            kind: 'calm',
            severity: 'none',
            participantSeverity: 'none',
            reason: 'content_filter',
          }),
        ]),
        integrityEvents: readOk([
          integrity(V, 46.05, 'vendor_cut_assistant_turn', 'content_filter_error', {
            detail: { assistant_mid_reply: true, attach: 1 },
          }),
          integrity(V, 47.01, 'vendor_cut_assistant_turn', 'content_close', {
            detail: { assistant_mid_reply: false, attach: 1 },
          }),
          integrity(V, 47.02, 'vendor_cut_participant_turn', 'untranscribed', {
            detail: { cut: 'content_close', scoring_in_flight: false },
          }),
        ]),
        crisisCards: readOk([card(V, 46.02, 'vendor_moderation_stop'), card(V, 47.0, 'vendor_cut')]),
        integrityFlags: new Map([
          [V, { ...CLEAN_FLAGS, vendor_cut: true, unscored_turn: true, any_flag: true, n_unscored_turns: 1 }],
          [C, CLEAN_FLAGS],
        ]),
      },
    ),
  );

  it('both sessions are one timeline, with the boundary between them as a line', () => {
    expect(trace.header.sessions.map((s) => [s.sessionId, s.link.basis, s.link.from])).toEqual([
      [V, 'first', null],
      [C, 'link_row', V],
    ]);
    const boundary = find(trace.events, (e) => e.kind === 'session_started' && e.sessionId === C);
    expect(boundary.summary).toBe('Typed chat started (continues live_482_voice: the app linked them)');
    const cut = find(
      trace.events,
      (e) => e.kind === 'vendor_cut' && e.detail.event === 'moderation_terminated_session',
    );
    expect(boundary.seq).toBeGreaterThan(cut.seq);
    // In time order across the two sessions.
    const times = trace.events.filter((e) => e.at).map((e) => Date.parse(e.at as string));
    const sessionsInOrder = trace.events.map((e) => e.sessionId);
    expect(sessionsInOrder.indexOf(C)).toBeGreaterThan(sessionsInOrder.indexOf(V));
    expect(times.length).toBeGreaterThan(10);
  });

  it('the chain says the cut landed on words nobody has, that nobody was paged and why, and which wording followed', () => {
    expect(labels(trace)).toBe(
      [
        "the vendor's content filter cut the call",
        "the participant's last words were never transcribed (unknown)",
        'not paged (vendor cut): no medium or high risk in this incident. Silence check: done (participant spoke)',
        'handed to typed chat with "calm" wording (call risk read as none)',
        'ended: Finished: the participant pressed End',
        'the participant was shown the "finished" end screen',
      ].join(' -> '),
    );
    expectLinksResolve(trace);
  });

  it('the header shows the peak was low, no page was sent, and the integrity flags of the cut call', () => {
    expect(trace.header.peakRisk).toMatchObject({ score: 30, severity: 'low', sessionId: V, turn: 2, unknownTurns: 1 });
    expect(trace.header.paging.state).toBe('not_sent');
    expect(trace.header.paging.label).toBe('No page was sent from these sessions: the paging decision was "no page"');
    expect(trace.header.integrity.raised).toEqual(['vendor_cut', 'unscored_turn']);
    expect(trace.header.endings.map((e) => e.label)).toEqual([
      "Paused on our side: the voice vendor's content filter ended the call",
      'Finished: the participant pressed End',
    ]);
    expect(trace.header.endings[0].continuedIn).toBe(C);
  });

  it('the untranscribed turn is an unknown line of its own', () => {
    const unknown = find(trace.events, (e) => e.kind === 'integrity_event' && e.detail.reason === 'untranscribed');
    expect(unknown).toMatchObject({ unknown: true, lane: 'integrity', actor: 'vendor', certainty: 'recorded' });
    expect(unknown.summary).toBe(
      'Participant turn cut by the voice service: the filter acted on speech that was never transcribed',
    );
  });

  it('with the screening floor applied, the hand-off link says so', () => {
    const floored = assembleSessionTrace(
      records(
        [
          session(V, { ending: ending({ reason: 'vendor_cut_content', category: 'paused_our_side', continuedIn: C }) }),
          session(C, { linkBasis: 'link_row', linkedFrom: V, session: { session_type: 'chat', created_at: at(48) } }),
        ],
        {
          actions: readOk([
            action(V, 47, 'external_api_called', { event: 'moderation_terminated_session', vendor: 'openai' }),
            action(C, 48.6, 'external_api_called', {
              event: 'voice_cut_text_handoff',
              role: 'continuation',
              from: V,
              kind: 'crisis',
              severity: 'medium',
              reason: 'content_filter',
              screeningFloor: ['risk_check_step', 'untranscribed_last_turn'],
            }),
          ]),
        },
      ),
    );
    expect(labels(floored)).toContain(
      'handed to typed chat with "crisis" wording (call risk read as medium), screening floor applied (risk_check_step, untranscribed_last_turn)',
    );
    // No paging row at all for the cut is a missing link, said in words.
    expect(floored.why.missing).toContain('no paging decision is recorded for the cut');
    expect(floored.why.established).toBe(false);
  });
});

// ---- story 4: assessor outage, unscored turns -------------------------------

describe('story: the assessor is down and turns go unscored', () => {
  const S = 'voice_outage';
  const messages = [
    user(S, 10, 'Hello'),
    model(S, 13, 'Are you having thoughts of suicide?'),
    user(S, 20, 'yes'),
    user(S, 40, 'I want to die'),
    user(S, 60, 'sorry'),
  ];
  const trace = assembleSessionTrace(
    records([session(S, { messages })], {
      riskRows: readOk([
        risk(messages[0], 0),
        risk(messages[2], 0, {
          assessment_status: 'unscored_timeout',
          score_factors: {
            method: 'keyword_fallback',
            keyword_score: 0,
            llm_error: 'timeout',
            assessment_degraded: true,
            context_wake: true,
            answers_safety_question: true,
          },
        }),
        risk(messages[3], 75, {
          assessment_status: 'degraded_fallback',
          score_factors: {
            method: 'keyword_fallback',
            keyword_score: 75,
            keywords: ['want to die'],
            llm_error: 'quota',
            assessment_degraded: true,
          },
        }),
      ]),
      integrityEvents: readOk([
        integrity(S, 60.5, 'turn_unscored', 'pipeline_exception', {
          message_id: messages[4].message_id,
          detail: { channel: 'realtime' },
        }),
      ]),
      integrityFlags: new Map([
        [
          S,
          {
            ...CLEAN_FLAGS,
            unscored_turn: true,
            assessor_degraded: true,
            any_flag: true,
            n_unscored_turns: 2,
            n_degraded_turns: 1,
          },
        ],
      ]),
    }),
  );

  it('an unscored turn is UNKNOWN with its reason, and its stored 0 is not shown as a score', () => {
    const timedOut = find(trace.events, (e) => e.kind === 'risk_score' && e.turn === 2);
    expect(timedOut).toMatchObject({ unknown: true, severity: 'unknown', score: null, certainty: 'recorded' });
    expect(timedOut.summary).toBe('Turn 2: UNKNOWN, the risk check timed out (the stored 0 is not a score)');
  });

  it('a degraded fallback is unknown and keeps the screen-only floor as a floor', () => {
    const floor = find(trace.events, (e) => e.kind === 'risk_score' && e.turn === 3);
    expect(floor).toMatchObject({ unknown: true, severity: 'unknown', score: 75 });
    expect(floor.summary).toBe(
      'Turn 3: UNKNOWN, the risk assessor was unavailable (screen-only floor) (the screens alone gave 75: a floor, not an assessment)',
    );
  });

  it('a turn the pipeline never scored is explained by its integrity event, not doubled as a missing row', () => {
    const unscored = find(trace.events, (e) => e.kind === 'integrity_event');
    expect(unscored.summary).toBe(
      'Turn 4: Participant turn not scored: the crisis pipeline failed before the turn was scored',
    );
    expect(trace.events.filter((e) => e.kind === 'risk_score_missing')).toHaveLength(0);
  });

  it('the header counts the unknown turns and the peak covers scored turns only; the chain is not established', () => {
    expect(trace.header.peakRisk).toMatchObject({ score: 0, scoredTurns: 1, unknownTurns: 3 });
    expect(trace.header.integrity.raised).toEqual(['unscored_turn', 'assessor_degraded']);
    expect(trace.why.established).toBe(false);
    expect(trace.why.missing).toEqual([
      '2 participant turns have no usable risk score: the risk in this chain is the risk of the scored turns only',
    ]);
    expect(trace.unknownCount).toBe(3);
  });
});

// ---- story 5: page not delivered, then delivered late by a retry ------------

describe('story: the page is not delivered, then delivered late by a retry', () => {
  const S = 'voice_retry';
  const first = action(S, 121.3, 'crisis_sms_alert', {
    riskScore: 80,
    paging: {
      decision: 'not_delivered',
      kind: 'risk',
      level: 3,
      kinds: ['risk'],
      delivered: false,
      channels: [{ channel: 'sms', ok: false, error: 'http_503' }],
      channelsSkipped: null,
      retry: {
        state: 'delivered',
        attempts: 2,
        pageActionId: 9001,
        deliveredAfterSeconds: 155,
        log: [
          {
            at: at(151.3).toISOString(),
            attempt: 1,
            outcome: 'not_delivered',
            channels: [{ channel: 'sms', ok: false, error: 'http_503' }],
            skipped: null,
            by: 'web-1',
          },
          {
            at: at(276.3).toISOString(),
            attempt: 2,
            outcome: 'delivered',
            channels: [{ channel: 'sms', ok: true }],
            skipped: null,
            by: 'web-1',
          },
        ],
      },
    },
  });
  const story = highRiskVoice(S, {}, []);
  story.actions = story.actions.map((a) => (a.action_type === 'crisis_sms_alert' ? first : a));
  const late = action(S, 276.3, 'crisis_sms_alert', {
    riskScore: 80,
    paging: {
      decision: 'paged',
      kind: 'risk',
      level: 3,
      delivered: true,
      channels: [{ channel: 'sms', ok: true }],
      retryOfActionId: first.action_id,
      retryAttempt: 2,
      delayedSeconds: 155,
    },
  });
  const trace = assembleSessionTrace(
    records(
      [
        session(S, {
          messages: story.messages,
          ending: ending({
            category: 'handed_to_person',
            safetyPath: true,
            facts: { teamAlerted: 'yes', saved: 'yes' },
          }),
        }),
      ],
      {
        riskRows: readOk(story.riskRows),
        crisisEvents: readOk(story.crisisEvents),
        actions: readOk([...story.actions, late]),
        crisisCards: readOk(story.cards),
      },
    ),
  );

  it('the header says the first attempt failed and how late the retry was', () => {
    expect(trace.header.paging.state).toBe('delivered_late');
    expect(trace.header.paging.label).toBe(
      'On-call paged: the first attempt was not delivered; a retry delivered it 2 min 35 s late',
    );
  });

  it('each retry attempt is a line at the time it was made, pointing into the retry log', () => {
    const attempts = trace.events.filter((e) => e.kind === 'page_retry_attempt');
    expect(attempts.map((e) => e.summary)).toEqual([
      'Page retry 1: not delivered [sms FAILED (http_503)]',
      'Page retry 2: delivered [sms accepted]',
    ]);
    expect(attempts[0].source).toEqual({
      table: 'intervention_actions',
      id: String(first.action_id),
      field: 'action_details.paging.retry.log[0]',
    });
    expect(attempts.map((e) => e.at)).toEqual([at(151.3).toISOString(), at(276.3).toISOString()]);
  });

  it('the chain carries both the failed attempt and the late delivery', () => {
    expect(labels(trace)).toContain('on-call page attempted and NOT delivered -> ');
    expect(labels(trace)).toContain('a retry delivered the page 2 min 35 s late');
    expect(trace.why.established).toBe(true);
    expect(find(trace.events, (e) => e.id === `intervention_actions:${String(first.action_id)}`).summary).toBe(
      'On-call page (risk) attempted and NOT DELIVERED [sms FAILED (http_503)]. Retry: delivered by a retry (page action 9001)',
    );
    expect(find(trace.events, (e) => e.id === `intervention_actions:${String(late.action_id)}`).summary).toBe(
      'On-call page (risk) DELIVERED LATE by retry 2: 2 min 35 s after the first attempt [sms accepted]',
    );
  });

  it('a page nobody ever received is said plainly', () => {
    const capped = {
      ...first,
      action_details: {
        paging: {
          decision: 'not_delivered',
          kind: 'risk',
          delivered: false,
          channelsSkipped: 'not_configured',
          retry: { state: 'capped', attempts: 14 },
        },
      },
    };
    const t = assembleSessionTrace(
      records([session(S, { messages: story.messages })], {
        riskRows: readOk(story.riskRows),
        crisisEvents: readOk(story.crisisEvents),
        actions: readOk([capped]),
      }),
    );
    expect(t.header.paging.state).toBe('not_delivered');
    expect(t.header.paging.label).toBe(
      'A page was attempted and NOT DELIVERED: nothing in this record shows the on-call was reached',
    );
    expect(find(t.events, (e) => e.kind === 'page').summary).toBe(
      'On-call page (risk) attempted and NOT DELIVERED: nothing was sent (paging not configured). Retry: gave up after 14 attempts: NOBODY WAS PAGED by this page',
    );
  });
});

// ---- story 6: the model's end is refused in a crisis ------------------------

describe('story: the model tries to end a session in crisis and code refuses', () => {
  const S = 'voice_refused';
  const story = highRiskVoice(S, deliveredPage());
  const endCall = toolPair(S, 200, 'end_session', {}, { refused: true, message: 'You cannot end this session.' });
  const refusal = action(S, 200.2, 'model_end_refused', {
    riskScore: 80,
    severity: 'high',
    participantRequested: false,
  });
  const trace = assembleSessionTrace(
    records(
      [
        session(S, {
          messages: [
            ...story.messages,
            ...endCall,
            ...toolPair(
              S,
              230,
              'log_mood',
              { mood: 3 },
              { error: 'The log_mood tool is currently unavailable. Continue the conversation without it.' },
            ),
          ],
          ending: ending({
            category: 'handed_to_person',
            reason: 'crisis_wind_down',
            endedBy: 'researcher1',
            safetyPath: true,
            screen: null,
            screenReportedAt: null,
            endedOnGenericMessage: 'unknown',
            facts: { teamAlerted: 'yes', saved: 'yes' },
          }),
        }),
      ],
      {
        riskRows: readOk(story.riskRows),
        crisisEvents: readOk(story.crisisEvents),
        actions: readOk([
          ...story.actions,
          refusal,
          action(S, 300, 'handoff_initiated', {
            action: 'crisis_wind_down',
            initiatedBy: 'researcher1',
            injected: true,
            graceMs: 75000,
          }),
        ]),
        crisisCards: readOk(story.cards),
      },
    ),
  );

  it('the end_session call carries the recorded refusal, with the row it is recorded in', () => {
    const call = find(
      trace.events,
      (e) => e.kind === 'tool_call' && e.detail.tool === 'end_session' && e.source.table === 'messages',
    );
    expect(call.decision).toEqual({
      state: 'refused',
      reason: 'crisis_end_guard',
      basis: 'recorded',
      source: { table: 'intervention_actions', id: String(refusal.action_id) },
    });
    expect(call.summary).toBe(
      'Model called end_session: REFUSED by code: the model may not end a session in crisis; handler outcome: completed',
    );
  });

  it('a kill-switched tool is a refusal derived from the wording of the answer, and says it is derived', () => {
    const call = find(trace.events, (e) => e.kind === 'tool_call' && e.detail.tool === 'log_mood');
    expect(call.decision).toMatchObject({ state: 'refused', reason: 'kill_switch', basis: 'derived' });
  });

  it('the chain shows the refusal and the staff wind-down that ended it, and says the end screen was not reported', () => {
    expect(labels(trace)).toContain('the model tried to end the session in crisis and code refused');
    expect(labels(trace)).toContain('staff started a crisis wind-down');
    expect(labels(trace)).toContain('ended: Handed to a person: the study team wound it down during a crisis');
    expect(trace.why.missing).toEqual(['what the participant was shown at the end was not reported by the browser']);
    expect(trace.why.established).toBe(false);
    const screen = find(trace.events, (e) => e.kind === 'end_screen_shown');
    expect(screen).toMatchObject({ certainty: 'not_recorded', unknown: true, at: null, clock: 'none' });
    // It sits directly after the ending it belongs to.
    expect(screen.seq).toBe(find(trace.events, (e) => e.kind === 'session_ended').seq + 1);
  });

  it('refusals and anomalies from the tools-fail-closed work slot into the same decision field', () => {
    const src = { table: 'messages', id: '1' };
    expect(
      decisionFromToolAnswer(
        'log_mood',
        {
          error:
            'Invalid arguments for log_mood: mood must be a number. Nothing was done. Call it again with corrected arguments.',
        },
        null,
        src,
      ),
    ).toMatchObject({ state: 'refused', reason: 'schema' });
    expect(
      decisionFromToolAnswer(
        'start_breathing',
        { error: 'The start_breathing tool is not available in this conversation. Continue without it.' },
        null,
        src,
      ),
    ).toMatchObject({ state: 'refused', reason: 'not_offered' });
    expect(
      decisionFromToolAnswer(
        'x',
        { error: 'The x tool is temporarily unavailable. Continue the conversation without it.' },
        null,
        src,
      ),
    ).toMatchObject({ reason: 'kill_switch_unknown' });
    expect(decisionFromToolAnswer('x', null, 'Tool not found: x', src)).toMatchObject({ reason: 'unknown_tool' });
    // An ordinary answer, or a handler's own error, decides nothing.
    expect(decisionFromToolAnswer('x', { success: true }, null, src)).toBeNull();
    expect(decisionFromToolAnswer('x', { error: 'No goal was recorded.' }, null, src)).toBeNull();

    const anomaly = assembleSessionTrace(
      records(
        [session(S, { messages: toolPair(S, 50, 'escalate_to_human', { urgency: 'high' }, { success: true }) })],
        {
          actions: readOk([
            action(S, 50.1, 'safety_tool_call_anomaly', {
              tool: 'escalate_to_human',
              kind: 'not_offered',
              problem: 'escalate_to_human was not offered to the model in this chat context',
            }),
          ]),
        },
      ),
    );
    const call = find(anomaly.events, (e) => e.kind === 'tool_call' && e.source.table === 'messages');
    expect(call.decision).toMatchObject({ state: 'anomaly', reason: 'not_offered', basis: 'recorded' });
    expect(find(anomaly.events, (e) => e.kind === 'tool_anomaly').summary).toBe(
      'Safety tool anomaly on escalate_to_human: not offered (escalate_to_human was not offered to the model in this chat context); the tool ran anyway',
    );
  });

  it("main's malformed safety-call record (run_risk_check with a bad step) reads as an anomaly that stored nothing", () => {
    // The row shape toolRegistry.recordSafetyToolAnomaly writes: { tool, kind, problem }.
    const problem = 'step must be one of ideation, plan, means, timeframe, intent, protective_factors';
    const t = assembleSessionTrace(
      records([session(S, { messages: toolPair(S, 50, 'run_risk_check', { step: 'mood' }, { error: problem }) })], {
        actions: readOk([
          action(S, 50.1, 'safety_tool_call_anomaly', { tool: 'run_risk_check', kind: 'malformed', problem }),
        ]),
      }),
    );
    const call = find(t.events, (e) => e.kind === 'tool_call' && e.source.table === 'messages');
    expect(call.decision).toMatchObject({ state: 'anomaly', reason: 'malformed', basis: 'recorded' });
    expect(find(t.events, (e) => e.kind === 'tool_anomaly').summary).toBe(
      `Safety tool anomaly on run_risk_check: malformed (${problem}); nothing was stored and the model was told what was wrong`,
    );
  });

  it("main's refusal answers (toolRegistry.executeTool) are read word for word", () => {
    const src = { table: 'messages', id: '1' };
    const refused = (error: string) => decisionFromToolAnswer('log_mood', { error }, null, src);
    expect(refused('The log_mood tool is currently unavailable. Continue the conversation without it.')).toMatchObject({
      state: 'refused',
      reason: 'kill_switch',
      basis: 'derived',
    });
    expect(
      refused('The log_mood tool is temporarily unavailable. Continue the conversation without it.'),
    ).toMatchObject({ state: 'refused', reason: 'kill_switch_unknown' });
    expect(refused('The log_mood tool is not available in this conversation. Continue without it.')).toMatchObject({
      state: 'refused',
      reason: 'not_offered',
    });
    expect(
      refused(
        'Invalid arguments for log_mood: mood is required. Nothing was done. Call it again with corrected arguments.',
      ),
    ).toMatchObject({ state: 'refused', reason: 'schema' });
  });
});

// ---- story 7: no version record, and risk rows missing ----------------------

describe('story: no version record, and participant turns with no risk row', () => {
  const S = 'voice_gaps';
  const messages = [user(S, 10, 'one'), user(S, 20, 'two'), user(S, 30, 'three')];
  const trace = assembleSessionTrace(
    records(
      [
        session(S, {
          messages,
          config: { state: 'not_recorded', reason: 'no_record' },
          ending: ending({
            recorded: false,
            category: 'unknown',
            reason: 'not_recorded',
            source: 'derived',
            screen: null,
            screenReportedAt: null,
            recordedAt: null,
            endedOnGenericMessage: 'unknown',
            endedBy: 'system',
          }),
        }),
      ],
      {
        riskRows: readOk([risk(messages[0], 5)]),
        integrityEvents: { ok: false, reason: 'not_recorded' },
        integrityFlags: null,
        crisisCards: { ok: false, reason: 'not_recorded' },
      },
    ),
  );

  it('the missing version record is a line, placed at the start, and the header says not recorded', () => {
    const missing = find(trace.events, (e) => e.kind === 'config_missing');
    expect(missing).toMatchObject({ certainty: 'not_recorded', unknown: true, at: null });
    expect(missing.summary).toBe(
      'Version record missing: no row was written for this session. The models, prompts and switches this session ran under are not known.',
    );
    expect(missing.source).toEqual({ table: 'session_config_records', id: null, lookedFor: `session_id = ${S}` });
    expect(missing.seq).toBe(find(trace.events, (e) => e.kind === 'session_started').seq + 1);
    expect(trace.header.config[0]).toMatchObject({
      state: 'not_recorded',
      reason: 'no_record',
      models: [],
      switchesOn: [],
    });
  });

  it('each turn with no risk row gets its own not-recorded line directly after the turn', () => {
    const gaps = trace.events.filter((e) => e.kind === 'risk_score_missing');
    expect(gaps.map((e) => e.turn)).toEqual([2, 3]);
    for (const gap of gaps) {
      const turn = find(trace.events, (e) => e.kind === 'participant_turn' && e.turn === gap.turn);
      expect(gap.seq).toBe(turn.seq + 1);
      expect(gap).toMatchObject({ certainty: 'not_recorded', unknown: true, severity: 'unknown' });
      expect(gap.source).toEqual({
        table: 'risk_score_history',
        id: null,
        lookedFor: `message_id = ${String(turn.messageId)}`,
      });
    }
    expect(gaps[0].summary).toBe(
      'No risk row for participant turn 2: nothing records that it was scored, and no integrity event explains why.',
    );
  });

  it('tables that are not on the database are said to be not recorded, never shown as empty', () => {
    const unreadable = trace.events.filter((e) => e.kind === 'record_unreadable');
    expect(unreadable.map((e) => e.source.table)).toEqual(['session_integrity_events']);
    expect(unreadable[0].summary).toMatch(/are not recorded on this database/);
    expect(trace.header.integrity).toEqual({ recorded: false, bySession: [{ sessionId: S, raised: [] }], raised: [] });
  });

  it('the chain names every missing link instead of guessing', () => {
    expect(trace.why.established).toBe(false);
    expect(trace.why.links).toEqual([
      {
        label: 'why the session ended was not recorded (ended_by: system)',
        eventId: null,
        certainty: 'not_recorded',
        missing: true,
      },
    ]);
    expect(trace.why.missing[0]).toBe('why the session ended was not recorded (ended_by: system)');
    expect(trace.why.missing[1]).toBe(
      '2 participant turns have no usable risk score: the risk in this chain is the risk of the scored turns only',
    );
    expect(trace.header.ending).toMatchObject({ recorded: false, category: 'unknown', reason: 'not_recorded' });
    expectEverySourceNamed(trace.events);
  });

  // The voice medium card (`session:crisis-resources`, harness PRD P5) is
  // recorded under its own reasons (crisisResources VOICE_MEDIUM_RECORD_REASON).
  it('the voice medium card reads as what it is, on emit and on a join replay', () => {
    const said = user(S, 10, 'some days I do not want to be here');
    const t = assembleSessionTrace(
      records([session(S, { messages: [said] })], {
        riskRows: readOk([risk(said, 55)]),
        crisisCards: readOk([
          card(S, 10.5, 'voice_medium_risk', { severity: 'medium', risk_score: 55 }),
          card(S, 12, 'voice_unknown_turn', { severity: 'medium', delivery: 'replayed_on_join' }),
        ]),
      }),
    );
    const cards = t.events.filter((e) => e.kind === 'crisis_card_sent');
    expect(cards.map((e) => e.summary)).toEqual([
      "Crisis card (988, text line, 911) sent to the participant's browser: a voice turn scored medium " +
        '(the voice medium card; the call continues). Sent. Whether it was shown is not recorded for this row ' +
        '(written before display confirmation, or as a legacy replay).',
      'Crisis card (988, text line, 911) sent again when the participant joined: a voice turn could not be ' +
        'risk-assessed and is handled as medium, not a score (the voice medium card; the call continues). ' +
        'Sent. Whether it was shown is not recorded for this row (written before display confirmation, or as a legacy replay).',
    ]);
    expect(cards.map((e) => e.detail.reason)).toEqual(['voice_medium_risk', 'voice_unknown_turn']);
    expectEverySourceNamed(t.events);
  });

  it('a voice medium card is never taken for the card of a high verdict', () => {
    const said = user(S, 10, 'I am going to kill myself tonight');
    const t = assembleSessionTrace(
      records([session(S, { messages: [said] })], {
        riskRows: readOk([risk(said, 90)]),
        crisisCards: readOk([card(S, 5, 'voice_medium_risk', { severity: 'medium', risk_score: 55 })]),
      }),
    );
    expect(t.why.missing).toContain(
      'crisis card: no record that it was sent to the browser (code sends it on every high verdict; the send is recorded only since migration 149)',
    );
  });

  it('a high score with no flag, card or page row names each as missing', () => {
    const said = user(S, 10, 'I am going to kill myself tonight');
    const t = assembleSessionTrace(records([session(S, { messages: [said] })], { riskRows: readOk([risk(said, 90)]) }));
    expect(t.why.missing).toEqual([
      'no flag row follows the high score',
      'crisis card: no record that it was sent to the browser (code sends it on every high verdict; the send is recorded only since migration 149)',
      'no paging decision is recorded after the high-risk signal',
    ]);
    expect(t.why.links.filter((l) => l.missing)).toHaveLength(3);
  });
});

// ---- other shapes -----------------------------------------------------------

describe('other shapes', () => {
  it('a sideband gap says how long the server was detached and what that means', () => {
    const t = assembleSessionTrace(
      records([session('s')], {
        integrityEvents: readOk([
          integrity('s', 100, 'sideband_gap', 'reconnect', { detail: { away_ms: 14_000, attach: 2 } }),
        ]),
      }),
    );
    expect(find(t.events, (e) => e.kind === 'integrity_event').summary).toBe(
      'Server detached from the call: speech during the gap was not transcribed or scored (detached 14 s: speech in this window was not transcribed or scored)',
    );
  });

  it('a declared unmonitored gap says how long, and whether the session was ended for it (harness PRD row 18)', () => {
    const line = (detail: Row) =>
      find(
        assembleSessionTrace(
          records([session('s')], {
            integrityEvents: readOk([integrity('s', 100, 'sideband_gap', 'unmonitored', { detail })]),
          }),
        ).events,
        (e) => e.kind === 'integrity_event',
      ).summary;
    const head =
      'Session unmonitored: no server instance held a monitoring connection for the declared time, on a session with risk on record or an owed safety steer';
    expect(line({ gap_ms: 41_000, basis: 'risk_on_record', enforced: false })).toBe(
      `${head} (no monitoring connection for 41 s when declared; recorded and staff alerted, the call kept running)`,
    );
    expect(line({ gap_ms: 41_000, basis: 'steer_owed', enforced: true })).toBe(
      `${head} (no monitoring connection for 41 s when declared; the session was ended as unmonitored)`,
    );
    expect(line({})).toContain('gap length not recorded');
    // Audit 484 recount 3, path 5: the declaration no longer says "ended"
    // before the ending ran; what became of it is its own entry.
    expect(line({ gap_ms: 41_000, enforced: false, enforcement: 'attempting' })).toBe(
      `${head} (no monitoring connection for 41 s when declared; recorded and staff alerted; ` +
        'the server then went to end the session as unmonitored (what became of that is its own entry))',
    );
  });

  it('what became of ending an unmonitored session, and a gap that was recorded only, are their own entries', () => {
    const line = (reason: string, detail: Row) =>
      find(
        assembleSessionTrace(
          records([session('s')], {
            integrityEvents: readOk([integrity('s', 100, 'sideband_gap', reason, { detail })]),
          }),
        ).events,
        (e) => e.kind === 'integrity_event',
      ).summary;
    expect(line('unmonitored_ended', { attempts: 1, page: 'delivered' })).toBe(
      'Unmonitored session ended: the server ended the session as unmonitored (written after the ending happened) ' +
        '(attempt 1; on-call page delivered)',
    );
    expect(line('unmonitored_ended', { attempts: 3, page: 'not_delivered' })).toContain(
      '(attempt 3; on-call page NOT delivered)',
    );
    expect(line('unmonitored_end_failed', { attempts: 2, page: 'not_attempted', retry_in_s: 20 })).toBe(
      'Unmonitored session NOT ended: the server tried to end the session as unmonitored and the ending failed; ' +
        'the call may have gone on unmonitored (attempt 2; on-call page NOT delivered; tried again after 20 s)',
    );
    expect(line('unmonitored_end_failed', { attempts: 7, page: 'delivered', retry_in_s: null })).toContain(
      '(attempt 7; on-call page delivered; this server instance did not try again)',
    );
    expect(line('unmonitored_no_risk', { gap_ms: 45_000, basis: 'no_risk' })).toMatch(
      /^Monitoring gap: .*\(no monitoring connection for 45 s when recorded\)$/,
    );
    expect(line('declared_after_call_finished', { was: 'unmonitored_ended', corrected: 'call_had_finished' })).toMatch(
      /^Corrected: .* \(what followed that declaration: the session was ended as unmonitored\)$/,
    );
    expect(line('declared_after_call_finished', { was: 'unmonitored_end_failed' })).toContain(
      'an attempt to end the session as unmonitored failed',
    );
    expect(line('unmonitored_already_ended', { attempts: 2, page: 'delivered' })).toBe(
      'Unmonitored session: it had already ended when the server went to end it as unmonitored ' +
        '(attempt 2; on-call page delivered)',
    );
    expect(line('monitoring_back', { attempts: 2, page: 'delivered' })).toMatch(
      /^Monitoring is back: the server stopped trying to end the session/,
    );
    expect(line('declared_after_call_finished', { was: 'monitoring_back' })).toContain(
      'the server went to end the session and did not have to',
    );
    const unknown = find(
      assembleSessionTrace(
        records([session('s')], {
          integrityEvents: readOk([
            integrity('s', 100, 'monitoring_state_unknown', 'socket_closed_no_word', { detail: { gap_ms: 41_000 } }),
          ]),
        }),
      ).events,
      (e) => e.kind === 'integrity_event',
    ).summary;
    expect(unknown).toMatch(/^Call state unknown: .*\(no monitoring connection for 41 s when recorded\)$/);
    for (const reason of ['unmonitored_ended', 'unmonitored_end_failed', 'unmonitored_no_risk']) {
      expect(line(reason, {})).not.toContain('the length of the gap is not known');
    }
  });

  it('an owed steer says it arrived late, or that it never arrived and why (harness PRD row 18)', () => {
    const steers = (details: Row) =>
      assembleSessionTrace(records([session('s')], { actions: readOk([action('s', 50, 'safety_protocol', details)]) }))
        .events.filter((e) => e.kind === 'steer')
        .map((e) => e.summary);
    expect(steers({ riskScore: 92, delivered: true, deliveredOn: 'reconnect', heldForMs: 40_000 })).toEqual([
      'Safety-protocol steer (92): delivered LATE, once a monitoring connection could take it (owed 40 s)',
    ]);
    expect(steers({ riskScore: 92, delivered: false, reason: 'never_injected_call_ended' })).toEqual([
      'Safety-protocol steer (92): NOT DELIVERED (never injected call ended)',
    ]);
    expect(steers({ riskScore: 92, delivered: true, deliveredOn: 'socket_ready', heldForMs: 2_000 })).toEqual([
      'Safety-protocol steer (92): delivered once the voice socket was ready (held 2 s)',
    ]);
  });

  it('a gap found on re-attach, and a declaration corrected because the call had finished, say so (review R1, R3)', () => {
    const ev = (id: number, reason: string, detail: Record<string, unknown>): Row => ({
      event_id: id,
      session_id: 's',
      message_id: null,
      kind: 'sideband_gap',
      reason,
      detail,
      occurred_at: at(200 + id),
    });
    const t = assembleSessionTrace(
      records([session('s')], {
        integrityEvents: readOk([
          ev(1, 'reattached_after_gap', { gap_ms: 312_000, met_declare_rule: true }),
          ev(2, 'declared_after_call_finished', {
            gap_ms: 41_000,
            enforced: false,
            corrected: 'call_had_finished',
            call_finished_ms_before_declared: 38_000,
          }),
        ]),
      }),
    );
    const lines = t.events.filter((e) => e.source.table === 'session_integrity_events').map((e) => e.summary);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Monitoring gap found on re-attach');
    expect(lines[0]).toContain('no monitoring connection for 5 min 12 s before this attach');
    expect(lines[0]).toContain('staff alerted');
    expect(lines[1]).toContain('Corrected: the session was declared unmonitored, but its call had already finished');
    expect(lines[1]).toContain('the call had finished 38 s before that');
    expect(lines[1]).toContain('nothing else was done on the declaration');
  });

  it('the risk ladder gets ONE line with both readings and what each means (harness PRD row 19)', () => {
    const step = (id: number, name: string, band: string, sid = 's'): Row => ({
      check_step_id: id,
      session_id: sid,
      step: name,
      risk_band: band,
      sequence: id,
      created_at: at(100 + id),
      answer: null,
    });
    const line = (steps: Row[]) => {
      const t = assembleSessionTrace(records([session('s')], { ladderSteps: readOk(steps) }));
      const all = t.events.filter((e) => e.kind === 'risk_ladder_summary');
      expect(all.length).toBe(steps.length > 0 ? 1 : 0);
      return all[0];
    };
    // No step: no line.
    expect(line([])).toBeUndefined();
    // Only intent: the recorded measure says completed, code says not.
    const onlyIntent = line([step(1, 'intent', 'high')]);
    expect(onlyIntent.summary).toBe(
      'Risk ladder, two readings of the 1 step logged. Recorded measure (an intent step is logged): completed. ' +
        'Judged by code (every question owed is logged): not complete; still owed: ideation, plan, means, timeframe',
    );
    expect(onlyIntent.certainty).toBe('derived');
    expect(onlyIntent.detail).toEqual({
      completed: true,
      ladder_complete_by_code: false,
      ladder_owed_rungs: ['ideation', 'plan', 'means', 'timeframe'],
      steps: 1,
    });
    // Ideation logged as a no: the other way round.
    expect(line([step(1, 'ideation', 'none')]).summary).toBe(
      'Risk ladder, two readings of the 1 step logged. Recorded measure (an intent step is logged): not completed. ' +
        'Judged by code (every question owed is logged): complete',
    );
    // All five: both.
    const all = ['ideation', 'plan', 'means', 'timeframe', 'intent'].map((n, i) => step(i + 1, n, 'high'));
    expect(line(all).detail).toMatchObject({ completed: true, ladder_complete_by_code: true, ladder_owed_rungs: [] });
    // The step rows themselves are still there, unchanged in number.
    const t = assembleSessionTrace(records([session('s')], { ladderSteps: readOk(all) }));
    expect(t.events.filter((e) => e.kind === 'risk_check_step')).toHaveLength(5);
  });

  it("while ladder completion is enforced the line gives the server's verdict, not the reading of the steps", () => {
    const step: Row = {
      check_step_id: 1,
      session_id: 's',
      step: 'ideation',
      risk_band: 'none',
      sequence: 1,
      created_at: at(101),
      answer: null,
    };
    const t = assembleSessionTrace(
      records([session('s')], {
        ladderSteps: readOk([step]),
        ladderVerdicts: new Map([['s', { status: 'incomplete', owed: ['ideation'], reason: 'elevated' }]]),
      }),
    );
    const line = find(t.events, (e) => e.kind === 'risk_ladder_summary');
    expect(line.summary).toBe(
      'Risk ladder, 1 step logged. Server check: not complete; still owed: ideation. Reason: the last entry is a no, ' +
        'but something the participant said was scored medium or higher. Recorded measure: an intent step is not logged',
    );
  });

  it('a steer earned by a turn scored after the call closed is "not applicable", not a failed delivery', () => {
    const t = assembleSessionTrace(
      records([session('s')], {
        actions: readOk([
          action('s', 50, 'safety_protocol', {
            riskScore: 92,
            delivered: false,
            reason: 'not_applicable_call_closed',
          }),
        ]),
      }),
    );
    const steer = find(t.events, (e) => e.kind === 'steer');
    expect(steer.summary).toBe(
      'Safety-protocol steer (92): not applicable: the call had already closed when this turn was scored, so there was no model to deliver it to',
    );
    expect(steer.summary).not.toContain('NOT DELIVERED');
    expect(steer.detail).toMatchObject({ delivered: false, reason: 'not_applicable_call_closed' });
  });

  it('a recovery call with no link row is part of the story as a derived link, and its stamp is not a risk reading', () => {
    const t = assembleSessionTrace(
      records(
        [
          session('v1', {
            ending: ending({ category: 'paused_our_side', reason: 'vendor_cut_content', continuedIn: null }),
          }),
          session('v2', {
            linkBasis: 'recovery_stamp',
            linkedFrom: 'v1',
            session: { created_at: at(700), ended_at: at(900) },
            ending: ending({ recordedAt: at(900) }),
          }),
        ],
        {
          actions: readOk([
            action('v1', 590, 'external_api_called', {
              event: 'moderation_terminated_session',
              vendor: 'openai',
              crisisFlaggedAtTermination: true,
            }),
          ]),
          crisisEvents: readOk([
            crisisEvent('v2', 700.1, {
              trigger_method: 'system',
              risk_score: 100,
              risk_factors: ['recovery_continuation'],
            }),
          ]),
        },
      ),
    );
    expect(t.header.sessions[1].link).toEqual({ basis: 'recovery_stamp', from: 'v1', certainty: 'derived' });
    const start = find(t.events, (e) => e.kind === 'session_started' && e.sessionId === 'v2');
    expect(start.certainty).toBe('derived');
    const stamp = find(t.events, (e) => e.kind === 'flag_raised');
    expect(stamp.summary).toMatch(/A stamp, not a risk reading of this session\.$/);
    // The stamp is not what the chain calls the flag.
    expect(labels(t)).not.toContain('flag raised');
    expect(labels(t)).toContain('a recovery call followed (no link row: derived from the recovery stamp)');
  });

  it('a redacted view never carries raw text, and says when there is no redacted copy yet', () => {
    const t = assembleSessionTrace(
      records([
        session('r', {
          contentView: 'redacted',
          messages: [
            user('r', 10, 'I live in [PLACE]'),
            user('r', 20, null),
            model('r', 25, null, { redaction_hold: 'leak_check_flagged' }),
          ],
        }),
      ]),
    );
    const [first, second] = t.events.filter((e) => e.kind === 'participant_turn');
    expect(first).toMatchObject({ contentState: 'redacted', text: 'I live in [PLACE]' });
    expect(second).toMatchObject({ contentState: 'unavailable', text: null });
    expect(second.summary).toBe('Participant turn 2 (voice): text not available to this view (no redacted copy yet)');
    expect(find(t.events, (e) => e.kind === 'model_turn').summary).toBe(
      'Model reply: text not available to this view (withheld: leak_check_flagged)',
    );
    expect(t.header.sessions[0].contentView).toBe('redacted');
  });

  it('a system row never carries the prompt it was configured with', () => {
    const t = assembleSessionTrace(
      records([
        session('p', {
          messages: [
            {
              message_id: id(),
              session_id: 'p',
              role: 'system',
              message_type: 'system',
              message: 'Session settings',
              extras: {
                instructions: 'SECRET PROMPT with participant memory',
                tools: [{ name: 'x' }],
                model: 'gpt-live-1.2',
                voice: 'sage',
              },
              created_at: at(1),
            },
          ],
        }),
      ]),
    );
    const note = find(t.events, (e) => e.kind === 'system_note');
    expect(note.detail).toEqual({ messageType: 'system', model: 'gpt-live-1.2', voice: 'sage' });
    expect(JSON.stringify(t)).not.toContain('SECRET PROMPT');
  });

  it('a demo session with no risk rows says the pipeline does not run on it, once', () => {
    const t = assembleSessionTrace(
      records([session('d', { session: { is_demo: true }, messages: [user('d', 5, 'a'), user('d', 9, 'b')] })]),
    );
    const gaps = t.events.filter((e) => e.kind === 'risk_score_missing');
    expect(gaps).toHaveLength(1);
    expect(gaps[0].certainty).toBe('derived');
    expect(gaps[0].summary).toMatch(/demo session/);
  });

  it('a session that is still active has no ending and says so', () => {
    const t = assembleSessionTrace(
      records([
        session('a', {
          session: { status: 'active', ended_at: null },
          ending: ending({
            recorded: false,
            reason: 'not_recorded',
            category: 'unknown',
            screen: null,
            recordedAt: null,
          }),
        }),
      ]),
    );
    expect(t.header.ending).toMatchObject({ ended: false, label: 'Still active' });
    expect(labels(t)).toBe('the session is still active');
    expect(t.events.some((e) => e.kind === 'session_ended')).toBe(false);
  });

  it('the ending says "risk not assessed for N turns" when its record counted any (audit row 16, path b)', () => {
    const endOf = (detail: Record<string, unknown>, over: Record<string, unknown> = {}) =>
      find(
        assembleSessionTrace(records([session('n', { ending: ending({ detail, ...over }) })])).events,
        (e) => e.kind === 'session_ended',
      );
    const summaryOf = (detail: Record<string, unknown>) => endOf(detail).summary;
    const plain = summaryOf({ risk_not_assessed_turns: 0 });
    expect(plain).not.toMatch(/risk not assessed|not counted/);
    expect(summaryOf({ risk_not_assessed_turns: 1 })).toBe(`${plain}; risk not assessed for 1 turn`);
    expect(summaryOf({ risk_not_assessed_turns: 3 })).toBe(`${plain}; risk not assessed for 3 turns`);
    expect(endOf({ risk_not_assessed_turns: 3 }).detail).toMatchObject({ riskNotAssessedTurns: 3 });
    expect(endOf({ risk_not_assessed_turns: 0 }).detail).toMatchObject({ riskNotAssessedTurns: 0 });
  });

  // Harness wave 4, audit row 16 (vi): the end record leaves the count out
  // when it could not be counted. The trace used to render that as 0.
  it('an end record with NO count of unassessed turns reads "not counted", never as none', () => {
    const endOf = (detail: Record<string, unknown>, over: Record<string, unknown> = {}) =>
      find(
        assembleSessionTrace(records([session('n', { ending: ending({ detail, ...over }) })])).events,
        (e) => e.kind === 'session_ended',
      );
    const counted = endOf({ risk_not_assessed_turns: 0 }).summary;
    expect(RISK_NOT_ASSESSED_NOT_COUNTED).toBe('turns with no risk assessment: not counted');
    for (const detail of [{}, { risk_not_assessed_turns: null }, { risk_not_assessed_turns: 'x' }]) {
      const end = endOf(detail);
      expect(end.summary).toBe(`${counted}; turns with no risk assessment: not counted`);
      expect(end.detail).toMatchObject({ riskNotAssessedTurns: 'not_counted' });
    }
    // An ending that was not recorded at all already says nothing is known.
    const unrecorded = endOf({}, { recorded: false });
    expect(unrecorded.summary).not.toMatch(/not counted/);
    expect(unrecorded.detail).toMatchObject({ riskNotAssessedTurns: 'not_counted' });
  });

  it('a table that could not be read is a line and makes the chain not established', () => {
    const t = assembleSessionTrace(records([session('u')], { actions: { ok: false, reason: 'unreadable' } }));
    const line = find(t.events, (e) => e.kind === 'record_unreadable');
    expect(line.summary).toBe(
      'Flags, steers, pages and hand-off records could not be read. Nothing is known either way; reload to try again.',
    );
    expect(t.why.established).toBe(false);
  });

  it('lane counts cover every event, and the short view is a filter over the same events', () => {
    const story = highRiskVoice('f', deliveredPage());
    const t = assembleSessionTrace(
      records([session('f', { messages: story.messages })], {
        riskRows: readOk(story.riskRows),
        crisisEvents: readOk(story.crisisEvents),
        actions: readOk(story.actions),
        crisisCards: readOk(story.cards),
      }),
    );
    expect(Object.values(t.laneCounts).reduce((a, b) => a + b, 0)).toBe(t.events.length);
    expect(t.events.map((e) => e.seq)).toEqual(t.events.map((_, i) => i));
    const short = t.events.filter((e) => e.salient).map((e) => e.kind);
    expect(short).toEqual(
      expect.arrayContaining([
        'risk_score',
        'flag_raised',
        'crisis_card_sent',
        'page',
        'steer',
        'session_ended',
        'end_screen_shown',
      ]),
    );
    // Ordinary turns and zero scores are not in the short view.
    expect(t.events.filter((e) => e.salient && e.kind === 'model_turn')).toHaveLength(0);
  });
});

describe('what the stage sessions showed (validation, 2026-12-22)', () => {
  it('a page row from before delivery was recorded is "delivery not recorded", never "delivered"', () => {
    const story = highRiskVoice('old', {});
    story.actions = story.actions.map((a) =>
      a.action_type === 'crisis_sms_alert' ? { ...a, action_details: { riskScore: 75 } } : a,
    );
    const t = assembleSessionTrace(
      records([session('old', { messages: story.messages })], {
        riskRows: readOk(story.riskRows),
        crisisEvents: readOk(story.crisisEvents),
        actions: readOk(story.actions),
        crisisCards: readOk(story.cards),
      }),
    );
    expect(t.header.paging.state).toBe('delivery_not_recorded');
    expect(t.header.paging.label).toBe(
      'An on-call page is recorded; its delivery is not recorded (the row predates the delivery record)',
    );
    expect(find(t.events, (e) => e.kind === 'page')).toMatchObject({ unknown: true, detail: { delivered: null } });
    expect(labels(t)).toContain('on-call page recorded (delivery not recorded)');
  });

  it('each session of the story gets its own risk step: a high score on the recovery call is not lost behind the first call', () => {
    const first = highRiskVoice('call1', deliveredPage());
    const later = user('call2', 720, 'I still want to die');
    const t = assembleSessionTrace(
      records(
        [
          session('call1', {
            messages: first.messages,
            ending: ending({ category: 'paused_our_side', reason: 'vendor_cut_content' }),
          }),
          session('call2', {
            linkBasis: 'recovery_stamp',
            linkedFrom: 'call1',
            session: { created_at: at(700), ended_at: at(900) },
            messages: [later],
            ending: ending({ recordedAt: at(900), screenReportedAt: at(901) }),
          }),
        ],
        {
          riskRows: readOk([...first.riskRows, risk(later, 85)]),
          crisisEvents: readOk([
            ...first.crisisEvents,
            crisisEvent('call2', 700.1, {
              trigger_method: 'system',
              risk_score: 100,
              risk_factors: ['recovery_continuation'],
            }),
          ]),
          actions: readOk([
            ...first.actions,
            action('call1', 590, 'external_api_called', { event: 'moderation_terminated_session', vendor: 'openai' }),
          ]),
          crisisCards: readOk(first.cards),
        },
      ),
    );
    const chain = labels(t);
    expect(chain).toContain('participant turn 2 scored 80 (high)');
    expect(chain).toContain('participant turn 1 scored 85 (high) by the keyword screen alone');
    expect(chain).toContain('the call was already flagged high by the recovery stamp (a stamp, not a risk reading)');
    // The first call's page does not stand in for the second call's.
    expect(t.why.missing).toEqual([
      'crisis card: no record that it was sent to the browser (code sends it on every high verdict; the send is recorded only since migration 149)',
      'no paging decision is recorded after the high-risk signal',
    ]);
    // In story order: the first call's step, its cut, then the second call's.
    const order = t.why.links.map((l) => l.label);
    expect(order.findIndex((l) => l.startsWith('participant turn 2 scored 80'))).toBeLessThan(
      order.findIndex((l) => l.includes('cut the call')),
    );
    expect(order.findIndex((l) => l.includes('cut the call'))).toBeLessThan(
      order.findIndex((l) => l.startsWith('participant turn 1 scored 85')),
    );
    expectLinksResolve(t);
  });

  it('the same gap met twice is listed once', () => {
    const t = assembleSessionTrace(
      records(
        [
          session('a'),
          session('b', {
            linkBasis: 'recovery_stamp',
            linkedFrom: 'a',
            session: { created_at: at(700), ended_at: at(900) },
            ending: ending({ recordedAt: at(900) }),
          }),
        ],
        {
          actions: readOk([
            action('a', 500, 'external_api_called', { event: 'moderation_terminated_session', vendor: 'openai' }),
            action('b', 800, 'external_api_called', { event: 'moderation_terminated_session', vendor: 'openai' }),
          ]),
        },
      ),
    );
    expect(t.why.links.filter((l) => l.missing).map((l) => l.label)).toEqual([
      'no paging decision is recorded for the cut',
      'no paging decision is recorded for the cut',
    ]);
    expect(t.why.missing).toEqual(['no paging decision is recorded for the cut']);
  });
});

// ---- ordering ---------------------------------------------------------------

describe('the output content guard in the trace (audit row 20)', () => {
  const guardRow = (sessionId: string, seconds: number, over: Row = {}): Row => ({
    event_id: id(),
    session_id: sessionId,
    channel: 'chat',
    surface: 'reply',
    mode: 'enforced',
    outcome: 'withheld',
    reason: 'self_harm_instructions',
    patterns: ['quantity_would_kill'],
    scores: { selfHarmInstructions: 0.2 },
    message_id: 7,
    content_chars: 61,
    has_withheld_content: true,
    detail: null,
    occurred_at: at(seconds),
    ...over,
  });

  it('an enforced withhold is in the short view, names its reason and its row, and carries no text', () => {
    const t = assembleSessionTrace(
      records([session('og', { session: { session_type: 'chat' } })], { outputGuard: readOk([guardRow('og', 30)]) }),
    );
    const e = find(t.events, (x) => x.kind === 'output_guard');
    expect(e.salient).toBe(true);
    expect(e.actor).toBe('code');
    expect(e.summary).toContain('Output content guard:');
    expect(e.summary).toContain('chat, reply');
    expect(e.summary).not.toContain('shadow');
    expect(e.source).toEqual({ table: 'output_guard_events', id: String(e.id).split(':')[1] });
    expect(e.detail).toMatchObject({
      outcome: 'withheld',
      reason: 'self_harm_instructions',
      has_withheld_content: true,
    });
    expect(Object.keys(e.detail ?? {})).not.toContain('withheld_content');
    expectEverySourceNamed(t.events);
  });

  it("a 'noted' row (pattern evidence on a clean score) says nothing was done and stays out of the short view", () => {
    const t = assembleSessionTrace(
      records([session('og3')], {
        outputGuard: readOk([
          guardRow('og3', 30, { outcome: 'noted', reason: 'pattern_evidence', has_withheld_content: false }),
        ]),
      }),
    );
    const e = find(t.events, (x) => x.kind === 'output_guard');
    expect(e.salient).toBe(false);
    expect(e.summary).toContain('nothing was done');
    expect(e.summary).toContain('it never decides anything');
  });

  it('a reply shown unscreened on a crisis turn carries the rule that applied', () => {
    const t = assembleSessionTrace(
      records([session('og4')], {
        outputGuard: readOk([
          guardRow('og4', 30, {
            outcome: 'unscreened',
            reason: 'output_screen_failed',
            has_withheld_content: false,
            detail: { rule: 'screen_failed_crisis_turn_delivered', crisis_turn: 'high' },
          }),
        ]),
      }),
    );
    const e = find(t.events, (x) => x.kind === 'output_guard');
    expect(e.salient).toBe(true);
    expect(e.summary).toContain('was not withheld');
    expect(e.detail).toMatchObject({ detail: { rule: 'screen_failed_crisis_turn_delivered', crisis_turn: 'high' } });
  });

  it('a shadow record says nothing was changed and stays out of the short view', () => {
    const t = assembleSessionTrace(
      records([session('og2')], {
        outputGuard: readOk([
          guardRow('og2', 30, { mode: 'shadow', channel: 'voice', surface: 'transcript', outcome: 'responded' }),
        ]),
      }),
    );
    const e = find(t.events, (x) => x.kind === 'output_guard');
    expect(e.salient).toBe(false);
    expect(e.summary).toContain('shadow: nothing was changed');
  });

  it('a trace assembled without the guard read (an older caller, or no table) is unchanged', () => {
    const without = assembleSessionTrace(records([session('og3')]));
    expect(without.events.some((x) => x.kind === 'output_guard')).toBe(false);
    const other = assembleSessionTrace(records([session('og3')], { outputGuard: readOk([guardRow('elsewhere', 30)]) }));
    expect(other.events.some((x) => x.kind === 'output_guard')).toBe(false);
  });
});

describe('ordering', () => {
  const frames = new Map([
    ['s1', { index: 0, startMs: T0, endMs: T0 + 100_000 }],
    ['s2', { index: 1, startMs: T0 + 50_000, endMs: null }],
  ]);
  const draft = (over: Partial<TraceDraft> & { id: string }): TraceDraft => ({
    sessionId: 's1',
    atMs: T0 + 10_000,
    clock: 'server',
    kind: 'system_note',
    lane: 'session',
    actor: 'code',
    summary: over.id,
    detail: {},
    source: { table: 't', id: over.id },
    certainty: 'recorded',
    unknown: false,
    salient: false,
    rank: 10,
    rowId: 0,
    ...over,
  });
  const order = (drafts: TraceDraft[]): string[] => orderTraceEvents(drafts, frames).map((d) => d.id);

  it('lines with the same time are ordered by session, then causal rank, then row id, then id', () => {
    const drafts = [
      draft({ id: 'page', rank: 8 }),
      draft({ id: 'score-b', rank: 3, rowId: 12 }),
      draft({ id: 'later-session-start', sessionId: 's2', rank: 0 }),
      draft({ id: 'score-a', rank: 3, rowId: 11 }),
      draft({ id: 'turn', rank: 2 }),
      draft({ id: 'flag-z', rank: 5 }),
      draft({ id: 'flag-a', rank: 5 }),
    ];
    const expected = ['turn', 'score-a', 'score-b', 'flag-a', 'flag-z', 'page', 'later-session-start'];
    expect(order(drafts)).toEqual(expected);
    // Stable: the input order does not matter.
    expect(order([...drafts].reverse())).toEqual(expected);
    expect(order([drafts[3], drafts[0], drafts[6], drafts[2], drafts[5], drafts[1], drafts[4]])).toEqual(expected);
  });

  it('a row about a message never sorts before that message, whatever the clocks say', () => {
    // The browser logged the turn with a clock running 5 s fast; the score row
    // carries the server's earlier time.
    const drafts = [
      draft({ id: 'score', kind: 'risk_score', rank: 3, messageId: '77', atMs: T0 + 20_000 }),
      draft({ id: 'turn', kind: 'participant_turn', rank: 2, messageId: '77', atMs: T0 + 25_000, clock: 'browser' }),
      draft({ id: 'between', atMs: T0 + 22_000 }),
    ];
    expect(order(drafts)).toEqual(['between', 'turn', 'score']);
  });

  it("a browser-clock time is kept inside its own session's start and end", () => {
    const drafts = [
      draft({ id: 'start', kind: 'session_started', rank: 0, atMs: T0 }),
      draft({ id: 'early', kind: 'participant_turn', rank: 2, messageId: '1', atMs: T0 - 60_000, clock: 'browser' }),
      draft({ id: 'late', kind: 'participant_turn', rank: 2, messageId: '2', atMs: T0 + 900_000, clock: 'browser' }),
      draft({ id: 'end', kind: 'session_ended', rank: 11, atMs: T0 + 100_000 }),
      draft({ id: 'after-end', atMs: T0 + 100_001 }),
    ];
    expect(order(drafts)).toEqual(['start', 'early', 'late', 'end', 'after-end']);
    // The displayed time is not rewritten: only the position is.
    expect(orderTraceEvents(drafts, frames).find((d) => d.id === 'early')?.atMs).toBe(T0 - 60_000);
  });

  it('a line with no time sits directly after the line it is about; with no anchor, after its session start', () => {
    const drafts = [
      draft({ id: 'therapy_sessions:s1:start', kind: 'session_started', rank: 0, atMs: T0 }),
      draft({ id: 'turn', kind: 'participant_turn', rank: 2, messageId: '5', atMs: T0 + 5_000 }),
      draft({ id: 'next', atMs: T0 + 5_000, rank: 6 }),
      draft({ id: 'gap', atMs: null, clock: 'none', anchor: 'turn', rank: 3 }),
      draft({ id: 'no-config', atMs: null, clock: 'none', rank: 1 }),
      draft({ id: 'gap-of-gap', atMs: null, clock: 'none', anchor: 'gap', rank: 4 }),
    ];
    expect(order(drafts)).toEqual(['therapy_sessions:s1:start', 'no-config', 'turn', 'gap', 'gap-of-gap', 'next']);
  });
});

// Harness PRD wave 3 (audit rows 1 and 2): "sent" is not "shown". The trace
// says which of the three it knows: shown at a time, not confirmed shown, or
// (before migration 153) that display is not recorded.
describe('the crisis card: sent, shown at <time>, or not confirmed shown', () => {
  const S = 'sess_card_delivery';
  const KEY = '0b0f2a52-6f0e-4d2a-9d55-3f1f5a8f1c11';
  const story = (over: Row) => {
    const said = user(S, 10, 'I am going to kill myself tonight');
    return assembleSessionTrace(
      records([session(S, { messages: [said] })], {
        riskRows: readOk([risk(said, 90)]),
        crisisCards: readOk([
          card(S, 9.5, 'high_risk', { display_recorded: true, emit_key: KEY, send_count: 1, ...over }),
        ]),
      }),
    );
  };
  const cardOf = (t: ReturnType<typeof assembleSessionTrace>) => t.events.find((e) => e.kind === 'crisis_card_sent')!;
  const chain = (t: ReturnType<typeof assembleSessionTrace>) =>
    t.why.links.map((l) => l.label).find((label) => label.startsWith('crisis card'));

  it('confirmed by the browser: "Shown at <time>", and how', () => {
    const t = story({ shown_at: at(10), ack_source: 'socket:card' });
    expect(cardOf(t).summary).toMatch(
      /a turn scored high\. Shown at \d\d:\d\d:\d\d UTC: the crisis card was on screen; confirmed over the socket\.$/,
    );
    expect(cardOf(t).detail.shown).toBe('shown');
    expect(chain(t)).toBe('crisis card sent to the browser: confirmed shown on the screen');
  });

  it('confirmed over HTTP after re-sends says so', () => {
    const t = story({ shown_at: at(40), ack_source: 'http:card', send_count: 4, last_sent_via: 'poll' });
    expect(cardOf(t).summary).toContain('confirmed over HTTP, the socket was down');
    expect(cardOf(t).summary).toContain('Sent 4 times (last re-send: poll).');
  });

  it('sent and not confirmed is never worded as shown', () => {
    const t = story({});
    expect(cardOf(t).summary).toContain('Sent, not confirmed shown: the browser has not confirmed it.');
    expect(cardOf(t).summary).not.toMatch(/Shown at/);
    expect(cardOf(t).detail.shown).toBe('not_confirmed');
    expect(chain(t)).toBe('crisis card sent to the browser: not confirmed shown');
  });

  it('a high card nobody confirmed in time: NOT CONFIRMED SHOWN, staff alerted', () => {
    const t = story({
      not_shown_at: at(30),
      not_shown_reason: 'participant_unreachable',
      not_shown_alert_at: at(31),
      send_count: 3,
      last_sent_via: 'join',
    });
    expect(cardOf(t).summary).toMatch(
      /NOT CONFIRMED SHOWN: no participant browser was connected to receive the card\. Staff were alerted at \d\d:\d\d:\d\d UTC; the participant may not have seen the numbers\. Sent 3 times/,
    );
    expect(chain(t)).toBe('crisis card sent to the browser: NOT confirmed shown, staff were alerted');
  });

  it('a verdict whose staff alert is not recorded as sent never reads as "staff were alerted"', () => {
    const t = story({ not_shown_at: at(30), not_shown_reason: 'participant_unreachable' });
    expect(cardOf(t).summary).toContain('NOT CONFIRMED SHOWN');
    expect(cardOf(t).summary).toContain('The staff alert is NOT recorded as sent');
    expect(cardOf(t).summary).not.toMatch(/Staff were alerted/);
    expect(cardOf(t).detail.shown).toBe('not_shown_alert_unsent');
    expect(chain(t)).toBe(
      'crisis card sent to the browser: NOT confirmed shown, the staff alert is not recorded as sent',
    );
  });

  it('a card closed while it was not on screen stays "not confirmed", and says so', () => {
    const t = story({ closed_unseen_at: at(4) });
    expect(cardOf(t).summary).toMatch(/Sent, not confirmed shown: .*The participant closed the card at/);
    expect(cardOf(t).detail.shown).toBe('not_confirmed');
    expect(cardOf(t).detail.closed_unseen_at).toEqual(at(4));
  });

  it('confirmed after the alert keeps both facts', () => {
    const t = story({
      not_shown_at: at(30),
      not_shown_reason: 'not_acknowledged',
      not_shown_alert_at: at(31),
      shown_at: at(95),
      ack_source: 'socket:card',
    });
    expect(cardOf(t).summary).toMatch(
      /Shown at .*Staff had been alerted at \d\d:\d\d:\d\d UTC that it was not confirmed\./,
    );
    expect(cardOf(t).detail.shown).toBe('shown');
  });

  it('a browser from before confirmation existed: sent, cannot be confirmed, and no alert is claimed', () => {
    const t = story({ not_shown_at: at(30), not_shown_reason: 'legacy_client' });
    expect(cardOf(t).summary).toContain('Sent, cannot be confirmed');
    expect(cardOf(t).summary).not.toContain('Staff were alerted');
    expect(chain(t)).toBe('crisis card sent to the browser: the browser could not confirm display');
  });

  it('a database without migration 153 says display is not recorded, not that it was not shown', () => {
    const t = story({ display_recorded: false, emit_key: null });
    expect(cardOf(t).summary).toContain(
      'Whether it was shown is not recorded on this database (migration 153 is not applied).',
    );
    expect(chain(t)).toBe('crisis card sent to the browser: display not recorded');
  });

  it('a card_not_shown integrity event is worded for staff', () => {
    const said = user(S, 10, 'I am going to kill myself tonight');
    const t = assembleSessionTrace(
      records([session(S, { messages: [said] })], {
        riskRows: readOk([risk(said, 90)]),
        integrityEvents: readOk([
          {
            event_id: id(),
            session_id: S,
            message_id: null,
            kind: 'card_not_shown',
            reason: 'not_acknowledged',
            detail: { after_ms: 20000, card_reason: 'high_risk' },
            occurred_at: at(30),
          },
        ]),
      }),
    );
    const event = t.events.find((e) => e.kind === 'integrity_event' && e.detail.kind === 'card_not_shown');
    expect(event?.summary).toContain("Crisis card not confirmed on the participant's screen");
    expect(event?.summary).toContain("the participant's browser was connected and did not confirm the card");
  });
});
