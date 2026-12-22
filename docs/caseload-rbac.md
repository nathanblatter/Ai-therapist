# Caseload RBAC — spec (ai-therapist-119, therapist-pilot blocker #1)

Status: SHIPPED 2026-08-21 (migrations 064-067 applied; live-verified E2E in
prod, 12/12 checks; two adversarial review rounds — 5 pre-ship + 5 post-ship
findings, all fixed). Owner: Nathan (review); built by agent fleet.

> **2026-08-28 update — care-team / data-tier model (caseworker portal,
> migrations 069-078).** The sections below describe the original
> therapist-only model and remain accurate for therapists; this update layers
> the care-team model on top. Full spec: `docs/caseworker-portal.md`.

## 2026-12-22: organization rooms, staff on participant routes, survey data (ai-therapist-498)

Three places still let staff of one organization reach another's data. All
three now apply the rule the by-id gates apply (a researcher: the
participant's organization must be their own, an ownerless session is
IRB-study custody; a therapist: the participant must be on their caseload).

**1. Live events are routed by the participant's organization**
(`src/server/utils/adminBroadcast.ts`, joins in
`src/server/utils/staffSocketRooms.ts`). Before, every researcher socket sat
in `admin-broadcast` and every participant-linked event went there, including
raw tool arguments (`sideband:tool-call`, `session:tool-event`) and
notable-moment reasons.

| Room | Who is in it | What it carries |
|---|---|---|
| `admin-broadcast` | researchers of the **irb-study** organization | events of irb-study participants and of ownerless (anonymous) sessions; `system:*` health alerts |
| `researchers:org:<id>` | researchers of any other organization `<id>` | events of that organization's participants |
| `researchers:other-orgs` | every researcher not in `admin-broadcast` | only the two "every researcher" cases below |
| `researchers:unscoped` | a researcher whose own organization has not resolved (lookup pending or failing; retried while connected) | safety-critical events only |
| `therapist:<id>`, `caseworker:<id>` | unchanged | unchanged (caseload; caseworkers summary tier only) |

`admin-broadcast` keeps its name on purpose: a deployment whose only
researchers are the IRB study team has the same room, members and events as
before, the red-team harness and the health services that address it by name
keep working, and two releases running side by side in a blue-green overlap
agree on it. A researcher socket is in exactly one of `admin-broadcast`,
`researchers:other-orgs` and `researchers:unscoped`.

Routing of one event (`broadcastAdminEvent` / `broadcastAdminEventForSession`):

| The event's participant | Ordinary event | Safety-critical event |
|---|---|---|
| in organization X (not sandbox) | X's researcher room + caseload | the same, + `researchers:unscoped` |
| none: anonymous session, or a study-level notice | `admin-broadcast` | `admin-broadcast` + `researchers:unscoped` |
| a sandbox participant (C13, unchanged) | caseload only | caseload only |
| **unknown** (see below) | **no researcher**; caseload if the participant is known | **every researcher** (all three rooms) gets a **minimal alert** marked unconfirmed: what happened and what to do, in fixed words, with the session, severity, score, level, paging outcome and times; no name, text or factors. The lookup is retried (250 ms, 1 s, then 5 s and 15 s in the background) and the alert ends in exactly one of three ways: the full event to the owning organization's room and the caseload; a retraction to every researcher (the session is a sandbox account's); or, when nothing resolved, the full event to the irb-study researchers |

When is the organization unknown? Only when there is nothing to go on:

- A participant already seen by this process keeps their **last known**
  organization while lookups fail, however old the entry (stale-while-error).
  That holds for an entry that names an organization. An entry that would
  *suppress* researcher delivery (a sandbox participant, or a user with no
  organization) is not trusted that way: once it is older than 30 s a
  safety-critical event confirms it within 250 ms or treats the participant
  as unknown, and no event believes it past 10 minutes
  (`USER_SCOPE_MAX_AGE_MS`).
  An entry older than 30 s is still used at once and refreshed in the
  background; an emit never waits on a refresh. A session already resolved
  needs no lookup at all. So a database problem does not blind the
  researchers of sessions in progress.
- Unknown is: a participant or session never seen while the lookup fails, a
  session row that does not exist, a user with no organization, an unreadable
  irb-study organization.
- One lookup runs per participant and per session at a time, and after a
  failure (or a miss) none for 2 s, so a transcript stream cannot put a query
  per fragment on a struggling pool.
- An ordinary event for a session whose row is not there yet looks once more
  after 400 ms before it is dropped.
