# Non-Therapy & Human-Services (Welfare) Programs

This platform supports **both** IRB-governed mental-health therapy programs (`program_type = 'therapy'`) and non-clinical human-services / welfare support programs (`program_type = 'welfare'`, e.g., **Murtis Taylor Human Services** in Cuyahoga County, Ohio) on a single deployment, strictly isolated by organization (`organizations.org_id`).

---

## 1. Architecture Overview

### Database Schema (Migrations `163`–`166`)
Every migration ships with a paired `*_rollback.sql` file:
- **`163_organization_program_type.sql`**: Widens `organizations.kind` to `('research', 'practice', 'service', 'sandbox')` and adds `organizations.program_type` (`'therapy' | 'welfare'`, default `'therapy'`).
- **`164_organization_config.sql`**: Adds `organization_config(org_id, config_key, config_value, updated_at, updated_by)` for per-organization configuration overrides without mutating global `system_config`.
- **`165_consent_org_program.sql`**: Widens `consent_documents.audience` to `('research', 'clinical', 'welfare')`, adds nullable `organization_id` for agency-specific consent forms, and seeds a default non-clinical welfare consent document (`2027-01-01.w1`).
- **`166_knowledge_and_practice_welfare.sql`**: Adds `program_type` and nullable `organization_id` to `knowledge_chunks` (allowing org-private resource guides alongside shared corpora) and widens `practice_assignments.kind` to include `'action_step'`, `'referral'`, `'document_prep'`, and `'appointment'`.

### 3-Tier Configuration Resolution
`src/server/utils/orgConfig.ts` resolves every organization's effective config via:
1. **Per-org overrides** in `organization_config`
2. **Program profile defaults** in `src/shared/programProfiles.ts` (`therapy` vs. `welfare`)
3. **Global `system_config`** fallbacks (research-org defaults only where safe)

Supported `organization_config` keys:
- `welfare_profile`: `{ agency_name, service_region, domains, custom_scope_notes, steward_contact, staff_model ('clinical_two_tier' | 'caseworker_led'), caseworker_transcript_access ('summary' | 'full'), local_resources, crisis_contacts }` (14 broad human-services domains)
- `branding`: `{ appName, adminPortalTitle, assistantRoleLabel, staffLabel, participantLabel, tagline }`
- `crisis_contacts`: Array of `{ name, phone, text?, url?, description? }` (never leaks BYU CAPS `801-422-3035` to non-research orgs)
- `crisis_alert`: `{ phone?, enabled? }` (org-scoped on-call SMS pager; non-research orgs never silently dial the global BYU study pager)
- `quiet_hours`: `{ enabled, startHour?, endHour?, timezone? }` (default `enabled: false` for non-research orgs)
- `ux`: `{ screenersEnabled, preSessionCheckInEnabled, preSessionMoodEnabled, postSessionRatingsEnabled, homeworkLabel, sessionNoun }`
- `disabled_tools` / `enabled_tools`: org-level tool overrides
- `system_prompts`: `{ realtime?, chat?, opening_preamble? }`

---

## 2. IRB Study Isolation Guarantees

To protect ongoing IRB research integrity (`irb-study`), non-research organizations (`organizations.kind != 'research'`) are structurally excluded from:
- **Dataset exports & pseudonyms** (`datasetExport.queries.ts`): `ensurePseudonyms` only creates pseudonyms for `kind = 'research'`; all 15 read queries filter by caller org.
- **Study Ops & protocol deviation scans** (`studyOps.queries.ts`): `WINDOW` and `statusCounts` filter strictly to `organizations.kind = 'research'`.
- **Research session judges** (`sessionJudge.queries.ts`): `JUDGE_ELIGIBLE_SESSION_SQL` filters strictly to `organizations.kind = 'research'`.
- **Qualtrics surveys & study withdrawal links** (`surveys.routes.ts`): `/api/surveys/due` and `/api/me/withdrawal-link` return unavailable for non-research orgs.
- **IRB Adverse Event auto-drafting** (`adverseEvent.service.ts`): Crisis and eligibility auto-drafting skips non-research orgs (which rely on `crisis_events`, `escalations`, and `work_items`).
- **Global on-call SMS pager** (`crisisAlert.service.ts`, `crisisPaging.service.ts`): Non-research orgs only page their own configured `crisis_alert_target.phone`; if unset, crisis escalation falls back to in-app work items, care-team alerts, and socket broadcasts without paging BYU.
- **IRB Prompts Attachment** (`promptsAttachment.test.ts`): `docs/irb-phase2-instruments/prompts.html` remains 100% byte-identical for `irb-study`.

---

## 3. AI Behavior, Tools & Safety in Welfare Programs

