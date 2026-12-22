# Data Access Boundary — AI Therapist Study

**Purpose:** a one-page reference for the IRB describing exactly who can see which
participant data, at what level of identifiability, and where each boundary is
enforced in code. Written for the Phase 2 longitudinal protocol; the same
architecture backs Phase 1. Every claim below is enforced in the deployed
system, not aspirational.

> Verified against the codebase 2026-09-02. File references point to the
> enforcement site so reviewers (and future auditors) can confirm each claim.

---

## 1. Roles and what each may access

Five roles exist (`src/shared/roles.ts`). Access is enforced at two layers: a
role allowlist on every admin route (`requireRole`, `src/server/middleware/auth.ts`),
and — for the care team — a per-participant row scope on top of it
(`src/server/middleware/caseload.ts`).

| Role | Identifiable content | Redacted content | Scope |
| --- | --- | --- | --- |
| **Participant** | Own conversations only | n/a | Only their own account (ownership check) |
| **Therapist** | Yes — raw transcripts, for clinical care | Yes | Only participants assigned to them |
| **Researcher** | Yes, in two bounded cases: raw transcripts of *active* sessions during live safety monitoring (see §2), and session audio recordings for safety/transcription-fidelity review. Otherwise redacted only. With the researcher redaction gate on (§8) the live case is narrowed to researchers on declared safety-monitoring duty or responding to a crisis flag, and "redacted" means redacted and verified | Yes | Study/organization scope |
| **Caseworker** | No — never verbatim therapy content | Summary tier only | Only participants on their caseload |
| **Demo** | Admin surfaces show synthetic fixtures only | n/a | Demo therapy sessions are real rows flagged `is_demo` and excluded from research export/paging |

"Sandbox" accounts (internal testers) are flagged in the database and are
**structurally excluded** from research export, crisis paging, adverse-event
drafting, and retention sweeps.

Key enforcement helpers (`src/server/middleware/auth.ts`):
`requireFullContent = requireRole('therapist','researcher')` gates every
transcript/message/recording route — caseworkers are excluded from verbatim
content by construction; `canViewUnredactedData` is **true for therapists only**.

---

## 2. Two copies of every message

Each conversation message is stored in two columns (`docs/anonymity.md`):
`content` (raw, as typed/spoken) and `content_redacted` (de-identified). The
column a viewer receives is chosen by role at query time
(`src/server/routes/admin/sessions.routes.ts`): therapists get raw `content`;
researchers get `content_redacted`. A researcher doing live crisis monitoring
sees raw content **only while a session is active**, reverting to the redacted
column the moment it ends.

That is the behaviour with the researcher redaction gate off, which is the
default. With it on (§8), a researcher gets raw content of an active session
only while on declared safety-monitoring duty or while the session carries a
crisis flag, and the redacted column only for rows whose redaction was
verified.

Participants viewing their **own** history see their own unredacted words
(ownership-checked, `src/server/routes/public/sessions.routes.ts`).

---

## 3. The redaction boundary (who de-identifies, and who checks it)

1. **Automated redaction** (`src/server/services/redaction.service.ts`): every
   message passes through a dual-pass model redactor (OpenAI `gpt-5`) targeting
   the 18 HIPAA Safe Harbor identifiers. As of 2026-09-02 the per-session batch
   redactor is index-anchored with a retry and a per-item fallback, so a
   malformed model response can no longer leave a session unredacted
   (ai-therapist-150). Evidence: `docs/redaction-evidence-*.md`.
2. **Human verification** (`src/server/routes/admin/redaction.routes.ts`,
   researcher-only): a trained RA reviews and corrects redactions **seeing only
   the already-redacted text** — the verification queue never selects the raw
   `content` column (`src/server/db/redaction.queries.ts`). Corrections write
   only to `content_redacted`.

So the people who statistically analyze the data (researchers, RAs) never see
raw identifiers; the only role with raw access is the treating therapist, for
care.

---

## 4. What leaves the system (research export)

The dataset export (`src/server/services/datasetExport.service.ts`,
researcher-only route) emits a **de-identified** bundle keyed by pseudonym:

- **participants / sessions / screeners / moods / feedback / evals /
  crisis_events / surveys** CSVs — engagement, PHQ-2/GAD-2 scores, metadata,
  timestamps. Free-text is excluded (feedback exports a `has_comments` boolean,
  not the comment; crisis exports no notes; evals export scores, not
  rationales; surveys export completion + timing, not answers).
