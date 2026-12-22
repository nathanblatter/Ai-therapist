// The gate's SQL is exercised against a real Postgres in
// redactionGate.live.test.ts (not run by CI). These checks need no database
// and pin the properties a query-text mistake would break.
import { describe, it, expect } from 'vitest';
import { redactionHoldReasonSql, redactionVerifiedSql, verifiedRedactedTextSql } from './redactionVerifiedSql.js';
import { messageTextSql, redactionHoldSelectSql } from './adminSessions.queries.js';
import { REDACTION_HOLD_REASONS } from '../../shared/researcherRedactionGate.js';

describe('redactionHoldReasonSql', () => {
  it('names every reason, and only reasons the shared vocabulary has', () => {
    const sql = redactionHoldReasonSql('m');
    const used = new Set([...sql.matchAll(/THEN '([a-z_]+)'/g)].map((m) => m[1]));
    expect([...used].sort()).toEqual([...REDACTION_HOLD_REASONS].sort());
    expect(sql).toMatch(/ELSE 'leak_check_pending'/); // anything unrecognised is unknown, not clean
  });

  it('every column reference is qualified, with or without an alias', () => {
    // Found by the live test: inside the review-log subquery a bare
    // `message_id` is the log's own column, which made every row "reviewed".
    for (const [sql, name] of [
      [redactionHoldReasonSql('m'), 'm'],
      [redactionHoldReasonSql(), 'messages'],
    ] as const) {
      expect(sql).toContain(`rrl.message_id = ${name}.message_id`);
      expect(sql).not.toMatch(/[^.\w](content_redacted|metadata|message_type|role|message_id)\b/);
    }
  });

  it('a notable moment with raw text and no redacted copy is withheld by name, before the out-of-scope pass-through', () => {
    const sql = redactionHoldReasonSql('m');
    const named = sql.indexOf("m.message_type = 'notable_moment'");
    expect(named).toBeGreaterThan(-1);
    expect(sql.slice(named, named + 200)).toContain("THEN 'not_redacted'");
    expect(named).toBeLessThan(sql.indexOf('THEN NULL'));
  });

  it('a check or a review older than the last change to the text does not count: edit or re-redaction', () => {
    const sql = redactionHoldReasonSql('m');
    const changed = "GREATEST(m.metadata->>'edited_at', m.metadata->>'redacted_at')";
    // Once in the review rule, twice in the stale-check rule (which appears
    // in the passing-check rule and again where the reason is named).
    expect(sql.split(changed).length - 1).toBeGreaterThanOrEqual(4);
    expect(sql).toContain(`(m.metadata->'redaction_check'->>'checked_at') < ${changed}`);
    expect(sql).toMatch(/rrl\.message_id = m\.message_id\) >= GREATEST\(/);
    // No comparison against edited_at alone is left.
    expect(sql.replaceAll(changed, '')).not.toMatch(/[<>]=?\s*\(?m\.metadata->>'edited_at'/);
  });

  it('a passing check must be a literal false: null and absent are not', () => {
    expect(redactionHoldReasonSql('m')).toContain("(m.metadata->'redaction_check'->>'flagged') = 'false'");
  });

  it('the boolean and text forms are built from it', () => {
    expect(redactionVerifiedSql('m')).toBe(`(${redactionHoldReasonSql('m')} IS NULL)`);
    expect(verifiedRedactedTextSql('m')).toBe(
      `(CASE WHEN ${redactionVerifiedSql('m')} THEN m.content_redacted ELSE NULL END)`,
    );
  });
});

describe('the message text column', () => {
  it('without verifiedOnly it is exactly what it was', () => {
    expect(messageTextSql('content_redacted')).toBe('content_redacted');
    expect(messageTextSql('content_redacted', 'm')).toBe('m.content_redacted');
    expect(messageTextSql('content_redacted', 'm', false)).toBe('m.content_redacted');
    expect(messageTextSql('content', 'm')).toBe('COALESCE(m.content, m.content_redacted)');
    expect(redactionHoldSelectSql('content_redacted', 'm')).toBe('');
    expect(redactionHoldSelectSql('content_redacted', 'm', false)).toBe('');
  });

  it('verifiedOnly never touches the raw column: a therapist or live read is unchanged', () => {
    expect(messageTextSql('content', 'm', true)).toBe('COALESCE(m.content, m.content_redacted)');
    expect(redactionHoldSelectSql('content', 'm', true)).toBe('');
  });

  it('verifiedOnly on the redacted column selects verified text and the reason', () => {
    expect(messageTextSql('content_redacted', 'm', true)).toBe(verifiedRedactedTextSql('m'));
    expect(redactionHoldSelectSql('content_redacted', 'm', true)).toBe(
      `${redactionHoldReasonSql('m')} as redaction_hold,`,
    );
  });
});
