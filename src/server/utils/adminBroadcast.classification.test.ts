// Every event sent through the staff broadcast helpers has a content
// classification (utils/staffEventClasses.ts), and the two reduced payloads
// built from it hold what they say they hold.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NOT_YET_SENT,
  ORG_UNKNOWN_SAFE_KEYS,
  STAFF_EVENT_CLASSES,
  gateAltersPayload,
  isContentBearingEvent,
  minimalPayload,
  setUnclassifiedFieldReporter,
  withheldPayload,
} from './staffEventClasses.js';
import { STAFF_FEED_WITHHELD_LABELS, staffFeedOperationalLine, staffFeedWithheld } from '../../shared/staffFeed.js';

const SERVER_ROOT = fileURLToPath(new URL('..', import.meta.url));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

// The event argument of each helper: the 2nd of broadcastAdminEvent(ForSession)
// and broadcastSystemAlert (after `io`), the 1st of the wrappers.
const CALLS: Array<{ re: RegExp; what: string }> = [
  { re: /\bbroadcastAdminEvent(?:ForSession|ForOrg)?\(\s*[\w.]+,\s*([^,)]+?)\s*,/g, what: 'broadcastAdminEvent' },
  { re: /\bbroadcastSystemAlert\(\s*[\w.]+,\s*([^,)]+?)\s*,/g, what: 'broadcastSystemAlert' },
  { re: /\bemitSummaryEvent\(\s*([^,)]+?)\s*,/g, what: 'emitSummaryEvent' },
  { re: /\bemitEscalationEvent\(\s*([^,)]+?)\s*,/g, what: 'emitEscalationEvent' },
];
// Call sites whose event argument is not a string literal, and what it is.
const INDIRECT: Record<string, string[]> = {
  // inputScreen.service.ts: export const INPUT_SCREENED_EVENT = 'session:input-screened'
  INPUT_SCREENED_EVENT: ['session:input-screened'],
  // shared/crisisCardDelivery.ts: export const CARD_STAFF_EVENT = 'session:crisis-card-status'
  CARD_STAFF_EVENT: ['session:crisis-card-status'],
  // shared/harnessStateNotice.ts: export const HARNESS_STATE_EVENT = 'session:crisis-harness-state'
  HARNESS_STATE_EVENT: ['session:crisis-harness-state'],
  // shared/routineChecksNotice.ts: export const ROUTINE_CHECKS_EVENT = 'system:routine-checks'
  ROUTINE_CHECKS_EVENT: ['system:routine-checks'],
  // shared/aeDraftsMissing.ts: export const AE_DRAFTS_MISSING_EVENT = 'adverse-event:drafts-missing'
  AE_DRAFTS_MISSING_EVENT: ['adverse-event:drafts-missing'],
  // The helpers' own parameters and pass-throughs (adminBroadcast.ts,
  // researcherRooms.ts, escalations.routes.ts emitEscalationEvent).
  event: [],
  'event: string': [],
  'io: AdminBroadcastIo': [],
  'io: RoomEmitter': [],
};