- A safety-critical event waits at most 250 ms for a lookup it has no cached
  answer for; after that it goes to every researcher and the lookup carries
  on for the care team. (The short wait is what keeps the first crisis alert
  after a restart inside its own organization when the database is healthy.)
- Nothing in the application changes `users.organization_id` after an account
  is created; `invalidateUserOrgScope(userId)` exists for any code that ever
  does.

Safety-critical (`isSafetyCriticalEvent`): every `session:crisis-*` and
`message:crisis-*` event, `session:page-decision`,
`session:escalation-requested`, `session:risk-check-required`,
`session:risk-assessment-degraded`, `session:moderation-terminated`,
`session:text-handoff`, `sideband:unmonitored`, `sideband:attach-failed`,
`sideband:transcript-unverified`, `sideband:error`, `sideband:disconnected`,
`session:eligibility-violation`. The rule is deliberate: an isolation failure
must never silence a crisis alert. When the organization cannot be
determined, another organization's researchers learn that a crisis event
happened in some session, and nothing that identifies the participant or
quotes them. The minimal alert (`minimalPayload` in
`src/server/utils/staffEventClasses.ts`) follows one rule: **every
operational fact that carries no identity and no content is kept; identity
and content are removed.**

- Kept: the session id, the outcome of a paging decision (sent, not
  delivered, folded, sandbox, not paged, not recorded), severity, risk score,
  level, kind, subject code, times, message and event ids, and each event's
  own codes (a reason code, a tool name, a timer limit). A value is kept only
  when it is a number, a boolean, a time or a short code-like string, so a
  field that is normally a code cannot carry a sentence through.
- Removed: usernames, user ids, staff names, stated age, transcript and
  message text, factors, matched phrases, summaries, and any other free text.
- `message` is rebuilt on the server from the kept fields, in fixed words
  per event and per outcome (`staffFeedOperationalLine` in
  `src/shared/staffFeed.ts`), followed by the reason details are missing. So
  "On-call page NOT DELIVERED: on-call has NOT been told. Contact the on-call
  now." and "NOT RECORDED: ... enter it by hand." reach every researcher even
  when the organization is unknown. The admin client builds the same line
  from the same fields, so it does not depend on `message` alone.
- The marker is `redaction_withheld.reason = organization_unknown` with an
  `alertId` and the event time `at`, and its label says the alert is
  UNCONFIRMED.

The alert then ends in exactly one of three ways, recorded as an
`org_unknown_broadcast` integrity event on the session
(`detail.outcome`, `detail.full_delivered`, `detail.alert_id`):

| Outcome | When | What is sent |
|---|---|---|
| `delivered` | a retry resolved the organization | the full event, to the owning organization's researchers and the care team only, as a **late copy**: `feed_delivery = { late: true, alertId, at, ageMs }` |
| `sandbox_retracted` | a retry found the participant is a sandbox account (whose events are never streamed) | `staff:alert-retracted` `{ alertId, event, sessionId, reason: 'sandbox_account', at }` to every researcher room; the admin client removes the alert and says so once |
| `irb_study_fallback` | nothing resolved after the last retry (or the session has an owner id that is not usable) | the full event, as a late copy with `fallback: 'irb_study'`, to the irb-study researchers (`admin-broadcast`) |

Why the study team is the fallback: somebody must hold the whole alert, and
the study team already has custody of every session with no owner, operates
the platform (it receives the system alerts and carries the on-call pager)
and is the one organization every deployment has. The cost is stated
plainly: during a database outage the study team may see the content of one
safety-critical event about another organization's participant. The care
team cannot be reached in that case (who they are is the lookup that failed).

**Late copies never reorder the dashboard.** A full event that arrives after
its minimal alert carries the original event time and its age. The admin
client (`src/client/admin/lib/staffFeedOrder.ts`) ignores a late copy that
is older than the state it already holds for that session (flagged, then
unflagged, then the late "flagged" arrives: ignored), using the age the
server computed, not the two clocks.

The `researchers:unscoped` room (a researcher whose own organization lookup
failed) gets the minimal alert for every safety-critical event, with reason
`viewer_organization_unknown` (the problem is the viewer's lookup, the alert
is not unconfirmed, and nothing follows it). The old sandbox-lookup
failure path (an event of unknown sandbox status kept going to all
researchers) is gone: that lookup is now the organization lookup, and its
failure follows the table above.

Every `system:*` health alert (paging, risk assessor, redaction, voice
vendor; no participant data) goes to every researcher socket through
`broadcastSystemAlert`, including one whose organization has not resolved. A
test (`staffSocketRooms.test.ts`) fails if server code outside the room
modules names `admin-broadcast` at all.

