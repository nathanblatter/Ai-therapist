import { describe, it, expect } from 'vitest';
import { formatSwitch, notRecordedReason, orderedSwitchIds, type ConfigRecord } from './SessionConfigRecord';

// The admin panel for the per-session version record (PRD R1). A session
// without a record reads "not recorded" with the reason; a switch that could
// not be read reads "unknown"; neither is ever shown as off or as a default.
describe('notRecordedReason', () => {
  it('a recorded session has no reason', () => {
    expect(notRecordedReason({ state: 'recorded' })).toBeNull();
  });

  it('a failed capture says the configuration is not known, with the error', () => {
    const text = notRecordedReason({ state: 'failed', reason: 'write_failed', error: 'connection terminated' });
    expect(text).toContain('could not be written');
    expect(text).toContain('connection terminated');
    expect(text).toContain('not known');
  });

  it('a missing migration names it', () => {
    expect(notRecordedReason({ state: 'not_recorded', reason: 'migration_missing' })).toContain('migration 140');
  });

  it('no row: says there is no record', () => {
    expect(notRecordedReason({ state: 'not_recorded', reason: 'no_record' })).toContain('no version record');
  });
});

describe('formatSwitch', () => {
  it('unknown, absent and a missing reading are words, never a value', () => {
    expect(formatSwitch({ state: 'unknown' })).toBe('unknown (could not be read)');
    expect(formatSwitch({ state: 'absent' })).toBe('absent (code default)');
    expect(formatSwitch(undefined)).toBe('not recorded');
  });

  it('shows the recorded value as it is', () => {
    expect(formatSwitch({ state: 'set', value: false })).toBe('false');
    expect(formatSwitch({ state: 'set', value: 'on' })).toBe('on');
    expect(formatSwitch({ state: 'set', value: { mode: 'ab_test' } })).toBe('{"mode":"ab_test"}');
  });
});

describe('orderedSwitchIds', () => {
  it('registry order first, then whatever else the record holds', () => {
    const record = {
      snapshot: {
        switches: {
          'features.zzz_new': { state: 'set', value: true },
          'env.SIDEBAND_ENABLED': { state: 'absent' },
          'features.aaa_new': { state: 'set', value: true },
        },
      },
    } as unknown as ConfigRecord;
    expect(orderedSwitchIds(record, ['features.voice_enabled', 'env.SIDEBAND_ENABLED'])).toEqual([
      'features.voice_enabled',
      'env.SIDEBAND_ENABLED',
      'features.aaa_new',
      'features.zzz_new',
    ]);
  });
});
