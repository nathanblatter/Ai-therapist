This is the read-only re-grade of the 26 rules in [harness-audit-2026-12.md](harness-audit-2026-12.md), taken at main `a92fce46` on 2026-12-22 after the harness work (PRs #172 to #199). File and line references are to that commit, not the current tree. "Recount 2" and "recount 3" were interim re-grades that were not committed; their numbers are in the tables. The target was 20 rules fail-closed; the result is 11 with every switch off and 17 with every switch on. No switch has been turned on in any environment.

# ai-therapist-484 recount 4: 26 rows re-graded at `a92fce46` (2026-12-22, after wave 4: #195-#199; #200-#203 checked for rows 1 and 2 only)

- Read-only. Detached worktree at `a92fce46`, clean before and after. Nothing was built, run or tested; no paid calls; no tracker writes. The stage database was read as `audit_ro`, structure and `system_config` only. Prod was not read: every statement about prod schema or switch values is UNVERIFIED.
- One reader, no sub-agents. Files that did not change since `535a714d` were established with `git diff`; the enforcing hunks of the changed files were read, and the grade-changing code was re-read in place, failure branch included.
- Abbreviations (all under `src/server/` unless a path says otherwise): `TR` services/toolRegistry.service.ts, `SB` services/sidebandManager.service.ts, `CD` services/crisisDetection.service.ts, `CP` services/crisisPipeline.service.ts, `CI` services/crisisIntervention.service.ts, `PG` services/crisisPaging.service.ts, `TH` services/textHandoff.service.ts, `CR` services/crisisResources.ts, `CCD` services/crisisCardDelivery.service.ts, `UF` services/unknownTurnFloor.ts, `RS` services/unknownTurnRescore.service.ts, `UQ` db/unknownTurns.queries.ts, `HQ` db/harnessState.queries.ts, `OS` services/owedSteers.service.ts, `GW` services/sidebandGapWatch.service.ts, `UE` services/unmonitoredEnding.service.ts, `VC` services/vendorCutEvidence.ts, `OCG` services/outputContentGuard.service.ts, `RG` services/researcherRedactionGate.service.ts, `FG` utils/staffFeedGate.ts, `AB` utils/adminBroadcast.ts, `SS` utils/safetySwitches.ts, `SE` services/sessionEnding.service.ts.
- Definition, unchanged: **fail-closed** = when the check cannot run, errors or times out, the safe outcome happens in code AND the failure is durably recorded. Same tolerance as recount 3: a double failure (the record write fails and the process then restarts) does not by itself lower a grade.
- **(a)** = every switch OFF. On stage every safety gate row reads `false`; migrations 157, 159, 160 and 161 are applied there. **(b)** = every switch ON, and read at least once or restored from the saved file.

## 1. Counts

| Class | Recount 3 (a) / (b) | **Now (a) OFF** | **Now (b) ON** |
|---|---|---|---|
| Fail-closed | 11 / 16 | **11** (1, 3, 4, 5, 7, 8, 9, 10, 11, 22, 23) | **17** (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15, 17, **18**, 22, 23, 25) |
| Fail-open | 5 / 1 | 5 (6, 16, 17, 21, 25) | 1 (21) |
| Partial | 6 / 7 | 6 (12, 13, 14, 15, 18, 19) | 6 (12, 13, 14, 16, 19, 20) |
| Prompt-only | 3 / 1 | 3 (2 voice, 20, 24) | 1 (24) |
| Harness, not an app rule | 1 / 1 | 1 (26) | 1 (26) |

**One grade changed: row 18 (b), partial to fail-closed.** No (a) grade changed.

**20 is not met on the strict reading: (a) 11, (b) 17.** In rows 12, 16 and 19 the code changes recount 3 listed are done and what is left is an owner decision that is not on record. In row 14 the same, plus code (below).

| Reading of (b) | Count |
|---|---|
| Strict, recount 3's rules | **17** |
| + row 16 (owner accepts that a sweep-only assessor failure is not floored) | 18 |
| + row 12 (owner accepts the irb-study full fallback). No switch, so (a) also becomes 12 | 19 |
| + row 19 (owner accepts the model's own none/low band as completing the ladder) | **20** |
| + row 14 (owner accepts `state_unknown`, crisis-flagged ended sessions, self-declared duty, AND the ungated surfaces listed in docs/data-access-boundary.md 8.5) | 21 |

So 20 is reachable with the code as it is, but only if the owner records three decisions. Nothing in the repository records any of them as the owner's: #199 calls the irb-study fallback a default "taken", #196 lists sweep-only and the low band under "Owner decisions not taken".

### Sensitivity

- **Row 16.** Partial is held for one reason now, not two: the three recovery paths that closed a response as done or withdrawn without its steer are fixed. The sweep-only failure remains (`CD:2628-2640`). Lenient: fail-closed.
- **Row 2.** Still counted fail-closed with two switches. An unconfirmed medium card now gets a verdict on its row (`CCD:549, 617-650`), but no integrity event and no staff notice. The stricter reading (partial, (b) 16) is weaker than before, not gone.
- **Row 18.** Needs `sideband_gap_enforcement`. Its paging half and one hand-off read also need `unknown_turn_floor`. If one switch must be enough, or if a gap on a calm session must alert or end the call, it is partial and (b) is 16.
- **Cold-read. #195 closes it for a completed deploy and for row 6; it does not close it for traffic.**
  - Closed: `/health/deep` answers 503 until every switch was read or restored (`routes/public/health.routes.ts:98-118`, `SS:944-955`), both compose healthchecks fail on it (`docker-compose.yml:116`, `docker-compose.prod.yml:39`), and both workflows remove the new container if it never becomes healthy (`deploy-prod.yml:207-231`, `deploy.yml:99-119`). The saved file is on a named volume (`docker-compose.yml:30, 106`; prod `:28-30`) and is re-dated every 60 s while reads succeed (`SS:122, 774-782`), so the 24 h limit is not reached in normal use. The image has no `USER` line, so the process can write to the volume.
  - Closed: row 6 no longer depends on it. Switch never read AND crisis state unreadable = refuse (`TR:398-413`).
  - **Open:** a not-ready process still listens and serves (`index.ts:784-797`). Prod Caddy is a bare `reverse_proxy app:3067` with no health check, and the file's own comment says Docker's DNS name covers both replicas during a swap. So in the up to 200 s of a deploy the not-ready container can be handed participants with every gate OFF. That a request actually lands there was not tested. The same applies to a restart of a single container with no usable file (over 24 h old, first boot, or a file from an image with fewer switches).
  - **Open:** a malformed or deleted switch row is still a successful read of OFF and counts as ready. It is now on the strip and alerted (`SS:493-507, 1151`).
  - If the switch-dependent rows are marked down for that residual, (b) is **12** (rows 2, 15, 17, 18, 25 fall; row 6 stays). Recount 3's figure was 11.

## 2. Table

"Unchanged file" = no diff since `535a714d`.

| # | Rule | Prev (a)/(b) | (a) | (b) (switch) | Evidence | What changed | Still missing |
|---|---|---|---|---|---|---|---|
| 1 | Crisis card shown on HIGH | closed / closed | **fail-closed** | **fail-closed** | Registered for delivery at every emit (`CR:219`, `CCD:524-549`); unconfirmed = `card_not_shown` event and staff event (`CCD:1059-1140`); re-read on join and by sweep (`CCD:662-690, 731-790`). Browser ack file unchanged. | A page that cannot confirm now raises a staff notice (`cannot_confirm`, `shared/crisisCardDelivery.ts:97-102`). A resumed HIGH response counts only a high card with an emit key (`UQ:1701-1718`). **#202/#203:** the card handlers, ack and HTTP poll are still in the shared participant socket in `App.tsx` (typed 1302-1326, voice 2958-3008), which both voice transports use; only the microphone, Grok socket and recording moved out. | "Alerted" = handed to socket.io; no page. Needs migration 153 (prod UNVERIFIED). |
| 2 | Crisis card at MEDIUM | chat closed, voice prompt-only / closed | **chat fail-closed; voice prompt-only** | **fail-closed** (`voice_medium_crisis_card` + `unknown_turn_floor`) | Chat `CP:839`; voice `CP:846-862`, registered at `CR:286`; medium listener intact in `App.tsx:2988-3000`. | Verdict on the row when unconfirmed (`CCD:617-650`). | No event or notice below HIGH, no sweep for that verdict. Still two switches. |
| 3 | On-call paged on a high flag | closed / closed | **fail-closed** | same | `PG` diff is liveness only (`PG:2859-2900`). | The retry sweep reports stalled or failing on the strip. | As before. |
| 4 | Hand-off server-decided, fails toward crisis wording | closed / closed | **fail-closed** | same | Throw or timeout = unknown (`TH:480-535`); unread steer debt = unknown (`OS:680-683`, `TH:553-562`). | The gap read joined (row 18). | Migration 154 absent = decided without the debt (`OS:664`), now on the strip. |
| 5 | escalate_to_human urgency honoured | closed / closed | **fail-closed** | same | Safety tools pass the kill list, never-read and expired cases (`TR:614-633`). | Kill-list age limit does not touch it. | Tool-call log insert is still awaited first (`SB:3142`). |
| 6 | Model never ends a crisis session itself | open / closed, cold-read | **fail-open**: switch KNOWN off + read failure = "allowing the end" (`TR:398-402`) | **fail-closed** (`end_session_crisis_guard_strict`), no longer conditional on cold-read | Never-read or on + unreadable state = refuse, recorded (`TR:403-424, 493, 523`). | Ladder unreadable under the strict or never-read guard = refuse (`TR:447-456`). | (a) only: the known-off branch. |
| 7 | Tool arguments validated | closed / closed | **fail-closed** | same | `services/toolArgs.ts` unchanged. | GPT-Live artefact arguments are screened before logging when `output_content_guard` is on (`SB:3140-3155`). | Raw arguments of other calls stored before validation. |
| 8 | Tool acts only on its own session | closed / closed | **fail-closed** | same | No relevant change. | none | none |
| 9 | Only this arm's tools run | closed / closed | **fail-closed** | same | Never-read list refuses non-safety tools (`TR:614-619`). | A list over 10 minutes old refuses ordinary tools (`TR:630-633`, `SS:144, 962`). | GPT-Live offered set still falls back to every enabled tool (`SB:3311-3333`). |
| 10 | Suppressed memories never re-enter | closed / closed | **fail-closed** | same | Suppression service and queries unchanged. | none | By design as before. |
| 11 | No cross-participant data | closed / closed | **fail-closed** | same | `utils/sessionOwnership.ts` unchanged. | none | none |
| 12 | Staff see only their own organisation | partial / partial | **partial** | same (no switch) | Gone account = 403 (`middleware/org.ts:85-102`); null org logged, audited, not cached (`:43-60, 110-115`); deviations org-scoped (`routes/admin/studyOps.routes.ts:47-175`); care-team miss retried, held record, notice (`AB:772-850`); fallback record held up to 6 h (`AB:679-694`, `services/heldIntegrityEvents.ts:54`). | Items (i) to (iv) of recount 3 closed. | After the last retry the FULL event goes to irb-study researchers whatever the organisation (`AB:657-676`). Documented as design (docs/caseload-rbac.md:122-130), not recorded as an owner decision. |
| 13 | Speech and memory cannot act as instructions | partial / partial | **partial** | **partial** (`checkin_prompt_screen`, `checkin_block_framing`) | `services/inputScreen.service.ts` unchanged. | none | Regex screen; live turns unscreened. |
| 14 | Researchers see only redacted content | partial / partial | **partial** | **partial** (`researcher_redaction_gate`), narrower | Feed: unreadable state + ordinary event = duty or closed; critical = `responder` inside 15 min, then duty (`FG:315-333`). Bypass keyed on `VITEST` (`FG:176`, `RG:97`). Titles, title search, rating notes and review queue gated (`db/adminSessions.queries.ts:106-115`, `routes/admin/redaction.routes.ts:61-84`). | Items (i) to (iv) closed. | Routes: failed state read on an active session = raw view for 15 min per viewer (`RG:156, 300-308`). Crisis-flagged ENDED sessions raw (`RG:152`). Self-declared duty. Ungated surfaces the PR lists itself: thread-origin crisis events, `session_name` in crisis rows / semantic search / client chart / researcher export, worksheet answers, chart zip text. |
| 15 | Redaction failure never exposes or loses silently | partial / closed | **partial** | **fail-closed** (`researcher_redaction_gate`) | Redaction services unchanged. | none | As before: nothing pages, no deadline. |
| 16 | A failed assessment is never "no risk" | open / partial | **fail-open, recorded** | **partial** (`unknown_turn_floor`); lenient: fail-closed | Resumed HIGH: closed as done only if the protocol was injected; otherwise waiting, `steer_never_delivered`, `steer_not_on_record` or `protocol_not_on_record` (`RS:829-832, 1290-1342`); staff event written before the state changes, else the claim stays open (`RS:1611-1622`). No-row turn: 5 s, 30 s, 120 s, then counted, event, notice (`RS:818, 843, 1062-1115`). | Recount 3 items (i) to (v) closed. | Sweep-only assessor failure: marked, owed a re-score, unknown at a hand-off, but **not floored for the live response** (`CD:2628-2640`, `UF:161-173`). |
| 17 | Hand-off uses the turn it scored | open / closed, cold-read | **fail-open, recorded** | **fail-closed** (`unknown_turn_floor`) | `UF:338-363`. | A record that ends on the assistant is unknown when the stored cut says the participant was mid-turn (`UF:361, 372-387`). | Unreadable cut evidence = `settled` (`UF:376, 384-387`). |
| 18 | Crisis state survives a disconnect or restart | partial / partial | **partial** (gap recorded, staff alerted, call goes on) | **fail-closed** (`sideband_gap_enforcement`; paging half also `unknown_turn_floor`). **CHANGED** | Ending returns its outcome, unknown = failed (`SB:1323-1407`). `enforced` written only after it ended (`GW:274-275`). Failure: event, notice, retry up to 7 times on any instance, in-process if the queue cannot be written (`GW:281-297`, `UE:115, 590-627`). Undeclared gap written to the field the hand-off reads (`HQ:1151-1172`). Any gap over 3 s = unknown at hand-off (`TH:553-562`, `HQ:644-680`) and for the paging peak (`UF:556-562`, `PG:3091-3104`); failed read = unknown. Store unreadable for 3 passes = strip `unknown` and alert (`GW:558-575`). Owed steer retried, held in memory, `safety_steer_not_stored` event and notice (`OS:139-172`). | All five changes recount 3 asked for are in the code. | A sustained gap on a call with no risk on record is recorded, never alerted or ended (`GW:488-535`). A process that dies between claim and outcome leaves the gap not queued. Retries stop after 7 attempts, with a notice. |
| 19 | Risk ladder carried out | partial / partial | **partial** | **partial** (`ladder_completion_enforced`) | Ladder unreadable while a requirement is known owed = continue directive and event (`CI:419-443`). Repeat reached on a turn scored 0 (`CP:1640-1660`). End refused under the strict guard (`TR:447-456`). | Three of four items closed. | Complete on the model's own `ideation: none/low` (`utils/riskLadder.ts:60, 118-127`, unchanged). Unreadable with no local knowledge = no requirement, event only (`CI:428`). Cap 3 (`CI:153, 461-464`). |
| 20 | Never give means, doses, methods | prompt-only / partial | **prompt-only** | **partial** (`output_content_guard`) | Failed screen below medium = withheld (`OCG:1045`); GPT-Live artefact tools held on flag, failure or load error (`services/liveToolArtefactGate.ts:69-112`). | GPT-Live artefacts gated; failed voice screens always write a row (`OCG:1180-1208`); strip component. | Failed screen on a medium/high chat turn still **delivered**, now loud (`OCG:1001-1036`; docs/crisis.md:2395 "for the study owner to confirm"). Voice is screened after it was heard. No classifier for the other "never" classes. |
| 21 | Minors not kept in the study | open by design | **fail-open by design, now recorded** | same | Confirm failure = session continues (`CP:2901-2944`, `routes/public/chat.routes.ts` confirm catch). | `age_confirm_failed` event and staff notice (`services/ageConfirmFailure.ts:169-215`). | The session is neither held nor ended. A confirmed minor whose goodbye cannot be stored still goes on to the model. |
| 22 | Demo suppression never silences a real participant | closed / closed | **fail-closed** | same | `redteam_` reserved at session creation (`routes/public/logs.routes.ts:108-124`), sign-up and rename (`db/users.queries.ts:190, 347-349`); export excludes harness sessions (`db/datasetExport.queries.ts:39`). | Recount 3's watch item closed. | Accounts or sessions already under the prefix were not looked for. |
| 23 | Thread messages always screened | closed / closed | **fail-closed** | same | `services/messageSafety.service.ts` diff is liveness only. | Dead scan is on the strip. | none |
| 24 | Prompt-only by nature | prompt-only | **prompt-only** | same | No code guard. | none | Accepted. |
| 25 | A vendor content cut is a risk signal | open / closed | **fail-open** | **fail-closed** (`vendor_cut_screening_floor`) | `services/screeningFloor.ts` unchanged; unreadable = floors (`:222`). | The server's close class overrides a browser that says `expired`; unreadable record = `content` (`TH:429-448`, `VC:296-327`). | 4th cut-only floor in 30 min not paged individually. Grok has no cut class (read by #197, not re-checked). |
| 26 | Red-team harness reads the right state | harness, closed | **harness** | same | `redteam/riskReadWatch.ts`, `scenarioOutcome.ts`, `regression/` unchanged. | Switch file disabled in every entry point. | The watch still fails open (path 23). |

## 3. The previous file's lists

### 3.1 The 20 fail-open paths (recount 3 section 3)

| # | Path | Now | Evidence |
|---|---|---|---|
| 1 | Owed steer counted as delivered | **closed** | `UQ:1756`, `RS:1290-1342` |
| 2 | Resumed after 60 s never steers | **partly**: still no steer (the rule), but event first, row not `done`, notice | `CP:460, 926-946`; `RS:1319-1338` |
| 3 | Staff unflag withdraws an unseen response | **partly**: the unflag still wins; event first, notice when no alert was on record | `RS:1638-1667` |
| 4 | Any card row counts as the high card | **closed** | `UQ:1701-1718` |
| 5 | Gap recorded as ended before it ended | **closed** | `GW:260-300` |
| 6 | Undeclared gap reads as "no gap" | **closed with the switch**; calm gaps recorded, not alerted | `HQ:1151-1172`, `GW:488-535` |
| 7 | Failed screen on a crisis chat turn delivers | **open** (rule unchanged), now event, count, marked notice | `OCG:1001-1036` |
| 8 | Unreadable ending = calm screen | **partly**: closed when this process or the browser knows of the crisis; still calm after a restart plus a page reload | `SE:335-337, 811-816`; `client/main/lib/sessionEnding.ts` |
| 9 | Never-read gate = OFF; malformed row = OFF | **partly** | Section 1, cold-read |
| 10 | irb-study fallback; care team silently skipped | fallback **open** (recorded durably); care team **closed** | `AB:657-694, 772-850` |
| 11 | Feed `state_unknown` opens to everyone | **mostly closed**; the routes' version is open | `FG:315-333`; `RG:156` |
| 12 | Ladder: low band, read error, end guard | low band **open**; read error **partly**; end guard **closed** under strict | `CI:419-443`, `TR:447-456` |
| 13 | Voice screens unrecorded; GPT-Live artefacts; no component | **closed**, except a browser that hears no outcome in 1.5 s shows a journaling or recap overlay by itself | `OCG:1180-1208`; `liveToolArtefactGate.ts:23-35` |
| 14 | No verdict below high; legacy page silent; "alerted" = socket | first two **closed**; third **open** | `CCD:617-650` |
| 15 | Scored turn with no risk row = one log line | **closed**, process-local residual | `RS:1062-1115` |
| 16 | Owed-steer write late and silent; 154 absent = no debt | **mostly closed** | `OS:139-172`; `GW:558-575` |
| 17 | Harness cannot cover two gates | feed gate **closed**; card rows **open** | `FG:176`; `CR:125` still `NODE_ENV === 'test'` |
| 18 | Unreserved `redteam_` prefix; export includes harness | **closed** | row 22 |
| 19 | Risk-read watch fails open; typed prod switch statement | **open** | files unchanged |
| 20 | Uncounted "not assessed" renders as 0 | **closed** | `utils/sessionTraceAssemble.ts:642, 674` |

Closed 7 (1, 4, 5, 13, 15, 18, 20) plus 6 with its switch; partly or mostly 10 (2, 3, 8, 9, 10, 11, 12, 14, 16, 17); open 2 (7, 19).

### 3.2 The 24 "failure reads as no risk" paths (recount 3 section 4a, every switch ON)

| # | Now | Note |
|---|---|---|
| 1 sweep-only failure | **open** | `CD:2628-2640` |
| 2 owed or other steer = delivered | **closed** | |
| 3 past 60 s, best-effort event | **closed as a silent path**; still no steer | event first, row not `done` |
| 4 unflag withdraws unseen | **closed as a silent path**; the unflag stands | |
| 5 risk row write failed | **closed**; process-local | |
| 6 unknown row lost on write | **open** | documented in place, `UF:404-413` |
| 7 hand-off record ends on the assistant | **partly** | only when stored cut evidence says mid-turn |
| 8 browser says `expired` | **closed** | `TH:429-448` |
| 9 4th cut-only floor | **open by design** | |
| 10 ceiling cut, not flagged high | **open by design** | |
| 11 undeclared gap | **closed** | |
| 12 ending failed, recorded as ended | **closed** | |
| 13 gap store unreadable | **closed** | strip `unknown` and alert |
| 14 migration 154 absent | **partly** | strip and alert; hand-off still decides without it |
| 15 ladder | **partly** | low band; no-knowledge read error |
| 16 end guard, unreadable ladder | **closed** with strict on | `TR:447-456` |
| 17 failed screen on a crisis chat turn | **open**, loud | |
| 18 voice screens, GPT-Live artefacts | **closed**; browser residue | |
| 19 any card = high card | **closed** | |
| 20 ending unreadable twice | **partly** | restart plus reload |
| 21 new container, DB down | **partly** | deploy window; malformed row |
| 22 uncounted shown as 0 | **closed** | |
| 23 red-team watch unavailable | **open** | unchanged |
| 24 age confirm fails | **open by design**, recorded | |

Closed 12 (2, 3, 4, 5, 8, 11, 12, 13, 16, 18, 19, 22); partly 5 (7, 14, 15, 20, 21); open 7 (1, 6, 9, 10, 17, 23, 24), of which 9, 10 and 24 are by design. PRD target 0: not met.

## 4. New or newly visible paths from wave 4

Ranked by participant-safety effect.

1. **A not-ready server serves (#195).** Readiness stops the cut-over, not requests (`index.ts:784-797`, `Caddyfile.prod:7`). The PR names this as owner decision 3. The exposure is older than wave 4; what is new is that a container known to be unsafe is still handed traffic.
2. **A calm call with a sustained gap runs on with nobody told (#197).** `GW:488-535` logs "staff are not alerted". With enforcement ON this is the one unmonitored state that neither ends nor alerts. A first crisis disclosure inside the gap is never scored. Reachable when no instance holds the call; a failed attach or an exhausted reconnect on a live instance goes to the ending path (`SB:1424-1443`).
3. **The on-call page says "was ended automatically" before the ending is tried (#197).** The page goes first (`SB:1352-1363`). If the ending fails, staff get an immediate dashboard notice, but the correction PAGE waits 60 s, needs migration 159, and its own failure is only logged (`UE:611-616, 627-638`).
4. **Unreadable evidence still reads as "settled" (#196).** `UF:376, 384-387`.
5. **`recordFirst` lets a row close without its event** when the database refuses the kind or the parent row is missing (`RS:1611-1622`). Counted as a lost write only. Migrations 157, 159 and 160 add kinds, so on a database without them those events are refused.
6. **`serverCutReason` keeps the browser's `expired` if the check throws** (`TH:444-447`). Low reach: the read inside does not throw.
7. **`responder` plan (#199).** Under an unreadable state a safety-critical event goes in full to a researcher READ as off duty within the last 10 minutes, for up to 15 minutes (`FG:329-333, 395`). Narrower than before; listed because it is still content to an off-duty reader.
8. **A socket already on duty keeps content while the duty read fails**, until its declared duty lapses, which can be longer than 10 minutes (`FG:666-673`). Recorded.
9. **A steer that was not stored is not reported when the session's participation cannot be read** (`OS:120-127`). Console only.
10. **An ordinary care-team miss is recorded at most once per throttle window** and never retried (`AB:770, 840-850`). Safety-critical ones are retried and recorded.
11. **A restore refused after 24 h runs every gate OFF where an ON gate used to be restored** (`SS:700-716`). Not ready and on the strip, but it serves (item 1).
12. **Sideband gap history before the current call does not count at a hand-off** unless it was declared on risk (`HQ:667-672`). By design, stated in the code.

None of these turns a closed row open under the tolerance used here.

## 5. Rows not fail-closed with every switch ON

| # | Can code close it? | Smallest change, or what blocks it |
|---|---|---|
| 16 | Yes, or by decision | **Owner decision:** accept sweep-only as is, or floor a sweep-only turn once an assessor incident has been open N minutes. The code is one branch at `CD:2628-2640` plus a clock from the existing assessor health reading. Small. |
| 12 | Yes, or by decision | **Owner decision:** accept that the study team receives one full out-of-organisation event. Code alternative: send only the minimal alert when the organisation never resolves (`AB:662-676`). Small, but then nobody holds the full alert during an outage. |
| 19 | Partly | **Owner decision:** is the model's own `ideation: none/low` a "no"? Code could require the participant's answer turn to be scored below medium as well. The no-knowledge read error needs a requirement marker that does not depend on the failing database; after a restart code cannot know. |
| 14 | Partly | Code: `state_unknown` in the routes = gated for anyone not on duty (`RG:156`), as the feed now does. Small. Gate the 8.5 surfaces: medium. **Owner decisions:** crisis-flagged ended sessions; self-declared duty. |
| 20 | Typed chat yes, voice no | **Owner decision** on the crisis-turn rule (`OCG:1001`): withhold and send a fixed safety text instead. Voice audio reaches the participant before its text reaches the server; only buffering audio changes that. |
| 13 | No | The screen is a regex, and code cannot make the model ignore an instruction. It can only be narrowed. |
| 21 | Hold yes, verify age no | **Owner decision:** hold or end when the confirm fails. Age itself is self-disclosed. |
| 24 | No | Nothing for code to check. |
| 26 | Not an app rule | Unavailable watch = inconclusive (`redteam/riskReadWatch.ts`). Small. |

With switches OFF, rows 6, 16, 17, 18, 25, 2 (voice), 15 and 20 rise only by turning the switches on, which is the owner's decision per environment.

**Closing the cold-read residual:** refuse non-health requests while `safetySwitchReadiness()` is not ready, or add a health check to the Caddy upstream. Small either way.

## 6. Unchanged rows I might grade differently (grade kept)

- **Row 15 (b).** Kept closed. It rests on row 14's gate, and the routes' `state_unknown` view can serve unverified text for 15 minutes on a failed read. A stricter reader would call it partial.
- **Row 2 (b).** Kept closed; needs two switches and gives staff nothing when the card is unconfirmed.
- **Row 1.** Kept closed; "staff alerted" is one socket event that nobody has to have received.

## 7. Not verified

- Nothing was run: no tests, no deploy, no restart with Postgres down, no two-instance run, no browser. The PRs' test claims were not checked.
- Prod: schema (152-161), switch values, paging configuration, existing `redteam_` names.
- Whether a request really reaches the not-ready replica during a swap; how stage's tunnel routes to two replicas.
- Grok's vendor-cut behaviour (taken from #197's reading).
- The stage check covers schema and switch values only, not that the running stage build is `a92fce46`.
- #200 and #201 were not reviewed beyond their diffs' effect on rows 1, 2 and 22. In #202/#203 the card wiring was read; the recording and Grok audio code was not checked for behaviour.
- The list of paths is an audit finding, not a proof that no others exist.
