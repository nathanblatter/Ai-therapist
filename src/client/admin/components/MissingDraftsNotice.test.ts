import { beforeEach, describe, expect, it, vi } from 'vitest';

const warning = vi.hoisted(() => vi.fn());
vi.mock('../../shared/components/Toast', () => ({ toast: { warning } }));

import { showMissingDrafts } from './MissingDraftsNotice';
import { aeDraftsMissingTitle } from '../../../shared/aeDraftsMissing';

beforeEach(() => warning.mockReset());

describe('the live notice about missing adverse-event drafts', () => {
  it('says how many, where to look, and stays a minute', () => {
    showMissingDrafts({ missing: 1, at: '2026-12-23T12:00:00Z' });
    showMissingDrafts({ missing: 3, at: '2026-12-23T12:00:00Z' });
    expect(warning.mock.calls).toEqual([
      ['1 adverse event draft missing after a high-risk flag. See the Work Queue.', 60_000],
      ['3 adverse event drafts missing after a high-risk flag. See the Work Queue.', 60_000],
    ]);
    expect(aeDraftsMissingTitle(3)).toBe('3 adverse event drafts missing after a high-risk flag');
  });

  it('shows nothing for a payload that is not one', () => {
    for (const data of [undefined, null, {}, { missing: 0 }, { missing: 1.5 }, { missing: '2' }])
      showMissingDrafts(data);
    expect(warning).not.toHaveBeenCalled();
  });
});
