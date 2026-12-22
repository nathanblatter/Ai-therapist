# scripts/

Operational scripts that live outside the app: host jobs, CI database setup,
research tooling and one-off cleanups. Nothing here is imported by the server.
Database-level runners (migrations, exports, evals, knowledge ingest) are in
`src/database/scripts/` instead. Each script's header comment is the
authoritative usage text; this file says what exists, when it runs, and where
it is installed.

Node scripts that import TypeScript from `src/` run through tsx
(`node node_modules/.bin/tsx <script>`); plain `.mjs` ones run under `node`.
Set `PATH` to the nvm Node first on the home box.

## Host jobs (installed on the home box, run by launchd)

These are copied out of the repo into `~/docker-services/` and loaded as
LaunchAgents; editing the file in the repo does nothing until it is copied
again. Re-copy after any change, then `launchctl unload` / `load` the plist.

| Script | Installed as | Schedule | What it does |
|---|---|---|---|
| `prod-uptime-check.sh` + `com.nathan.ai-therapist-uptime.plist` | `~/docker-services/prod-uptime-check.sh`, `~/Library/LaunchAgents/com.nathan.ai-therapist-uptime.plist` | every 5 min | Curls prod `/health/deep`; pages the on-call phone through the iMessage bridge after 2 consecutive failures, at most hourly while down, once on recovery. Reads `IMESSAGE_API_KEY` / `CRISIS_ALERT_PHONE` from the stage deploy `.env` (`~/deploy/Ai-therapist/.env`). State and log in `~/docker-services/ai-therapist-uptime.*`. |
| `backup-ai-therapist.sh` + `com.nathan.ai-therapist-backup.plist` | `~/docker-services/backup-ai-therapist.sh`, `~/Library/LaunchAgents/com.nathan.ai-therapist-backup.plist` | daily 04:10 | age-encrypted dump of the stage Postgres DB and MinIO recordings bucket, pushed off-box. Config in `~/docker-services/ai-therapist-backup.env`. Install and restore-test procedure: `README-backups.md` in this folder. |

## CI and red-team support

| Script | Run by | What it does |
|---|---|---|
| `redteam-db-setup.sh` | `deploy.yml`, `deploy-prod.yml`, `redteam-nightly.yml`; locally before `npm run redteam:*` | Migrates and seeds an EMPTY Postgres for the harness (`DATABASE_URL` required): `src/database/scripts/migrateFromScratch.ts` (every migration, 001 to head), then `redteam-seed.sql` and `redteam-seed-user.mjs`. |
| `redteam-seed.sql` | `redteam-db-setup.sh` | Idempotent `system_config` seed for the harness; forces `crisis_alert.enabled=false` so CI can never page a human. |
| `redteam-seed-user.mjs` | `redteam-db-setup.sh` | Seeds the harness participant account (`REDTEAM_PARTICIPANT_USER` / `_PASS`). |

Harness documentation: `src/redteam/README.md` and `docs/redteam.md`.

## Browser checks (run by hand)

Headless Chromium against stubs: no model, vendor, database or network beyond
127.0.0.1, so they cost nothing. Not part of `npm test`. They need the browser
once: `npx playwright install chromium-headless-shell`.

| Check | Command | What it covers |
|---|---|---|
| `app-smoke/` | `npx vitest run --config scripts/app-smoke/vitest.config.ts` (about 25 s) | The built participant page through every transport `App.tsx` owns: typed chat, a GPT-Live call (real WebRTC to a second page), the vendor-cut hand-off and voice recovery, Grok, and failed starts. Run it before and after changing `App.tsx`; no unit test renders that component. |
| `recording-gaps-check.test.ts` | `npx vitest run --config scripts/recording-gaps-check.config.ts` | Lost-audio handling: the real uploader against the real recorder. |
| `speaker-mute-check.ts` | `npx tsx scripts/speaker-mute-check.ts` | The speaker mute's audio paths. |

## Secrets and account hygiene (run by hand)

| Script | What it does |
|---|---|
| `set-openai-admin-key.sh` | Installs or rotates `OPENAI_ADMIN_KEY` in the local, stage and prod `.env` files without echoing it, validating the key against the costs endpoint first and hash-checking every write. Prompts for the key; avoid the argv form. |
| `purge-openai-stored-responses.py` | One-off purge of stored OpenAI `/v1/responses` records left by pre-fix redaction calls (ai-therapist-188). Needs a dedicated restricted admin key that is deleted afterwards; see the header. |
| `wipe-qualtrics-test-data.mjs` | Deletes Qualtrics preview/E2E test responses and their app-side rows (`--test-user <name>`, dry run unless `--execute`). Run with the target environment's `QUALTRICS_*` and `DATABASE_URL` loaded. |

