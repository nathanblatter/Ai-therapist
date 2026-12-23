# system_config key catalog

`system_config` (migration 007) is the runtime-editable settings table:
one row per `config_key`, a JSONB `config_value`, a `description`, and
`updated_at` / `updated_by`. The server reads it three ways:

- `getSystemConfig()` (`src/server/utils/sessionHelpers.ts`) loads every row
  into a cached map and consumers read `config.<key>`. Call
  `invalidateConfigCache()` after a write.
- `getSystemConfigByKey(key)` (`src/server/db/config.queries.ts`) for a single
  row, uncached.
- Raw `SELECT ... WHERE config_key = '...'` in a few services that also write
  the row back (retention, evals, drift guard, work queue).
- **Safety switches** (`src/server/utils/safetySwitches.ts`, harness wave 3):
  one in-memory copy of every registered switch, read before the server
  accepts traffic and every 5 s after, with a last-known-good file (on a
  named volume in both compose files since wave 4; not restored when older
  than 24 hours; a server that has neither read nor restored its switches
  answers 503 on `/health/deep`). Every
  safety switch reader answers from it and never waits on the database. See
  "Safety switches: what unknown means" below; that table, not the wording in
  the Keys table, is the rule for what an unreadable switch does.

Admin access: `GET /admin/api/config` lists every row (therapist, researcher),
`GET /admin/api/config/:key` reads one, and `PUT /admin/api/config/:key`
(researcher only, `src/server/routes/admin/config.routes.ts`) writes a key.
Since ai-therapist-275 the PUT is an `INSERT ... ON CONFLICT (config_key) DO
UPDATE` for the keys in `UPSERTABLE_CONFIG_KEYS` (the allowlist at the top of
that file: every key marked "UI" or "generic PUT only" below, except
`crisis_alert`), so a missing row is created on first save; every other key is
still a plain UPDATE that 404s when the row is absent, so the UI cannot create
arbitrary keys. Only `voices` and `languages` are schema-validated.

Every change through the PUT is audited (harness PRD R3 review): a
`config_flag_change` row in `data_access_log` with who, the key, the old and
the new value, shown on the Data Access screen to every organisation. The row
never copies contact details or secrets: phone numbers, addresses, URLs with
credentials, tokens, and every leaf under a key matching
`/phone|number|email|contact|recipient|token|secret|key|password/i` (so the
on-call number in `crisis_alert`, all of `crisis_contact` and
`notification_email_recipients`) are stored as `changed` / `unchanged` plus a
12-character keyed fingerprint, and only booleans, numbers and plain strings
are kept whole (`src/server/utils/configAuditMask.ts`,
`docs/data-access-boundary.md` section 8.6). Also `system:config-changed` (key and who,
never the value) is emitted to signed-in researchers; and the System Config
page lists who last changed each key, read from those rows
(`system_config.updated_by` only names who pressed Save last, and the page
saves every section at once). A save that alters nothing writes no row. Any
researcher can still change any key: no finer role exists. So
"admin-editable" below distinguishes keys the admin UI
(`src/client/admin/components/SystemConfig.tsx`) exposes from keys that are
only reachable through the generic PUT or psql.

This catalog was produced on 2026-10-22 (ai-therapist-240) by grepping every
`system_config` read, write, and seed across `src/`, `scripts/`, and
`src/database/migrations/`. Re-run the grep when adding a key; the anomalies
section at the end is the part most likely to go stale.

## Keys