Work items: `participant_withdrawal` notifies the researchers of the item's
organization (it used to notify every researcher account), and a work item's
researcher socket event goes to that organization's room.

Blue-green: organization rooms are ordinary rooms, so the Postgres adapter
carries them between two containers of the same release. During the ONE
deploy that ships this, the old container still emits everything to
`admin-broadcast`: irb-study researchers on either container miss nothing; a
researcher of another organization connected to the new container does not
receive the old container's emits until it stops.

**2. `mayAccessSession` (participant routes).** `canAccessSession`
(`src/server/utils/sessionOwnership.ts`) admitted any therapist or researcher
to any session on the participant routes (chat, sessions, logs/batch, the Grok
voice upgrade, `continued_from` transcript seeding, voice return). It is now
`mayAccessSession`, asynchronous: the owner (cookie or `user_id`) passes as
before; staff who are not the owner pass only under `canAdminAccessSessionLive`
(researcher: owner in their organization, anonymous session irb-study only;
therapist: owner on caseload; caseworker: never). A lookup that throws denies.
The name changed so that a call written for the synchronous function fails to
compile instead of treating a pending promise as "allowed".

**3. Survey data.** `getEnrolledParticipants`, `getLinkedSurveyRows` and
`getEnrollmentFunnel` take the organization to read. `GET
/admin/api/qualtrics/data` and the assistant's `study_overview` and
`survey_completion` tools pass the caller's (`orgIdFor`; a caller with no
organization fails closed). Funnel rows linked to no participant are IRB-study
custody. `POST /admin/api/qualtrics/participants/:userId/delete-survey-data`
is behind `requireClientAccess`. Only the reminder sweep, a system job, reads
every organization (`'all-organizations'`). Not changed: `GET
/admin/api/qualtrics/status` and `POST /admin/api/qualtrics/sync` (study-level
operations) are still open to any researcher.

## 2026-12-22: bulk reads that had no organization scope (harness audit row 12)

The by-id gates and the session, crisis and export lists were scoped; these
reads were not, and returned every organization's rows to any researcher (and
several to any therapist, outside their caseload). Each now applies the rule
**in its SQL** (never by filtering rows afterwards), through
`ownerOrgScopeSql` or, where therapists also call the route, through
`staffScopeSql` in `src/server/db/staffScope.ts` (a care-team member: the
participant is on their caseload; a researcher: the participant is in their
organization, or the row is ownerless and the organization is irb-study). The
route resolves the scope with `staffReadScope(req)`
(`src/server/middleware/caseload.ts`): an organization that cannot be resolved
is a 500, never an unscoped read.

