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

**Organisation scope (harness audit row 12).** The route
(`GET /admin/api/export/dataset`) builds the bundle for the caller's
organisation only: every query that feeds a file takes the organisation as a
SQL predicate (the shared researcher rule,
`organizations.queries.ts#ownerOrgScopeSql`: the row's participant is in that
organisation, or the row is ownerless and the organisation is irb-study), so
no other organisation's row is read into the process and filtered afterwards.
An organisation that cannot be resolved is a 500, never an unscoped export.
The codebook of a scoped export says which organisation it is for, and the
audit row records it. Pseudonyms are numbered across the whole study, so gaps
in `P###` / `S####` are other organisations' rows. The operator script
`src/database/scripts/exportDataset.ts` (run on the server by someone with
database access) is the one unscoped, whole-study export. Before this an
irb-study researcher's dataset, and any other organisation's researcher's,
held every organisation's rows.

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
an absent row or a malformed value is off. **With it off every researcher
surface is exactly what sections 1 to 4 describe.** Turning it on is the study
owner's decision, per environment; the change is audited and announced like
every configuration change (§8.6).

The switch is read through a 5-second in-memory cache in each server process
(one read in flight at a time), so a change takes effect within 5 seconds.
When a read fails or takes longer than 1 s, the process keeps the value it
last read: **once it has read the switch as on, a failed read keeps it on**
(a privacy gate must not fall open on a slow database), and a process that
has never managed to read it treats it as off.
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
4. The session is active and a high-severity risk score
   (`risk_score_history`) or crisis event (`crisis_events`) was recorded for
   it in the last 30 minutes, newer than any staff unflag: the view as before
   (`recent_high_risk`). A high alert is sent whether or not the flag row was
   written (the flag write is retried in the background), so a researcher
   following a page must not meet the gated view while the flag is on its
   way. Thirty minutes covers that retry and the time a paged responder takes
   to open the session; after it either the flag is there (rule 3, no time
   limit) or the ordinary rules apply. It never opens an ended session.
5. The session is active and the researcher is on declared safety-monitoring
   duty: the view as before (raw live content).
6. The session is known to be active and rules 3 and 4 could not be
   evaluated (the read of its crisis state failed, and this process holds no
   flagged reading of it): the view as before, audited as `state_unknown`.
   Stated precisely: when it is known that a session is live but not known
   whether it is in crisis, a researcher who is entitled to open it is served
   as a responder. The alternative is a gate that blinds a crisis response
   whenever a read fails.
7. Otherwise the gated view. This includes an active session for a
   researcher who is not on duty, an ended session whose state could not be
   read, and a session not known to be active.

When the session-state read fails, a session this process read as
crisis-flagged in the last 10 minutes stays open (rule 3), and one it read as
active counts as known to be active for rule 6. A remembered "not flagged" is
never used to gate. A failed duty read is "not on duty" and affects none of
rules 3, 4 and 6.

**The `state_unknown` exception is bounded**
(`src/server/services/gateStateOutage.ts`). A researcher who is not on duty is
served an active session whose crisis state cannot be read:

1. only while the session-state read is failing (a read that works decides
   the view; nothing remembered from an outage does);
2. for at most **15 minutes** (`STATE_UNKNOWN_MAX_MINUTES`) per researcher
   per session, counted from the first such view. After that the view is the
   gated one for 6 hours, however long the read keeps failing and whether or
   not it recovered in between. The live feed (§8.7) has one allowance per
   session, not per researcher, and there it opens safety-critical events
   only, never ordinary content (harness audit row 14);
3. every such view is a `data_access_log` row with `gate: state_unknown`, as
   before, and each outage adds **one** integrity event per session served
   this way (`gate_state_unknown_view`, on the session's integrity list and
   trace) with the number of views and the length of the outage, written when
   the read next succeeds. Since harness audit row 14 the **first** such view
   of a session is also an integrity event at once (`phase: first_view`, one
   for the routes and one for the live feed), not at recovery only: an outage
   that never ends in this process used to leave nothing. While the database
   is what is down that row is held in memory and written when it answers
   (`src/server/services/heldIntegrityEvents.ts`); every row not written at
   the first attempt is counted as a lost safety write. A row the database
   refuses for good (a kind whose migration is not applied) is dropped and
   logged; one whose session row is missing is tried 10 times, at least 30
   seconds apart. Neither holds up the others.

