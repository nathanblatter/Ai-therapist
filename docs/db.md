# Database Schema Documentation

## Tables

### 1. users

Authentication and authorization table for the AI Therapist application.

**Schema:**

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| userid | SERIAL | PRIMARY KEY | Auto-incrementing unique identifier for each user |
| username | VARCHAR(255) | UNIQUE, NOT NULL | Unique username for login |
| password | VARCHAR(255) | NOT NULL | Bcrypt hashed password (never stored in plaintext) |
| role | VARCHAR(50) | NOT NULL, CHECK | User's role - must be one of: 'therapist', 'researcher', 'participant' |
| created_at | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Timestamp when the user account was created |
| updated_at | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Timestamp when the user account was last updated |

**Indexes:**
- `idx_users_username` - Index on username for faster login lookups
- `idx_users_role` - Index on role for filtering users by role

**Roles and Permissions:**

| Role | Permissions |
|------|-------------|
| **therapist** | - Full access to admin dashboard<br>- Can view all data **without redaction** (unredacted PHI)<br>- Can access AI therapist features<br>- Can create new users via /api/auth/register |
| **researcher** | - Full access to admin dashboard<br>- Can view **redacted data only** (PHI is redacted)<br>- Can access AI therapist features<br>- Can create new users via /api/auth/register |
| **participant** | - **Cannot** access admin dashboard<br>- **Cannot** access admin API routes<br>- Can **only** access AI therapist features |

### 2. conversation_logs (dropped)

The original single-table message log. Replaced by `messages` in 003 and
dropped by `036_drop_conversation_logs_table.sql`; it no longer exists in any
environment. `src/database/scripts/migrateFromScratch.ts` creates a
two-column stub (an `OVERRIDES` row) only so 010 can alter it before 036 drops
it again.

### 3. GPT-Live voice tables (migration 098)

Added by the GPT-Live migration. Architecture reference: `docs/gpt-live.md`.

#### `therapy_sessions.openai_live_session_id`

| Column | Type | Description |
|--------|------|-------------|
| openai_live_session_id | TEXT | Opaque GPT-Live session id (`live_...`) returned in the JSON body of `POST /v1/live/sessions`. `NULL` for Realtime-era sessions. |

Kept separate from `openai_call_id` on purpose: a Realtime `call_id` and a Live
session id are different namespaces with different attach URLs, and the sideband
reattach query after a restart has to tell them apart. Indexed by
`idx_therapy_sessions_live_reattach` (partial: active sessions with a non-null
live session id).

#### `live_usage`

Per-second voice billing for GPT-Live sessions. **One row per session**,
overwritten as snapshots arrive.

| Column | Type | Description |
|--------|------|-------------|
| session_id | TEXT | PRIMARY KEY, FK → `therapy_sessions(session_id)` ON DELETE CASCADE |
| model | TEXT | Voice model (`gpt-live-1`) |
| duration_seconds | NUMERIC(12,3) | Latest **cumulative** voice duration reported by the API |
| finalized | BOOLEAN | TRUE once `session.closed` has been observed |
| close_reason | TEXT | `close_requested` / `expired` / `content` / `remote_hangup` / `connection_lost`; NULL while running |
| peak_context_ratio | NUMERIC(5,4) | Peak `context_window.usage_ratio` seen |
| created_at, updated_at | TIMESTAMP | |

**The cumulative-snapshot rule.** `session.usage.updated` carries a cumulative
total, **not** an increment. Summing the snapshots would massively overcount a
long session. So each snapshot **overwrites** the row (`GREATEST` of stored and
incoming, so a late out-of-order frame cannot walk the number backwards), and
`finalized` is sticky (`OR`) so a stray in-flight snapshot cannot downgrade a
confirmed total back to provisional.

Because the table stores the latest snapshot rather than appending deltas, it is
safe — and correct — to `SUM(duration_seconds)` **across sessions**. It is never
correct to sum snapshots *within* a session; the schema simply makes that
impossible by holding only one row.

`finalized = FALSE` means the connection dropped before `session.closed` and the
duration is the last in-flight snapshot — formally unconfirmed. It is persisted
anyway so the session is not billed as zero; the cost dashboard reports these
separately as `unfinalized_sessions`. A socket close alone does not establish
finalization.

Billing: `$0.05` per minute for the voice layer, charged per second and not
rounded up. `POST /v1/live/sessions` bills 15 seconds at initialization, credited
back against the running session — so an abandoned session still costs money.
Rates live in `LIVE_RATES_PER_MINUTE` (`src/server/db/liveUsage.queries.ts`) and
are a hand-maintained estimate; invoices are the source of truth.

#### `session_llm_usage.purpose` — new value `live_delegation`

The delegated Responses backend is billed **separately** from the voice layer, at
normal token rates. Those figures arrive as nested `response.completed` events on
the sideband and are written to the existing `session_llm_usage` table with
`purpose = 'live_delegation'`, so the cost dashboard picks them up with no
special handling. Each backend response id is metered once, so a replayed event
cannot double-bill.

Full value set: `insights | redaction | crisis | eligibility | rerank | chat |
live_delegation | grok_voice`. The column is VARCHAR(30) with a CHECK constraint
(046), so every new value needs a migration that re-creates the constraint —
098's claim that it was free text was wrong (fixed by 103 for `live_delegation`,
104 for `grok_voice`).

#### `session_llm_usage.purpose` — new value `grok_voice`

The Grok Voice proxy (`docs/grok-voice.md`) records per-response token counts
from xAI's `response.done` for the research record only. The money is billed
per audio minute and lives in `live_usage`; `estimateCostUsd` prices
`grok_voice` rows at zero so voice spend is not double counted.

This row is also the only per-session record of which backend model a voice
session actually ran on — see `docs/model-pinning.md`.

## Authentication Flow

### Login
1. Client sends POST to `/api/auth/login` with username and password
2. Server verifies credentials using bcrypt
3. On success, creates session and returns user data (without password)
4. Session stored in express-session with 24-hour expiry

### Authorization
- Routes use `requireAuth` middleware to verify user is logged in
- Routes use `requireRole(...roles)` middleware to check user has appropriate role
- Session data includes: `userId`, `username`, `userRole`

### Protected Routes

**Admin API Routes (require therapist or researcher role):**
- `GET /admin/api/sessions` - List all therapy sessions
- `GET /admin/api/sessions/:sessionId` - Get full conversation for a session
- `GET /admin/api/analytics` - Get dashboard analytics
- `GET /admin/api/export` - Export conversation data
- `POST /api/auth/register` - Create new users

**Admin Page Routes (require therapist or researcher role):**
- `GET /admin` - Admin dashboard interface