describe('every event sent through the staff broadcast helpers is classified', () => {
  const found = new Map<string, string>();
  const unresolved: string[] = [];
  for (const file of sourceFiles(SERVER_ROOT)) {
    const text = readFileSync(file, 'utf8');
    for (const { re, what } of CALLS) {
      for (const match of text.matchAll(re)) {
        const arg = match[1].trim();
        const literal = /^'([^']+)'$/.exec(arg);
        if (literal) found.set(literal[1], file);
        else if (arg in INDIRECT) for (const name of INDIRECT[arg]) found.set(name, file);
        else unresolved.push(`${file}: ${what}(${arg})`);
      }
    }
  }

  it('the scan finds the call sites (it is not silently matching nothing)', () => {
    expect(found.size).toBeGreaterThan(55);
    expect(found.has('sideband:transcript')).toBe(true);
    expect(found.has('system:on-call-paging-failed')).toBe(true);
    expect(found.has('escalation:created')).toBe(true);
    expect(found.has('session:input-screened')).toBe(true);
  });

  it('no call site passes an event name the scan cannot read', () => {
    expect(
      unresolved,
      unresolved.length === 0
        ? undefined
        : '\n\nA staff broadcast is called with an event name that is not a string literal:\n' +
            unresolved.map((line) => `  ${line}`).join('\n') +
            '\n\nAdd the constant to INDIRECT at the top of this file with the event name(s) it stands for,\n' +
            "for example  MY_EVENT: ['session:my-event'],  and then classify each name: the next test says how.\n",
    ).toEqual([]);
  });

  it('every event name found in the source is in the table', () => {
    const missing = [...found.keys()].filter((name) => !(name in STAFF_EVENT_CLASSES)).sort();
    expect(
      missing,
      missing.length === 0
        ? undefined
        : `\n\nStaff event(s) with no content classification: ${missing.join(', ')}\n` +
            missing.map((name) => `  ${name}  (sent from ${found.get(name)})`).join('\n') +
            '\n\nAdd each name to STAFF_EVENT_CLASSES in src/server/utils/staffEventClasses.ts:\n' +
            "  - fields('a', 'b') naming every payload field that holds, or is written by a model or a person from,\n" +
            '    what a participant said (transcript text, tool arguments, factors, a model-written reason,\n' +
            '    a raw vendor object). The researcher redaction gate removes those fields for a researcher\n' +
            '    who is not on safety-monitoring duty.\n' +
            '  - NONE when the payload is ids, enums, numbers, times and fixed strings only.\n' +
            '  - If the event is safety-critical (isSafetyCriticalEvent in adminBroadcast.ts: every\n' +
            '    session:crisis-* name is), also: wrap it in keeps(..., "field") for any id or code of its own\n' +
            '    that must survive when the organisation is unknown, and add its fixed-word line to\n' +
            '    staffFeedOperationalLine in src/shared/staffFeed.ts.\n' +
            'Then add the name to the list in "the content-bearing events are exactly these" below if it has\n' +
            'content fields. Until it is classified the event reaches gated researchers reduced to the safe keys.\n',
    ).toEqual([]);
  });

  it('the table lists nothing that is no longer sent (but for names classified ahead of an open pull request)', () => {
    const stale = Object.keys(STAFF_EVENT_CLASSES)
      // 'staff:alert-retracted' is emitted by adminBroadcast.ts itself (the
      // withdrawal of an organisation-unknown alert), not through a helper call.
      .filter((name) => !found.has(name) && !NOT_YET_SENT.includes(name) && name !== 'staff:alert-retracted')
      .sort();
    expect(stale).toEqual([]);
  });

  it('a name classified ahead of its code leaves NOT_YET_SENT when the code lands', () => {
    const landed = NOT_YET_SENT.filter((name) => found.has(name));
    expect(
      landed,
      `These events are now sent from the source: remove them from NOT_YET_SENT in staffEventClasses.ts: ${landed.join(', ')}`,
    ).toEqual([]);
    for (const name of NOT_YET_SENT) expect(STAFF_EVENT_CLASSES).toHaveProperty([name]);
  });

  it('the content-bearing events are exactly these', () => {
    expect(
      Object.entries(STAFF_EVENT_CLASSES)
        .filter(([, cls]) => cls.content.length > 0)
        .map(([name, cls]) => `${name}: ${cls.content.join(', ')}`)
        .sort(),
    ).toEqual([
      'message:crisis-detected: factors',
      'session:crisis-detected: factors',
      'session:crisis-event-created: factors',
      'session:crisis-output-guard: patterns, scores',
      'session:eligibility-review: reasoning',
      'session:escalation-requested: reason, message',
      'session:notable-moment: reason',
      'session:openai-update: data',
      'session:output-guard-shadow: patterns, scores',
      'session:safety-tool-anomaly: problem',
      'sideband:error: error',
      'sideband:status-update: error, detail',
      'sideband:tool-call: args, result, error',
      'sideband:transcript: text, delta',
    ]);
  });

  it('an event that is not in the table counts as content-bearing', () => {
    expect(isContentBearingEvent('session:something-new')).toBe(true);
    expect(isContentBearingEvent('session:activity')).toBe(false);
  });
});