The allowance is in the server process's memory: a restart forgets it (one
more 15 minutes at most) and loses the integrity rows of an outage still open
(the log line and the audit rows remain).

Each researcher join of a session's live room while the switch is on is a
`live_monitor_join` row in `data_access_log` for that session, with the rule
it was admitted on (`on_duty`, `crisis_response`, `recent_high_risk`,
`state_unknown`). The admin client shows a refused join on the session page
("Live updates are off for this session", with the duty control), and reads
the transcript and asks for the room again when a crisis flag lands on or
leaves the open session.

The session trace (`GET /admin/api/sessions/:sessionId/trace`) reads the
transcript and the crisis records through
`src/server/services/sessionTraceServing.ts`, and the same rule is applied
there: each session of a story is decided on its own, so an ended, unflagged
session stays gated beside a flagged continuation that is open for response.
Its audit rows carry the ground each session was served on.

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
the live rooms of unflagged sessions and from the duty rooms of the staff
live feed, and so does a declaration that lapses (§8.7). Crisis alerts do not
depend on duty.

### 8.2 What "verified" means for a message

A row's redacted text is served under the gate when one of these holds:

- redaction succeeded AND the leak check ran on the current text and did not
  flag it; or
- a researcher reviewed it in Redaction Review (a `redaction_review_log`
  row); or
- the text never held participant content: the scripted opening line and the
  server's own steer-silence note, as stored by the server and not rewritten
  since.

A check or a review counts only if it is at least as new as the last change
to the redacted text. The text changes in two ways and each leaves a time in
the row's metadata: a staff edit (`edited_at`) and the redaction job writing
it (`redacted_at`, written again whenever a row is re-redacted). Without the
second, an old "not flagged" or an old approval would verify text the model
wrote afterwards. `findInvalidRedactions.ts --re-redact` also removes the old
verdict when it empties the row.

An approval in Redaction Review is of the text the reviewer was shown: the
queue sends a SHA-256 of each row's redacted text, the approval sends it back,
and the server writes the approval only if the row still holds that text
(`409` otherwise). A row with no redacted text cannot be approved.

Every other row is served with no text and a reason:

| Reason | Meaning |
| --- | --- |
| `redaction_failed` | redaction was attempted and failed, or its output was rejected |
| `redaction_pending` | no redacted text yet and no error recorded |
| `leak_check_pending` | redacted, but neither a check nor a review covers this text (never checked, or edited or re-redacted since) |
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
| Session row beside the transcript | ids, status, type, times, crisis fields, recording fields, check-in mood and time, the check-in screen's codes | `session_name` (a model's title), `session_goal`, `checkin.topic`, `checkin.goal`, `sideband_error` |
| Crisis-event adjudication | who, verdict, when; the caller's own note | other reviewers' `note` |
| Human rating of a session (`GET .../human-ratings`) | every score, who, when; the caller's own rating whole | other raters' per-dimension `note` and `overall_notes` |
| Session row in a session list (`GET /admin/api/sessions`, `.../sessions/active`) | every other column | `session_name`; and a list search does not match titles |
| Client chart `crisis_history.csv` (researcher) | every other column | `risk_factors` (a `risk_factors_withheld` column marks the events that have it) |

Working-alliance ratings and session features are numbers and codebook
values produced from the redacted transcript; they are not gated.

### 8.4 Before and after

"Verified" and "unverified" are per message (§8.2). R = researcher.