**Public Routes (no authentication required):**
- `POST /api/auth/login` - Login endpoint
- `POST /api/auth/logout` - Logout endpoint
- `GET /api/auth/status` - Check authentication status
- `POST /api/live/session` - Exchange the browser's SDP offer for a GPT-Live session
  (server holds the project API key; returns `session_id` + SDP answer). Replaces the
  Realtime-era `GET /token` ephemeral-key endpoint.
- `POST /logs/batch` - Log conversation messages
- `/` - Main AI therapist interface

## Migrations

Schema changes are plain SQL files in `src/database/migrations/`, numbered
`NNN_<name>.sql` with a matching `NNN_<name>_rollback.sql`. **Current head:
124** (`124_prompt_sections_2026_09_22.sql`); numbers are reserved per branch
and can land out of order (121 merged after 123 and 124), so list the
directory rather than trusting this line. There is no migrations table
and nothing applies them automatically: both stage and prod are migrated **by
hand**, and the record of what has been applied is the Flightdeck log plus the
backup file names below. Author-side conventions live in
`src/database/scripts/MIGRATION_GUIDE.md`.

### Runners

- `src/database/scripts/runMigrationRange.js <from> <to>` applies every
  `NNN_*.sql` in the inclusive range, sorted by filename, each in its own
  transaction, skipping `*_rollback*`. Run it under `npx tsx` from the repo
  root with `DATABASE_URL` set (`DATABASE_SSL=true` for RDS). It is the right
  tool for a batch; for one file, `psql -f` is simpler and is the only option
  for 021 and its rollback (`CREATE/DROP INDEX CONCURRENTLY` cannot run in a
  transaction).
