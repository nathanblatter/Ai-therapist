// The single definition, in SQL, of "may a researcher be served this message
// row's redacted text?" (harness PRD R3, ai-therapist-491).
//
// Until this module, a researcher view selected content_redacted and nothing
// asked how it got there: a row whose leak check flagged it, errored, or never
// ran was served like a checked one, and so was text some writer had copied
// into the redacted column without redacting it. Under the researcher
// redaction gate (services/researcherRedactionGate.service.ts) every such view
// builds its text column from here instead.
//
// Every function takes the alias of the `messages` table in the caller's
// query; leave it out only when that table is unaliased (the expressions are
// then qualified with `messages.`).
//
// redactionHoldReasonSql(alias) is an SQL expression that is NULL when the
// row's redacted text may be served, and otherwise one of the
// REDACTION_HOLD_REASONS (shared/researcherRedactionGate.ts). A row is served
// when one of these holds:
//
//   - there is nothing to serve or withhold: the row is outside the redaction
//     scope (a machine-authored system row) and its redacted column is NULL
//     (the reader gets NULL, as before), or the redacted text is empty;
//   - a person reviewed it in Redaction Review (redaction_review_log) and the
//     text has not changed since (see "changed" below);
//   - it is machine-authored text the server wrote into both columns itself
//     and that contains nothing of the participant (BY_CONSTRUCTION below);
//   - the leak check ran on this text, answered, and did not flag it.
//
// One kind of row outside the scope is withheld by name: a notable-moment
// bookmark (flag_notable_moment, ai-therapist-497) stores the model's sentence
// about the conversation in `content` with a NULL redacted column, and the
// redaction job never visits it (db/redactionScope.ts; the scope predicate is
// pinned by the session_integrity_flags view of migration 141, so widening it
// needs its own migration). It has no text to serve, and it says so
// ('not_redacted') instead of reading as an empty row.
//
// Everything else is withheld. In particular a row that was never checked is
// 'leak_check_pending': unknown, and unknown is not clean. So is a row whose
// text CHANGED after its last check or review: the verdict was about other
// text. The redacted text changes in two ways, and each leaves a time in the
// row's metadata:
//   - edited_at: a member of staff edited it (db/messages.queries
//     updateMessage);
//   - redacted_at: the redaction job wrote it (sessionRedaction.service, and
//     again whenever a row is re-redacted, for example by
//     scripts/findInvalidRedactions.ts --re-redact, which empties the column
//     and runs the job again).
// A check or a review counts only if it is at least as new as both. Without
// the second, an old `flagged: false` or an old approval would verify text
// the redaction model wrote afterwards and nobody has looked at.
// (A correction in Redaction Review writes the text and its review row in one
// transaction, so the review is never older than the text it wrote.)
//
// Timestamps are compared as text. metadata.edited_at, metadata.redacted_at
// and redaction_check.checked_at are all Date.toISOString() output, and the
// review time is formatted to the same shape, so the comparison orders them
// correctly; a malformed value can make a row read as unverified but can
// never raise an error in a transcript query.
import { redactableRowsSql } from './redactionScope.js';
import { leakCheckErroredSql, leakCheckFlaggedSql } from './leakCheckSql.js';
import type { RedactionHoldReason } from '../../shared/researcherRedactionGate.js';

const ISO_UTC_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

/** The name every column reference is qualified with: the caller's alias,
 *  or the table's own name for a query with an unaliased `messages`. Always
 *  qualified: inside the review-log subquery a bare `message_id` would mean
 *  the log's own column, and every row would read as reviewed. */
function tableName(alias?: string): string {
  return alias || 'messages';
}

function prefix(alias?: string): string {
  return `${tableName(alias)}.`;
}

/** When the row's redacted text last changed (ISO text): the later of a
 *  staff edit and a (re-)redaction, or NULL when neither is recorded.
 *  GREATEST ignores a NULL argument and is NULL only when both are. */
function textChangedAtSql(alias?: string): string {
  const q = prefix(alias);
  return `GREATEST(${q}metadata->>'edited_at', ${q}metadata->>'redacted_at')`;
}

/** ISO text of the newest Redaction Review action on the row, or NULL. */
function lastReviewedAtSql(alias?: string): string {
  return `(SELECT to_char(MAX(rrl.created_at) AT TIME ZONE 'UTC', ${ISO_UTC_FORMAT})
             FROM redaction_review_log rrl
            WHERE rrl.message_id = ${prefix(alias)}message_id)`;
}

/** A person approved or corrected the row in Redaction Review, and the text
 *  has not been edited or re-redacted since. */
