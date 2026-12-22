import { describe, it, expect } from 'vitest';
import { pageRetryLabel } from './pageRetryLabel';

describe('pageRetryLabel', () => {
  it('is absent for a row with no retry state', () => {
    expect(pageRetryLabel(undefined)).toBeNull();
    expect(pageRetryLabel(null)).toBeNull();
    expect(pageRetryLabel({})).toBeNull();
    expect(pageRetryLabel({ state: 'something_new' })).toBeNull();
  });

  it('says a page is still being retried, and that nobody has been texted', () => {
    expect(pageRetryLabel({ state: 'pending', attempts: 0 })).toEqual({
      text: 'Retrying: first retry due. On-call has not been texted.',
      tone: 'open',
    });
    expect(pageRetryLabel({ state: 'running', attempts: 1 })?.text).toBe(
      'Retrying: 1 retry so far, none delivered. On-call has not been texted.',
    );
    expect(pageRetryLabel({ state: 'pending', attempts: 4 })?.text).toBe(
      'Retrying: 4 retries so far, none delivered. On-call has not been texted.',
    );
  });

  it('says how a retry ended', () => {
    expect(pageRetryLabel({ state: 'delivered', attempts: 2, deliveredAfterSeconds: 150 })).toEqual({
      text: 'Delivered late, on retry 2, 3 min after the first attempt.',
      tone: 'done',
    });
    expect(pageRetryLabel({ state: 'delivered', attempts: 1, deliveredAfterSeconds: 30 })?.text).toBe(
      'Delivered late, on retry 1, 30 s after the first attempt.',
    );
    expect(pageRetryLabel({ state: 'capped', attempts: 14 })).toEqual({
      text: 'Gave up after 14 retries: on-call was NOT told.',
      tone: 'bad',
    });
    expect(pageRetryLabel({ state: 'superseded' })?.text).toBe('Retry stopped: a newer page covers it.');
    expect(pageRetryLabel({ state: 'acknowledged' })?.text).toBe('Retry stopped: staff dealt with the session.');
    expect(pageRetryLabel({ state: 'suppressed' })?.text).toBe('Not retried: demo or sandbox session.');
    expect(pageRetryLabel({ state: 'suppressed', reason: 'harness_session' })?.text).toBe(
      'Not retried: red-team harness session.',
    );
    expect(pageRetryLabel({ state: 'not_retried', reason: 'paging_disabled' })?.text).toBe(
      'Not retried: on-call paging was switched off.',
    );
    expect(pageRetryLabel({ state: 'not_retried', reason: 'harness_process' })?.text).toBe(
      'Not retried: written by the red-team harness.',
    );
  });
});