- Participants and sessions are pseudonyms (`P001…`, `S0001…`) minted from
  `research_pseudonyms`. **The pseudonym→identity mapping table is never
  exported** — re-identification requires direct database access.
- Demo and sandbox traffic are excluded from the default bundle. Anonymous
  sessions ARE included (flagged `is_anonymous`) but are deliberately not
  linkable to a person or across sessions — no account exists and the
  ownership cookie is never persisted server-side.

**Two gated egress paths beyond the default bundle:** transcripts leave only via
an opt-in `includeTranscripts=true` flag and even then only the redacted column;
verbatim participant feedback comments leave only via a separate opt-in file the
codebook labels "treat as identifiable data." Neither is in the default export.

With the researcher redaction gate on (§8) both files change: `transcripts.csv`
carries text only for rows whose redaction was verified and a `redaction_hold`
column giving the reason for every other row, and `feedback_comments.csv`
carries no comment text (a `comments_withheld` column says why). The codebook
shipped inside the export documents whichever form was produced.

---

## 5. Retention and destruction

- **Raw content is short-lived.** A nightly sweep
  (`src/server/services/contentWipe.service.ts`, default 24-hour retention)
  nulls the raw `content` column. By default (`require_redaction_complete:
  true`, a documented admin config toggle) it wipes **only after** redaction is
  confirmed complete, and messages with redaction errors are skipped, not
  blindly wiped. Every wipe is logged (`content_wipe_log`). The retention
  period is elapsed time: content is eligible exactly `retention_hours` real
  hours after it was written, whatever the server's time zone (before
  ai-therapist-374 it counted local wall-clock hours, so on a daylight-saving
  change day in a DST zone it was 23 or 25). The crisis pipeline's in-memory
  copy of recent turns (docs/crisis.md) drops the same turns after each wipe.
- **De-identified data is retained** indefinitely for analysis (disclosed in
  consent).
- **Audio recordings**: a separate retention job
  (`src/server/services/dataRetention.service.ts`) deletes recordings from
  object storage after a configurable window; every deletion is logged
  (`data_deletion_log`). This job ships **disabled** and is enabled deliberately.
- Redacted excerpts attached to adverse-event reports are deliberately retained
  as IRB regulatory records.

---

## 6. Infrastructure and audit

- **Operational data** lives in PostgreSQL (encrypted at rest at the volume
  level) and audio in S3-compatible object storage; de-identified analysis
  exports are shared via BYU Box with least-privilege access.
- **Access grants are audited**: caseload assignments, invites, and
  escalation claims are recorded in the append-only `caseload_audit_log`
  (no FK cascades — rows survive account deletion). Audit inserts are
  best-effort (a failed insert is logged, not rolled back), so the log is an
  investigative record rather than a transactional guarantee.
  Content-destruction jobs write their own logs (`content_wipe_log`,
  `data_deletion_log`), and those ARE written in the same transaction as the
  deletion.
- **Participant-data access is audited**: transcript views, recording playback,
  and dataset exports are recorded in the append-only `data_access_log`
  (who, what, when, at which identifiability level), alongside the existing
  grant/deletion logs.
- **Safety-monitoring duty is declared and audited** (§8): each start and end
  of a researcher's duty is a `data_access_log` row (`monitoring_duty_start`,
  `monitoring_duty_end`), and a transcript view records on what basis raw
  content was served (`detail.gate`: `on_duty`, `crisis_response` or `gated`)
  when the gate is on.