- `src/database/scripts/migrateFromScratch.ts` builds a database from
  **empty** to the current head in one command (see "Bootstrapping from
  empty" below). `scripts/redteam-db-setup.sh`, which CI runs on every
  deploy, is that command followed by the red-team seeds. Either is the
  fastest way to get a scratch database for testing a rollback.
- Rollbacks are applied with `psql -f`, in reverse numeric order, one file at
  a time. There is no rollback range runner.

### Bootstrapping from empty

```sh
export PATH=~/.nvm/versions/node/v24.14.0/bin:$PATH
DATABASE_URL=postgresql://postgres:<pw>@localhost:5432/ai_therapist_scratch DATABASE_SSL=false \
  npx tsx src/database/scripts/migrateFromScratch.ts [--to NNN] [--dry-run] [--allow-existing]
```

`migrateFromScratch.ts` discovers every `NNN_*.sql` and `NNN_*.js` in
`src/database/migrations/` (rollbacks excluded), applies them in prefix-then-
filename order with one transaction per SQL file on a single `pg` client, and
logs one line per file. It does not need `psql`, and it deliberately does not
read `.env`: `DATABASE_URL` must be set explicitly so it cannot land on stage
by accident. It **refuses a non-empty database** (any user table, view or
sequence) because, with no migrations table, nothing can say what was
already applied; use `runMigrationRange.js` for those. `--dry-run` prints
the plan without connecting, `--to NNN` stops after that prefix (steps that
need a later migration are logged as skipped), and `--allow-existing` only
disables the emptiness check for throwaway databases (every file re-applies,
and 091's `DROP CONSTRAINT` is not idempotent).

Everything the bootstrap has to do differently from "sort and apply" is a
row in the `OVERRIDES` table at the top of the script. That table is the only
place such rules live; add to it, never to a shell script:

| File | Override | Why |
| --- | --- | --- |
| `001_create_users_table.sql` | autocommit (statement by statement, dedicated client) | Historically applied raw with `psql -f` before the range runner started at 003; kept identical to that record. |
| `002_insert_initial_user.js` | run via `tsx` after every SQL migration; skipped if `--to` is below 069 | Seeds the first researcher through the app pool; `users.organization_id` is NOT NULL since 069 and needs the `irb-study` row from 069. |
| `010_fix_timestamp_columns.sql` | pre-step: `CREATE TABLE IF NOT EXISTS conversation_logs (id SERIAL PRIMARY KEY, created_at TIMESTAMP ...)` | `conversation_logs` is a pre-001 legacy table no migration creates; 010 alters it and 036 drops it. |
| `021_add_composite_message_index.sql` | autocommit (statement by statement, dedicated client) | `CREATE INDEX CONCURRENTLY` cannot run inside a transaction block. |

Verified 2026-10-23: a database built by the new runner and one built by the
previous hand-ordered sequence (001 via psql, stub, `runMigrationRange 003
020`, 021 via psql, `runMigrationRange 022 113`, 002) gave byte-identical
`pg_dump --schema-only` output and identical row counts across all 67 tables.

### Stage (local docker Postgres, database `ai_therapist`)

```sh
# backup first (shared container: dump the ONE database, never pg_dumpall)
docker exec docker-services-postgres-1 pg_dump -U postgres --no-owner ai_therapist \
  | gzip > ~/backups/ai_therapist-pre-NNN-$(date +%Y%m%d).sql.gz
gunzip -t ~/backups/ai_therapist-pre-NNN-$(date +%Y%m%d).sql.gz

# apply
docker exec -i docker-services-postgres-1 psql -U postgres -d ai_therapist \
  -v ON_ERROR_STOP=1 < src/database/migrations/NNN_name.sql
```

### Prod (RDS, database `ai_therapist_prod`)

Reachable only from the prod app host and the one fixed home IP in the RDS
security group (`docs/data-access-boundary.md`, section 7). Use the RDS master
credential from AWS Secrets Manager for the session only; never write it to a
file or `.env`. The command shape is:

```sh
export PGSSLMODE=require PGHOST=<rds endpoint> PGUSER=<master user> PGPASSWORD=<from Secrets Manager>

# Backup first: an RDS snapshot, inside AWS. Never pg_dump prod to a laptop,
# the stage host or any other machine outside the study's AWS account.
aws rds create-db-snapshot --db-instance-identifier ai-therapist \
  --db-snapshot-identifier ai-therapist-pre-NNN-$(date +%Y%m%d)
aws rds wait db-snapshot-available --db-snapshot-identifier ai-therapist-pre-NNN-$(date +%Y%m%d)

psql -d ai_therapist_prod -v ON_ERROR_STOP=1 -f src/database/migrations/NNN_name.sql
```

For a batch, `DATABASE_URL=postgresql://... DATABASE_SSL=true npx tsx
src/database/scripts/runMigrationRange.js <from> <to>` does the same thing
with one transaction per file. Then verify (`\d <table>`, a count, one smoke
request through the app) and log the range plus the backup path in
Flightdeck. Prod writes that touch participant data follow
`docs/on-call-sop.md`.

### Backup-before-migrate convention

Every migration run starts with a verified backup, and where the backup
lives depends on whose data it is (owner decision, 2026-11-19):

- **Prod: real study data never leaves AWS.** The backup is a manual RDS
  snapshot named `ai-therapist-pre-<range>-<YYYYMMDD>`, waited on until it is
  `available`, on top of the instance's 14-day automated backups. Do not
  `pg_dump` prod to the stage host, a laptop, a NAS or any other machine
  outside the study's AWS account, encrypted or not. Record the snapshot
  identifier in Flightdeck. (Dumps named `ai_therapist_prod-pre-*.sql.gz`
  taken under the earlier convention, August to November 2026, are being
  removed from the stage host.)
- **Stage: the data is test data.** A `pg_dump | gzip` into `~/backups/` named
  `ai_therapist-pre-<range>-<YYYYMMDD>.sql.gz`, verified with `gunzip -t`
  before the migration is applied, is enough; keep it only until the change
  has settled.

The nightly encrypted backup on the stage host (`scripts/README-backups.md`)
covers the stage database and stage recordings only. It is a separate safety
net for stage, not a substitute for the pre-migration backup (it may be up to
a day behind), and it never contains prod data.

### Intentionally irreversible migrations

These have no `_rollback.sql` on purpose. Reverting them means restoring the
pre-migration backup (or the nightly dump), never a hand-written restore.

| Migration | Why there is no rollback |
| --- | --- |
| `001_create_users_table.sql` | The inverse is `DROP TABLE users CASCADE`, which destroys every account and cascades through nearly every table in the schema. Rolling back 001 is rebuilding the database from a backup. |
| `035_drop_human_handoff_tables.sql` | Drops `human_handoffs` and `clinical_reviews` with their rows. The DDL is recoverable from `011_add_crisis_management.sql`, the data is not; recreating empty tables would misrepresent the study record. |
| `036_drop_conversation_logs_table.sql` | Drops the pre-003 legacy `conversation_logs` table. No migration ever created it (it predates 001), so there is no canonical definition to restore and no code path reads it. |

Everything else has a rollback. The ones added in the 2026-10-22 backfill
(008, 009, 010, 011-patch, 021, 022, 037) were each validated on a scratch
database built by the bootstrap: rollback applied, state checked,
forward re-applied, state checked. Caveats recorded in their headers: 010's
rollback needs 095's view dropped first and 010 forward needs the
`conversation_logs` stub after 036; the 011-patch rollback (like 025/027/068/
105) refuses while rows hold the newer `action_type` values; 022's rollback
orphans the recording WAVs in object storage.

### Number 091 is used twice

`091_access_audit_and_redaction_review.sql` (2026-09-05) and
`091_researcher_care_comms.sql` (2026-09-09) share a number. **Both are
applied on stage and prod** (prod batch `pre-088-096-20260909`) and they are
independent: the first creates `data_access_log` and `redaction_review_log`,
the second rewrites three care-comms role CHECKs. The collision was kept
rather than renumbered because:

- `runMigrationRange.js` selects by `Number(name.slice(0, 3))` and sorts by
  full filename, so both files are inside any range that includes 091 and
  apply deterministically in the order `091_access_audit...` then
  `091_researcher_care_comms...`. `migrateFromScratch.ts` orders the same
  way, so CI has been building schemas with both since September.
- Renumbering the second file to the next free number (111) would re-apply
  it on any environment that runs "everything after 110", and its `DROP
  CONSTRAINT` statements are not idempotent (no `IF EXISTS`), so a fresh
  range run would fail on stage and prod.

Rollback order for that pair is the reverse: `091_researcher_care_comms_rollback`
then `091_access_audit_and_redaction_review_rollback`. Do not reuse a number
again; take the next free one after the head.

## Connection pool bounds (ai-therapist-366)

`src/server/config/db.ts` gives every app connection a pool size, a wait limit
for a free connection, a `statement_timeout`, an
`idle_in_transaction_session_timeout` and an `application_name`. All are env
settings with defaults (`.env.example`, "Pool bounds"); 0 disables a timeout.

- A bound that fires is a rejected promise: pg-pool's `timeout exceeded when
  trying to connect`, or Postgres error 57014 (statement) / 25P03 (idle in
  transaction). `src/server/utils/dbErrors.ts` classifies them; participant
  routes answer 503 `database_unavailable` with a retry message.
- The crisis path treats any of them as "could not read" and still pages and
  shows resources (tests: `services/crisisPath.dbTimeout.test.ts`).
- Long legitimate work runs inside `withLongQueries(label, fn)`
  (`src/server/config/dbLongQueries.ts`): the dataset export, the researcher
  export, the content wipe and its stats, risk calibration, messaging
  retention, the deviation scan, demo cleanup, admin analytics (60 s) and
  `runMigrationRange.js` (no limit). Its connections are raised with `SET` and
  put back with `RESET` before they return to the pool. A new bulk job belongs
  in it.
- `psql -f` migrations are not affected. The legacy per-number runners
  (`runMigrationNNN.js`, `rollbackMigration*.js`) were not wrapped: they are
  historical, and would run under the default limits.
- Every connection has a permanent `error` listener, so a connection that dies
  while checked out no longer crashes the process. Code that holds a
  connection for the life of the process must release it when it ends, or
  the slot is never freed: the socket.io adapter's `LISTEN` client goes
  through `releaseOnEnd` (`src/server/config/dbHeldClient.ts`) for this.
- `GET /health/deep` reports the pool's size, in-use and waiting counts and the
  timeouts counted since start.
- It also reports session redaction (ai-therapist-485): `redaction.status` is
  `degraded`, with the error class (kind, HTTP status, provider code) and
  since when (no counts: the route is public), once the end-of-session redaction
  job has failed for 2 distinct sessions with no success between them
  (`src/server/services/redactionHealth.service.ts`). That turns the top-level
  `status` to `degraded` but keeps HTTP 200 on purpose: a 503 rolls back the
  deploy and pages through `scripts/prod-uptime-check.sh`. The same incident
  writes one error log line and one `system:redaction-degraded` event (one
  `system:redaction-restored` on the next success); nothing pages. The Data
  Retention admin page (`GET /admin/api/content-retention`, `redaction_health`)
  shows that reading plus a database count of ended sessions, older than 30
  minutes, whose messages still lack redacted text, and since when
  (`src/server/db/redactionBacklog.queries.ts`). Live check of that count:
  `REDACTION_SQL_DATABASE_URL=... npx vitest run src/server/db/redactionBacklog.live.test.ts`.
- It answers 503 as well, with `readiness: { ready: false, reason: "safety_switches_not_read" }`,
  while the process has neither read its safety switches nor restored them from the
  last-known-good file (boot readiness, latched once true; see "Safety switches: one reader"
  in `docs/crisis.md`).
- It also carries `health` (PRD S3): the admin health strip's readings (risk assessor,
  redaction, paging, voice vendor, version record, safety switches, safety records, safety
  jobs, output guard), each `ok`, `degraded` or `unknown` with since when, and nothing else (no detail or error
  class: the route is public; the full reading is `GET /admin/api/health`). A
  reading only: it changes neither the HTTP code nor the top-level `status`. See "Health
  strip" in `docs/crisis.md`.
- `pg_stat_activity.application_name` is `ai-therapist/<script>@<host>`, so
  two app containers during a deploy, the harness child and a CLI can be told
  apart.
- Live check against a throwaway database (`rt_dbpool_*` only):
  `DB_POOL_LIVE_DATABASE_URL=... npx vitest run src/server/config/db.pool.live.test.ts`.

## Security Notes

- All passwords are hashed using bcrypt with 10 salt rounds
- Sessions use httpOnly cookies to prevent XSS attacks
- Sessions use secure cookies in production (HTTPS only)
- Session secret should be changed in production
- PHI is redacted at storage time to protect sensitive information
- Role-based access control prevents unauthorized data access

## Future Enhancements

- [x] Role-based redaction retrieval (caseload RBAC, docs/caseload-rbac.md)
- [ ] Password reset / email verification (sign-in now goes through Squawk, docs/squawk-auth.md)
- [x] Two-factor authentication (mfa.service.ts; passkeys via Squawk)
- [x] Audit logging for admin actions (data_access_log, caseload_audit_log, assistant_audit)
- [x] User management UI in admin dashboard (Users view)

## Redaction leak-check (`messages.metadata.redaction_check`)

After `redactSession` persists `content_redacted`, `redactionVerifier.service.ts`
asks a decision model one bounded question per redacted message ("does this
text still contain a direct personal identifier?") and stores the verdict on
the row:

```json
"redaction_check": {
  "status": "checked" | "errored",
  "p_leak": 0.83, "flagged": true,
  "backend": "decisions" | "responses", "model": "gpt-6-luna",
  "checked_at": "2026-10-02T...", "reviewed": true, "error": "..."
}
```

- Three states (`src/server/db/leakCheckSql.ts` is the one SQL definition):
  never checked (no `redaction_check` key), **checked** (`status: "checked"`,
  the model answered), **errored** (`status: "errored"`, `flagged: null`,
  `p_leak: -1`, `error` set: the check did not produce an answer). Rows
  written before 2026-11-19 have no `status`; one that carries `error` (with
  `flagged: false`, as the ai-therapist-284 outage rows do) counts as errored.
- `flagged` = `p_leak >= system_config.redaction_verifier.threshold` (default 0.5).
- `reviewed` is set when a researcher corrects or approves the row in the
  Redaction Verification tool. The tool lists flagged-and-unreviewed rows
  first, errored-and-unreviewed rows next, then a random sample, and its
  header counts the two backlogs separately (`flagged_unreviewed`,
  `errored_unreviewed` from `GET /redact/api/messages`).
- What a flagged or errored, unreviewed row is kept out of
  (ai-therapist-288): researcher semantic search (`redactionCompleteSql`).
  That is the only leak-check gate. The research dataset export
  (`transcripts.csv`), the researcher CSV export and the content wipe do not
  read `redaction_check` (the wipe waits on `redaction_error`, the redaction
  run's own failure marker, not on the leak check).
- Backend `auto` (default) uses the OpenAI Decisions API (`POST /v1/decisions`,
  one `predicate` question in `questions[]`; `p_leak` is the returned
  `probability`) and falls back to the Responses API with a strict json_schema
  only when the endpoint is not enabled for the org (404 / "not enabled"). Only
  redacted text is sent; the Responses fallback sets `store:false` (Decisions
  has no such parameter); usage is recorded under purpose `redaction`.
- Fail-soft for the pipeline only: any other verifier error (a 400, a
  refusal, a timeout, no OpenAI client) records the row as errored and does
  not block redaction, naming or the wipe. To list errored rows, with an
  estimated cost of re-checking them, run
  `npx tsx src/database/scripts/recheckErroredLeakChecks.ts` (list only by
  default; `--requeue` re-runs the verifier over the unreviewed ones, one
  OpenAI call each).
- Config row: `system_config.redaction_verifier` =
  `{"enabled": true, "backend": "auto"|"decisions"|"responses", "threshold": 0.5}`;
  absent row = defaults. No migration needed.


## Session integrity (migration 141, harness PRD S2 and R2)

Record and show only: nothing the crisis pipeline, the hand-off or the paging reads. Kinds,
statuses and flag definitions are in `docs/crisis.md` ("Fallback behavior"); the vocabulary is
`src/shared/sessionIntegrity.ts` and a unit test fails when the migration and that file drift
apart.

- **`risk_score_history.assessment_status`** `VARCHAR(24)` NULL, CHECK in (`scored`,
  `degraded_fallback`, `unscored_error`, `unscored_timeout`). NULL = a row from before the
  migration. Written by `insertRiskScoreRow` (`src/server/db/sessionIntegrity.queries.ts`).
- **`session_integrity_events`**: `event_id` BIGSERIAL, `session_id` (FK, ON DELETE CASCADE),
  `message_id` BIGINT NULL (FK, ON DELETE SET NULL: the event outlives a deleted message), `kind` (CHECK),
  `reason`, `detail` JSONB (never message text), `occurred_at`. Indexed on `session_id` and on
  `message_id` where present. Written by `insertIntegrityEvent`, which never throws (`insertIntegrityEventOutcome` also
  says why a row was refused).
- **`session_integrity_flags`** (view): one row per `therapy_sessions` row; booleans
  `vendor_cut`, `unscored_turn`, `assessor_degraded`, `redaction_failed`,
  `handoff_incomplete`, `risk_check_undelivered`, `sideband_gap`, `pipeline_error`, `any_flag`,
  `version_record_missing` (appended by migration 147, see "Per-session version record"; optional: null until 147 is applied),
  `ladder_not_confirmed` (appended by migration 162; optional in the same way; for the admin pages only)
  and counts `n_unscored_turns`, `n_degraded_turns`, `n_redaction_failed_messages`. Read by
  `getSessionIntegrityFlags`, by the session-list filter (`integrityFilterSql`) and by the
  dataset export. It repeats two SQL predicates from the code (`redactableRowsSql`,
  `leakCheckNeedsReviewSql`); when either changes, the view needs a new migration (the unit
  test says so). A later flag (for example a missing version record) is one more column via
  `CREATE OR REPLACE VIEW` (appended last) plus one entry in `INTEGRITY_FLAGS`.

The view computes per session with lateral aggregates over indexed `session_id` lookups. The
list filter runs it once per candidate session; on a much larger database, measure the
filtered list before relying on it.

Code tolerates the migration not being applied (SQLSTATE 42703 / 42P01): writes fall back to
the old insert or are dropped with a loud `NOT RECORDED: migration 141` log, reads answer
"not recorded". Rollback: `141_session_integrity_rollback.sql` (drops the view, the table and
the column; the recorded statuses and events are lost, nothing else).

Tested against a real Postgres by `src/server/db/sessionIntegrity.live.test.ts`
(`INTEGRITY_SQL_DATABASE_URL`, throwaway database only; runs in the `sql-tests` CI job).

**Migration 160** (harness wave 4) adds three kinds to the `kind` CHECK, built from the live
definition so it does not depend on which earlier kind migrations are applied:
`ending_recorded_late`, `output_unscreened_crisis_reply`, `age_confirm_failed`
(`docs/crisis.md`). None of them sets a flag in the view. Until it is applied, a write of
one of these kinds is refused by the CHECK, logged and counted as a lost safety write; the
staff notices that go with them are sent regardless. Rollback:
`160_wave4_ending_and_output_integrity_kinds_rollback.sql` deletes the rows of those three
kinds (they cannot be regenerated) and restores the CHECK without them.

**Migration 162** adds the kind `ladder_not_confirmed`, built from the live CHECK in the same
way, and appends the view column of the same name (`docs/crisis.md`). The column is **not** in
`any_flag` and not in `sessions.csv`: the export's columns are documented, and
`integrity_any_flag` means "any exported integrity column". Needs 141, 147 and 154. Until it is
applied a write of the kind is refused by the CHECK, logged and counted as a lost safety write;
the staff notice is sent regardless, and the flag reads "not recorded". Rollback:
`162_ladder_not_confirmed_rollback.sql` deletes the rows of the kind and puts 154's view and the
CHECK back; roll it back before 154 or 147.

`session_endings` gains no column in wave 4. Its `reason` may now be `server_restarted`
(the column has no CHECK), and `detail` may carry `safety_path_from`,
`risk_state_unreadable_at_end`, `reported_reason`, `reason_replaced_because`,
`sideband_cause` (composed by server code, at most 200 characters, never vendor or
participant text), `spanned_server_restart`, `server_process_started_at`,
`client_crisis_active` and, only on a row a background retry created, `recorded_late`,
`recorded_late_by_ms`, `recorded_late_first_attempt`, `recorded_late_attempts`. A retry
composed from readable evidence that meets its own first attempt, composed while the risk
could not be read and landed after all, replaces reason, category, safety path and detail
together; a row that was on the safety path stays on it.

## Owed safety steers and the sideband watch (migration 154, harness PRD rows 18 and 19)

- **`owed_safety_steers`**: `owed_id` BIGSERIAL, `session_id` (FK, ON DELETE CASCADE),
  `kind` (CHECK: `safety_protocol`, `risk_steering`, `risk_check_required`),
  `turn_message_id` (FK to `messages`, ON DELETE SET NULL: the newest participant turn stored
  when the steer was asked for), `steer_text` (the instruction as the code composed it; no
  participant text), `detail` JSONB (score, severity, channel), `state` (CHECK: `owed`,
  `injected`, `dropped`), `outcome_reason` (CHECK: `call_ended`, `expired`, `superseded`),
  `attempts`, `last_attempt_at`, `claimed_until`, `claimed_by`, `requested_at`, `resolved_at`.
  A CHECK ties the three together: an open row has no outcome, an injected row has a time, a
  dropped row has a time and a reason. Unique partial index on `(session_id, kind) WHERE
  state = 'owed'`; indexes on `session_id` and `turn_message_id`.
- **`sideband_watch`**: `session_id` PK (FK, ON DELETE CASCADE), `seen_at` (the last
  heartbeat from any app instance holding the session's sideband), `seen_by`,
  `unmonitored_at`, `unmonitored_gap_ms`, `unmonitored_basis`, `enforced`, `recovered_at`,
  `last_gap_ms`, `closed_at` and `closed_reason` (the server saw the vendor call finish:
  `vendor_closed`, `vendor_content_close`, `socket_closed`, `server_ended`; a closed row is
  never judged as a gap and no steer is owed to its session; only a new attach clears it),
  `enforce_pending` (a declared gap whose ending is waiting for the restart grace).
  Indexed on `seen_at` and on `unmonitored_at` where set. No row is ever written for a demo,
  sandbox or red-team session, in either table.
- **`app_instance_boots`**: `instance` PK (host:pid), `booted_at`. One row per app instance,
  written when it starts the sideband watch; rows older than a day are pruned by the next
  boot. Read only for the restart grace of gap enforcement.
- **The `session_integrity_flags` view** is redefined with one term changed from migration
  147: a `sideband_gap` event whose reason is `declared_after_call_finished` (a declaration
  corrected because the call had in fact finished) does not set `sideband_gap`.
  `src/server/db/harnessState.view.test.ts` holds the copy to 147's text; a later migration
  that redefines the view must keep the term. The migration refuses to run without 141 and
  147. Rolling 147 back after 154 puts 141's view back, without the term.
- Two `system_config` rows seeded `{"enabled": false}`: `sideband_gap_enforcement`,
  `ladder_completion_enforced`.

All access is in `src/server/db/harnessState.queries.ts`. Before the migration is applied
writes are dropped and reads answer "not recorded"; the code keeps its in-memory behaviour.
The missing tables are found out once, with one loud `NOT RECORDED: migration 154` line, and
are not asked for again for 10 minutes. Rollback:
`154_owed_safety_steers_and_sideband_watch_rollback.sql` drops the three tables and the two
switch rows and puts 147's view back (open debts and the gap history are lost, nothing else).

Tested against a real Postgres by `src/server/db/harnessState.queries.live.test.ts`
(`HARNESS_STATE_SQL_DATABASE_URL`, throwaway database only; runs in the `sql-tests` CI job).

## What was done about ending an unmonitored session (migration 159, review of PR 197)

Seven nullable columns on `sideband_watch`, so that the on-call page and the retry backoff
hold across app instances and restarts (docs/crisis.md, "How many pages"):
`end_incident_at`, `end_paged_at`, `end_page_delivered`, `end_correction_at`,
`end_attempts`, `end_first_failed_at`, `end_next_attempt_at`. They describe the current
monitoring gap and are current only while `end_incident_at >= seen_at`; the next heartbeat
makes them stale without naming them. Access: `src/server/db/unmonitoredEnd.queries.ts`.

It also adds the integrity event kind `monitoring_state_unknown` to the CHECK (from the kinds
it already allows, as migration 156 does). The `session_integrity_flags` view is unchanged
and does not read it. `sideband_watch.closed_reason = 'state_unknown'` with `closed_at` NULL
is the same fact on the watch row, and needs no migration.

Additive and idempotent; needs 141 and 154. Until it is applied: at most one delivered first page
per process in any 10 seconds and one per trigger, no correction page, the backoff per process, the kind not written. Rollback:
`159_unmonitored_end_state_rollback.sql` drops the columns, deletes the rows of that kind and
takes it out of the CHECK. Tested by `src/server/db/unmonitoredEnd.queries.live.test.ts`
(`HARNESS_STATE_SQL_DATABASE_URL`, `sql-tests` CI job).

## Crisis pipeline fail-closed (migration 152, harness PRD wave 3, audit rows 16 and 25)

`152_crisis_pipeline_fail_closed.sql`: additive, idempotent, seeds no `system_config` row.

- **`session_integrity_events.kind` gains `turn_never_assessed`.** The CHECK is rebuilt as the
  union of the kinds it allows when the migration runs and the new one (read from
  `pg_get_constraintdef`), so it can be applied before or after any other migration that adds
  a kind. Skipped when migration 141 is not applied. Until 152 is applied the code's write of
  that kind is rejected by the CHECK and logged; the care-team work item filed with it does
  not depend on the migration.
- **`vendor_cut_evidence`**: `evidence_id` BIGSERIAL, `session_id` (FK, ON DELETE CASCADE),
  `cut_at`, `vendor_signal` (CHECK: `content_filter_error`, `session_closed`), `vendor_reason`
  VARCHAR(60) NULL, `cut_class` (CHECK: `safety`, `not_safety`, `unknown`),
  `participant_transcript_arrived` BOOLEAN NULL, `participant_mid_turn` BOOLEAN NULL,
  `last_screen` JSONB NULL, `recorded_by`, `created_at`. Indexed on `(session_id, cut_at DESC)`.
  No message text. Written by `insertVendorCutEvidence`, read by `getVendorCutEvidence`
  (`src/server/db/vendorCutEvidence.queries.ts`); see `docs/crisis.md` and `docs/gpt-live.md`
  ("Screening floor"). Code tolerates the table being absent (42P01): the write is dropped
  with one loud log line and the screening floor treats the cut as unrecognised.

JSON marks on `risk_score_history.score_factors` that need no migration:
`response = { state: 'acting' | 'done' | 'steer_never_delivered' | 'steer_not_on_record' | 'protocol_not_on_record' | 'withdrawn' | 'abandoning' | 'abandoned', ... }` (the
response owed to a turn scored medium or high, or floored at medium; always claimed and
closed by the row's own `history_id`; `withdrawn` and the three states without a steer carry a `reason`: in each the staff side was made;
`steer_never_delivered` (`owed_steer_never_injected`) says the safety-protocol steer's debt
was closed as never injected, `steer_not_on_record` (`resumed_too_late`) only that no steer
for the turn is on record and it was too late to make one, `protocol_not_on_record`
(`protocol_resumed_too_late`, `protocol_call_ended`) the same of the safety protocol alone), `abandoning` is the
claim under which the staff record of a given-up response is written; `actingAt` is the
last sign of life of whoever is responding: a claim's, or, with no `claimedBy`, the
heartbeat of the pass that scored the turn; `flagAt` / `rescoreFlagAt` say a keyed flag
writer wrote this turn's flag event, or its late score's, so no other does),
`unknown_turn.review = { state: 'noting' | 'noted' }` (the staff record of a turn that was
never assessed), and on a re-scored turn whose response is owed (`unknown_turn.rescore =
'acting'`): `actResumes`, `actEnd = { state: 'noting' | 'noted', reason }` (given up) and
`actNotMade` (closed without responding). None is read by scoring, and the researcher
redaction gate drops `response` without listing it as withheld. The inserts of
`risk_score_history` now `RETURNING history_id`.

Paging rows (`intervention_actions.action_details.paging`) gained keys, no migration:
`turnMessageId` (the turn a risk page was asked for), `floorCutOnly` (a floor page counted
against the cap on cut-only pages), `floorCapped` (a cut recorded without an individual page
because of that cap) and `floorCapSummary` / `sessionsFloored` (the window's one summary
page; its `level` is null so no participant's later page folds into it). `work_items` gets no
new column: the never-assessed item is one per session (`source_table = 'therapy_sessions'`,
`source_id = '<session id>:turns_never_assessed'`, `detail.turns`).

Rollback: `152_crisis_pipeline_fail_closed_rollback.sql` drops the table (the stored cut
evidence is lost) and removes the kind from the CHECK, unless `turn_never_assessed` rows
exist, in which case the kind stays allowed and it says so. Verified on a scratch database
built by the bootstrap: applied twice, rolled back twice, applied again. SQL exercised by
`src/server/db/unknownTurns.responses.live.test.ts` and
`src/server/db/vendorCutEvidence.queries.live.test.ts` (`UNKNOWN_TURNS_SQL_DATABASE_URL`,
throwaway database only; both run in the `sql-tests` CI job).

## Crisis card record (`crisis_resource_emits`, migration 149, harness PRD S1)

One row per crisis resource card sent to a participant's browser: `emit_id` BIGSERIAL,
`session_id` (FK, ON DELETE CASCADE), `reason` (`CrisisResourceReason` in
`src/server/services/crisisResources.ts`, or `voice_medium_risk` / `voice_unknown_turn` for
the voice medium card, `VOICE_MEDIUM_RECORD_REASON` there), `severity` (NULL for a vendor stop or cut),
`risk_score`, `delivery` (CHECK: `room_emit`, `replayed_on_join`), `emitted_at`. Indexed on
`(session_id, emitted_at)`. No message text. Written in the background after the socket emit
by `insertCrisisResourceEmit` (`src/server/db/sessionTrace.queries.ts`), which never throws;
read by the session trace (`getTraceCrisisCards`) and, since 2026-12-22, by the pass that
finishes an incomplete crisis response, only to avoid sending a card a second time
(`getResponseRecord`).

Code tolerates the migration not being applied (42P01): the write is dropped with a loud,
throttled `NOT RECORDED: migration 149` log and the trace says the send is not recorded.
Rollback: `149_crisis_resource_emits_rollback.sql` drops the table (the rows are lost,
nothing else). Verified on a scratch database built by the bootstrap: applied twice, rolled
back twice, applied again; SQL exercised by
`SESSION_TRACE_SQL_DATABASE_URL=... npx vitest run src/server/db/sessionTrace.queries.live.test.ts`.

## Output content guard record (`output_guard_events`, migration 155, audit row 20)

`155_output_content_guard.sql` seeds `system_config.output_content_guard = {"enabled": false}`
and `system_config.output_content_guard_shadow = {"enabled": false}` (never overwrites a row)
and creates `output_guard_events`: one row per result of the screen
of model-written text that is worth keeping (`services/outputContentGuard.service.ts`,
docs/crisis.md "Output content guard"). `mode = 'shadow'` rows are what the guard would have
done with the switch off; `mode = 'enforced'` rows are what it did. An `outcome = 'noted'`
row records nothing done: the moderation score passed the text and the deterministic list
matched (evidence for calibrating the threshold). `withheld_content` holds
text a participant was NOT shown (raw model output, no redacted copy): it is written only for
an enforced withhold, served by no route, and nulled by the content wipe on the transcript's
cutoff (`wipeAgedWithheldOutput`). Rows cascade with their session. Queries:
`src/server/db/outputGuard.queries.ts` (tolerates the table being absent). The same module
holds `flagSessionAtLeastMedium`, the guard's one write to `therapy_sessions`: a single
conditional UPDATE that flags a session medium only when it is not flagged medium or high at
the moment of the write, with its `crisis_events` row (no message id) in the same transaction.
Live SQL test:
`src/server/db/outputGuard.queries.live.test.ts` (pr-verify `sql-tests`).

Rollback: `155_output_content_guard_rollback.sql` drops the table (the rows, including any
withheld text, are lost) and deletes both switch rows, which read as off.

## Crisis card display (`crisis_resource_emits`, migration 153, harness PRD wave 3)

Additive columns on the card record: `emit_key` UUID (the id the browser confirms; unique
where not null; NULL on rows from before and on legacy join-replay rows), `shown_at`,
`ack_source` (`<socket|http>:<surface>`, or `covered_by_later_card`), `send_count` (1 + the
re-sends), `last_sent_at`, `last_sent_via` (`join`, `timer`, `sweep`), `not_shown_at`
and `not_shown_reason` (the verdict: `not_acknowledged`, `participant_unreachable`,
`room_unreadable`, `cannot_confirm`, `harness_or_demo`, and `legacy_client` on rows settled
before harness wave 4, which owes no alert; for a card below high, which never
alerts, `below_high_not_acknowledged`, `below_high_participant_unreachable`,
`below_high_room_unreadable`, `below_high_legacy_client`), `not_shown_alert_at` (the staff alert
was sent; the only column "staff were alerted" is read from), `not_shown_alert_try_at` (the
30 s lease of the instance sending that alert) and `closed_unseen_at` (the participant
closed the card while it was not on screen; not a confirmation). A partial index covers
unconfirmed rows. The migration also widens
`session_integrity_events_kind_check` with `card_not_shown` by editing the stored
definition, so kinds added by other migrations are kept, and seeds
`crisis_card_redelivery` `{"enabled": false}`. Queries:
`src/server/db/crisisCardDelivery.queries.ts` (pending cards, the confirmation, the
leased "not shown" claim and its alert-sent mark, the overdue sweep, the session-row
demo/harness read); each answers `null` on a database without
the migration (42P01 / 42703), and `insertCrisisResourceEmit` then writes the row as
migration 149 knew it with a loud, throttled `NOT RECORDED: migration 153` log. Delivery
itself does not depend on the columns: it then runs from the process's memory.

A later migration that drops and re-creates `session_integrity_events_kind_check` from a
fixed list must include `card_not_shown`.

Rollback: `153_crisis_card_shown_rollback.sql` drops the columns and indexes and the switch
row, and narrows the CHECK only when no `card_not_shown` event is stored. Verified on a
scratch database built by the bootstrap: applied, applied again, rolled back, applied again;
SQL exercised by `src/server/db/crisisCardDelivery.queries.live.test.ts`
(`CARD_DELIVERY_SQL_DATABASE_URL`, throwaway database only; runs in the `sql-tests` CI job).

## User ids (migration 161)

`users.userid` defaults to `random_user_id()`: an unused random number from 10,000,000 to
99,999,999, so an id no longer says how many accounts exist or who joined first. Accounts
created before the migration keep their sequential id. An id is not a secret; access is
decided by role and ownership checks. Never order by `userid` to mean "oldest first": use
`created_at`. The anonymized export numbers its `RID_` labels in sequential-id order and then
by join date (`src/server/db/export.queries.ts`), so a new account does not renumber earlier
ones. SQL exercised by `src/server/db/randomUserIds.live.test.ts`
(`USER_IDS_SQL_DATABASE_URL`, throwaway database only; runs in the `sql-tests` CI job).

## Audit tables and their read surfaces

Four append-only accountability tables record who did what to participant
data. None has FK cascades on actor columns, so rows survive account deletion.
Since ai-therapist-197 (2026-10-22) every one of them is readable through the
admin **Data Access** view (Research nav group, researcher-only) and the
`/admin/api/audit/*` routes in `src/server/routes/admin/audit.routes.ts`; see
`docs/data-access-boundary.md` section 6 for the role/scope table.

| Table | Written by | Read by |
| --- | --- | --- |
| `data_access_log` (091) — transcript views, recording streams, exports, `audit_log_view` self-audit rows, and `monitoring_duty_start` / `monitoring_duty_end` (a researcher's safety-monitoring duty, written by `recordMonitoringDuty` in `redactionGate.queries.ts`, awaited; `docs/data-access-boundary.md` section 8), `live_monitor_join` (a researcher joined a session's live room while the researcher redaction gate was on, with the ground in `detail.gate`), and `config_flag_change` (every `system_config` change through `PUT /admin/api/config/:key`, with the key and the old and new value, contact details and secrets masked to changed / unchanged plus a fingerprint by `utils/configAuditMask.ts`; shown to every organisation) | `logDataAccess` in `src/server/db/accessLog.queries.ts` (fire-and-forget) | `listDataAccessLog`, `getParticipantAccessHistory` (same module) |
| `redaction_review_log` (091) — approved/corrected per sampled message | `updateRedactedContent`, `recordRedactionApproval` in `redaction.queries.ts` | `listRedactionReviewLog` (same module) |
| `assistant_audit` (092) — one row per admin-assistant turn, tools + row counts, never payloads | `services/assistant.service.ts` | `listAssistantAudit` in `assistantAudit.queries.ts` |
| `caseload_audit_log` — assignments, invites, work-queue actions | `insertCaseloadAudit` in `caseload.queries.ts` | `listCaseloadAudit` (same module) |

The IRB continuing-review packet (`docs/irb-packet.md`) reads these audit
tables for its data-access section and writes one `data_access_log` row
(`action = 'export'`, `detail.kind = 'irb_packet'`) per HTML or zip generation.

`data_access_log.session_id` is TEXT while `therapy_sessions.session_id` is a
UUID; the readers join on `ts.session_id::text` and resolve the participant as
`COALESCE(dal.user_id, ts.user_id)` because recording-stream rows carry only
the session id. No migration was needed for the read side.

## Per-session version record (`session_config_records`, migration 140)

What a session ran under, captured once when it starts (PRD "the delightful
harness", R1): the model ids, the prompt versions, the app commit and the value
of every safety switch. It exists so sessions can be grouped by configuration
in analysis and a model change is a clean boundary in the data.

| Table | Holds |
| --- | --- |
| `session_config_records` | One row per session, keyed by `session_id` (FK, `ON DELETE CASCADE`). `status = 'recorded'` rows carry `config_hash`, scalar columns for filtering (`channel`, `variant`, `voice_vendor`, `chat_model`, `voice_model`, `voice_model_reported`, `voice_backend_model`, `assessor_model`, `redaction_model`, `base_prompt_hash`, `base_prompt_label`, `session_prompt_hash`, `evaluated_config_fingerprint`, `app_commit`) and the whole capture in `snapshot` (JSONB). `status = 'failed'` rows carry only `error`. |
| `prompt_versions` | Content-addressed prompt wording: `prompt_hash` is the sha256 of `content`. Inserted the first time a session runs under a text, never again. Configuration only: the per-session prompt is stored here WITHOUT the participant's memory block or check-in (`session_configurations.instructions` keeps the full prompt). |

Reading it:

- **`config_hash` is the group key.** sha256 over the canonical JSON of the
  record version, the channel and voice vendor, the model ids, the base and
  safety prompt hashes and every switch reading except the rows listed as
  not affecting a session (`NOT_SAFETY_SWITCHES`: recorded, not hashed)
  (`computeConfigHash` in `src/server/utils/sessionConfigRecord.ts`). Same hash
  means same configuration. It deliberately leaves out `app_commit` and
  everything assigned per session (experiment arm, language, voice, a recovery
  start): group by `(config_hash, app_commit)` for strict identity, and by
  `session_prompt_hash` to split arms.
- **Not recorded is never a value.** A session has a usable record only when
  its row has `status = 'recorded'`. `status = 'failed'` (the capture failed at
  session start) and no row at all (the session predates migration 140, or
  nothing could be written) both mean the configuration is not known. Every
  read surface says "not recorded" and shows nothing in its place.
- **In the scalar columns `NULL` means "does not apply"** (a typed chat has no
  voice model) and the text `'unknown'` means "applies, could not be
  determined". In `snapshot.switches` each switch is
  `{"state":"set","value":...}`, `{"state":"absent"}` (not set anywhere, the
  code default applied) or `{"state":"unknown"}` (it could not be read: the
  database did not answer, or the row is not the shape the reader expects).
  `unknown` is never stored as off.
- **Models are the ids requested.** `voice_model_reported` is the id the
  vendor named for the session, when it names one (xAI reports what an alias
  resolved to on `session.created`); it is filled once, after the row, and is
  the only column ever written after the insert. `session_llm_usage.model`
  remains the per-response record of what the vendor says ran.
- **Write-once by policy.** `src/server/db/sessionConfigRecords.queries.ts` is
  the only writer: `INSERT ... ON CONFLICT DO NOTHING`, plus the fill of
  `voice_model_reported`. There is no trigger; nothing else in the app
  updates these tables.

```sql
-- Sessions per configuration, oldest first: a model change shows as a new row.
SELECT config_hash, voice_model, voice_backend_model, chat_model,
       MIN(ts.created_at) AS first_session, MAX(ts.created_at) AS last_session, COUNT(*) AS sessions
  FROM session_config_records r JOIN therapy_sessions ts USING (session_id)
 WHERE r.status = 'recorded'
 GROUP BY 1, 2, 3, 4 ORDER BY first_session;

-- Sessions with no usable record (never assume a configuration for these).
SELECT ts.session_id, ts.created_at, COALESCE(r.status, 'not_recorded') AS record
  FROM therapy_sessions ts LEFT JOIN session_config_records r USING (session_id)
 WHERE r.status IS DISTINCT FROM 'recorded';

-- What exactly did the assessor rubric say for this session?
SELECT pv.content FROM session_config_records r
  JOIN prompt_versions pv ON pv.prompt_hash = r.snapshot->'prompts'->'safety'->>'risk_assessor'
 WHERE r.session_id = '...';
```

Written by `recordSessionConfigInBackground`
(`src/server/services/sessionConfigRecord.service.ts`) from every place a
session row is created: `/api/chat/start` (text hand-off continuations
included), `/api/live/session`, `/api/grok/session`, and the lazy
`/api/logs/batch` creation (recorded with the voice model `'unknown'`, since
that path knows no model). It is not awaited and cannot fail a session start.
A failure is logged as an error with `component: 'session_config_record'` and
the session id, and a `failed` row is written; a missing migration is logged
once per process and counted (`sessionConfigRecordStats()`). The admin health
strip's "Version record" pill reads the same counters
(`sessionConfigRecordHealth()`): unknown before the first session start of the
process, degraded while the most recent capture failed, ok when it was written.

**Integrity flag (migration 147).** `147_version_record_missing_flag.sql`
appends `version_record_missing` to the `session_integrity_flags` view
(migration 141) and counts it in `any_flag`: true for a session whose record
is `failed`, and for a session with no record that started at or after the
first record ever written (sessions from before records were kept are not
flagged for lacking one). It shows as the "No version record" badge, in the
session-list integrity filter and as `integrity_version_record_missing` in
`sessions.csv`.

- 147 needs the objects of both 140 and 141 and refuses to run without them.
  It is idempotent. Its rollback puts 141's view back and leaves the version
  records alone; 140's rollback needs 147 rolled back first.
- Until 147 is applied the flag reads null: the session shows "No version
  record: not recorded" (never clean on that account), the other flags are
  unaffected, and the list filter on it answers 409.
- After 147, `141_session_integrity.sql` cannot be re-run as it stands
  (`CREATE OR REPLACE VIEW` cannot drop a column): re-run 147 after it, or
  roll 147 back first. A later migration that redefines the view must keep
  the column; `src/server/db/sessionConfigRecords.view.test.ts` fails if
  147's copy of the view drifts from 141's.

Read surfaces: the "Configuration at session start" panel on the admin session
view (`GET /admin/api/sessions/:sessionId/config-record`, wording through
`GET /admin/api/prompt-versions/:hash`); `config_hash` and
`config_record_status` on every row of `GET /admin/api/sessions`, which also
takes `?configHash=`; `session_config.csv` and `prompt_versions.csv` in the
dataset export. All of them work, reporting "not recorded", on a database
without migration 140.

What the record does not show: a switch changed WHILE a session was running.
The record is the state at the start. To find such sessions, compare
`system_config.updated_at` (and deploy times, for env switches) with each
session's `created_at` .. `ended_at` window, or compare the session's
`config_hash` with that of the next session started on the same channel:
a differing hash whose first session began before this one ended means the
configuration moved under it. The Study Ops protocol-deviation list already
flags `system_config` rows changed inside the study window.

The rollback drops both tables and cannot be undone by re-running the
migration: a record is a capture of a moment that has passed. Take the backup
first and prefer rolling forward. Verified on a scratch database built by the
bootstrap: rollback applied, reads and writes degrade to "not recorded",
forward re-applied twice, writes resume; SQL exercised by
`SESSION_CONFIG_SQL_DATABASE_URL=... npx vitest run src/server/db/sessionConfigRecords.queries.live.test.ts`.
