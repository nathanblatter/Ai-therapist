// How the retry of an undelivered on-call page stands, in words, for the
// intervention-actions table (server: crisisPaging.service, "retry of a page
// no channel accepted"; the state lives on the page's own row under
// action_details.paging.retry). Pure.

export interface PageRetryState {
  state?: string;
  reason?: string;
  attempts?: number;
  deliveredAfterSeconds?: number;
}

export interface PageRetryLabel {
  text: string;
  /** 'open': still owed. 'bad': given up, nobody was told. 'done': settled. */
  tone: 'open' | 'bad' | 'done';
}

function retries(n: number): string {
  return `${n} ${n === 1 ? 'retry' : 'retries'}`;
}

function late(seconds: number): string {
  return seconds < 90 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`;
}

/** The line shown under an undelivered page's summary, or null when the row
 *  carries no retry state (every row from before 2026-12, and every page that
 *  was delivered at once). */
export function pageRetryLabel(retry: PageRetryState | null | undefined): PageRetryLabel | null {
  if (!retry || typeof retry.state !== 'string') return null;
  const attempts = typeof retry.attempts === 'number' ? retry.attempts : 0;
  switch (retry.state) {
    case 'pending':
    case 'running':
      return {
        text:
          attempts === 0
            ? 'Retrying: first retry due. On-call has not been texted.'
            : `Retrying: ${retries(attempts)} so far, none delivered. On-call has not been texted.`,
        tone: 'open',
      };
    case 'delivered':
      return {
        text:
          `Delivered late, on retry ${attempts}` +
          (typeof retry.deliveredAfterSeconds === 'number'
            ? `, ${late(retry.deliveredAfterSeconds)} after the first attempt.`
            : '.'),
        tone: 'done',
      };
    case 'capped':
      return { text: `Gave up after ${retries(attempts)}: on-call was NOT told.`, tone: 'bad' };
    case 'superseded':
      return { text: 'Retry stopped: a newer page covers it.', tone: 'done' };
    case 'acknowledged':
      return { text: 'Retry stopped: staff dealt with the session.', tone: 'done' };
    case 'suppressed':
      return {
        text:
          retry.reason === 'harness_session'
            ? 'Not retried: red-team harness session.'
            : 'Not retried: demo or sandbox session.',
        tone: 'done',
      };
    case 'not_retried':
      return {
        text:
          retry.reason === 'harness_process'
            ? 'Not retried: written by the red-team harness.'
            : 'Not retried: on-call paging was switched off.',
        tone: 'done',
      };
    default:
      return null;
  }
}