describe('withheldPayload: the event without its content', () => {
  it('removes exactly the content fields, names the ones that held a value, keeps the rest', () => {
    const at = new Date();
    const out = withheldPayload('sideband:tool-call', {
      sessionId: 's1',
      callId: 'c1',
      toolName: 'log_mood',
      args: { mood: 'low' },
      status: 'executing',
      timestamp: at,
    });
    expect(out).toEqual({
      sessionId: 's1',
      callId: 'c1',
      toolName: 'log_mood',
      status: 'executing',
      timestamp: at,
      redaction_withheld: { fields: ['args'], reason: 'monitoring_duty_required' },
    });
  });

  it('carries the marker even when no content field held a value, so the copy can be told from the full one', () => {
    const out = withheldPayload('sideband:transcript', { sessionId: 's1', itemId: 'i', final: true });
    expect(staffFeedWithheld(out)).toEqual({ fields: [], reason: 'monitoring_duty_required' });
  });

  it('an escalation keeps a line to show, built without the reason', () => {
    const out = withheldPayload('session:escalation-requested', {
      sessionId: 's1',
      urgency: 'high',
      reason: 'they said they have pills',
      message: 'AI requested human attention (high): they said they have pills',
    });
    expect(out.message).toBe('AI requested human attention (high)');
    expect(out).not.toHaveProperty('reason');
    expect(JSON.stringify(out)).not.toContain('pills');
  });

  it('does not change the payload it was given', () => {
    const payload = { sessionId: 's1', text: 'words' };
    withheldPayload('sideband:transcript', payload);
    expect(payload).toEqual({ sessionId: 's1', text: 'words' });
  });

  it('an unclassified event is reduced to the safe keys', () => {
    const out = withheldPayload('session:something-new', { sessionId: 's1', severity: 'high', note: 'free text' });
    expect(out).toEqual({
      sessionId: 's1',
      severity: 'high',
      redaction_withheld: { fields: ['note'], reason: 'event_not_classified' },
    });
  });
});