| Surface | Caller and session | Switch off (today) | Switch on |
| --- | --- | --- | --- |
| Transcript view | R, active, on duty | raw | raw (audited as `on_duty`) |
| Transcript view | R, active, not on duty | raw | verified redacted text; other rows withheld with reason |
| Transcript view | R, active, not flagged, high risk score or crisis event in the last 30 min | raw | raw (audited as `recent_high_risk`) |
| Transcript view | R, active, crisis state unreadable | raw | raw (audited as `state_unknown`) for at most 15 minutes per researcher per session, then gated (§8.1) |
| Transcript view | R, ended, crisis state unreadable and not remembered as flagged | redacted column as stored | gated |
| Session row beside the transcript | R, gated view | whole row | free text withheld with marker (§8.3) |
| Session trace | R, per session of the story | as the transcript and crisis routes: raw if active, stored redacted column if ended; records whole | per session, the same ground as the transcript view: gated sessions get verified text, held rows with their reason, and records as structured part plus marker; flagged, recent-high-risk and on-duty sessions as with the switch off |
| Transcript view | R, active or ended, crisis-flagged | raw if active, redacted column if ended | same as off (audited as `crisis_response`) |
| Transcript view | R, ended, not flagged | redacted column as stored, including failed, flagged and never-checked rows | verified redacted text; other rows withheld with reason |
| Live session room (socket) | R, active, not on duty, not flagged, no recent high risk | joins | join refused (`session:join-denied`), shown on the session page |
| Live session room (socket) | R, admitted on duty, flag, recent high risk or unknown state | joins, no audit row | joins; `live_monitor_join` audit row with the ground |
| Staff live feed: content-bearing event (§8.7) | R, session open for crisis response (flagged, or recent high risk) | full | full |
| Staff live feed: ordinary content-bearing event (transcript, tool call) | R, session state unreadable | full | on duty: full; anyone else: content withheld. An unreadable state opens nothing ordinary |
| Staff live feed: safety-critical event with content | R, session state unreadable, inside the 15-minute allowance | full | on duty, or read as not on duty in the last 10 minutes: full; duty unknown (never read, or the reading is older): content withheld |
| Staff live feed: safety-critical event with content | R, session state unreadable, allowance used up | full | on duty: full; anyone else: content withheld |
| Staff live feed: thread-origin `message:crisis-detected` (no session) | R, severity high or critical, or immediate intervention required | full | full |
| Staff live feed: thread-origin `message:crisis-detected` | R, any other severity | full | on duty: full; not on duty: `factors` withheld |
| Staff live feed: content-bearing event | R, active session, on duty | full | full |
| Staff live feed: content-bearing event | R, active session, not on duty | full | same event, content fields removed, `redaction_withheld` marker |
| Staff live feed: content-bearing event | R, session not active and not flagged, or nothing known about it | full | same event, content fields removed, marker (on duty or not) |
| Staff live feed: event without content (most crisis and status events) | R, any | full | unchanged |
| Session recording (stream, download, participant track) | R, the transcript route would serve this session raw now | served | served; audit row carries the ground |
| Session recording | R, any other session | served | 403 `Recording withheld`; `recording_withheld` audit row; `recording-info` answers `status: withheld` |
| Crisis events, risk history, ladder, interventions | R, flagged session, or active and on duty | full | full |
| Crisis events, risk history, ladder, interventions | R, any other session | full | structured part plus marker (§8.3) |
| Session eval | R, flagged session, or active and on duty | full | full |
| Session eval | R, any other session | full | scores plus marker |
| Feedback comment on the session page | R, gated view | verbatim | withheld with marker |
| Crisis-event adjudication notes | R, event of a gated session | every note | own note; others withheld with marker |
| Human rating notes | R, gated session | every rater's notes | own rating whole; other raters' scores, notes withheld with marker |
| Session lists (all sessions, active sessions): `session_name` | R, session the gate would not serve (state unreadable counts as not served; the `state_unknown` allowance is not used for a list) | title shown, search matches titles | title withheld with marker; search matches id and username only |
| Redaction Review queue | R, on duty | random unreviewed rows | the same; each read is a `redaction_review_view` audit row with the message ids shown |
| Redaction Review queue | R, not on duty | random unreviewed rows, live sessions included | rows of sessions that are still active are left out; audit row as above |
| Client chart zip `crisis_history.csv` | R, any | `risk_factors` exported | `risk_factors` withheld; marker column |
| `/admin/api/export` full and anonymized | R, any | redacted column as stored | verified text; `redaction_hold` column on every row |
| Dataset `transcripts.csv` | R, any | redacted column as stored | verified text; `redaction_hold` column |
| Dataset `feedback_comments.csv` | R, any | verbatim | text withheld; `comments_withheld` column |
| Semantic search | R, any | complete and not flagged (never-checked rows included) | verified rows only |
| Every surface above | therapist, caseworker | per §1 | unchanged |
| Data Retention count of unverified sessions | R | shown | shown (does not depend on the switch) |

