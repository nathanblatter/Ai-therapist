# Model pinning for research reproducibility (ai-therapist-61)

## Problem

Models are configured as **floating aliases**. OpenAI can move the snapshot
behind an alias at any time, so two sessions run a week apart under the "same"
configuration may have been produced by different model weights — a confound for
any study analysis.

> **GPT-Live migration (2026-09, `docs/gpt-live.md`):** a voice session now runs
> **two** pinned models, not one. The voice model (`system_config.ai_model`,
> `gpt-live-1`) handles the spoken conversation; the delegated Responses backend
> (`system_config.live_backend_model`, `gpt-5.6-terra`) does the clinical
> reasoning and calls the tools. **The backend model is the one that determines
> clinical response quality**, so an analysis that pins only `ai_model` has not
> actually pinned the therapist.
>
> Transcription is no longer a pinned model at all: GPT-Live transcribes both
> sides internally. `transcription_model` / `transcription_context` in
> `system_config` are inert (marked `_deprecated` by migration 099), and
> `src/server/utils/transcriptionConfig.ts` was deleted. The historical
> `gpt-transcribe` migration note below applies only to sessions recorded
> **before** the GPT-Live cutover.

> **Voice model ids and their boundaries.** `gpt-live-1` from the 2026-09
> cutover; `gpt-live-1.1` from 2026-12-01 (migration 136; prod
> `system_config.ai_model` changed at 2026-12-02 01:50:54 UTC, stage at
> 01:43:09 UTC); `gpt-live-1.2` from migration 138 (written 2026-12-21; the
> change time in each environment is `system_config.updated_at` on the
> `ai_model` row at the moment the migration is applied there, and should be
> logged when it is). OpenAI lists no dated snapshot for any of the three, so
> the id is the finest pin available. Per session,
> `session_configurations.ai_model` is the ground truth.

> **Historical — transcription migration (2026-09-09, ai-therapist-166):**
> OpenAI shuts down `whisper-1` and the whole
> `gpt-4o(-mini)-transcribe(-diarize)` family on **2027-02-26**. Migration 097
> moved the default to `gpt-transcribe`. This affected Realtime-era sessions
> only; GPT-Live sessions have no transcription model.

## What the system records

- **Per session** (`session_configurations`, migration 033):
  - `ai_model` — for a voice session, the **voice** model string the session
    was created with (`gpt-live-1`, or a `gpt-realtime-*` id for pre-migration
    sessions). For a **typed-chat** session, the chat model that produced the
    replies (`system_config.chat_model`, default `gpt-5.2`), stamped at
    `/api/chat/start` since 2026-11. Chat sessions from before that have
    `ai_model` NULL and ran on `gpt-5.2`; `session_llm_usage.model` where
    `purpose = 'chat'` confirms it per session.
  - `live_backend_model` — the GPT-Live delegated backend the session was
    created with (written by `/api/live/session`; NULL for Grok and chat).
  - `transcription_model` — **`NULL` for every GPT-Live voice session**, written
    explicitly rather than left to default, so an analyst is not misled into
    thinking a transcription model was in play. Populated for pre-migration
    Realtime sessions.
  - `turn_detection` — likewise `NULL` for GPT-Live sessions: the model owns
    turn-taking and exposes no VAD configuration.
  - `instructions` — the assembled clinical prompt. Note this is the string that
    is sent to the **delegated backend** under GPT-Live, not to the voice model.
  - `NULL` on any of these can also mean unknown (row predates migration 033, or
    the session row was lazily created by `/logs/batch`).
- **Per session, the whole configuration** (`session_config_records`,
  migration 140; `docs/db.md`, "Per-session version record"): the chat, voice,
  delegated-backend, assessor and redaction model ids the session started
  under, together with its prompt versions, the app commit and every safety
  switch, and one `config_hash` over them. This is the table to group by: a
  model change is a new `config_hash`, so the boundary does not depend on
  anyone logging a date. Sessions from before migration 140 have no row
  ("not recorded"); for those the `session_configurations` stamps above are
  all there is.
- **Cross-check for the backend model:** `session_llm_usage.model` where
  `purpose = 'live_delegation'` records the model string OpenAI reported on
  each delegated response, which is what actually ran (the stamp records what
  was requested).
- **Globally** (`system_config.ai_model`, `system_config.live_backend_model`,
  `system_config.chat_model`): whatever the admin selected — alias or pinned
  snapshot.

## Changing a model mid-enrollment

Moving `live_backend_model` or `chat_model` (for example to `gpt-6.1-terra`)
changes the intervention for every session started afterwards; sessions
already running keep the model they started with. Before flipping either on a
study deployment:

1. Record the change date and the old and new ids in the study log, and log a
   Flightdeck decision. The per-session stamps above make the boundary
   verifiable, but the analysis plan has to know to look for it: either treat
   the date as a pre/post covariate, or treat the two models as arms.