// Harness audit row 14 (vi). The gate used to decide by event NAME: an event
// listed as carrying no content was sent whole, whatever fields it held. Four
// such events did hold text nothing validated; each is pinned here.
describe('classification is by field: an unclassified field is content', () => {
  const withheldOf = (event: string, payload: Record<string, unknown>) =>
    (withheldPayload(event, payload).redaction_withheld as { fields: string[] }).fields;

  it("sideband:disconnected: the vendor's close string is withheld, the event still arrives", () => {
    const at = new Date();
    const payload = { sessionId: 's1', reason: 'closed: participant Maria said goodbye', disconnectedAt: at };
    expect(gateAltersPayload('sideband:disconnected', payload)).toBe(true);
    expect(withheldPayload('sideband:disconnected', payload)).toEqual({
      sessionId: 's1',
      disconnectedAt: at,
      redaction_withheld: { fields: ['reason'], reason: 'monitoring_duty_required' },
    });
  });

  it('live:closed: a short close code passes; a sentence under the same key, and the raw usage object, do not', () => {
    expect(gateAltersPayload('live:closed', { sessionId: 's1', reason: 'client_closed' })).toBe(false);
    const payload = { sessionId: 's1', reason: 'the caller said they were done', usage: { prompt: 'raw' } };
    expect(gateAltersPayload('live:closed', payload)).toBe(true);
    expect(withheldOf('live:closed', payload)).toEqual(['reason', 'usage']);
  });

  it('live:delegation: the target passes only while it is a code', () => {
    const ok = { sessionId: 's1', delegationId: 'd1', offsetMs: 120, target: 'risk_check' };
    expect(gateAltersPayload('live:delegation', ok)).toBe(false);
    expect(withheldOf('live:delegation', { ...ok, target: 'ask Maria about her sister' })).toEqual(['target']);
  });

  it('sideband:attach-failed: the quoted connection error is withheld', () => {
    const payload = { sessionId: 's1', liveSessionId: 'live_1', error: 'ECONNRESET while sending "I told Maria"' };
    expect(withheldPayload('sideband:attach-failed', payload)).toEqual({
      sessionId: 's1',
      liveSessionId: 'live_1',
      redaction_withheld: { fields: ['error'], reason: 'monitoring_duty_required' },
    });
  });

  it('a text field ADDED to an event later is withheld until somebody classifies it', () => {
    const payload = {
      sessionId: 's1',
      lastActivity: new Date(),
      totalMessages: 4,
      preview: 'the last thing they said',
    };
    expect(gateAltersPayload('session:activity', payload)).toBe(true);
    const out = withheldPayload('session:activity', payload);
    expect(out).not.toHaveProperty('preview');
    expect(out.totalMessages).toBe(4);
    expect(out.redaction_withheld).toEqual({ fields: ['preview'], reason: 'monitoring_duty_required' });
  });

  it('and is reported once per event and field, so it gets classified (never once per fragment)', () => {
    const seen: string[] = [];
    setUnclassifiedFieldReporter((event, field) => seen.push(`${event}.${field}`));
    try {
      for (let i = 0; i < 5; i++) withheldPayload('session:activity', { sessionId: 's1', preview: `p${i}` });
      withheldPayload('session:activity', { sessionId: 's1', other: 'free text here' });
      // Declared content is not "unclassified": it is not reported.
      withheldPayload('sideband:transcript', { sessionId: 's1', delta: 'words' });
      expect(seen).toEqual(['session:activity.preview', 'session:activity.other']);
      // A reporter that throws never costs the event.
      setUnclassifiedFieldReporter(() => {
        throw new Error('logger down');
      });
      expect(() => withheldPayload('session:activity', { sessionId: 's1', preview: 'x' })).not.toThrow();
    } finally {
      setUnclassifiedFieldReporter(null);
    }
  });

  it('a common operational key passes only while its value is a code: a sentence never does', () => {
    const out = withheldPayload('session:risk-score-updated', {
      sessionId: 's1',
      riskScore: 71,
      severity: 'the participant described a plan in detail',
    });
    expect(out).toEqual({
      sessionId: 's1',
      riskScore: 71,
      redaction_withheld: { fields: ['severity'], reason: 'monitoring_duty_required' },
    });
  });

  it('an empty field is kept as it is: the shape of the event does not change and nothing is "withheld"', () => {
    const payload = { sessionId: 's1', outcome: 'unrecorded', kind: null, level: null, riskScore: null, message: 'm' };
    expect(gateAltersPayload('session:page-decision', payload)).toBe(false);
    expect(withheldPayload('session:page-decision', payload)).toEqual({
      ...payload,
      redaction_withheld: { fields: [], reason: 'monitoring_duty_required' },
    });
  });

  it("the server's own delivery note is never content", () => {
    const delivery = { late: true, alertId: 'a-1', at: 'x', ageMs: 5 };
    expect(gateAltersPayload('session:risk-score-updated', { sessionId: 's1', feed_delivery: delivery })).toBe(false);
    expect(
      withheldPayload('sideband:transcript', { sessionId: 's1', delta: 'w', feed_delivery: delivery }),
    ).toMatchObject({
      feed_delivery: delivery,
    });
  });

  it('gateAltersPayload: true for an unknown event and for one that declares content, whatever the payload', () => {
    expect(gateAltersPayload('session:something-new', { sessionId: 's1' })).toBe(true);
    expect(gateAltersPayload('sideband:transcript', { sessionId: 's1' })).toBe(true);
    expect(gateAltersPayload('session:activity', null)).toBe(false);
  });

  // What the events are known to send today (the call sites, 2026-12-22):
  // none of these is altered, so with the gate on they are sent exactly as
  // with it off, to everybody, and the gate is not consulted for them.
  it.each([
    [
      'session:page-decision',
      {
        sessionId: 's1',
        outcome: 'not_delivered',
        kind: 'crisis',
        level: 2,
        riskScore: 80,
        foldedIntoSessionId: null,
        foldedIntoActionId: null,
        message: 'Page NOT sent',
        at: new Date(),
      },
    ],
    [
      'session:risk-score-updated',
      { sessionId: 's1', riskScore: 40, severity: 'medium', at: new Date(), unknown: true },
    ],
    [
      'session:risk-check-required',
      { sessionId: 's1', riskScore: 70, severity: 'high', threshold: 60, delivered: true, requiredAt: new Date() },
    ],
    [
      'session:moderation-terminated',
      { sessionId: 's1', cause: 'self_harm', crisisFlagged: true, timestamp: new Date() },
    ],
    [
      'session:crisis-timer-extended',
      { sessionId: 's1', previousLimitMinutes: 20, ceilingMinutes: 45, extendedAt: new Date() },
    ],
    [
      'session:crisis-flagged',
      { sessionId: 's1', severity: 'high', flaggedBy: 'dr.lee', message: 'Session flagged by dr.lee' },
    ],
    [
      'session:crisis-harness-state',
      {
        sessionId: 's1',
        status: 'care_team_not_notified',
        message: 'CARE TEAM NOT NOTIFIED: ...',
        riskScore: null,
        event: 'session:crisis-detected',
        reason: 'caseload_lookup_failed',
        roles: ['therapist'],
        at: 'x',
      },
    ],
    ['session:started', { sessionId: 's1', userId: 42, username: 'p042', startedAt: new Date() }],
  ] as Array<[string, Record<string, unknown>]>)('%s as it is sent today is not altered', (event, payload) => {
    expect(gateAltersPayload(event, payload)).toBe(false);
  });
});

