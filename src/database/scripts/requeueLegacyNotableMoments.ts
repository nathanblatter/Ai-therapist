// Old notable-moment bookmarks whose redacted column holds unredacted model
// text (harness PRD R3 gap 4, ai-therapist-497 / 491): list them, and
// optionally re-redact and leak-check them.
//
// Usage:
//   npx tsx src/database/scripts/requeueLegacyNotableMoments.ts [--session <id>] [--limit <n>]
//   npx tsx src/database/scripts/requeueLegacyNotableMoments.ts --requeue [--session <id>] [--limit <n>]
//
// Default is LIST ONLY: no OpenAI call and no write. It prints how many such
// rows there are, how many sessions they span and the date range. It never
// prints message text.
//
// --requeue sends each row's stored sentence through the production redactor
// (redactPHIBatch: paid model calls, usage recorded under purpose `redaction`)
// and stores the result in content_redacted, then runs the leak check on it
// (one more call per row). A row the redactor rejects is left as it was. While
// the researcher redaction gate is on, a row is served to researchers again
// only once its leak check has passed; a row the check flags stays withheld
// (notable-moment rows are not offered by Redaction Review).
//
// Do NOT run --requeue while redaction is failing (ai-therapist-481): every
// session would fail and nothing would change. Run on stage first.
//
// Reads DATABASE_URL like the app. Not run by CI.
import { pool } from '../../server/config/db.js';
import {
  listLegacyNotableMoments,
  requeueLegacyNotableMoments,
} from '../../server/services/legacyNotableMoments.service.js';

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const requeue = process.argv.includes('--requeue');
  const sessionId = getArg('--session') ?? null;
  const limitArg = getArg('--limit');
  const limit = limitArg === undefined ? null : Number(limitArg);
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    console.error(`[NotableMoments] --limit must be a positive integer, got ${limitArg}`);
    process.exitCode = 1;
    return;
  }

  const rows = await listLegacyNotableMoments({ sessionId, limit });
  const sessions = new Set(rows.map((r) => r.session_id)).size;
  const chars = rows.reduce((sum, r) => sum + r.chars, 0);
  console.log(
    `[NotableMoments] ${rows.length} notable-moment row(s) with unverified text in the redacted column ` +
      `across ${sessions} session(s)` +
      (rows.length ? `; from ${rows[0].created_at} to ${rows[rows.length - 1].created_at}` : '') +
      `; ${chars.toLocaleString('en-US')} characters in all`,
  );

  if (!requeue) {
    console.log(
      '[NotableMoments] list only: nothing was sent or written. Re-run with --requeue to re-redact and leak-check these rows (paid model calls).',
    );
    return;
  }
  if (rows.length === 0) {
    console.log('[NotableMoments] nothing to do.');
    return;
  }
  console.log(`[NotableMoments] --requeue: re-redacting ${rows.length} row(s) now...`);
  const result = await requeueLegacyNotableMoments(rows);
  console.log(
    `[NotableMoments] done over ${result.sessions} session(s): ${result.redacted} re-redacted, ` +
      `${result.notRedacted} left as they were (rejected or not judged), ` +
      `${result.failedSessions} session(s) failed outright; leak check: ${result.checked} checked ` +
      `(${result.flagged} flagged, still withheld), ${result.errored} errored`,
  );
}

main()
  .catch((err) => {
    console.error('[NotableMoments] failed:', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