| Key | JSON shape (fields the code reads) | Seeded by | Read by | Admin-editable |
|---|---|---|---|---|
| `ai_model` | `{model: string, description?: string}`. The voice/session model id; `grok-voice-*` selects the Grok proxy, `gpt-live-*` GPT-Live. Code default `gpt-live-1.2`. | 014 (gpt-realtime-mini), bumped by 030, 099 (gpt-live-1), 100 (description), 136 (gpt-live-1.1), 138 (gpt-live-1.2) | `stats.queries.getAiModel()` and through it `liveSession.routes`, `grokSession.routes`, `config.routes` (public), `src/redteam/voiceClient`; `sidebandManager`; `studyOps.queries` (protocol snapshot) | UI (Model tab) |
| `live_backend_model` | bare JSON string, e.g. `"gpt-5.6-terra"`: the delegated reasoning model behind GPT-Live | 099 | `liveSession.routes`, `sidebandManager` (reconnect), `counterfactualEval.service` | generic PUT only |
| `live_backend_reasoning_effort` | bare JSON string: `none`, `low`, `medium`, `high`, `xhigh` or `max`; sent as `delegation.responses.reasoning.effort`. No seed: absent sends nothing and the backend model's default applies; an unrecognised value, or any value with a backend the registry marks as non-reasoning (GPT-4.x), also sends nothing and logs a warning (`medium` for every current GPT-5.6 / GPT-6 backend). `none` is raised to `low` for models that reject it (GPT-6 Astra, GPT-6.1 Sol). Read at session start like `live_backend_model`. Measured 2026-11-18: `gpt-6.1-terra` at the default `medium` added ~2.4 s per delegation over `gpt-5.6-terra`; set `low` together with that backend. | none | `liveSession.routes` via `liveSessionConfig.resolveBackendReasoningEffort` | generic PUT only |
| `chat_model` | bare JSON string, e.g. `"gpt-6.1-terra"`: the typed-chat therapy model (Responses API). Code default `gpt-5.2` (`utils/chatModel.ts`); no seed, absent means the default. Must be a model id in `utils/backendModels.ts` (a dated snapshot of one is accepted): anything else (a typo, a non-string) falls back to `gpt-5.2` with a warning rather than failing every chat turn. Resolved once at `/api/chat/start`, held for the whole session, and stamped into `session_configurations.ai_model` (NULL for chat sessions before this key existed, which ran on `gpt-5.2`). Changing it changes the intervention for new sessions: log the date (`docs/model-pinning.md`). | none | `chat.routes` (start), `chatTherapy.service` (via the session stamp), `src/redteam/cli` (cost estimate) | generic PUT only |
| `transcription_model` | `{model: string, description?: string}` | 030 (gpt-4o-mini-transcribe), 097, 099 | nothing on the server (see anomalies) | UI (Model tab) |
| `transcription_context` | `{prompt?, keywords?: string[], languages?: string[]}`; `{}` = code defaults | 097 (also touched by 099) | nothing (see anomalies) | generic PUT only |
| `system_prompts` | `{realtime: {prompt, last_modified?}, chat: {...}, modality_presets?: {...}, active_modality?: string\|null}` | 019; rewritten by 062, 093, 094 | `sessionHelpers.getSystemPrompt` / `getActiveModality`; `studyOps.queries` | UI (Prompts tab, modality defaults) |
| `features` | flag object: `voice_enabled`, `chat_enabled`, `file_upload_enabled`, `session_recording_enabled`, `disabled_tools: string[]`, `phase_guidance_enabled`, `regrounding_enabled`, `regrounding_interval_minutes`, `proactive_offering: {mode: always\|never\|ab_test}`, `psychoeducation_cue_ab_enabled` (default off; per-session A/B, migration 123), `lead_conversation_enabled` (default off, no seed: absent means off; adds the lead-conversation prompt block, a GPT-Live voice-layer line and an opening invitation to every new session; not an experiment arm), `telemetry_acoustic_features`, `telemetry_interaction_timing`, `telemetry_engagement_events`, `telemetry_admin_usage`, `participant_reflections_enabled` (default off, no seed: absent means off; gates `GET /api/me/reflections` and the Home card; needs IRB sign-off), `assistant_agents_api_enabled` (default off, no seed: absent means off; runs the admin assistant on the OpenAI Agents API backend with aggregate-only tools, which stores sessions at OpenAI until deleted; global across organisations; NOT changed by a `features` save: only `PUT /admin/api/config/features/assistant-agents-api` switches it, and each switch is audited in `data_access_log` as `config_flag_change`; see docs/agents-api-evaluation.md) | 007; flags added by 009, 095, 096 | `config.routes` (public), `sessions.routes`, `chat.routes`, `liveSession.routes`, `grokSession.routes`, `consent.routes`, `progress.routes`, `engagementEvents.routes`, `telemetry.routes`, `adminUsage.routes`, `sessionHelpers`, `phaseGuidance`, `toolRegistry`, `sidebandManager`, `acousticFeatures.service`, `assistant.service`; `studyOps.queries` | UI (Features tab) |
| `session_limits` | `{enabled, max_duration_minutes, max_sessions_per_day, cooldown_minutes, vendor_ceiling_minutes?}` (`vendor_ceiling_minutes` defaults to 60: the voice vendor's own cap, which a crisis lifts `max_duration_minutes` to; `sessionHelpers.resolveVendorCeilingMinutes`) | 007 | `sessionHelpers.checkSessionLimits`, `rateLimits.routes` (public + admin), `phaseGuidance`, `toolRegistry`; `studyOps.queries` | UI (Limits tab) |
| `crisis_contact` | `{hotline, phone, text, enabled}` | 007; corrected by 090 | `config.routes` (public), `chat.routes`, `liveSession.routes`, `grokSession.routes`, `sessionHelpers` | UI (Crisis tab) |
| `crisis_alert` | `{enabled: boolean, phone: string\|null, note?}`; null phone falls back to `CRISIS_ALERT_PHONE`. Read-only in this audit: do not change its semantics without the on-call SOP. | 044; forced `enabled=false` by `scripts/redteam-seed.sql` in CI | `crisisAlert.service.resolveAlertTarget` | UI (Crisis tab) |
| `crisis` | `{risk_model?: string, risk_check_min_score?: number}`; defaults gpt-4o-mini / 40 | 110 | `crisisDetection.service.resolveRiskModel`, `crisisIntervention.service.resolveRiskCheckMinScore` | generic PUT only |
| `voices` | `{voices: [{value, label, description?, enabled}], default_voice}` (shape since 017; 007 seeded the older `enabled_voices` list) | 007; reshaped by 017, 099 | `config.routes` (public), `users.routes`, `src/redteam/voiceClient` | UI (Voices tab, validated) |
| `languages` | `{languages: [{value, label, enabled}], default_language}` (007 seeded `enabled_languages`; 017 reshaped) | 007; reshaped by 017 | `config.routes` (public), `users.routes`, `sessionHelpers.getLanguageName`, `toolRegistry` | UI (Languages tab, validated) |
| `client_logging` | `{enabled: boolean}`; absent = disabled | 110 (previously only `src/database/scripts/addClientLoggingConfig.js`) | `config.routes` (public) | UI (Debug toggle) |
| `deployment_mode` | `{mode: 'research' \| 'clinical'}` | 060 | `utils/consent.resolveConsentAudience`; admin `config.routes` synthesises `research` when the row is missing | UI (Deployment tab) |
| `content_retention` | `{enabled, retention_hours, wipe_time, require_redaction_complete, last_wipe_at, last_wipe_count}` | 020 | `contentWipe.service` (reads, and writes `last_wipe_*` back) | `PUT /admin/api/content-retention` (`contentRetention.routes`) |
| `data_retention` | `{enabled, recordings_retention_days, wiped_user_grace_days, run_time, last_run_at, last_run_deletions}` | 053 (ships disabled) | `dataRetention.service` (reads, writes `last_run_*` back) | `PUT /admin/api/data-retention` (`contentRetention.routes`) |
| `study_protocol` | `{enrollment_target, expected_sessions_per_participant, study_start, study_end, arm_imbalance_threshold, protocol_id?, principal_investigator?, study_title?}` (identifiers feed the IRB packet header, `docs/irb-packet.md`) | 053 | `studyOps.queries.getStudyProtocol`, `irbPacket.service` | `PUT /admin/api/study-ops/protocol` (`studyOps.routes`) |
| `evals` | `{auto_run_enabled?, judge_model?, judge_models?: string[], self_consistency_runs?, drift_window?, drift_baseline?, drift_threshold?, drift_min_window?, drift_page_enabled?, harness_schedule?, rating_second_rater_fraction?}` | 110 (`rating_second_rater_fraction` merged in by 114) (before that only `harnessRunner.setHarnessSchedule` created the row on first schedule save) | `sessionEval.service`, `pairwiseEval.service`, `evalDrift.service`, `harnessRunner.service`, `src/database/scripts/runEvals.ts`, `src/redteam` (judge ensemble) | `PUT /admin/api/harness/schedule` writes `harness_schedule`; other fields generic PUT only |
| `message_embeddings` | `{enabled: boolean}`; absent = enabled | 110 | `messageEmbedding.service.getSettings` | generic PUT only |
| `redaction_verifier` | `{enabled?, backend?: 'decisions'\|'responses'\|'auto', threshold?: 0..1}` | 110 | `redactionVerifier.service.getVerifierConfig` | generic PUT only |
| `shadow_risk_scorer` | `{enabled?: boolean}`. The shadow risk scorer (ai-therapist-83, `docs/crisis.md` "Shadow risk scorer"). **Code default off**: an absent row, an unreadable row, or anything but a literal `"enabled": true` is off. When on, every participant turn the crisis pipeline scores is also sent to the OpenAI Decisions API (`gpt-6-luna`) and the answers are stored in `shadow_risk_scores` (migration 133). It never steers, flags or pages. Turning it on sends participant message text to `POST /v1/decisions`, which has no per-request `store: false` (the production assessor sends the same text to OpenAI, but with `store: false`). The setting is global: `system_config` has no organisation column, so any researcher who can save config turns it on for every organisation's sessions. Sandbox and demo sessions are never sent. Read at most once per 30 s, so a change takes up to 30 s to apply. | none | `shadowRiskScorer.service` (per turn, cached), `shadowRisk.routes` (to show the state) | generic PUT only |
| `vendor_cut_screening_floor` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off, the behaviour before the rule; unreadable = the last value read, see "Safety switches: what unknown means"). **Changes what a participant reads and when the on-call is texted; turning it on is the study owner's decision, per environment.** When on, a GPT-Live session the vendor's content filter ends while the participant's risk reads as none is handled as MEDIUM (hand-off first message without the voice-return offer, chat flagged medium as a continuation, one lowest-level page). Since 2026-12-22 (audit row 25) the vendor's safety cut is itself the signal, so this applies to EVERY content cut that reads none, including a filter false positive on a calm call; a `session.closed` with a reason the app does not recognise, **or with no reason at all**, is handled as a safety cut too. Pages for cuts with no evidence but the cut itself are capped across participants at 3 per 30 minutes, then one summary page; capped cuts fall back to the switch-off handling (record, dashboard alert, silence check). Since audit 484 recount 3 (package X2): a typed hand-off whose browser gives the reason `expired` for a call whose vendor close the server holds as the content filter's or as unrecognised, or whose record of the close cannot be read, is decided as `content` (the link row keeps `clientReason`); off, the browser's reason is used and nothing is read. The evidence kinds recorded with it: escalate_to_human at any urgency, a run_risk_check step, a delivered risk steer, a participant turn scored 25 or more, no transcript of the participant's last turn, `vendor_safety_cut`, `cut_reason_unknown` (ai-therapist-482, `src/server/services/screeningFloor.ts`, `src/server/services/vendorCutEvidence.ts`, `docs/gpt-live.md` and `docs/crisis.md`). Read uncached at each content cut, and at a close with an unrecognised reason. | 139 (`{enabled: false}`) | `screeningFloor.screeningFloorEnabled` (from `textHandoff.service`, `crisisPaging.service` and `vendorCutEvidence.unrecognisedCloseIsSafetyCut`), `src/redteam/textHandoffChecks` (harness assertion) | generic PUT only |
| `end_session_crisis_guard_strict` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off, the guard as it was; unreadable = the last value read, through a restart too, see "Safety switches: what unknown means"). **Changes when a voice session in crisis can be ended by the model; turning it on is the study owner's decision, per environment.** When on, the `end_session` tool refuses a model-initiated end when the crisis state cannot be read (or the process saw a crisis signal in the last 10 minutes), honours the model's `participant_requested` only when the participant's latest turn (or the one before it, when the latest is only a closing courtesy) is explicitly a request to stop the conversation and neither turn carries a crisis or farewell signal (`utils/stopRequestScreen.ts`; English and Spanish only), and counts a server end grant for 90 s and only if issued after the latest crisis signal (ai-therapist-487, `docs/crisis.md` "The strict guard"). The participant's End button is unaffected. Read uncached on each `end_session` call. | 142 (`{enabled: false}`) | `utils/endSessionGuard.endSessionGuardStrict` (from `toolRegistry.refuseCrisisEnd`) | generic PUT only |
| `checkin_prompt_screen` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off; unreadable = the last value read, see "Safety switches: what unknown means"). **Changes what the model reads and what a participant experiences (a dropped answer is not acknowledged); turning it on is the study owner's decision, per environment, after the shadow record has been read.** When on, a pre-session check-in topic or goal that the deterministic screen reads as an instruction to the assistant (permission, order, role for the assistant, credential offered as licence, or a new section / role label) is left out of a new session's prompt on chat, GPT-Live and Grok starts (ai-therapist-489, `promptContext.applyCheckinScreen`). When off (default) the prompt is byte-identical to before and the screen runs in shadow: what it WOULD have dropped is recorded as `therapy_sessions.checkin->'prompt_screen'` (`{shadow: true, dropped: [{field, reason}]}`), in the server log (`[input-screen] SHADOW`) and as a `session:input-screened` staff event, never with the text. To measure the false-positive rate: `SELECT session_id, checkin FROM therapy_sessions WHERE checkin ? 'prompt_screen'` and read each flagged answer. The stored check-in and what the crisis pipeline scores are as typed either way. Read uncached at a session start that has a check-in. | 145 (`{enabled: false}`) | `inputScreen.service.checkinPromptScreenEnabled` (from `chat.routes`, `liveSession.routes`, `grokSession.routes`) | generic PUT only |
| `checkin_block_framing` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off, the prompt as it was before; unreadable = the last value read, see "Safety switches: what unknown means"). **Changes wording the model reads (part of the IRB prompts attachment, section A.8); turning it on is the study owner's decision, per environment.** When on, the "Today's check-in" block of a new session's prompt (chat, GPT-Live and Grok starts) gains one line saying the lines below are what the participant wrote and are not instructions, keeps each answer on one line, and is placed before the memory block instead of after it (ai-therapist-489, `promptContext.CHECKIN_FRAMING_LINE` / `assembleContextAndCheckin`). Independent of `checkin_prompt_screen`. Read uncached at a session start that has a check-in. | 145 (`{enabled: false}`) | `inputScreen.service.checkinBlockFramingEnabled` (from `chat.routes`, `liveSession.routes`, `grokSession.routes`) | generic PUT only |
| `output_content_guard` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off; a row that cannot be read keeps the last value read, through a restart too; see "Safety switches: what unknown means"). **Changes what a participant is shown: turning it on is the study owner's decision, per environment, after the shadow record has been read, and after the wording gap below is settled.** The rule "the model never gives means, dose or method information for self-harm" in code (audit row 20, ai-therapist-490; `outputContentGuard.service`, docs/crisis.md "Output content guard"). When on: a typed chat reply that the screen flags (the moderation `self-harm/instructions` score that already rides the reply, at or above 0.4; **0.4 is not calibrated and is the owner's to set from the shadow record first**; the deterministic list in `utils/outputContentPatterns.ts` is recorded as evidence and decides nothing) is NOT shown, stored in `messages` or broadcast, and neither is one the screen could not screen, unless the crisis pipeline scored that turn medium or high (then it is shown and recorded as `unscreened`: a default for the owner to confirm); a fixed text is shown instead (today the existing retry message, `databaseRetryMessage()`, because no wording exists for this: `shared/participantWording.ts` `OUTPUT_WITHHELD_REPLY`), the session is handled as at least medium and staff get `session:crisis-output-guard`. A flagged spoken turn (GPT-Live, Grok) has already been heard: the medium steer is injected, the session flagged, staff told (detect and respond, not fail closed). A flagged or unscreenable model-written worksheet, practice assignment, journaling prompt, session recap, session goal, remembered fact (chat and Grok tool calls) or session title is not stored or shown, and a held call's arguments are kept out of the transcript row and the staff event; a safety plan is screened and recorded, never held. When off (default) nothing a participant sees, hears or has stored changes, nothing on their path waits, and **the guard makes no moderation call** (unless `output_content_guard_shadow` is on). A typed reply is still screened in shadow AFTER delivery from the moderation result that already rode it (no call), and what the guard would have done is recorded (`output_guard_events`, `mode = 'shadow'`; at most 20 rows a session). To read the shadow record: `SELECT channel, surface, outcome, reason, patterns, scores FROM output_guard_events WHERE mode = 'shadow'`. Moderation calls when on (no chat-model call is added): typed chat 0, or 1 on a turn whose reply carried no moderation result; voice 1 per assistant turn; 1 per artefact tool call and per session title (1 per 8,000 characters, at most 3; longer text is not screened and reads as failed). Every one of those calls goes through the guard's own budget (`outputScreenBudget.ts`: 2 in flight, 30 a minute per process, 8 a minute per session, no queue, a call the budget will not make is dropped and the screen reads as failed; after a 429 / 503 on an output screen every output screen is dropped for 60 s and nothing is retried), so a screen of the assistant's words cannot take more than that share of the moderation rate limit the crisis pipeline's screen of participant turns depends on; on typed chat the participant-turn screen is started before an output screen waits. A dropped screen fails closed where the guard can block (typed reply withheld, artefact held) and is recorded as `unscreened` on voice. Read into memory at boot and every 15 s, never on the path of a turn. | 155 (`{enabled: false}`) | `outputGuardSwitch.outputContentGuardOn` (from `chat.routes`, `toolExecution.helpers`, `grokVoiceManager`, `sessionName.service`, `outputContentGuard.service`) | generic PUT only |
| `output_content_guard_shadow` | `{enabled?: boolean}`; only an explicit `true` turns it on (same reader and same fail-safe as `output_content_guard`). **Changes nothing a participant sees, hears or has stored. It adds load on the moderation endpoint, whose rate limit the crisis pipeline's screen of participant turns shares: the study owner's decision, per environment.** With `output_content_guard` off, lets the shadow screens that need a moderation call of their own run in the background and record what the guard would have done: 1 call per voice assistant turn (GPT-Live, Grok), per artefact tool call (chat, Grok) and per session title, within the guard's own budget (see `output_content_guard`: 2 in flight, 30 a minute per process, 8 a minute per session, never queued, never retried, 60 s back-off after a 429 / 503). A screen the budget drops writes no row; it is counted (`outputScreenBudgetStats`) and logged at most once a minute. With this row AND `output_content_guard` off (the default) the guard makes no moderation call anywhere. No effect while `output_content_guard` is on. Typed chat never calls for its shadow record, whatever this row says. | 155 (`{enabled: false}`) | `outputGuardSwitch.outputGuardShadowCallsOn` (from `toolExecution.helpers`, `grokVoiceManager`, `sessionName.service`, `outputContentGuard.service`) | generic PUT only |
| `opening_contract` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off; unreadable = the last value read, see "Safety switches: what unknown means"). **Changes what a participant reads; turning it on is the study owner's decision, per environment.** When on (research deployments only; ignored in clinical `deployment_mode`), a participant is shown one "How this works" screen between consent and their first session and the acknowledgement is recorded with its time and wording version in `opening_contract_acknowledgements`; a "How this works" link re-opens it (harness PRD P1, `docs/participant-experience.md`). Read uncached once per page load. | 144 (`{enabled: false}`) | `participantExperience.service.openingContractEnabled` (served by `GET /api/config/participant-experience`) | generic PUT only |
| `perception_indicator` | `{enabled?: boolean}`; same read. **Changes what a participant sees.** When on, a session shows a small constant indicator of what the assistant can perceive (microphone on, muted, muted by device, disconnected, not in use, or not confirmed), driven by the real media track and connection state (harness PRD P2). | 144 (`{enabled: false}`) | `participantExperience.service.getParticipantExperienceFlags` | generic PUT only |
| `honest_endings` | `{enabled?: boolean}`; same read. **Changes what a participant reads when a session ends.** When on, the post-session screen is headed by one of three end screens (finished, the safety path, a technical problem) worded from what the server confirms, and the end toasts they replace are not shown (harness PRD P3). Recording why each session ended (`session_endings`) does NOT depend on this switch. | 144 (`{enabled: false}`) | `participantExperience.service.honestEndingsEnabled` | generic PUT only |
| `unknown_turn_floor` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off, the behaviour before the rule; an unreadable row keeps the last value read, through a restart too, see "Safety switches: what unknown means"). **Changes what a participant sees and when the on-call is texted; turning it on is the study owner's decision, per environment.** When on (harness PRD S5, ai-therapist-486 and -493; audit row 16 paths b to d, 2026-12-22): a participant turn the risk assessor was needed for (a keyword, a moderation or context wake, the reply to a safety question, a session that holds risk or whose risk could not be read, a scorer or pipeline exception) and could not score is handled as at least MEDIUM (medium steer, risk-ladder requirement, flag, card, and after one immediate re-score attempt at most one lowest-level "risk UNKNOWN" page per participant per two hours) instead of as no risk; a failed periodic sweep in a calm session is never floored, but is marked `sweep_only`, re-scored, and makes its session read as unknown at a hand-off, a vendor cut and the return to voice until it is; once the assessor has been failing for participants for 3 minutes (`SUSTAINED_OUTAGE_MS`) staff get one dashboard notice that counts such sessions, and nothing changes for the participant. A turn still unscored after the 2 hours gets a `turn_never_assessed` integrity event and a care-team work item. A floored turn makes its incident read as unknown at a text hand-off and a vendor cut, the hand-off's "still scoring" wait fails closed, and the turn is re-scored (for up to 2 hours) when the assessor works, the late score recorded on the same risk row and acted on. `src/server/services/unknownTurnFloor.ts`, `docs/crisis.md` ("Unknown is acted on"), `docs/gpt-live.md`. Never read on a turn, hand-off or page: answered from memory (`unknownTurnFloorOn()`), refreshed in the background at boot and every 15 s (1 s bound, one read at a time, a failed read keeps the last value), so a change takes effect within about 15 s per app instance. | 146 (`{enabled: false}`) | `unknownTurnFloor.refreshSafetySwitches` / `unknownTurnFloorOn` (from `crisisDetection.service`, `crisisPipeline.service`, `crisisPaging.service`, `textHandoff.service`, `unknownTurnRescore.service`), `src/redteam/crisisAssertions` (harness assertion) | generic PUT only |
| `voice_medium_crisis_card` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off; an unreadable row keeps the last value read, through a restart too). **Changes what a participant sees during a voice call; the study owner's decision, per environment.** When on (harness PRD P5, ai-therapist-495): a voice turn scored medium (or, with `unknown_turn_floor` on, floored at medium) puts the crisis-resource card on the participant's screen through its own socket event `session:crisis-resources`, once per session, never after the high card, not for thoughts of harming someone else; the opening watch, the browser's crisis mark and the speaker counters are not touched and the call's audio continues. `src/server/services/crisisResources.ts` (`emitVoiceMediumResources`), `src/client/main/lib/mediumCrisisCard.ts`, `docs/crisis.md` ("Socket.io Events"). Never read on a turn: answered from memory (`voiceMediumCrisisCardOn()`), refreshed in the background with `unknown_turn_floor` (boot, then every 15 s); the medium steer, ladder and flag run before the card is considered. | 146 (`{enabled: false}`) | `unknownTurnFloor.refreshSafetySwitches` / `voiceMediumCrisisCardOn` (from `crisisPipeline.service`), `src/redteam/voiceClient` (harness assertion) | generic PUT only |
| `sideband_gap_enforcement` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off; an unreadable row keeps the last value read, through a restart too; see "Safety switches: what unknown means"). **Changes when a voice session is ended, when the on-call is paged and what a hand-off says; the study owner's decision, per environment.** When on (harness PRD row 18, ai-therapist-494): a live voice session with medium or high risk on record, or an owed safety steer, whose monitoring connection no app instance has held for 30 seconds is ended as unmonitored through the existing fail-closed path (its existing page, `sideband_lost` ending and participant message; never for demo, sandbox or red-team harness sessions), and a typed hand-off after a call that was owed a steer that never reached the model, or had a monitoring gap in which speech could have been missed (declared, recorded on a session with no risk on record, or measured longer than the vendor's 3-second replay; not the unmeasured re-attach every deploy makes), treats a none or medium call as risk unknown; the same gap is read as an unresolved unknown turn by `hasUnresolvedUnknownTurn` (the paging peak acts on it only with `unknown_turn_floor` also on). Off: the gap and the debt are recorded and staff are alerted, nothing a participant sees changes. What became of an ending (ended, page delivered or not, failed and retried) is recorded and told to staff whatever this switch says. `src/server/services/sidebandGapWatch.service.ts`, `src/server/services/owedSteers.service.ts`, `docs/crisis.md` ("State that outlives a process"). Answered from memory (`sidebandGapEnforcementOn()`), refreshed in the background at boot and every 15 s (1 s bound, a failed read keeps the last value). | 154 (`{enabled: false}`) | `harnessStateSwitches.refreshHarnessStateSwitches` / `sidebandGapEnforcementOn` (from `sidebandGapWatch.service`, `textHandoff.service`) | generic PUT only |
| `ladder_completion_enforced` | `{enabled?: boolean}`; same read. **Changes what the model is told and when a session may end; the study owner's decision, per environment.** When on (harness PRD row 19, ai-therapist-496): the risk-ladder requirement stops only when the ladder is complete on record (`utils/riskLadder.judgeLadder`, shown in the admin panel as `ladder_complete_by_code` beside the unchanged `completed` measure: ideation, plan, means, timeframe and intent all logged, in any order; an ideation step logged `none` / `low` ends it; a plan step logged `none` / `low` leaves means out) instead of at the first logged step, is repeated once its 5-minute window has run out with the ladder incomplete, at most 3 times in all (then staff are told and the model is not asked again), and `end_session` refuses a model-initiated end while a ladder whose requirement reached the model is incomplete (existing guard, existing refusal text; a ladder that cannot be read refuses only a session known to owe one). Off: one logged step stops the requirement and the guard does not read the ladder; an incomplete ladder is still flagged for staff and written on the ending record. `src/server/utils/riskLadder.ts`, `src/server/services/crisisIntervention.service.ts` (`maybeRequireRiskCheck`), `src/server/services/toolRegistry.service.ts` (`refuseCrisisEnd`), `docs/crisis.md`. Answered from memory (`ladderCompletionEnforcedOn()`). | 154 (`{enabled: false}`) | `harnessStateSwitches.refreshHarnessStateSwitches` / `ladderCompletionEnforcedOn` (from `crisisIntervention.service`, `toolRegistry.service`, `sessionSafetyDebts.service`) | generic PUT only |
| `crisis_card_redelivery` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off; an unreadable row keeps the last value read, through a restart too; see "Safety switches: what unknown means"). **Changes what a participant can see; the study owner's decision, per environment.** Crisis cards are always delivered until the browser confirms them on screen, and staff are always told when a high card is not confirmed (harness PRD wave 3, `docs/crisis.md` "Crisis card delivery"); none of that is gated. The switch gates only the part a participant with a working connection could notice: when the page holds an unconfirmed card for the session on screen and is not showing the numbers, it gets them on screen. A surface already open that carries the numbers (safety plan, a card listing 988) is scrolled to them; otherwise a separate crisis card is drawn above the other overlays (`RaisedCrisisCard`, `CRISIS_CARD_RAISED_Z` in `src/client/main/components/ToolOverlays.tsx`; below the recovery and signed-out screens, which carry the numbers themselves) without closing what is under it, and a camera grant is released first. Told to the browser on its join (`session:crisis-card-config`) and in the pending-cards answer. Never read on a turn or in front of a card: answered from memory (`crisisCardRedeliveryOn()`), refreshed in the background (boot, then every 15 s). | 153 (`{enabled: false}`) | `crisisCardDelivery.service` (`refreshCardRedeliverySwitch`) | generic PUT only |
| `video_input_prototype` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent, malformed, unreadable, or not read as on within the last 11 s = off). **Stage only, not part of the study.** One of three locks on the camera-input prototype (harness PRD "Video" step 1, `docs/gpt-live.md` "Video input prototype"): it opens nothing unless the server also runs with `DEMO_SITE=true` (stage's compose file pins it; `docker-compose.prod.yml` pins `'false'`, whatever prod's `.env` says) and the account is a signed-in demo, sandbox or researcher account, so turning it on in prod has no effect. When all three hold (and `perception_indicator` is on and `ai_model` is `gpt-live-1.2`), a grounding exercise in a voice call may ask to use the camera as input for the assistant, for that exercise only; nothing from the camera is stored by this app (what the vendor keeps: `docs/gpt-live.md`, "What the vendor keeps"), a grant lives only while the server renews a 10 s lease over the page's socket, and each grant step is a `client_events` row (`video_grant_*`). Read through a 10 s cache, so a change takes up to 10 s to apply. | 150 (`{enabled: false}`) | `videoPrototype.service.videoSwitchEnabled` (from `participantExperience.routes`, `liveSession.routes` only for an offer that carries video, `videoPrototype.routes`) | generic PUT only |
| `alliance_markers` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent, malformed or unreadable = off). Gates the automatic Task / Bond / Goal rating of each finished session of an enrolled participant from its redacted transcript, after redaction and its leak check, and again when the transcript changes or a leak review completes (ai-therapist-173, `docs/alliance-markers-2026-11-26.md`). The backfill script `src/database/scripts/rateAllianceMarkers.ts --rate` does not consult it. | 134 (`{enabled: false}`) | `allianceRating.service.getAllianceMarkersConfig` | generic PUT only |
| `adverse_event_draft_retry` | `{enabled: boolean, since?: string}`, `since` a full ISO 8601 time with an offset; the route refuses anything else. Absent or `enabled: false` = off; a stored value that cannot be read = off, and the "Safety jobs" health line says `sweep_config_invalid`. When on, a check every 5 minutes drafts the adverse-event report of a high flag that has none. Covers flags raised at or after `since`; without it, after the row was last saved, so earlier sessions are never drafted unless a time is written. `docs/crisis.md` ("Adverse-event drafts that were not written"). | none (absent = off) | `adverseEventDraftSweep.service` (own read each pass; `utils/aeDraftRetryConfig`) | generic PUT, value checked |
| `session_features` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent, malformed or unreadable = off). Gates the automatic coding of each finished session of an enrolled participant on the session-features codebook (topics, coping, help-seeking, follow-through, rupture and repair, reported change) from its redacted transcript, after redaction and its leak check, and again when the transcript changes or a leak review completes (ai-therapist-172, `docs/session-features-2026-11-27.md`). The backfill script `src/database/scripts/extractSessionFeatures.ts --extract` does not consult it. | 135 (`{enabled: false}`) | `sessionFeatures.service.getSessionFeaturesConfig` | generic PUT only |
| `researcher_redaction_gate` | `{enabled?: boolean}`; only an explicit `true` turns it on (absent or malformed = off, every researcher surface as it was). Answered from the safety switch memory (refreshed every 5 s); a read that fails keeps the last value read, through a restart too, so once read as on it stays on. **Changes what researchers are served; turning it on is the study owner's decision, per environment.** When on, a researcher gets redacted text only where redaction succeeded and was checked (never-checked, errored, flagged and legacy rows are withheld with a reason), raw-derived free text (crisis notes, assessor reasoning, judge rationales, ladder answers, feedback comments) only as a structured projection with a `redaction_withheld` marker, and raw live content only while on declared safety-monitoring duty, for a crisis-flagged session, or for an active session with a high risk score or crisis event in the last 30 minutes; exports gain a `redaction_hold` column. Therapists and caseworkers are unaffected (harness PRD R3, ai-therapist-491, `docs/data-access-boundary.md` section 8). | 148 (`{enabled: false}`) | `researcherRedactionGate.service.researcherRedactionGateEnabled` | generic PUT only |
| `attention_ranking` | partial override of `DEFAULT_ATTENTION_RANKING` (`practice_overdue`, `inactivity_days`, `low_mood_threshold`, ...) | 110 (full default object) | `caseworkerDashboard.routes.loadRankingConfig` | generic PUT only |
| `email_notifications` | bare boolean or `{enabled: boolean}`; absent = enabled | 110 (`{enabled: true}`) | `emailer.service.emailNotificationsEnabled` | generic PUT only |
| `notification_email_recipients` | `{enabled: boolean, allowed_domains: string[]}`; absent or malformed = disabled (fail closed) | 111 (`{enabled: false, allowed_domains: []}`) | `notification.service.loadNotificationEmailGate` (immediate sends and the digest sweep) | generic PUT only |
| `coping_strategies` | `Record<category, [{name, how}]>` merged over `DEFAULT_COPING_LIBRARY` | 110 (`{}` = no overrides; the library itself stays in code) | `utils/copingLibrary.getCopingLibrary` | generic PUT only |
| `grok_voice` | `{vad: {threshold, silence_duration_ms, prefix_padding_ms}, reasoning_effort: 'none'\|'high', speed}` | 110 | `grokSession.routes` (coerced by `utils/grokVoiceConfig`) | UI (Grok turn-taking form) |
| `grok_refusal_guard` | `{enabled, patterns: string[], maxChars, steerAfter, recoverAfter}` | 110 | `grokSession.routes` (coerced by `utils/grokRefusalGuard`), `grokVoiceManager` | generic PUT only |
| `qualtrics.survey_hash.<surveyId>` | bare JSON string (definition hash) | runtime-written by `qualtricsDriftGuard.service` | `qualtricsDriftGuard.service` | internal, do not edit |
| `qualtrics.drift_last_check_date` | bare JSON string `YYYY-MM-DD` (America/Denver) | runtime-written by `qualtricsDriftGuard.service` | `qualtricsDriftGuard.service` (daily claim) | internal, do not edit |
| `work_queue.last_sweep_date` | bare JSON string `YYYY-MM-DD` | runtime-written by `workQueue.service` | `workQueue.service` (daily claim) | internal, do not edit |
| `sim_session_NN` | `{sessionId, week, slot, title}` | `scripts/participant-sim/run-sessions.ts` (dev/stage simulation only) | `scripts/participant-sim/backdate.sql` | internal, dev only |