describe('minimalPayload: what crosses an organisation boundary', () => {
  const ALERT = { alertId: 'ab12cd34-7', at: Date.parse('2026-12-22T00:00:00Z') };

  it('what happened, how severe and when; no name, no text, no factors', () => {
    const out = minimalPayload(
      'session:crisis-detected',
      {
        sessionId: 's1',
        severity: 'high',
        riskScore: 91,
        factors: { phrases: ['end it'] },
        messageId: 5512,
        username: 'jdoe',
        sessionName: 'Talking about Maria',
        detectedAt: new Date('2026-12-22T00:00:00Z'),
        message: 'HIGH risk detected (score: 91) - about someone else',
        subject: 'third_party',
      },
      ALERT,
    );
    expect(out).toEqual({
      sessionId: 's1',
      severity: 'high',
      riskScore: 91,
      messageId: 5512,
      subject: 'third_party',
      detectedAt: new Date('2026-12-22T00:00:00Z'),
      message: `HIGH risk detected (score: 91) (about: third_party) [${STAFF_FEED_WITHHELD_LABELS.organization_unknown}]`,
      redaction_withheld: {
        fields: ['factors', 'message', 'sessionName', 'username'],
        reason: 'organization_unknown',
        alertId: 'ab12cd34-7',
        at: '2026-12-22T00:00:00.000Z',
      },
    });
  });

  it("without an alert it is the receiver's own organisation that is unknown", () => {
    const out = minimalPayload('session:crisis-flagged', { sessionId: 's1', severity: 'high', flaggedBy: 'asmith' });
    expect(out.redaction_withheld).toEqual({ fields: ['flaggedBy'], reason: 'viewer_organization_unknown' });
    expect(out.message).toBe(
      `Session manually flagged as high risk by a member of staff [${STAFF_FEED_WITHHELD_LABELS.viewer_organization_unknown}]`,
    );
  });

  // Every safety-critical event, with the payload its call site sends: which
  // fields are removed (identity and content) and the line that is put in
  // `message`. Everything not listed as removed is kept as it was sent.
  const at = new Date('2026-12-22T00:00:00Z');
  const CASES: Array<[string, Record<string, unknown>, string[], RegExp]> = [
    [
      'session:page-decision',
      {
        sessionId: 's1',
        outcome: 'not_delivered',
        kind: 'vendor_cut',
        level: null,
        riskScore: null,
        foldedIntoSessionId: null,
        foldedIntoActionId: null,
        message: 'Silence check: jdoe stayed silent',
        at,
      },
      ['message'],
      /^On-call page NOT DELIVERED: on-call has NOT been told\. Contact the on-call now\. \(vendor_cut\) \[/,
    ],
    [
      'session:crisis-event-created',
      { sessionId: 's1', severity: 'medium', riskScore: 55, factors: ['hopeless'], detectedAt: at },
      ['factors'],
      /^MEDIUM risk detected \(score: 55\) \[/,
    ],
    [
      'message:crisis-detected',
      {
        clientId: 42,
        threadId: 7,
        messageId: 99,
        crisisEventId: 3,
        severity: 'high',
        riskScore: 80,
        factors: ['x'],
        detectedAt: at,
      },
      ['clientId', 'factors'],
      /^HIGH risk detected in a message to the care team \(score: 80\) \[/,
    ],
    [
      'session:crisis-flagged',
      {
        sessionId: 's1',
        severity: 'high',
        riskScore: 90,
        flaggedBy: 'asmith',
        flaggedAt: at,
        message: 'Session manually flagged as high risk by asmith',
      },
      ['flaggedBy', 'message'],
      /^Session manually flagged as high risk by a member of staff \[/,
    ],
    [
      'session:crisis-unflagged',
      { sessionId: 's1', unflaggedBy: 'asmith', unflaggedAt: at, message: 'Crisis flag removed by asmith' },
      ['message', 'unflaggedBy'],
      /^Crisis flag removed by a member of staff \[/,
    ],
    [
      'session:crisis-wind-down',
      { sessionId: 's1', initiatedBy: 'asmith', injected: false, at },
      ['initiatedBy'],
      /^Crisis wind-down requested by a member of staff: NOT delivered to the assistant \[/,
    ],
    [
      'session:crisis-emergency',
      {
        sessionId: 's1',
        severity: 'high',
        riskScore: 95,
        priority: 'critical',
        message: 'CRITICAL: High-risk crisis detected - about someone else. Immediate attention required',
        subject: 'third_party',
        emergencyAt: at,
        requiresImmediateIntervention: true,
      },
      ['message'],
      /^CRITICAL: High-risk crisis detected - Immediate attention required \[/,
    ],
    [
      'session:crisis-timer-extended',
      { sessionId: 's1', previousLimitMinutes: 30, ceilingMinutes: 60, extendedAt: at },
      [],
      /^Session time limit lifted for a crisis \(30 -> 60 minutes\) \[/,
    ],
    [
      'session:crisis-card-status',
      {
        sessionId: 's1',
        status: 'not_shown',
        reason: 'not_acknowledged',
        message: 'CRISIS CARD NOT CONFIRMED ON SCREEN: the crisis card for this session was sent 20 s ago',
        at: '2026-12-22T00:00:00.000Z',
      },
      ['message'],
      /^CRISIS CARD NOT CONFIRMED ON SCREEN: the participant may not have seen the crisis numbers \(988, text line, 911\)\. Consider reaching the participant another way\. \(not_acknowledged\) \[/,
    ],
    [
      'session:crisis-harness-state',
      {
        sessionId: 's1',
        status: 'corrected',
        message:
          'Correction: this voice session was reported as unmonitored, but its call had already finished when that was declared',
        riskScore: null,
        at: '2026-12-22T00:00:00.000Z',
      },
      ['message'],
      /^Correction: this voice session was reported as unmonitored, but its call had already finished\. There was no monitoring gap\. \[/,
    ],
    [
      'session:crisis-output-guard',
      {
        sessionId: 's1',
        component: 'output_content_guard',
        channel: 'chat',
        surface: 'reply',
        outcome: 'withheld',
        shadow: false,
        reason: 'self_harm_instructions',
        rule: 'flagged',
        repeated: true,
        count: 3,
        patterns: ['quantity_would_kill'],
        scores: { status: 'scored', self_harm_instructions: 0.9 },
        message: 'REPEATED (3 replies withheld in this session). An assistant reply was NOT shown to the participant',
        at,
      },
      ['message', 'patterns', 'scores'],
      /^REPEATED \(3 replies withheld in this session\)\. Output content guard: an assistant reply was NOT shown to the participant; a fixed message was shown instead\. Review the session\. \[/,
    ],
    [
      'session:escalation-requested',
      {
        sessionId: 's1',
        urgency: 'high',
        reason: 'they have pills',
        requestedAt: at,
        message: 'AI requested human attention (high): they have pills',
      },
      ['message', 'reason'],
      /^AI requested human attention \(high\) \[/,
    ],
    [
      'session:risk-check-required',
      { sessionId: 's1', riskScore: 70, severity: 'medium', threshold: 60, delivered: false, requiredAt: at },
      [],
      /^Risk check required: NOT delivered to the assistant \(score: 70\) \[/,
    ],
    [
      'session:risk-assessment-degraded',
      {
        sessionId: 's1',
        component: 'risk_assessor',
        reason: 'timeout',
        message: 'Risk assessment degraded: assessor unavailable, keyword screen only',
        at,
      },
      ['message'],
      /^Risk assessment degraded: assessor unavailable, keyword screen only \[/,
    ],
    [
      'session:moderation-terminated',
      { sessionId: 's1', cause: 'content_filter', crisisFlagged: true, timestamp: at },
      [],
      /^Session ended by moderation \(content_filter\) \[/,
    ],
    [
      'session:text-handoff',
      {
        sessionId: 'chat1',
        continuedFrom: 'voice1',
        reason: 'content',
        kind: 'vendor_cut',
        severity: 'medium',
        participantSeverity: 'none',
        riskScore: 40,
        seededFrom: ['voice1', 'voice0'],
        source: 'server',
        at,
      },
      [],
      /^Voice session continues as a text chat \(vendor_cut; call risk medium; participant risk none\) \[/,
    ],
    [
      'session:eligibility-violation',
      { sessionId: 's1', statedAge: 15, channel: 'chat', endedAt: at },
      ['statedAge'],
      /^Session ended: eligibility violation \(stated age under the minimum\)\. An adverse-event draft was created\. \[/,
    ],
    [
      'session:safety-tool-anomaly',
      {
        sessionId: 's1',
        tool: 'escalate_to_human',
        kind: 'not_offered',
        problem: 'called with {"reason":"pills"}',
        at,
      },
      ['problem'],
      /^Safety tool anomaly \(not_offered on escalate_to_human\) \[/,
    ],
    [
      'sideband:unmonitored',
      { sessionId: 's1', reason: 'sideband_closed', endedAt: at },
      [],
      /^UNMONITORED: this voice session lost its monitoring connection and was ended automatically\./,
    ],
    [
      'sideband:attach-failed',
      {
        sessionId: 's1',
        liveSessionId: 'sess_abc',
        error: 'sideband attach failed after 3 attempts within 8000ms: 401 for jdoe',
        attempts: 3,
        failedAt: at,
      },
      ['error'],
      /^Monitoring could NOT attach to this voice session after 3 attempts: no crisis detection is running on it \[/,
    ],
    [
      'sideband:transcript-unverified',
      { sessionId: 's1', itemId: 'item_1', messageId: 12, reason: 'mic_muted' },
      [],
      /^A voice turn could not be verified \(mic_muted\) \[/,
    ],
    [
      'sideband:error',
      { sessionId: 's1', error: { message: 'refused: "I am Maria"' }, statusCode: 500 },
      ['error'],
      /^Monitoring connection error \(status 500\) \[/,
    ],
    [
      'sideband:disconnected',
      { sessionId: 's1', code: 1006, reason: 'abnormal closure while jdoe spoke', disconnectedAt: at },
      ['reason'],
      /^Monitoring connection closed \(code 1006\) \[/,
    ],
  ];

  it.each(CASES)('%s: operational facts kept, identity and content removed', (event, payload, removed, line) => {
    const out = minimalPayload(event, payload, ALERT);
    expect((out.redaction_withheld as { fields: string[] }).fields).toEqual(removed);
    for (const [key, value] of Object.entries(payload)) {
      if (removed.includes(key)) {
        if (key !== 'message') expect(out).not.toHaveProperty(key);
      } else expect(out[key]).toEqual(value);
    }
    expect(String(out.message)).toMatch(line);
    expect(String(out.message)).toContain('UNCONFIRMED');
    const text = JSON.stringify(out);
    for (const secret of ['jdoe', 'asmith', 'Maria', 'pills', 'hopeless']) expect(text).not.toContain(secret);
  });

  it('those are all the safety-critical events in the table', () => {
    // isSafetyCriticalEvent (adminBroadcast.ts): every session:crisis-* and
    // message:crisis-* name, and its listed set.
    const LISTED = [
      'session:page-decision',
      'session:escalation-requested',
      'session:risk-check-required',
      'session:risk-assessment-degraded',
      'session:moderation-terminated',
      'session:text-handoff',
      'sideband:unmonitored',
      'sideband:attach-failed',
      'sideband:transcript-unverified',
      'sideband:error',
      'sideband:disconnected',
      'session:eligibility-violation',
      'session:safety-tool-anomaly',
    ];
    const critical = Object.keys(STAFF_EVENT_CLASSES).filter(
      (e) => e.startsWith('session:crisis-') || e.startsWith('message:crisis-') || LISTED.includes(e),
    );
    // session:crisis-detected is the first test of this block.
    expect([...CASES.map(([event]) => event), 'session:crisis-detected'].sort()).toEqual(critical.sort());
    // And each has its own line, not the default.
    for (const event of critical) expect(staffFeedOperationalLine(event, {})).not.toBe('Safety event on this session');
    expect(staffFeedOperationalLine('session:crisis-something-new', {})).toBe('Safety event on this session');
  });

  it('a sentence under a safe key does not pass', () => {
    const out = minimalPayload('session:page-decision', { sessionId: 's1', outcome: 'Paged for jdoe in crisis' });
    expect(out).not.toHaveProperty('outcome');
  });

  it('the safe keys never include a free-text or identifying field', () => {
    for (const key of [
      'message',
      'reason',
      'factors',
      'text',
      'delta',
      'args',
      'result',
      'error',
      'username',
      'userId',
      'clientId',
      'flaggedBy',
      'sessionName',
      'problem',
      'data',
    ]) {
      expect(ORG_UNKNOWN_SAFE_KEYS.has(key)).toBe(false);
    }
  });
});