2. Check whether the IRB materials name the model. If the protocol or consent
   says "GPT-5.2" or "GPT-5.6", the change may need an amendment or at least a
   note to the IRB before it applies to enrolled participants.
3. Re-run the red-team suites on the new value (the harness reads the same
   `system_config` keys, so set them in the scratch database).

### A model change that ships as a commit: the promotion gate (2026-12-22)

A model id changed by a migration or a code default (as `gpt-live-1.1` to
`gpt-live-1.2` was: PR #165, migration 138) cannot be promoted to prod without
a regression run attached. `docs/redteam.md`, "Regression evidence and the
prod promotion gate", has the full procedure; in short:

1. Merge the change to `main`. `regression.yml` sees that the push changes a
   model and starts the suites it needs: text (`full`, unsampled) for the chat,
   assessor, redaction and judge models; text and voice (`voice-safety`, a real
   call, billed per minute) for `ai_model` and `live_backend_model`.
2. Check the result before promoting:
   `node src/redteam/regression/gateCli.ts --dry-run --promoted origin/main`.
3. Promote. A model change needs evidence, so the promotion must also state
   which off-by-default safety switches are on in prod, which a branch push
   cannot carry: after `git push origin main:prod` (which the gate blocks),
   run `gh workflow run deploy-prod.yml --ref prod -f prod_switches_on=none`
   (or the system_config keys that are on). The `regression-gate` job runs
   before anything is built or deployed and blocks the promotion unless each
   needed suite has a passing run for that commit (or one that differs in
   nothing the suite covers), no older than 14 days, that ran with the same
   switches on. A run that is red because of the harness or the vendor is not
   a pass, and neither is one with an inconclusive scenario (the harness
   caught one of its own checks passing too early): re-run it.
4. Shipping without the evidence takes an explicit owner override with a
   written reason (`gh workflow run deploy-prod.yml --ref prod -f
   regression_override="<reason>"`), printed in the run's summary.

The evidence record (schema 2, since 2026-12-22) names the commit, the run,
the model ids the run actually had (`models`: chat, assessor, redaction and
judge, each resolved the way the app resolves it), the value of every
registered safety switch, and a configuration fingerprint that covers all of
those plus the evaluated configuration. The drift gate's own fingerprint is
kept beside it as `evaluatedConfigFingerprint` and still leaves out
`chat_model` and the assessor, redaction and judge models. Keep the run link
with the change date in the study log (step 1 above).

**A model id changed by hand in Admin > System Config is not covered by this
gate** (no commit changes, so nothing is promoted). The config drift workflow
is meant to evaluate such a change and currently skips every run because its
per-environment tokens are not set up (ai-therapist-295). Until they are,
re-run the suites by hand as step 3 above says, and prefer a migration for a
model change on a study deployment so the gate applies.

## Recommendation

**Pin a dated snapshot for BOTH models for the duration of any data-collection
period.** In Admin → System Config, set AI Model Selection (voice) and the Live
backend model to exact dated model strings. Any string is accepted (the server
does not validate against a list — it only checks that `ai_model` starts with
`gpt-live`), so upgrades become a deliberate, dated config change instead of
silently following an alias. Record both change dates in the study log;
per-session stamps make the boundary verifiable afterwards.

Between study periods it is fine to move back to the alias to pick up
improvements; the per-session stamps keep the record straight either way.

## Analysis note

To group sessions by actual model:

```sql
-- Voice model
SELECT ai_model, COUNT(*) FROM session_configurations GROUP BY ai_model;

-- Chat model (ai_model is NULL for chat sessions before 2026-11)
SELECT COALESCE(sc.ai_model, 'gpt-5.2 (unstamped)') AS chat_model, COUNT(*)
  FROM session_configurations sc JOIN therapy_sessions ts USING (session_id)
 WHERE ts.session_type = 'chat'
 GROUP BY 1;

-- Delegated backend model, as reported by OpenAI on each delegated response
SELECT model, COUNT(DISTINCT session_id)
  FROM session_llm_usage
 WHERE purpose = 'live_delegation'
 GROUP BY model;
```

For sessions started after migration 140, group by the version record
instead; it also separates changes of prompt wording, assessor model and
safety switches, which the queries above cannot see:

```sql
SELECT r.config_hash, r.voice_model, r.voice_backend_model, r.chat_model, r.assessor_model,
       MIN(ts.created_at) AS first_session, COUNT(*) AS sessions
  FROM session_config_records r JOIN therapy_sessions ts USING (session_id)
 WHERE r.status = 'recorded'
 GROUP BY 1, 2, 3, 4, 5 ORDER BY first_session;
```

The eval harness (see `docs/eval-system.md`) stores its own judge model +
prompt version per eval row, so therapist-model comparisons across snapshots
can be scored consistently.