- **The audit trails are readable, not write-only** (ai-therapist-197,
  2026-10-22). Researchers review them in the admin **Data Access** view
  (`src/client/admin/components/DataAccessAudit.tsx`), one tab per table:
  `data_access_log`, `redaction_review_log`, `assistant_audit`,
  `caseload_audit_log`, `content_wipe_log`. The read API lives in
  `src/server/routes/admin/audit.routes.ts`:

  | Route | Who | Scope |
  | --- | --- | --- |
  | `GET /admin/api/audit/data-access` (filters: participant, session, actor, action, date range; paginated with total) | researcher | own organization |
  | `GET /admin/api/audit/data-access/participant/:userId` (all actors and actions touching any of that participant's sessions, with a per-actor rollup) | therapist, researcher | therapist: caseload only (404 otherwise); researcher: own organization |
  | `GET /admin/api/audit/redaction-review` | researcher | all |
  | `GET /admin/api/audit/assistant` | researcher | own organization |
  | `GET /admin/api/caseload/audit`, `GET /admin/api/content-retention/log` (pre-existing) | researcher | own organization / all |

  The per-participant history is also embedded in the participant profile
  ("Access history" section, full-tier roles only) so "who has seen my
  sessions?" is answerable from the participant's own record. Reading a
  participant's history is itself an access and writes a `data_access_log`
  row with `action = 'audit_log_view'`; the global list view is deliberately
  not logged so the log does not recurse on itself. Caseworkers have no audit
  read at all (the trail names full-tier content accesses).
- **Caseworker isolation is structural, not just cosmetic**: caseworker
  websocket connections join only their own summary-tier channels, never the
  admin broadcast, therapist, or per-session rooms — a caseworker cannot receive
  live transcript streams even in principle.

---

## 7. Cloud account boundary (production, AWS)

Verified read-only against the live account on 2026-10-22 (ai-therapist-133).
Production runs in AWS account `104181502887` (us-west-1), which is **shared
with other lab projects**, so the boundary is a mix of what this project
controls and what the account owner controls.

**Where participant data physically lives**

| Store | Service | Encryption at rest | Network exposure |
| --- | --- | --- | --- |
| Database `ai_therapist_prod` | RDS PostgreSQL instance `ai-therapist` | Yes (`StorageEncrypted`), 14-day automated backups | Port 5432 reachable only from the prod app host (its security group and elastic IP) and one fixed home IP used for manual migrations. The instance is flagged publicly accessible, so this security-group rule is the whole boundary. |
| Session audio | S3 bucket `ai-therapist-recordings-prod` | Yes (SSE-S3, AES-256 default) | Public access blocked at the bucket level |
| Application host | EC2 instance (docker compose, Caddy TLS) | Volume-level | 80/443 public (the app); SSH 22 is open to the world, key-only (`~/.ssh/ai-therapist-prod.pem`) |
| Secrets | `/opt/ai-therapist/.env` on the host (mode 600) and the RDS master credential in Secrets Manager | n/a | Host login or Secrets Manager read |

**Who can reach the raw data (outside the application's role model)**

- The application itself: an IAM user `ai-therapist-prod-app` whose keys live
  only in the host `.env` (object storage access).
- Nathan Blatter (study developer): IAM user `nathan` in the `AITherapy`
  group (EC2, RDS, Secrets Manager rights) and holder of the SSH key and the
  home IP in the database rule. This is the custodian role.
- **Account-level over-grant (disclosed):** the account also has an
  `EC2-BastionHost-ForDBAndLambda` group carrying `IAMFullAccess` and
  `AmazonS3FullAccess`, with members `nathan` and `ec2user-levi` (another lab
  project). Anyone in that group can, in principle, read the recordings bucket
  and grant themselves database access. Three further IAM users exist for other
  lab projects (`semwise-admin`, `ta-lab-admin`, `ec2user-levi`) with no
  direct grant to this project's resources. Trimming that group, enabling RDS
  deletion protection, and closing SSH to the fixed IP only are **requested
  changes owned by the account owner**, not something the study team can do
  unilaterally; they are tracked in Flightdeck and this section is updated
  when they land.
- Nobody else. There is no console access for the PI or research assistants;
  all study-staff access goes through the application roles in section 1 and is
  audited per section 6.

**Transit:** browser to app over TLS (Caddy, Let's Encrypt); app to RDS over
TLS (`sslmode=require`); app to S3 over HTTPS; crisis pages travel over a
private Tailscale network to the on-call bridge.

---

## 8. The researcher redaction gate (harness PRD R3, ai-therapist-491)

One switch, `system_config.researcher_redaction_gate`, seeded `{"enabled":
false}` by migration 148. Only an explicit `{"enabled": true}` turns it on;
an absent row, a malformed value, a read error or a read slower than 1 s is
off. **With it off every researcher surface is exactly what sections 1 to 4
describe.** Turning it on is the study owner's decision, per environment.
Code: `src/server/services/researcherRedactionGate.service.ts` (the rule),
`src/server/db/redactionVerifiedSql.ts` (what "verified" means),
`src/server/utils/researcherGateScrub.ts` (the projections).

The principle: nothing derived from raw conversation content reaches a
researcher view unless redaction succeeded and was checked. Never-checked is
unknown, not clean. Nothing is dropped silently: every withheld message and
field says that it is withheld and why.

### 8.1 Which view a caller gets

Decided per request, in this order:

1. Switch off: the view as before (§1 to §4).
2. Caller is not a researcher: the view as before. Therapists keep raw
   content of their assigned participants; caseworkers keep their stricter
   summary projection. The gate never applies to them.
3. The session carries a crisis flag (`therapy_sessions.crisis_flagged`),
   active or ended: the view as before, so a researcher responding to a
   crisis reads what they read today without declaring anything. Staff
   removing the flag is the recorded acknowledgement (`docs/crisis.md`); the
   exception ends with it. It has no time limit of its own: the Data
   Retention page counts ended sessions still flagged.
4. The session is active and the researcher is on declared safety-monitoring
   duty: the view as before (raw live content).
5. Otherwise the gated view. This includes an active session for a
   researcher who is not on duty, and any session whose state could not be
   read.

Exports (`/admin/api/export`, the research dataset, the `exportDataset.ts`
script) and semantic search are research use by definition: with the switch
on they are always gated, whatever the session's state.

**Safety-monitoring duty.** The consent wording says researchers on
safety-monitoring duty may view any live conversation. No roster exists in
the application (the on-call is a phone number, not an account), so duty is a
researcher's own explicit declaration: the "safety monitoring" control in the
admin header (shown only while the gate is on), `POST
/admin/api/monitoring-duty` with `{"declared": true}`. It is deny-by-default,
lapses after 8 hours, and each start and end is a row in `data_access_log`,
which is also where the state is read from, so a declaration that could not
be recorded is not duty. Ending duty removes the researcher's sockets from
the live rooms of unflagged sessions. Crisis alerts do not depend on duty.

### 8.2 What "verified" means for a message

A row's redacted text is served under the gate when one of these holds:

- redaction succeeded AND the leak check ran on the current text and did not
  flag it (a check older than the row's last edit does not count); or
- a researcher reviewed it in Redaction Review (a `redaction_review_log` row
  newer than its last edit); or
- the text never held participant content: the scripted opening line and the
  server's own steer-silence note, as stored by the server and not rewritten
  since.

Every other row is served with no text and a reason:

| Reason | Meaning |
| --- | --- |
| `redaction_failed` | redaction was attempted and failed, or its output was rejected |
| `redaction_pending` | no redacted text yet and no error recorded |
| `leak_check_pending` | redacted, but the leak check has not run on this text (never checked, or edited since) |
| `leak_check_errored` | the leak check could not run |
| `leak_flagged` | the check says an identifier may remain and nobody has reviewed it |
| `legacy_unverified` | text stored in the redacted column without redaction or a check: notable-moment bookmarks written before ai-therapist-497 (re-queue with `src/database/scripts/requeueLegacyNotableMoments.ts`) and staff messages typed into a session |
| `not_redacted` | a notable-moment bookmark written since ai-therapist-497: the model's sentence about the conversation is stored in the raw column only and no redacted copy is ever made (see below) |

Stored data is never modified by the gate; it only decides what is served.

**Notable moments are not redacted at all.** Since ai-therapist-497 a
`flag_notable_moment` row keeps the model's sentence in `content` with a NULL
redacted column, and it is outside the redaction scope
(`src/server/db/redactionScope.ts`), so the end-of-session job never gives it
a redacted copy. Under the gate such a row is withheld as `not_redacted` and
is counted on the Data Retention page; with the gate off a researcher sees an
empty row for an ended session, as before. Putting notable moments through
redaction means widening the scope, and the scope predicate is pinned by the
`session_integrity_flags` view of migration 141 (a test compares the view's
SQL with the code), so that change needs its own migration that replaces the
view. It is not part of this gate. Rows written before ai-therapist-497 hold
the sentence in the redacted column as well and are `legacy_unverified`.

### 8.3 Raw-derived records

These were written from the raw conversation and have no redacted copy.
Under the gated view a researcher gets their structured part and a
`redaction_withheld: { fields, reason }` marker naming each field that was
not sent (an allowlist: a column added later is withheld by default):

| Record | Kept | Withheld |
| --- | --- | --- |
| Crisis event | type, severity, score, trigger, timestamps, adjudications | `risk_factors`, `notes`, `intervention_details` |
| Intervention action | type, who, when | `action_details`, `notes` |
| Risk-score history row | score, severity, assessment status, coded factors (method, context code, trend) | the assessor's reasoning, matched phrases, error text |
| Risk-check ladder step | rung, band, order | the participant's verbatim `answer` |
| Session eval (LLM judge) | scores, judge model, prompt version, spread | each `rationale`, `overall_comments` |
| Session feedback | ratings | `comments` |

Working-alliance ratings and session features are numbers and codebook
values produced from the redacted transcript; they are not gated.

### 8.4 Before and after

"Verified" and "unverified" are per message (§8.2). R = researcher.

| Surface | Caller and session | Switch off (today) | Switch on |
| --- | --- | --- | --- |
| Transcript view | R, active, on duty | raw | raw (audited as `on_duty`) |
| Transcript view | R, active, not on duty | raw | verified redacted text; other rows withheld with reason |
| Transcript view | R, active or ended, crisis-flagged | raw if active, redacted column if ended | same as off (audited as `crisis_response`) |
| Transcript view | R, ended, not flagged | redacted column as stored, including failed, flagged and never-checked rows | verified redacted text; other rows withheld with reason |
| Live session room (socket) | R, active, not on duty, not flagged | joins | join refused (`session:join-denied`) |
| Crisis events, risk history, ladder, interventions | R, flagged session, or active and on duty | full | full |
| Crisis events, risk history, ladder, interventions | R, any other session | full | structured part plus marker (§8.3) |
| Session eval | R, flagged session, or active and on duty | full | full |
| Session eval | R, any other session | full | scores plus marker |
| Feedback comment on the session page | R, gated view | verbatim | withheld with marker |
| `/admin/api/export` full and anonymized | R, any | redacted column as stored | verified text; `redaction_hold` column on every row |
| Dataset `transcripts.csv` | R, any | redacted column as stored | verified text; `redaction_hold` column |
| Dataset `feedback_comments.csv` | R, any | verbatim | text withheld; `comments_withheld` column |
| Semantic search | R, any | complete and not flagged (never-checked rows included) | verified rows only |
| Every surface above | therapist, caseworker | per §1 | unchanged |
| Data Retention count of unverified sessions | R | shown | shown (does not depend on the switch) |

### 8.5 Not covered by the gate

Disclosed so the switch is not read as more than it is:

- The organization-wide admin broadcast (`sideband:transcript`,
  `sideband:tool-call`, `session:notable-moment`, `session:tool-event`) still
  carries live content to every researcher in the organization, on duty or
  not. Only the transcript route and the per-session room are gated.
- Session audio recordings, thread-origin crisis events and flagged text
  threads (no session), risk-calibration and adverse-event excerpts, the
  participant profile, the admin assistant and the work queue.
- `session_name` and `username` in the non-anonymized researcher export.
- Redaction Review itself, which exists to show unverified redacted text to
  the reviewer.
- A duty declaration that lapses does not eject a socket already in a live
  room; ending duty explicitly does.
- Nothing leak-checks a never-checked row automatically (the check runs once,
  when a session's redaction completes). Such rows stay withheld until a
  reviewer approves them in Redaction Review or an operator runs
  `src/database/scripts/recheckErroredLeakChecks.ts --include-unchecked
  --requeue` (paid model calls). Run its listing before turning the gate on:
  on a database with history, most ended sessions hold never-checked rows.

---

## Known limitations (disclosed for accuracy)

- Object storage relies on storage-/transport-level encryption; no additional
  application-layer envelope encryption is applied to recordings.
- Database TLS is enabled via configuration (`DATABASE_SSL`); the self-hosted
  deployment terminates TLS at the network boundary rather than the DB socket.
- The redaction and analysis model is currently OpenAI `gpt-5`; keep the model
  name in the IRB application in sync with `src/server/services/redaction.service.ts`.

---

*Maintained alongside the code. If a boundary changes, update this file and the
IRB Confidentiality of Data section together.*
