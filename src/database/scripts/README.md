# src/database/scripts

One-off runners that touch the database directly. Every script imports the
app's `pool` from `src/server/config/db.ts`, so it needs `DATABASE_URL` (and
`DATABASE_SSL=true` against RDS) in the environment; run them with
`npx tsx <path>` from the repo root, or inside the app container. None of
these run automatically. Schema docs: `docs/db.md`; migration history:
`src/database/migrations/` and `MIGRATION_GUIDE.md` in this folder.

## Migrations

Migrations are plain SQL files numbered `NNN_*.sql` with a matching
`NNN_*_rollback.sql` (001, 035 and 036 are intentionally irreversible; see
`docs/db.md`). Number 091 is used by two independent files that both apply,
in filename order (documented in `docs/db.md`). Apply with the range runner:

```sh
node src/database/scripts/runMigrationRange.js 035 046   # inclusive, numeric order
```

Each file runs in its own transaction and `*_rollback.sql` files are skipped
(021 and its rollback use `CONCURRENTLY` and must go through `psql`).
Rollbacks are applied one at a time with `psql -f`, newest first.

To build a database **from empty**, use the bootstrap instead of the range
runner:

```sh
DATABASE_URL=postgresql://postgres:<pw>@localhost:5432/ai_therapist_scratch DATABASE_SSL=false \
  npx tsx src/database/scripts/migrateFromScratch.ts [--to NNN] [--dry-run]
```

It applies every migration 001 to head in one command (no `psql` needed),
refuses a database that already has objects, and carries the special cases
(001 and 021 autocommit, the `conversation_logs` stub before 010, 002 run
last via `tsx`) as the `OVERRIDES` table at the top of the file. CI's
`scripts/redteam-db-setup.sh` is this command plus the red-team seeds.
Environment commands and the backup-first convention: `docs/db.md`, section
"Migrations".

The numbered runners (`runMigration004.js` ... `runMigration034.js`) and
rollbacks (`rollbackMigration011.js` ... `rollbackMigration034.js`) are the
historical per-migration wrappers from before `runMigrationRange.js` existed.
They are kept so an old environment can be reproduced; prefer the range
runner for anything new. `runMigration.js` / `rollbackMigration.js` apply or
revert 003 (the 3NF normalisation) specifically; `patchMigration011.js`
widens the `intervention_actions` action-type constraint after 011.

| Script | What it does |
|---|---|
| `migrateFromScratch.ts [--to NNN] [--dry-run] [--allow-existing]` | Bring an EMPTY database to head (or to `NNN`). Use this for new, scratch and CI databases. Tests: `migrateFromScratch.test.ts`. |
| `runMigrationRange.js <from> <to>` | Forward-apply a numeric range of `.sql` migrations to an existing database. Use this for stage and prod batches. |
| `runMigration.js`, `rollbackMigration.js` | Apply / revert 003 (interactive confirmation on rollback). |
| `runMigrationNNN.js`, `rollbackMigrationNNN.js` | Legacy single-migration wrappers (004, 005, 011, 012, 014-017, 019, 020, 022, 028, 030-034). |
| `patchMigration011.js` | Post-011 constraint patch. |
| `addClientLoggingConfig.js` | Inserts the `client_logging` system_config row (not part of any migration; see `docs/system-config-keys.md`). |

## Data and research runners

