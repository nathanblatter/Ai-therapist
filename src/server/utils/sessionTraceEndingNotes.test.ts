// What the session trace says about an ending row's detail (harness wave 4):
// the cause, a replaced reason, a safety path decided without a readable risk
// state, and a late record. Built from codes; never free text from a vendor
// or a participant.
import { describe, it, expect } from 'vitest';
import { endingRecordNotes } from './sessionTraceAssemble.js';
import { END_REASON_LABEL } from '../../shared/sessionTrace.js';

describe('endingRecordNotes', () => {
  it('a detail that carries none of it adds nothing: every existing ending line is unchanged', () => {
    expect(endingRecordNotes({})).toBe('');
    expect(endingRecordNotes({ server_reason: 'duration_limit', ended_by: 'system' })).toBe('');
    expect(endingRecordNotes({ client_cause: 'participant_ended', risk_not_assessed_turns: 2 })).toBe('');
    expect(endingRecordNotes({ recorded_late: false, spanned_server_restart: true })).toBe('');
  });

  it('a lost monitoring connection says its specific cause', () => {
    expect(endingRecordNotes({ sideband_cause: 'sideband reconnect exhausted after 5 attempts' })).toBe(
      '; cause: sideband reconnect exhausted after 5 attempts',
    );
  });

  it('a reason the server replaced says what was reported and why', () => {
    expect(endingRecordNotes({ reported_reason: 'abandoned', reason_replaced_because: 'vendor_evidence' })).toBe(
      `; reported as "${END_REASON_LABEL.abandoned}", replaced because the server holds a vendor termination for this session`,
    );
    expect(
      endingRecordNotes({ reported_reason: 'monitoring_lost', reason_replaced_because: 'sideband_not_back' }),
    ).toContain('replaced because the monitoring connection was not back after a server restart');
    // The weaker inference says what it cannot rule out.
    expect(
      endingRecordNotes({ reported_reason: 'abandoned', reason_replaced_because: 'no_sign_of_life_since_restart' }),
    ).toContain(
      'it was live before this server process started and showed no sign of life after; a browser that had already left cannot be ruled out',
    );
  });

  it('a safety path decided without a readable risk state says whose knowledge it was', () => {
    expect(endingRecordNotes({ safety_path_from: 'browser', risk_state_unreadable_at_end: true })).toBe(
      "; on the safety path although the session's risk could not be read: the participant's browser had received the high-risk signal",
    );
    expect(endingRecordNotes({ safety_path_from: 'server_memory' })).toBe(
      "; on the safety path although the session's risk could not be read: this server had sent the high-risk crisis card",
    );
  });

  it('a record written by the background retry says "recorded late", how, and by how much', () => {
    expect(
      endingRecordNotes({
        recorded_late: true,
        recorded_late_by_ms: 12_000,
        recorded_late_first_attempt: 'write_failed',
        recorded_late_attempts: 3,
      }),
    ).toBe('; recorded late: the first write failed, written 12 s later');
    expect(
      endingRecordNotes({
        recorded_late: true,
        recorded_late_by_ms: 400,
        recorded_late_first_attempt: 'write_timed_out',
      }),
    ).toBe('; recorded late: the first write did not finish in time, written 1 s later');
    expect(endingRecordNotes({ recorded_late: true })).toBe('; recorded late: the first write failed');
  });

  it('several at once, in a fixed order', () => {
    expect(
      endingRecordNotes({
        recorded_late: true,
        recorded_late_by_ms: 2_000,
        sideband_cause: 'no monitoring connection for 95 s (not back after a server restart)',
        reported_reason: 'monitoring_lost',
        reason_replaced_because: 'sideband_not_back',
      }),
    ).toBe(
      '; cause: no monitoring connection for 95 s (not back after a server restart)' +
        `; reported as "${END_REASON_LABEL.monitoring_lost}", replaced because the monitoring connection was not back after a server restart` +
        '; recorded late: the first write failed, written 2 s later',
    );
  });

  it('the restart reason has its own words in the trace', () => {
    expect(END_REASON_LABEL.server_restarted).toBe(
      'the server restarted (or was deployed) and the session did not come back',
    );
  });
});