### 8.5 Not covered by the gate

Disclosed so the switch is not read as more than it is:

- Thread-origin crisis ROWS (the crisis list and detail of an event with no
  session). The live thread-origin `message:crisis-detected` event is gated
  since harness audit row 14 (§8.4): on duty alone, because there is no
  session state to read, and open to every researcher of the organisation
  when the event itself says high or critical.
- A server process that has never completed a read of the switch treats it as
  off (the reader's own rule). For the live feed that is the first moments
  after a start when the database does not answer; the read is started at
  boot and repeated every 5 seconds.
- `GET /admin/api/sessions/:sessionId/recording-tracks` (how much silence was
  inserted and how long the microphone was muted: numbers and times from the
  recording sidecar, no audio and no words) is not gated.
- Thread-origin crisis events and flagged text threads (no session),
  risk-calibration and adverse-event excerpts, the participant profile, the
  admin assistant and the work queue.
- `session_name` and `username` in the non-anonymized researcher export, and
  `session_name` in crisis rows, semantic-search results, the client chart
  and insights. The title is a 3 to 5 word theme a model writes from the
  transcript (the redacted one when it exists). It is withheld on the gated
  session page and, since harness audit row 14, in the two session lists
  (§8.3); the other places that carry it are not gated yet.
- The rest of the client chart zip for a researcher: `session_summaries.csv`
  (the model's summary headline, topics, follow-up and safety note),
  `assignments.csv` and `escalations.csv` carry model- or staff-written text
  with no redacted copy. Only `risk_factors` is gated there.
- The worksheet review detail (`GET /admin/api/worksheets/review/:id`) shows a
  participant's worksheet answers to a researcher. Like Redaction Review it
  cannot do its job without them: the reviewer strips the answers out of a
  template, and the promote step compares the template against the answers
  to refuse one that still contains them. Each read is already a
  `worksheet_review` audit row. Not gated.
- The text Redaction Review shows: it exists to show unverified redacted text
  to the reviewer, so the text is not withheld. With the switch on the queue
  leaves out sessions that are still live for a reviewer who is not on duty,
  and every read of it is audited with the message ids shown (§8.4).
- Nothing leak-checks a never-checked row automatically (the check runs once,
  when a session's redaction completes). Such rows stay withheld until a
  reviewer approves them in Redaction Review or an operator runs
  `src/database/scripts/recheckErroredLeakChecks.ts --include-unchecked
  --requeue` (paid model calls). Run its listing before turning the gate on:
  on a database with history, most ended sessions hold never-checked rows.

### 8.6 Changes that apply with the switch off

Found in review of the gate and fixed unconditionally:

- **`GET /api/sessions/:sessionId` is owner only.** It was commented "owner
  only" but admitted any same-organisation researcher or caseload therapist
  and returned raw content, the redacted column and unprojected metadata, for
  active or ended sessions, with no audit row. Its only caller is the
  participant's own session history. Staff read a session through
  `/admin/api/sessions/:sessionId`, which applies tiering, redaction and the
  access audit.
- **Every `system_config` change is audited.** `PUT /admin/api/config/:key`
  writes a `config_flag_change` row to `data_access_log` (who, key, old
  value, new value, when), emits `system:config-changed` (key and who, never the value) to
  signed-in researchers, and the System Config page lists who last changed
  each key. A save that alters nothing writes no row: the page saves every
  section at once. No new role restriction was added: any researcher can
  still change any key, because no finer role exists; the change is now
  attributable.
- **The audit row is not a second copy of contact details or secrets.** The
  old and new value are stored masked (`src/server/utils/configAuditMask.ts`):
  booleans, numbers and ordinary strings (a model id, a mode, a prompt) are
  kept whole; a leaf is replaced by `{ masked: 'changed' | 'unchanged', fp }`
  when it sits under a key matching
  `/phone|number|email|contact|recipient|token|secret|key|password/i` (the
  config key itself counts, so all of `crisis_contact` and
  `notification_email_recipients` is masked) or when it is a string that
  looks like a phone number, an email address, a URL carrying credentials or
  a token. So a change to the on-call number in `crisis_alert` is recorded as
  "phone: changed", never as the number. `fp` is the first 12 hex characters
  of an HMAC-SHA-256 of the leaf keyed with `SESSION_SECRET` (a bare SHA-256
  of a phone number can be reversed by trying every number); it lets two
  rows be compared, and stops matching if that secret is rotated. Masking
  errs towards hiding: a number under a key such as `max_number_of_turns`
  is masked too, and the row still says it changed. A side still over 100 kB
  after masking is recorded as its size and fingerprint. The value itself is
  only ever in `system_config`.
- **Redaction approvals** are refused for a row with no redacted text and
  are bound to the text shown (§8.2).
- **`findInvalidRedactions.ts --re-redact`** clears the leak-check verdict
  with the text it was about.
- **A safety-critical live event whose organization is unknown no longer
  carries its payload to every organization** (harness audit row 12). When
  the session or organization lookup fails or takes longer than 250 ms, every
  researcher of every organization is still alerted at once, with a minimal
  alert marked unconfirmed: every operational fact (which session, the
  outcome of a paging decision, severity, score, level, times) and a fixed
  line saying what happened and what to do, built from those fields, with the
  marker `redaction_withheld.reason = organization_unknown`. No username, no
  session name, no transcript text, no factors, no free text. The lookup is
  retried (250 ms and 1 s while the caller waits, then 5 s and 15 s in the
  background) and the alert ends in exactly one way: the full event to the
  owning organization's researchers and the participant's care team, as a
  late copy the client will not let overwrite newer state; a retraction to
  every researcher when the session turns out to be a sandbox account's; or,
  when nothing resolved, the full event to the irb-study researchers, so that
  somebody holds the whole alert. Each occurrence is an
  `org_unknown_broadcast` integrity event on the session, saying why and
  which of the three happened. A researcher socket whose own organization
  could not be resolved (`researchers:unscoped`) gets the minimal alert for
  every safety-critical event, with reason `viewer_organization_unknown`.
  Nothing changes while the lookups answer: `docs/caseload-rbac.md` has the
  routing table, the kept and removed fields and the reason for the
  fallback.
- **A cached "sandbox participant" answer never suppresses a safety-critical
  event on its own.** The broadcast remembers each participant's organization
  and sandbox status. A known organization is still kept while lookups fail,
  however old (it can only route an alert to its owner). An answer that would
  *suppress* researcher delivery (a sandbox account) is different: once it is
  older than 30 seconds a safety-critical event confirms it with the database
  within 250 ms, and if that fails the participant is treated as "not
  sandbox, organization unknown" and the alert goes out as above. For any
  event such an answer is not believed past 10 minutes.
- **Integrity event kinds** `org_unknown_broadcast` and
  `gate_state_unknown_view` are added by migration 156. Until it is applied
  the two writes are rejected by the old CHECK, dropped and logged; nothing
  else depends on them.

### 8.7 The staff live feed and session recordings (harness audit row 14)

Every participant-linked live event reaches staff sockets through
`src/server/utils/adminBroadcast.ts`. With the switch on, the feed makes the
decision the transcript route makes (§8.1), per event:

- **The session half** is the same for every researcher and is decided once
  per event (`feedPlanForSession` in `src/server/utils/staffFeedGate.ts`):
  *open* (crisis-flagged, or active with recent high risk), *duty* (active,
  none of those), *closed* (not active, or nothing known about the session)
  or, only when the state could not be read and only for a safety-critical
  event, *responder* (below). The
  state comes from the query the route uses, reused for 3 seconds per session
  so a transcript stream does not put a query per fragment on the pool, and
  read again at once when a crisis event for the session passes through.
- **The researcher half** is safety-monitoring duty.

| Session | Researcher on duty | Researcher not on duty | Therapist, caseworker |
| --- | --- | --- | --- |
| open | full event | full event | unchanged |
| duty | full event | content withheld | unchanged |
| closed | content withheld | content withheld | unchanged |

**When the session's state cannot be read** (harness audit row 14). Before,
an unreadable state made the session *open* for 15 minutes: live transcript
and tool arguments went in full to every researcher of the organisation, on
duty or not. Now an unreadable state opens nothing ordinary, and what it
still opens (a safety-critical event) goes in full only where the
recipient's duty is known:

| Event, state unreadable | On duty | Read as not on duty in the last 10 min | Duty unknown (never read, or reading older than 10 min) | Unscoped researcher (own organisation unresolved) | Therapist, caseworker |
| --- | --- | --- | --- | --- | --- |
| Ordinary content (transcript, tool call), session active at the last reading | full | content withheld | content withheld | not sent (as before) | unchanged |
| Ordinary content, session not active at the last reading, or never read | content withheld | content withheld | content withheld | not sent | unchanged |
| Any event of a session this process saw crisis-flagged in the last 10 min | full | full | full | minimal form if safety-critical | unchanged |
| Safety-critical with content, inside the 15-minute allowance (*responder*) | full | full | content withheld | minimal form | unchanged |
| Safety-critical with content, allowance used up, or session read as ended | full | content withheld | content withheld | minimal form | unchanged |
| Safety-critical without content (most crisis and status events) | unchanged | unchanged | unchanged | minimal form | unchanged |

"On duty" includes a socket that was read as on duty and whose duty read is
now failing: it keeps its place until its declaration lapses (below), so a
database outage with the gate on never leaves nobody with the content of a
live crisis. The first content delivered on such an unconfirmed reading, per
session, is an integrity event (`gate_state_unknown_view`, reason
`duty_read_failed`). "Content withheld" for a researcher whose duty is
unknown is the gate's withheld form (the event with its session, severity and
score: they are a researcher of the session's own organisation), not the
identity-free minimal form, which stays what an unscoped researcher gets.

**Duty known.** Beside C and X (below) each researcher socket has a second
pair of rooms, K and KX, which it is in while its duty has been read, on or
off, no more than 10 minutes ago. A *responder* event is the withheld copy to
R except X and KX, and the full copy to C and K, in one synchronous block.
A socket whose duty was never read is in neither and so gets the withheld
copy without anything having to happen to it.

**An event is never dropped.** "Content withheld" is the same event, to the
same sockets, with its content-bearing fields removed and a
`redaction_withheld: { fields, reason: 'monitoring_duty_required' }` marker
(`src/shared/staffFeed.ts`). A crisis alert therefore always arrives, with
its session, severity, score and time; only `factors` (the assessor's matched
phrases and reasoning) is removed, and only for researchers the gate would
not serve. A safety-critical event never waits more than 250 ms for the
session state; if the read is slower the event goes out on the last reading
the process has, used only in the direction the route uses it (a flag it saw
still stands; "not flagged" a moment ago is "unknown").

**Which events carry content.** Every event name sent through the broadcast
helpers is classified in `src/server/utils/staffEventClasses.ts`, and a test
(`adminBroadcast.classification.test.ts`) scans the server source and fails
when a name is missing from the table or the table lists one no longer sent.
An event that is somehow not in the table is treated at run time as
content-bearing and reduced to a short list of safe fields
(`event_not_classified`).

**Classification is by field** (harness audit row 14). An event's class lists
the fields that may reach a researcher the gate would not serve: its ids,
counts, account names and sentences composed by server code from fixed words
(`allow`, `minimal`), and codes that pass only while their value is code-like
(`codes`: a number, a boolean, a date, a short token without spaces). **Every
other field is content**: removed, and named in the marker. Before, an event
listed as carrying no content passed whole, so a text field added to it later
(the vendor's close string on `sideband:disconnected` was the standing case)
reached everybody. The first time a field is withheld this way it is logged
once per event and field.

| Event | Fields withheld |
| --- | --- |
| `sideband:transcript` | `text`, `delta` |
| `sideband:tool-call` | `args`, `result`, `error` |
| `session:openai-update` | `data` (the vendor's session object, which holds the instructions) |
| `session:notable-moment` | `reason` |
| `session:crisis-detected`, `session:crisis-event-created` | `factors` |
| `session:escalation-requested` | `reason`, and `message` is rebuilt as "AI requested human attention (urgency)" |
| `session:eligibility-review` | `reasoning` |
| `session:safety-tool-anomaly` | `problem` |
| `sideband:error` | `error` |
| `sideband:status-update` | `error`, `detail` |
| `message:crisis-detected` (thread-origin) | `factors` |
| every other `session:*`, `sideband:*`, `live:*`, `escalation:*`, `content:wiped`, `note:signed` and `system:*` event | none of the fields its class lists (ids, enums, numbers, times, staff names); a field its class does not list is withheld |

**How the duty half is delivered: duty rooms.** A researcher socket on
declared duty sits in two extra rooms beside its organization's room R: a
content room C and a no-withheld room X. A *duty* event is two emits in one
synchronous block: the withheld copy to R except X, the full copy to C. Rooms
change in an order that can only duplicate, never lose: going on duty a
socket joins C and half a second later X; coming off it leaves X and half a
second later C. In either window it is in C and not in X and receives both
copies (the admin client shows the full one); the only state that would
receive nothing, in X and not in C, never exists. Two rooms and not one
because with the Postgres socket adapter the two emits reach another server
process as two messages, a socket can change rooms between them, and one of
the events is a crisis alert.

What keeps content from a socket that is not on duty:

- A socket enters C only after a duty read made for that socket said "on
  duty", and duty is read again after the join.
- **A declaration that lapses** takes the socket out by itself: the duty read
  returns the lapse time, and the socket leaves X and then C on its own
  timers, 5 seconds before it. The feed also checks the lapse time of every
  local socket before each gated emit, so a late timer cannot outlive the
  next event.
- **Ending duty** (`DELETE /admin/api/monitoring-duty`) takes the account's
  sockets out of the duty rooms in every server process before the end is
  recorded. Each process removes its own sockets when asked
  (`feed:duty-ending`) and keeps them out until it is told the end is on
  record, so a re-check that raced the end cannot put one back. With the gate
  on this request takes about half a second; when another process does not
  answer it is not waited for past 2.5 s for the end and 2 s for the record
  (about 4.5 s at worst), and that process's sockets follow at its next
  re-check.
- A duty read that fails never puts a socket IN the content room. A socket
  already there on a successful reading stays until that declaration lapses
  (its own timers; ending duty still takes it out first), and is recorded as
  above. A socket that was not on duty keeps receiving every event with
  content withheld.
- **Between server processes.** A declaration is announced to the other
  processes through the socket adapter (`feed:duty-changed`) and the request
  is answered only when each has put that account's sockets where the duty
  says, or 2 s have passed. A crisis event is announced the same way
  (`feed:crisis-signal`, not waited for), so every process reads that
  session's state again instead of trusting its 3 s cache.
- Every socket re-reads its duty every 15 seconds. That is how the switch
  being turned on reaches it, and the fallback when an announcement did not
  arrive (at most 15 seconds late, in the withholding direction).
- **A safety-critical event never loses its content for a researcher on duty
  because the session state could not be read.** When the read fails or is
  too slow, the plan is at least "duty"; for a session that is live as far as
  anything says, it is the transcript route's responder-first rule narrowed
  by what is known of the recipient (`state_unknown`: *responder* inside the
  bounded allowance, duty after it; see the table above).
- **With the switch off**, no emit is altered and no duty room is joined.
  Two things still run so that turning it on needs no restart: at most one
  background `system_config` read per 5 s (started by an emit), and one timer
  per connected researcher socket that reads the switch every 15 s and does
  nothing else while it is off.
- When a socket comes off duty, by end or by lapse, it also leaves every
  per-session live room whose session is not open for crisis response, and is
  sent `session:join-denied` for each.

**Recordings.** With the switch on, a researcher is served a session's audio
(`GET /admin/api/sessions/:sessionId/recording`, inline, download or the
participant-only track) only when the transcript route would serve them that
session raw now. Otherwise the answer is 403 `Recording withheld`, a
`recording_withheld` row is written to `data_access_log` with the ground, and
`recording-info` answers `{ available: false, status: 'withheld' }` without
saying whether a recording exists. Audio has no redacted copy, so there is
nothing to serve in its place: **with the switch on a researcher cannot play
the recording of an ended session unless it is crisis-flagged.** Every
recording served to a researcher while the switch is on carries the ground in
its audit row (`on_duty`, `crisis_response`, `recent_high_risk`,
`state_unknown`). Therapists are unchanged.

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