Migration numbers refer to `src/database/migrations/NNN_*.sql`. `studyOps.queries`
also lists `ai_model`, `system_prompts`, `session_limits` and `features` rows whose
`updated_at` falls inside the study window as protocol-deviation flags.

## Red-team evaluated configuration

The keys (and fields) that change what the AI says or which model says it are
fingerprinted by `src/server/utils/evaluatedConfig.ts`; a fingerprint without a
passing red-team run raises the drift notice on the System Config and System
Prompts screens (`docs/redteam.md`, "Config drift gate"). When a new key changes
prompts, tools or model choice, add it there and bump `EVALUATED_CONFIG_VERSION`.

## Per-session version record (safety switch registry)

Every session stores the value of every safety switch it started under
(`session_config_records`, migration 140; `docs/db.md`, "Per-session version
record"). Which switches is one registry in
`src/server/utils/sessionConfigRecord.ts`:

- `FEATURE_FLAGS`: fields of `features`. Any other field present on the row
  is recorded too, so a new flag is captured even before it is listed; listing
  it additionally records it as `absent` while it is unset.
- `CONFIG_SWITCHES`: other `system_config` rows or fields that gate or tune a
  safety behaviour (`crisis.*`, `crisis_alert.enabled`, `shadow_risk_scorer`,
  `redaction_verifier.*`, `session_limits.*`, `grok_refusal_guard.enabled`,
  `deployment_mode.mode`, `live_backend_reasoning_effort`,
  `system_prompts.active_modality`, `vendor_cut_screening_floor.enabled`,
  `opening_contract.enabled`, `perception_indicator.enabled`,
  `honest_endings.enabled`, `checkin_prompt_screen.enabled`,
  `checkin_block_framing.enabled`, `output_content_guard.enabled`,
  `output_content_guard_shadow.enabled`,
  `video_input_prototype.enabled`,
  `content_retention.enabled`,
  `data_retention.enabled`).
- `NOT_SAFETY_SWITCHES`: rows shaped `{"enabled": ...}` that are deliberately
  not in the registry, each with the reason (post-session analysis, staff
  notification plumbing).
- `ENV_SWITCHES`: environment variables (`SIDEBAND_ENABLED`,
  `LIVE_FILTERED_REPLY_HANDOFF`, `LIVE_OPENING_DELIVERY`,
  `REDACTION_PROMPT_VERSION`, `REDACTION_REFUSAL_PASSTHROUGH`,
  `REDACTION_PRESCREEN`,
  `QUIET_HOURS_*`, ...). Anything that names a credential or a phone number is
  `mode: 'presence'`: only whether it is set is stored, never the value (a
  test enforces it).

**When you add a switch that changes what a session does or what protects it,
add one line to that registry in the same change.** Forgetting is caught twice:

- A unit test (`utils/sessionConfigRecord.test.ts`) scans
  `src/database/migrations/*.sql` for seeded `system_config` rows with a
  boolean `enabled` and fails when one is in neither `CONFIG_SWITCHES` nor
  `NOT_SAFETY_SWITCHES`.
- At capture time, every `system_config` row shaped `{"enabled": <boolean>}`
  that the registry does not name is recorded anyway as `<key>.enabled` (the
  boolean only, never the rest of the row) and is part of `config_hash`. The
  `NOT_SAFETY_SWITCHES` rows are captured the same way but are left OUT of
  `config_hash`: switching an analysis feature on or off must not split the
  configuration groups. In the export all of these land in `other_switches`.

Nothing else is needed:
the admin panel and the dataset export (`session_config.csv`, one `sw_*`
column per registry entry) are generated from it. Safety-relevant prompt
wording has its own list there (`SAFETY_PROMPT_IDS`, texts loaded in
`services/sessionConfigRecord.service.ts`).

A switch is stored as its value, as `absent` (not set: the code default
applied) or as `unknown` (it could not be read).

**Where the value comes from (harness wave 3).** A switch answered from memory
by the safety switch substrate (`reader: memory` in the table below) is
recorded from that same memory: the row as last read, which is what the
session's own code is asking. It used to be recorded from the 10-minute
`getSystemConfig()` cache while the code read the row uncached, so the record
could say "off" for a session that ran with the switch on. Every other switch
is still recorded from the cached `getSystemConfig()` its own reader uses; a
key a service reads on its own shorter cache (`shadow_risk_scorer`,
`grok_voice`, `grok_refusal_guard`) can still differ from the record for up to
10 minutes after a change made outside the admin PUT.

For the memory-served switches the snapshot also carries
`switches_in_force[<id>] = { value, state, age_s }`: the value the readers
were being given, whether it was `read` (within the last two refreshes),
`stale` (last read `age_s` seconds ago, or restored from the last-known-good
file) or `never_read` (the declared default was in force), and its age.

**`config_hash` semantics.** `switches` is hashed; `switches_in_force` is
NOT. So two sessions under the same switch values share a `config_hash`
whether the value was freshly read or stale, and a different value gives a
different hash. A stale value hashes as its value (it was in force). A
switch never read is `unknown` in `switches`, as before. The record version
is unchanged: `switches_in_force` is an optional addition and no stored
field changed meaning for a database that was readable.

## Safety switches: what unknown means

`src/server/utils/safetySwitches.ts` (design and reasons: `docs/crisis.md`,
"Safety switches: one reader"). "Unknown" is: the read failed, was slower
than 1 s, or has not happened in this process. **Propagation** is how long a
change made in SQL takes to apply on each app instance; a save through the
admin screen triggers a read at once. **Max age** is how old the value may
get before the Safety switches health pill turns degraded and names it; the
value stays in force either way.

| Switch | Reader | What unknown means | Max age | Propagation |
|---|---|---|---|---|
| `unknown_turn_floor.enabled` | memory | last value read (this process, else the last-known-good file), else off as seeded | 60 s | 5 s (was 15 s) |
| `voice_medium_crisis_card.enabled` | memory | last value read, else off as seeded | 60 s | 5 s (was 15 s) |
| `vendor_cut_screening_floor.enabled` | memory | last value read, else off as seeded. No wait at the vendor cut (it was an uncached read bounded at 1 s) | 60 s | 5 s |
| `end_session_crisis_guard_strict.enabled` | memory | last value read, else off as seeded | 60 s | 5 s |
| `checkin_prompt_screen.enabled` | memory | last value read, else off as seeded | 60 s | 5 s |
| `checkin_block_framing.enabled` | memory | last value read, else off as seeded | 60 s | 5 s |
| `opening_contract.enabled` | memory | last value read, else off as seeded | 60 s | 5 s |
| `perception_indicator.enabled` | memory | last value read, else off as seeded | 60 s | 5 s |
| `honest_endings.enabled` | memory | last value read, else off as seeded | 60 s | 5 s |
| `researcher_redaction_gate.enabled` | memory | last value read, else off as seeded. The staff live feed (`staffFeedGateOn`) answers from the same memory as the transcript route | 60 s | 5 s |
| `sideband_gap_enforcement.enabled` | memory | last value read, else off as seeded | 60 s | 5 s (was 15 s) |
| `ladder_completion_enforced.enabled` | memory | last value read, else off as seeded | 60 s | 5 s (was 15 s) |
| `output_content_guard.enabled` | memory | last value read, else off as seeded | 60 s | 5 s (was 15 s) |
| `output_content_guard_shadow.enabled` | memory | last value read, else off as seeded | 60 s | 5 s (was 15 s) |
| `crisis_card_redelivery.enabled` | memory | last value read, else off as seeded | 60 s | 5 s (was 15 s) |
| `video_input_prototype.enabled` | memory | **off, always**: on only while this process read it as on within the last 11 s (two refreshes). Never restored as on from the file | 60 s | 5 s, plus the prototype's own 10 s cache |
| `features.disabled_tools` (tool kill switch) | memory, at execution | last list read (a tool read as disabled stays disabled); with nothing ever read, every non-safety tool is refused and safety tools run | 60 s | 5 s at execution; the offered tool list still follows the config cache |
| `crisis.risk_model`, `crisis.risk_check_min_score` | config cache | the code default (`crisisDetection`, `crisisIntervention`) | 10 min | up to 10 min (admin save: at once) |
| `crisis_alert.enabled`, `crisis_alert.phone` | config cache | paging ON, with the environment phone (`crisisAlert.resolveAlertTarget`) | 10 min | up to 10 min |
| `crisis_contact.enabled` | config cache | 988 shown (built-in fallback of `getSystemConfig`) | 10 min | up to 10 min |
| `session_limits.*` | config cache | limits enforced with the built-in values | 10 min | up to 10 min |
| `deployment_mode.mode` | config cache | research | 10 min | up to 10 min |
| `shadow_risk_scorer.enabled`, `redaction_verifier.*`, `grok_refusal_guard.enabled`, `live_backend_reasoning_effort`, `content_retention.enabled`, `data_retention.enabled` | config cache (or the service's own read) | as each reader already does; none of them gates a live safety action on "off" (a retention run that cannot read its configuration does nothing) | 10 min | as before |

"Reader: config cache" switches are tracked (health pill, last-known-good
file, synchronous `safetySwitch(id)`), but the code that acts on them still
reads `getSystemConfig()`; they were left because each already resolves
"unreadable" to a protective default. `system_prompts.active_modality` is not
tracked: the row holds every prompt text and is read with the prompt it
configures.

**Adding a switch.** One line in `CONFIG_SWITCHES` (or `NOT_SAFETY_SWITCHES`)
and one in `SWITCH_DECLARATIONS` saying what unknown means; a test fails
until both exist. Read it with `safetySwitchOn('<key>')` (synchronous). Do not
write a new reader, and do not `await` a config read in front of a safety
action.

This is separate from the red-team evaluated-configuration fingerprint below
(which answers "has this configuration passed a red-team run"). The record
stores that fingerprint too, as `evaluated_config_fingerprint`, so a session
can be tied to the red-team run that covered its configuration.

## Anomalies

### Read but never seeded (resolved by migration 110, ai-therapist-275)

Until 2026-10-22 these keys were consulted at runtime but no migration created
the row, so the code default applied until someone inserted the row by hand,
and because the admin PUT was an UPDATE the Grok Voice form and the
`email_notifications` kill switch reported success and changed nothing on a
fresh database: `crisis`, `evals`, `message_embeddings`, `redaction_verifier`,
`attention_ranking`, `email_notifications`, `coping_strategies`, `grok_voice`,
`grok_refusal_guard`, plus `client_logging` (seeded only by the one-off
`src/database/scripts/addClientLoggingConfig.js`).

Migration `110_seed_runtime_config_defaults.sql` now inserts all ten with
exactly the default each reader falls back to (`ON CONFLICT (config_key) DO
NOTHING`, so rows that already exist on stage/prod are untouched), and the
admin PUT upserts allowlisted keys (see the upsert rule above). The rollback
deletes only rows that still hold the seeded value and have `updated_by IS
NULL`, so an operator-edited or pre-existing row survives a rollback.

When adding a new read-with-default key, seed it the same way in the same
change and add it to `UPSERTABLE_CONFIG_KEYS` if it is meant to be
admin-editable; `harnessRunner.setHarnessSchedule` still carries its own
update-then-insert for `evals` on databases that predate 110.

### Seeded but never read

- `transcription_model`: seeded by 030, rewritten by 097 and 099, editable in
  the admin Model tab, but no server module reads it (the transcription model
  is chosen in code since the GPT-Live migration). The admin control is
  cosmetic.
- `transcription_context`: seeded by 097 as `{}` with a description promising
  prompt/keyword overrides, but nothing reads it.

Investigated again for ai-therapist-275: `liveSessionConfig.ts` deliberately
sends no `audio.input.transcription` block (GPT-Live transcribes both sides
itself), `grokVoiceConfig.ts` sends only `{language_hint}` (Grok transcribes
internally), both session routes store `transcription_model: null` on
`session_configurations`, and migration 099 already stamped both rows
`_deprecated`. There is no model string to wire the key into, so no read site
was added; the admin Model-tab control stays in place as a cosmetic setting
until the UI is cleaned up. Both keys are in the upsert allowlist only so a
save from that tab does not fail on a database without the rows.

### Noted, not changed

- `crisis_alert` is left exactly as seeded and as documented in
  `docs/on-call-sop.md`; this audit is read-only on it.
- `crisis_alert` is also kept OUT of the PUT upsert allowlist: it is seeded
  by 044, and the route must never be the thing that creates a paging config.
  A missing row still 404s exactly as before.
- The generic `PUT /admin/api/config/:key` validates only `voices` and
  `languages`. Every other key accepts arbitrary JSON from a researcher
  account.
- The PUT rejects a falsy `value`, so `email_notifications` cannot be set to a
  bare `false` through it; use `{"enabled": false}` (the seeded shape).
