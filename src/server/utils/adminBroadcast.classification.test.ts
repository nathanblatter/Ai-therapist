// Every event sent through the staff broadcast helpers has a content
// classification (utils/staffEventClasses.ts), and the two reduced payloads
// built from it hold what they say they hold.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ORG_UNKNOWN_SAFE_KEYS,
  STAFF_EVENT_CLASSES,
  isContentBearingEvent,
  minimalPayload,
  withheldPayload,
} from './staffEventClasses.js';
import { STAFF_FEED_WITHHELD_LABELS, staffFeedWithheld } from '../../shared/staffFeed.js';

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
  { re: /\bbroadcastAdminEvent(?:ForSession)?\(\s*[\w.]+,\s*([^,)]+?)\s*,/g, what: 'broadcastAdminEvent' },
  { re: /\bbroadcastSystemAlert\(\s*[\w.]+,\s*([^,)]+?)\s*,/g, what: 'broadcastSystemAlert' },
  { re: /\bemitSummaryEvent\(\s*([^,)]+?)\s*,/g, what: 'emitSummaryEvent' },
  { re: /\bemitEscalationEvent\(\s*([^,)]+?)\s*,/g, what: 'emitEscalationEvent' },
];
// Call sites whose event argument is not a string literal, and what it is.
const INDIRECT: Record<string, string[]> = {
  // inputScreen.service.ts: export const INPUT_SCREENED_EVENT = 'session:input-screened'
  INPUT_SCREENED_EVENT: ['session:input-screened'],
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
    expect(unresolved).toEqual([]);
  });

  it('every event name found in the source is in the table', () => {
    const missing = [...found.keys()].filter((name) => !(name in STAFF_EVENT_CLASSES)).sort();
    expect(missing).toEqual([]);
  });

  it('the table lists nothing that is no longer sent', () => {
    const stale = Object.keys(STAFF_EVENT_CLASSES)
      .filter((name) => !found.has(name))
      .sort();
    expect(stale).toEqual([]);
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
      'session:eligibility-review: reasoning',
      'session:escalation-requested: reason, message',
      'session:notable-moment: reason',
      'session:openai-update: data',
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

describe('minimalPayload: what crosses an organisation boundary', () => {
  it('which session, how severe and when; no name, no text, no factors', () => {
    const out = minimalPayload('session:crisis-detected', {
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
    });
    expect(out).toEqual({
      sessionId: 's1',
      severity: 'high',
      riskScore: 91,
      detectedAt: new Date('2026-12-22T00:00:00Z'),
      message: STAFF_FEED_WITHHELD_LABELS.organization_unknown,
      redaction_withheld: {
        fields: ['factors', 'message', 'messageId', 'sessionName', 'subject', 'username'],
        reason: 'organization_unknown',
      },
    });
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