- **System prompt & opening preamble** (`src/server/utils/welfarePrompt.ts`): Non-clinical human-services support framing (warm, trauma-informed, practical navigation). Never uses CBT/ACT clinical modalities or proactive/reactive research arms; explicitly states it is an AI support assistant (not a therapist, doctor, lawyer, or benefits adjudicator).
- **Org-scoped tools** (`src/server/services/toolRegistry.service.ts`):
  - **Disabled by default in welfare orgs**: `administer_scale`, `compare_screener_trend`, `retrieve_psychoeducation`, `suggest_modality_technique`, `start_body_scan`, `start_values_sort`, `start_fear_ladder`, `find_worksheet`, `create_custom_worksheet`.
  - **Welfare-only tools**:
    - `lookup_community_resources`: Searches the org's `welfare_profile.local_resources` directory plus org/welfare `knowledge_chunks`, falling back to 211 / Benefits.gov.
    - `request_caseworker_followup`: Creates a client-requested follow-up escalation (`escalations`) and work item (`work_items`) for the client's assigned caseworker (or org care team if unassigned).
  - **Adapted shared tools**: `assign_practice` uses welfare kinds (`action_step`, `referral`, `document_prep`, `appointment`, `custom`); `get_crisis_resources` returns org-configured crisis contacts (plus 988 / 741741); `forget_this` references agency staff instead of the research study team.
- **Safety & 18+ enforcement**:
  - Full crisis detection pipeline, 988/local crisis cards, mandatory reporting, and real-time staff alerts remain active in both voice (GPT-Live & Grok Voice) and text chat.
  - Adults-only (18+) safeguard remains active everywhere with agency-appropriate non-research wording (`minorSafeguard.service.ts`).
  - Crisis steering copy strips BYU CAPS / campus RA / research-team references via `src/server/utils/crisisOrgCopy.ts`.
- **Documentation & Evals**:
  - `sessionInsights.service.ts` generates a **Case Support Note Draft** (`Needs & Situation`, `Resources & Engagement`, `Barriers & Safety (Non-Clinical)`, `Action Steps & Follow-Up`) and non-clinical welfare profile updates.
  - `sessionEval.service.ts` automatically selects `WELFARE_JUDGE_SYSTEM_PROMPT` (`v1-welfare`) for welfare org sessions.

---

## 4. Staffing & Caseworker-Led RBAC

| Capability | `therapy` (`clinical_two_tier`) | `welfare` (`caseworker_led`) |
| --- | --- | --- |
| Triage, Work Queue, Case Notes, Messaging | Caseworker (caseload) | Caseworker (caseload) |
| Escalations: claim / ack / resolve | Therapist only (`403` for CW) | Caseworker & Therapist |
| Crisis: flag | Caseworker & Therapist | Caseworker & Therapist |
| Crisis: wind-down / unflag | Therapist / Researcher (`403` for CW) | Caseworker & Therapist |
| Action Plan (`practice_assignments`) CRUD | Therapist / Researcher (`403` for CW) | Caseworker & Therapist |
| Client Welfare Profile & Chart Export | Therapist / Researcher (`403` for CW) | Caseworker & Therapist |
| Case Support Note Draft (view / review / seed case note) | Therapist only (CW scrubbed) | Caseworker & Therapist |
| Full Session Transcript | Therapist / Researcher (`403` for CW) | Configurable per org (`caseworker_transcript_access: 'full' \| 'summary'`) |

Caseload and organization isolation (`404` for off-caseload or cross-org access) remain strictly enforced in all modes.

---

## 5. Provisioning & Demoing a New Agency (e.g., Murtis Taylor)

### Option A: CLI Provisioning Script (Idempotent)
```bash
npx tsx src/database/scripts/provisionWelfareOrg.ts \
  --slug murtis-taylor \
  --name "Murtis Taylor Human Services" \
  --preset murtis-taylor \
  --transcript-access full \
  --admin-username mt_admin \
  --admin-password "<strong-password>"
```

### Option B: Admin UI (`Organizations & Programs`)
1. Sign in as a platform admin (`irb-study` researcher) and open **System -> Organizations & Programs**.
2. Click **New Organization**, choose **Program Type: Welfare / Human Services** and **Kind: Service Agency**.
3. Configure broad welfare domains, local resource directory entries, crisis contacts / optional on-call SMS number, staff model, transcript access, branding, and custom prompt overrides.
4. Create org staff & clients in **People -> Users** (selecting the target organization) and assign caseloads in **People -> Caseload**.
5. Optionally publish an agency-specific consent document (`audience = 'welfare'`) in **Program & Tools -> Consent Versions**.

### Option C: One-Click Welfare Sandbox Demo (`/join-sandbox/<token>`)
1. Open **Program & Tools -> Sandbox Invites**.
2. Select **Program type: Welfare / Human Services** (defaults role to **Caseworker**), enter a label (e.g., `"Murtis Taylor Demo"`), and click **Mint links**.
3. Send the one-time `/join-sandbox/<token>` link. Redeeming it provisions an isolated `kind='sandbox'`, `program_type='welfare'` org with 6 synthetic human-services clients (housing/SNAP, domestic safety crisis escalation, senior utilities/LIHEAP, employment/workforce, family childcare, and fresh intake), pre-populated showcase transcripts, action plans, case notes, and an open urgent escalation — with zero LLM calls and zero leakage to real users or pagers.