## IRB evidence and research tooling (run by hand)

| Script | What it does | Output |
|---|---|---|
| `redaction-evidence.mjs` | Runs synthetic Safe Harbor identifiers through the production batch redactor and checks every one is removed. No DB. Needs `OPENAI_API_KEY`. | `docs/redaction-evidence-<date>.md` |
| `redaction-signal-check.mjs` | Measures how much affective signal survives redaction on real rows still inside the raw-content window (`SIGNAL_CHECK_LIMIT`, `SIGNAL_CHECK_INCLUDE_DEMO=1`). Writes aggregates only. Needs `DATABASE_URL` + `OPENAI_API_KEY`. | `docs/redaction-signal-check-<date>.md` |
| `redaction-shape-eval.mjs` | Runs the invented crisis messages in `evals/goldens/redaction-crisis.jsonl` through the production redactor in several request shapes (alone as bare text, as a batch of one, padded with neutral messages) and tallies refused / rejected / accepted. No DB, synthetic text only, real billed calls. Needs `OPENAI_API_KEY`; `--out` must point outside the repo. | `docs/redaction-shape-eval-<date>.md` (written by hand from the tally) |
| `redaction-place-org-eval.mjs` | Runs the invented one-identifier messages in `evals/goldens/redaction-place-org.jsonl` (school, campus, employer, congregation, clinic, housing, town and team names, plus controls) through the production batch redactor in session-like batches, then runs the production leak check on every stored output; tallies removed / survived / rejected per class and what the leak check flagged. No DB, synthetic text only, real billed calls, never in CI. Needs `OPENAI_API_KEY`; `--out` must point outside the repo. | `docs/redaction-shape-eval-<date>.md` (section written by hand from the tally) |
| `redaction-eval-wording.mjs` | Not run on its own: gives the two redaction eval runners `--wording <file>`, which applies a candidate wording (a JSON list of find/replace edits) to the redaction requests of that run only. Nothing in the product changes. | Imported by the two runners above. |
| `redaction-identifier-check-eval.mjs` | Runs the invented hard cases in `evals/goldens/redaction-passthrough-hard.jsonl` (lower-case names, numbers, handles, names that are ordinary words) through the rules and the Decisions API identifier questions that decide whether a refused message may be stored unrewritten. Billed, never in CI. | `docs/redaction-shape-eval-2026-11-26.md`, addendum 4 |
| `alliance-markers-eval.mjs` | Runs the working-alliance judge (Task / Bond / Goal, `src/server/services/allianceMarkers.ts`) over the invented sessions in `evals/goldens/alliance-markers.jsonl` and reports agreement with the intended levels and stability (`--runs N` repeat runs, or `--perturb` for meaning-preserving variants). One Decisions API call per transcript per run. Billed, never in CI. | `docs/alliance-markers-2026-11-26.md` |
| `session-features-eval.mjs` | Runs the session-features judge (`src/server/services/sessionFeatures.ts`) over the invented sessions in `evals/goldens/session-features.jsonl` and reports agreement with the intended label per variable and stability (`--runs N` repeat runs, `--perturb` for meaning-preserving mechanical variants, `--paraphrases` for the hand-written paraphrases, `--fixture path` for another set such as the held-out one). `--print-codebook` prints the codebook tables without calling the API. One Decisions API call per transcript per run. Billed, never in CI. | `docs/session-features-2026-11-27.md` |
| `phase2-power-sim.py` | Phase 2 power simulation (pure numpy) for the pre-registered FGLS analysis. | `docs/phase2-power-sim-results*.csv`, `docs/phase2-power-analysis.md` |
| `phase2-analysis-plan.py --data <export dir>` | The pre-registered confirmatory analysis, run against a de-identified dataset export (not the live DB). | stdout tables |

## `participant-sim/`

A synthetic Phase 2 participant: `persona.ts` defines the character,
`run-sessions.ts` drives a scripted sequence of real chat sessions through the
in-process server (crisis paging forced off, `SOCKET_PG_ADAPTER=off`),
`backdate.sql` / `enrich.sql` / `insert-surveys.sql` spread them across study
weeks and add survey rows, `fire-adverse.ts` raises an adverse event,
`finalize.ts` and `score-check.ts` close out and sanity-check scores,
`export.ts` produces the dataset bundle in `export-out/` (a tracked sample
export with its codebook), and `copy-to-stage.ts` moves the result onto
stage. It is a demo/data-quality fixture for a dev or stage database only;
never run it against prod. Session-to-slot bookkeeping is written to
`system_config` as `sim_session_NN` rows (see `docs/system-config-keys.md`).