| Read | Route | Before | Now |
|---|---|---|---|
| Research dataset (every file, the opt-in transcripts and feedback comments included) | `GET /admin/api/export/dataset` (researcher) | every organization's rows | the caller's organization, in every query (`db/datasetExport.queries.ts`, `qualtricsResponses.queries.ts`, `sessionConfigRecords.queries.ts`); the operator script `exportDataset.ts` stays whole-study |
| Worksheet review queue and detail (a participant's own answers), promote, reject | `/admin/api/worksheets/review*` (researcher) | every pending instance, by sequential id | instances of sessions in the caller's organization; another organization's instance is "not found" for read, promote and reject |
| Rerank decision log (session id plus retrieval query text taken from the conversation) | `GET /admin/api/knowledge/rerank-decisions` (therapist, researcher) | every session | organization (researcher) or caseload (therapist); the `sessionId` filter does not reach around it |
| Analytics dashboard, including per-participant session counts with usernames | `GET /admin/api/analytics` (therapist, researcher) | every non-demo session | the one CTE every metric is built from holds only sessions the caller may read; the sideband attach rate, which reads `therapy_sessions` directly, carries the same condition |
| Rate-limited participants (usernames, session counts) | `GET /admin/api/rate-limits/users` (therapist, researcher) | every participant | organization or caseload |
| Data-deletion log (user id, session id, object keys) | `GET /admin/api/data-retention/log` (researcher) | every entry | entries about the caller's organization's participants; for irb-study, entries with no user id **and entries whose account no longer exists** (the log's `user_id` is not a foreign key and outlives a hard-deleted account) |
| Study status of one participant, read and change | `/admin/api/users/:userId/study-status` (researcher) | any user id (an org-B researcher could withdraw an org-A participant) | `requireClientAccess`: another organization's participant is 404 |
| One session's latency turns | `GET /admin/api/telemetry/latency?sessionId=` (researcher) | any session id | `mayAccessSession`: 404 otherwise |
| Admin assistant tools `session_stats`, `crisis_events`, `escalations` | `POST /admin/api/assistant` | scoped by the caller's organization, but a researcher with no organization read every organization | fail closed like the survey tools: no organization, no rows |

**Rows whose owner is gone.** An account can be hard-deleted (`deleteUser`).
Each scoped read was checked for what its owner column does then:

| Read | Owner column | On account deletion | Result |
|---|---|---|---|
| Data-deletion log | `data_deletion_log.user_id`, **no foreign key** | keeps the id of an account that no longer exists | treated as ownerless: irb-study, in the rows and in the total |
| Analytics (every metric, including the sideband attach rate), dataset exports, rerank decisions, worksheet queue and detail, latency turns | `therapy_sessions.user_id`, `ON DELETE SET NULL` | the session stays with no owner | ownerless: irb-study, by the existing rule |
| Rerank decisions | `rag_rerank_decisions.session_id`, `ON DELETE SET NULL` | only when the session itself is deleted; the row then has no session | visible to no scoped caller (nothing says whose it was) |
| Worksheets | `worksheet_instances.session_id`, `ON DELETE CASCADE` | removed with the session | nothing to show |
| Rate-limited participants, study status | the `users` row itself | removed | nothing to show; study status of a missing user is 404 |

`src/server/db/staffScope.live.test.ts` deletes a participant of another
organization and reads each of these as both organizations.

Already scoped before this change, checked again: `/admin/api/export`
(metadata, anonymized, aggregated, full), semantic search, the client chart
zip (the client must be in the caller's organization), the assistant's survey,
work-queue and user tools.

**Left unscoped, on purpose, and why:**

- The study-ops summary (`GET /admin/api/study-ops/summary`): enrolment, arm
  balance and open-deviation COUNTS for the whole study, no identifier.
  Protocol deviations themselves are organization-scoped since migration 157
  (harness audit row 12): every row has an `organization_id` (existing rows
  were set to irb-study), and the list, create, update and delete routes
  filter by the caller's organization, 404 for another organization's row. A
  manual row may name only a session of the caller's own organization. On a
  database the migration has not reached the study organization is served the
  table as before and every other organization nothing.
- Counts with no participant or session identifier: tool usage, cost, pairwise
  and eval aggregates (`/admin/api/analytics/tools|cost|pairwise|evals`), the
  funnel, cost dashboard and client-error counts (`/admin/api/analytics/ops`,
  `/funnel`, `/cost-dashboard`), telemetry engagement and latency statistics,
  staff usage, content-retention counts, consent acceptance counts, and the
  sandbox invite batches (staff ids, not participants). They mix
  organizations; none names a person or a session.
- Platform-wide writes any researcher can make whatever their organization:
  content wipe and retention runs, publishing a consent version, the knowledge
  base, the study protocol, system configuration. That is the role model (no
  role finer than "researcher" exists), not a read scope.

Tests: `src/server/db/datasetExport.orgScope.test.ts` (every export query
carries the predicate; the unscoped text is snapshot-pinned),
`datasetExport.orgScope.live.test.ts` and `staffScope.live.test.ts` (real
Postgres, in the `sql-tests` CI job: an org-B researcher gets zero org-A rows
from every reader), and the route tests of each surface.

## 2026-10-22: researcher organization rule on by-id gates (ai-therapist-269)

Researchers are organization-scoped on every by-id gate in
`src/server/middleware/caseload.ts`, not only on the org-scoped list queries.
`requireClientAccess` (`:userId`), `requireBodyClientAccess` (`body.client_id`),
`requireSessionClientAccess` (`:sessionId`) and `requireMessageClientAccess`
(`:messageId`) resolve the target participant's `users.organization_id` (joined
into `getSessionAccessInfo` / `getMessageOwner`, or one `getOrganizationIdForUser`
lookup for a bare user id) and respond **404** — never 403 — when it differs
from the caller's `orgIdFor(req)`; a missing session/message/user, or an
unresolvable org on either side, is also 404, and a thrown lookup error
propagates to the error handler (500) rather than widening to an all-orgs pass.
`requireEscalationAccess` already compared `escalation.org_id` and
`requireNoteAccess` already denies researchers; both are unchanged.
**Anonymous-session rule:** a session (or a message in one) with
`therapy_sessions.user_id IS NULL` has no participant org and is IRB-study
custody — a researcher sees it only when their organization is the `irb-study`
org (`IRB_STUDY_SLUG` / `getIrbStudyOrgId`); every other org gets 404. Care-team
(therapist/caseworker) and demo branches are unchanged.

**Follow-up, same day (ai-therapist-272): the remaining researcher-global
surfaces are now organization-scoped**, with the same 404-never-403 and
anonymous-session (irb-study custody) rules, at most one extra query per
request, and every org lookup failing closed (a thrown `orgIdFor` -> 500,
never an all-orgs read; since harness audit row 12 an account whose row is
GONE is refused with 403 `account_not_found` instead of being served as
irb-study, the live-session, crisis, work-queue and escalation routes answer
it 404 like any caller without access, and an account whose row has no
organization is still served as irb-study but the fallback is logged, written
to `data_access_log` as `organization_fallback` and never cached):

- `GET /admin/api/user-sessions` and `DELETE /admin/api/user-sessions/:sid`:
  `user_sessions.sess` is the express-session jsonb, so both queries
  (`src/server/db/userSessions.queries.ts`) `LEFT JOIN users` on
  `sess->>'userId'` and keep `u.organization_id = <caller org>`; a session
  with no `userId` (anonymous participant / pre-login browser) is irb-study
  custody; a `userId` whose user row is gone matches no org. The DELETE is
  scoped the same way, so a sid outside the caller's org deletes nothing
  and reads as 404.
- `/redact/api/messages` review queue: `getRandomRedactedMessages` and
  `countFlaggedUnreviewed` take the caller's org and add an `EXISTS` over
  `therapy_sessions` + `users` (session owner in the caller's org, or
  `user_id IS NULL` and the caller is the irb-study org). The by-id
  `PUT /redact/api/messages/:id` and `POST /redact/api/messages/:id/approve`
  writes sit behind `requireMessageClientAccess('id')` (one `getMessageOwner`
  query) and 404 a message whose session owner is outside the caller's org
  (non-numeric id -> 400).
- `GET /admin/api/audit/redaction-review`: `listRedactionReviewLog` takes the
  caller's org and joins the message's session owner; a log row with no owner
  — an anonymous session, or a message deleted since the review — is
  irb-study custody.
- `mayCareTeamAccessSession` (query/body-addressed session guards in the
  crisis and sideband routes) gained `opts.callerOrgId` (resolved once via
  `orgIdFor(req)` in each route's wrapper): a researcher passes only when the
  session exists and its owner is in that org (anonymous: irb-study only);
  the care-team branches are unchanged.
- `canAdminAccessSessionLive` (Socket.io `session:join` and
  `admin:sendMessage`) gained `callerOrgId` + the owner's org: the researcher
  branch applies the same rule (shared `researcherOrgAllows` helper), so a
  researcher can no longer join another organization's live session room. The
  socket layer resolves the org from the socket's express session via
  `orgIdFor` in one helper (`adminMayAccessSessionLive` in
  `src/server/index.ts`) that also denies a missing session for every role.

**Follow-up, same day (ai-therapist-276): the LIST queries apply the by-id
predicate.** Before 276 the org-scoped list queries treated an anonymous
session (`therapy_sessions.user_id IS NULL`) as visible to EVERY org, so a
practice-org researcher saw anonymous sessions in lists they could not open
(the by-id gates 404 them). The lists now use the same rule, as one shared SQL
predicate (`ownerOrgScopeSql` in `src/server/db/organizations.queries.ts`: the
owner's `users.organization_id` equals the caller's org, OR the owner id is
NULL and the caller's org is the irb-study org):

- `getActiveSessions`, `listSessions`, `countSessions`
  (`src/server/db/adminSessions.queries.ts`, behind `/admin/api/sessions*`).
- `getAllCrisisData`, `getAllCrisisEvents` (`src/server/db/crisis.queries.ts`,
  behind `/admin/api/crisis/all` and `/admin/api/crisis/events`); the
  crisis_events clause keeps resolving the owner via
  `COALESCE(ts.user_id, ce.client_user_id)`.
- `getActiveCrisisSessions` (`src/server/services/crisisDetection.service.ts`,
  behind `/admin/api/crisis/active`), which previously hid anonymous sessions
  from every researcher, the irb-study org included.
- `GET /admin/api/sideband/status`: `getActiveSidebandSessions` takes the
  caller's org for researchers (resolved once via `orgIdFor`, fail closed);
  the therapist caseload filter is unchanged.

Therapist/caseworker branches of every query are byte-identical to before.

## 2026-08-28: care-team edges, caseworker tier, org scoping

- **`therapist_clients` is now the care-team table** (070). Each row is a
  member -> client edge with `member_role IN ('therapist','caseworker')`;
  the `therapist_id` column holds ANY care-team member's userid (legacy name
  kept for deploy compatibility). No new table, no backfill: existing rows
  default to `member_role='therapist'`.
- **New first-class role `caseworker`** (070 widens the users role CHECK).
  Data tiers:
  - *Full* (therapist, researcher): message-level/transcript content.
  - *Summaries* (caseworker): AI session summaries (as-is, per Nathan's
    2026-08-28 decision 1), risk/crisis signals, screeners/mood, engagement
    metadata, safety plans, check-ins — **never verbatim therapy-session
    content**. Enforced at the `requireRole` allowlist wherever possible;
    response-level scrubbing where a summaries payload embeds verbatim text
    (crisis `risk_factors`/`intervention_details`/`notes`, risk-history
    `score_factors`, insights `soap_note` projection). Participant profile
    bundle (`/admin/api/users/:id/profile`, `/brief`) stays therapist-only —
    the 2026-08-28 embedded-verbatim audit found remembered facts, thought
    records, and clinician notes above the tier; caseworker drill-down uses
    the roster-detail endpoint + notes/escalations/messaging panels instead.
  - Live transcript streams / session-watch rooms: caseworker is an explicit
    `false` branch in `canAdminAccessSessionLive`.
- **Organizations + researcher scoping** (069, conflict decision C13).
  `organizations(org_id, slug, kind IN ('research','practice','sandbox'))`;
  every user has `organization_id` (all pre-069 users backfilled into the
  `irb-study` org). **Researchers are org-scoped like everyone else** — no
  globally-unscoped role. Same-org member<->client integrity is enforced at
  write time in `assignClient`.
- **Middleware**: `requireClientAccess` / `requireSessionClientAccess` /
  `requireMessageClientAccess` now gate on `isCareTeamRole(role)` (caseworker
  gets the identical assignment lookup + 404-over-403). `therapistScopeId`
  is deprecated in favor of `careTeamScopeId`. New foundation gates:
  `requireBodyClientAccess(field)`, `requireNoteAccess()`,
  `requireEscalationAccess()`, plus `middleware/org.ts` (`orgIdFor`) and
  `middleware/messaging.ts` (`requireThreadParticipant`,
  `requireThreadClinician`, `messagingRateLimit`).
- **Sockets**: caseworker sockets join `caseworker:<id>` (summary-tier
  events only; never a researcher room, never `therapist:<id>`).
  `broadcastAdminEvent` gained a `tier: 'full'|'summary'='full'` param —
  default fail-closed; `'summary'` additionally fans out to caseworker
  rooms. Every authenticated socket (incl. participants) also joins
  `user:<id>`, which carries ONLY `messaging:*` events.
- **Escalation claim** (approved decision 4): an org therapist claiming an
  unassigned escalation is auto-assigned to the client via `assignClient` +
  a `caseload_audit_log` 'assign' row (`{via:'escalation_claim'}`).
- **Invites**: a consumed client invite now grants the inviter's
  `member_role` and organization; caseworkers may mint invites (intake).
  The grant, its `caseload_audit_log` 'invite_consumed' row and the
  `used_by` stamp commit in one transaction (`completeInviteGrant`,
  ai-therapist-154); minting stays best-effort audited since it grants
  nothing.
- **Sandbox** (077): per-signup `kind='sandbox'` orgs with `users.is_sandbox`
  denormalized; sandbox data is excluded from research exports, crisis
  paging, AE drafting, retention/wipe sweeps, and email — see
  `docs/caseworker-portal.md` section 7.
- **404-over-403 semantics are unchanged** and apply to every new surface
  (notes, escalations, work items, messaging threads).

## Problem

Every `therapist`-role account can see every participant's sessions, crisis
data, insights, profiles, and live sessions (`requireRole` is the only gate —
role-based, not row-scoped). A therapist pilot requires each therapist to see
ONLY their assigned clients. `docs/therapist-pilot.md` §4 names this gap #1;
the client invite flow is gap #2 and ships here too.

## Semantics (the security contract)

- **researcher**: unscoped, unchanged (study staff need the full view).
- **demo**: unchanged (served synthetic fixtures by the demo interceptor
  before real routers; never touches real data).
- **therapist**: scoped to assigned clients on every participant-scoped
  surface: session lists/details/transcripts, active sessions, crisis, risk
  history, insights, participant profiles/briefs, prep, sideband control,
  user-sessions listing, and the users roster. Non-participant surfaces
  (analytics aggregates, evals, config, knowledge, study ops) stay
  role-gated as today — MVP explicitly does not row-scope aggregates.
- **Unassigned access returns 404 for :userId/:sessionId resources** (not
  403 — don't confirm existence) **and filtered lists otherwise.**
- **Cutover backfill**: migration 064 assigns every existing participant to
  every existing therapist account, exactly preserving current behavior for
  the research deployment. New therapists/participants after cutover get
  explicit assignments only (via researcher UI or the invite flow).
- **Live monitoring (Socket.io)**: therapists may only join
  `session:<id>` rooms for assigned clients' sessions; therapist sockets
  never join a researcher room — participant-linked events fan out through
  `broadcastAdminEvent(ForSession)` to `therapist:<id>` rooms of assigned
  therapists only. (Researcher sockets: one room per organization since
  ai-therapist-498, see the top of this file.)
- **Revocation**: unassigning a client immediately kicks the therapist's
  live sockets out of that client's `session:<id>` rooms
  (`revokeTherapistSessionRooms`); event fan-out re-resolves the caseload
  per emit, so no restart is needed for either direction.
- **Exports**: therapists may export only a single named, assigned session
  (full/metadata/anonymized). `aggregated` exports are researcher-only —
  the aggregate query is platform-wide by design.

## Data model

```sql
-- 064_caseload.sql
CREATE TABLE therapist_clients (
  therapist_id INTEGER NOT NULL REFERENCES users(userid) ON DELETE CASCADE,
  client_id    INTEGER NOT NULL REFERENCES users(userid) ON DELETE CASCADE,
  assigned_by  INTEGER REFERENCES users(userid) ON DELETE SET NULL,
  assigned_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (therapist_id, client_id)
);
CREATE INDEX idx_therapist_clients_client ON therapist_clients(client_id);
-- backfill: all existing participants -> all existing therapists
INSERT INTO therapist_clients (therapist_id, client_id)
SELECT t.userid, p.userid FROM users t CROSS JOIN users p
WHERE t.role = 'therapist' AND p.role = 'participant'
ON CONFLICT DO NOTHING;
```

```sql
-- 065_client_invites.sql
CREATE TABLE client_invites (
  invite_id    SERIAL PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,          -- sha256 hex of the raw token
  therapist_id INTEGER NOT NULL REFERENCES users(userid) ON DELETE CASCADE,
  label        TEXT,                          -- therapist's note, e.g. client initials
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ,
  used_by      INTEGER REFERENCES users(userid) ON DELETE SET NULL
);
CREATE INDEX idx_client_invites_therapist ON client_invites(therapist_id);
```

## Interface contracts (agents build to these exactly)

### `src/server/db/caseload.queries.ts`  (agent A)
```ts
export async function assignClient(therapistId: number, clientId: number, assignedBy: number | null): Promise<void>;  // idempotent (ON CONFLICT DO NOTHING); throws CaseloadRoleError if therapistId is not role=therapist or clientId not role=participant
export async function unassignClient(therapistId: number, clientId: number): Promise<boolean>; // true if a row was deleted
export async function isAssigned(therapistId: number, clientId: number): Promise<boolean>;
export async function getCaseloadClientIds(therapistId: number): Promise<number[]>;
export async function listCaseload(therapistId: number): Promise<Array<{ userid: number; username: string; created_at: string; assigned_at: string }>>;
export async function listAllAssignments(): Promise<Array<{ therapist_id: number; therapist_username: string; client_id: number; client_username: string; assigned_at: string }>>;
export class CaseloadRoleError extends Error {}
```

### `src/server/middleware/caseload.ts`  (agent B)
```ts
// All three: demo + researcher pass through untouched; unauthenticated -> 401 (reuse requireAuth upstream).
export function requireClientAccess(paramName?: string): RequestHandler;
//   therapist -> 404 unless isAssigned(session.userId, Number(req.params[paramName ?? "userId"]))
export function requireSessionClientAccess(paramName?: string): RequestHandler;
//   resolves the therapy session's user_id via getSessionAccessInfo(req.params[paramName ?? "sessionId"]),
//   404 if session missing; therapist -> 404 unless assigned to that user_id; sessions with null user_id -> 404 for therapists
export async function therapistScopeId(req: Request): Promise<number | null>;
//   returns session.userId when role==='therapist', else null — the value handed to scoped list queries
export async function canAdminAccessSessionLive(role: string | undefined, adminUserId: number | undefined, sessionUserId: number | null): Promise<boolean>;
//   for socket-layer checks: researcher true; therapist -> isAssigned; others false
```

### Scoped list queries  (agent C — edits existing db modules, additive optional param only)
```ts
// sessions.queries.ts
getAllSessions(scopeTherapistId?: number | null)
// adminSessions.queries.ts — every list/count export gains the same trailing optional param
// crisis.queries.ts — list/count exports (all crisis, active crisis) gain the param
// users.queries.ts
getAllUsers(scopeTherapistId?: number | null)  // when set: participants in caseload only, plus the caller's own row
```
Scoping is `EXISTS (SELECT 1 FROM therapist_clients tc WHERE tc.therapist_id = $N AND tc.client_id = <user_id col>)`.
`undefined`/`null` scope = exactly today's SQL (byte-for-byte behavior for researchers).

### Routes  (agent D — edits admin route files + new caseload.routes.ts)
- Apply `requireClientAccess` to every `:userId` participant surface
  (participantProfile, insights risk-context, prep, userSessions).
- Apply `requireSessionClientAccess` to every `:sessionId` surface
  (sessions detail/transcript/end, crisis per-session, insights per-session,
  sideband).
- Thread `await therapistScopeId(req)` into every scoped list endpoint.
- New `src/server/routes/admin/caseload.routes.ts`:
  - `GET  /admin/api/caseload` — therapist: own caseload (listCaseload); researcher: listAllAssignments
  - `GET  /admin/api/caseload/therapists` — researcher-only: users with role=therapist
  - `POST /admin/api/caseload/:therapistId/:clientId` — researcher-only assign
  - `DELETE /admin/api/caseload/:therapistId/:clientId` — researcher-only unassign

### Invite flow  (agent E — new files only)
- `src/server/db/invites.queries.ts`: createInvite(therapistId, label, ttlHours=168) -> { rawToken, invite }; consumeInvite(rawToken) -> invite | null (single-use, unexpired, marks used); listInvites(therapistId).
- `src/server/routes/admin/invites.routes.ts`: therapist-only `POST /admin/api/caseload/invites` (returns the one-time link `/join/<rawToken>`), `GET /admin/api/caseload/invites` (own, with used/expired state).
- `src/server/routes/join.routes.ts` (public): `GET /join/:token` — minimal self-registration page (username+password) mirroring existing registration; `POST /join/:token` — validates+consumes invite, creates participant via createUser, auto-assigns to the inviting therapist via assignClient, logs them in.
- Tokens: 32 random bytes base64url, stored as sha256 hex only.

### Admin UI  (agent F — CaseloadView.tsx + AdminApp.tsx wiring)
- New "Caseload" NavItem in the People group, visible to therapist +
  researcher (not `researcherOnly`), `demoVisible: false` for MVP.
- `CaseloadView.tsx`: therapist mode = own client list + invite panel
  (create invite with label, copy link, see pending/used invites);
  researcher mode = assignment matrix (therapist picker, assign/unassign
  clients, powered by the caseload routes). react-feather icons, no emojis,
  match existing view idioms (useAdminFetch).

## Wiring done by the lead (not agents)
- `db/index.ts` barrel exports for caseload + invites queries.
- Router registration in `src/server/index.ts` (caseload + invites under the
  admin auth chain, `/join` public) and the Socket.io scoping patch using
  `canAdminAccessSessionLive`.
- Migration application (manual, per deploy convention), integration
  typecheck/test/lint, deploy.

## Out of scope (MVP)
- Multi-tenancy/orgs; therapist self-assign; billing; clinical consent copy
  (pilot gap #3); scoping aggregate analytics/evals; email delivery of
  invites (links are copy-paste).

## Test contract (agent-owned tests + integration)
- Every route agent ships tests in the existing `appAs(role)` supertest
  pattern; the load-bearing assertions: an unassigned therapist gets 404 on
  profile/session/crisis/prep/insights detail routes and filtered lists; a
  researcher sees everything; assignment CRUD is researcher-only; a consumed
  or expired invite is rejected; a fresh invite creates a participant
  assigned to the inviting therapist.

### 2026-10-23 follow-up (ai-therapist-278)

The last two loose clauses are closed: the export queries (`export.queries.ts`,
metadata / anonymized / aggregated / full exports) and the Socket.io
`admin:get-sideband-connections` handler now apply `ownerOrgScopeSql`, so
anonymous (IRB-custody) sessions reach only irb-study researchers on every
surface. `crisis.queries.getActiveCrisisSessions` (dead since the service took
over) was deleted.