| Script | npm alias | What it does | When |
|---|---|---|---|
| `exportDataset.ts` | `npm run export:dataset -- --out <dir>` | De-identified research dataset export (CSV bundle + codebook, optional transcript zip). Refuses output paths under `~/Desktop` or `~/Documents`; `exportDataset.guard.test.ts` covers that guard. | Study analysis handoffs. Spec: `docs/data-access-boundary.md`. |
| `runRetention.ts` | `npm run retention:run` | Manual pass of `dataRetention.service` (recordings age-out, wiped-user grace), even when the nightly scheduler is disabled. | Ad hoc retention enforcement. |
| `runEvals.ts` | `npx tsx ...` | Offline LLM-judge session evals (`--session <id>` or `--all-ended`, judge ensemble from `system_config.evals`). Needs `OPENAI_API_KEY`. | Backfilling or re-judging sessions. Spec: `docs/eval-system.md`. |
| `runPairwiseEvals.ts` | `npx tsx ...` | Pairwise A/B judge across an axis (`--axis ai_model` or `proactive_offering`). Idempotent per prompt version. | Model or prompt comparisons. |
| `runCounterfactual.ts` | `npm run counterfactual -- --session <id>` | Counterfactual backend-model sweep from a session (replay or fork mode). | Model-selection research; fork mode is non-study sessions only. |
| `ingestKnowledge.js` | `npx tsx ...` | Embeds and upserts the RAG seed corpora from `../seeds/` into `knowledge_chunks`. See `../seeds/README.md`. | After migrations 031 + 032, and whenever a seed file changes. |
| `approveKnowledge.js` | `npx tsx ...` | Lists pending knowledge chunks and flips them active (`--all`, `--kind`, `--topic`, `--dry-run`, `--by <name>`). | After each content review. Spec: `docs/rag-approval-review.md`. |
| `recheckErroredLeakChecks.ts` | `npx tsx ... [--session <id>] [--limit <n>] [--include-reviewed] [--include-unchecked] [--requeue]` (`--include-unchecked`, harness PRD R3: also the rows no leak check has run on, which the researcher redaction gate withholds as `leak_check_pending`) | Lists redacted messages whose leak check errored (ai-therapist-288; the ai-therapist-284 outage rows included) with a count, error texts and an estimated re-check cost. Default is list only: no OpenAI call, no write. `--requeue` re-runs the verifier over the unreviewed ones (one OpenAI call each) and overwrites their `redaction_check`. Never prints message text. | After a verifier outage. Stage first. `docs/db.md`, "Redaction leak-check". |
| `requeueLegacyNotableMoments.ts` | `npx tsx ... [--session <id>] [--limit <n>] [--requeue]` | Lists notable-moment bookmarks whose redacted column holds unredacted model text (rows written before ai-therapist-497), with a count, the sessions they span and the date range; never prints message text. Default is list only: no OpenAI call, no write. `--requeue` sends each through the production redactor and then the leak check (paid calls), storing the result in `content_redacted`; a row the redactor rejects is left as it was. Under the researcher redaction gate these rows are withheld (`legacy_unverified`) until this has run and the check passes. | Once per environment before or after turning `researcher_redaction_gate` on; not while redaction is failing (ai-therapist-481). Stage first. |
| `rateAllianceMarkers.ts` | `npx tsx ... [--limit <n>] [--rate] [--session <id> [--force]]` | Lists the eligible sessions (ended sessions of enrolled study participants: a participant account, not sandbox, not withdrawn, never staff, demo, harness or anonymous; redaction complete) with no current working-alliance rating under the current judge version: never rated, errored, or stale because the transcript changed since (ai-therapist-173). Default is list only: no OpenAI call, no write. `--rate` rates them from the redacted transcript (one Decisions API call each; messages waiting for leak review are not read) into `session_alliance_ratings`. A session another run is rating at that moment is skipped, and a failed call never replaces a stored answer. Does not consult `system_config.alliance_markers`; running it is the opt-in. Never prints message text. | Backfill after enabling the measure or bumping the judge version. Stage first. `docs/alliance-markers-2026-11-26.md`. |
| `extractSessionFeatures.ts` | `npx tsx ... [--limit <n>] [--extract] [--session <id> [--force]]` | Lists the eligible sessions (the same rule as `rateAllianceMarkers.ts`: ended sessions of enrolled study participants, redaction complete) with no current session-features row under the current feature-set version: never coded, errored, or stale because the transcript changed since (ai-therapist-172). Default is list only: no OpenAI call, no write. `--extract` codes them from the redacted transcript (one Decisions API call each; messages waiting for leak review are not read) into `session_features`. A session another run is coding at that moment is skipped, and a failed call never replaces a stored answer. Does not consult `system_config.session_features`; running it is the opt-in. Never prints message text or which variables were found. | Backfill after enabling the measure or bumping the feature-set version. Stage first. `docs/session-features-2026-11-27.md`. |
| `importToSquawk.ts` | `npx tsx ... [--dry-run]` | One-time import of local accounts and organisations into Squawk (needs `SQUAWK_ADMIN_TOKEN` on the command line, never in `.env`). | Done once per deployment at the Squawk cutover; idempotent. `docs/squawk-auth.md`. |

## Rules of thumb

- Read-only investigation belongs in `psql`; these scripts all write.
- Anything that writes participant data on prod runs through the on-call
  SOP (`docs/on-call-sop.md`) and gets logged in Flightdeck.
- New one-off scripts go here (database) or in `scripts/` at the repo root
  (ops and external services), with a header comment stating purpose, env
  needs, and an example invocation, in the style of `exportDataset.ts`.