export function humanReviewedSql(alias?: string): string {
  const reviewed = lastReviewedAtSql(alias);
  const changed = textChangedAtSql(alias);
  return `(${reviewed} IS NOT NULL AND (${changed} IS NULL OR ${reviewed} >= ${changed}))`;
}

/** The leak check on record answered for text that has since been edited or
 *  re-redacted. */
function checkStaleSql(alias?: string): string {
  const changed = textChangedAtSql(alias);
  const checked = `(${prefix(alias)}metadata->'redaction_check'->>'checked_at')`;
  return `(${changed} IS NOT NULL AND (${checked} IS NULL OR ${checked} < ${changed}))`;
}

function hasCheckSql(alias?: string): string {
  return `(COALESCE(${prefix(alias)}metadata, '{}'::jsonb) ? 'redaction_check')`;
}

/** The leak check ran on the current text, answered, and did not flag it.
 *  `flagged` must be a literal false: null (errored) and absent are unknown. */
export function leakCheckPassedSql(alias?: string): string {
  const q = prefix(alias);
  return `(${hasCheckSql(alias)}
    AND NOT ${checkStaleSql(alias)}
    AND NOT ${leakCheckErroredSql(tableName(alias))}
    AND (${q}metadata->'redaction_check'->>'flagged') = 'false')`;
}

/**
 * Rows whose redacted column the server filled in itself, at write time, with
 * text it authored and that carries nothing from the participant:
 *   - the scripted opening line (utils/openingLine.ts, chat.routes.ts): the
 *     study's fixed wording plus the organisation's crisis contact;
 *   - the "no assistant speech after a clinical steer" note
 *     (sidebandManager): two numbers in a fixed sentence.
 * `redacted_at` is written only by the redaction job, so its absence says the
 * text is still the server's own and not a model's rewrite of something a
 * browser logged with a forged marker (a browser cannot set content_redacted:
 * routes/public/logs.routes.ts always stores NULL).
 */
function byConstructionSql(alias?: string): string {
  const q = prefix(alias);
  const meta = `COALESCE(${q}metadata, '{}'::jsonb)`;
  return `(NOT (${meta} ? 'redacted_at') AND NOT (${meta} ? 'edited_at') AND (
      (${q}role = 'assistant' AND (${meta}->>'opening_line') = 'true')
      OR (${q}role = 'system' AND ${q}message_type = 'system' AND (${meta}->>'source') = 'live-steer-unresolved')))`;
}

/**
 * NULL when a researcher may be served the row's redacted text, otherwise the
 * reason it is withheld (a RedactionHoldReason). See the file header.
 */
export function redactionHoldReasonSql(alias?: string): string {
  const q = prefix(alias);
  const inScope = redactableRowsSql(tableName(alias));
  const meta = `COALESCE(${q}metadata, '{}'::jsonb)`;
  const reason = (r: RedactionHoldReason) => `'${r}'`;
  return `(CASE
      WHEN ${q}content_redacted IS NULL AND ${q}message_type = 'notable_moment'
           AND btrim(COALESCE(${q}content, '')) <> '' THEN ${reason('not_redacted')}
      WHEN ${q}content_redacted IS NULL AND NOT ${inScope} THEN NULL
      WHEN ${q}content_redacted IS NULL AND (${meta} ? 'redaction_error') THEN ${reason('redaction_failed')}
      WHEN ${q}content_redacted IS NULL THEN ${reason('redaction_pending')}
      WHEN btrim(${q}content_redacted) = '' THEN NULL
      WHEN ${humanReviewedSql(alias)} THEN NULL
      WHEN ${byConstructionSql(alias)} THEN NULL
      WHEN ${leakCheckPassedSql(alias)} THEN NULL
      WHEN NOT ${inScope} THEN ${reason('legacy_unverified')}
      WHEN NOT ${hasCheckSql(alias)} OR ${checkStaleSql(alias)} THEN ${reason('leak_check_pending')}
      WHEN ${leakCheckErroredSql(tableName(alias))} THEN ${reason('leak_check_errored')}
      WHEN ${leakCheckFlaggedSql(tableName(alias))} THEN ${reason('leak_flagged')}
      ELSE ${reason('leak_check_pending')}
    END)`;
}

/** Boolean form: the row's redacted text may be served to a researcher. */
export function redactionVerifiedSql(alias?: string): string {
  return `(${redactionHoldReasonSql(alias)} IS NULL)`;
}

/** The redacted text when it may be served, else NULL. */
export function verifiedRedactedTextSql(alias?: string): string {
  return `(CASE WHEN ${redactionVerifiedSql(alias)} THEN ${prefix(alias)}content_redacted ELSE NULL END)`;
}
