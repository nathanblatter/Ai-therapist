# Participant experience: opening contract, perception indicator, honest endings

Three participant-facing changes from the "delightful harness" PRD (P1, P2, P3). Each is behind its own
`system_config` switch, seeded **off** by migration 144, read fail-safe (only a literal `{"enabled": true}` is
on) and delivered to the browser by `GET /api/config/participant-experience`. With a switch off the participant
app is as it was. Turning one on changes what a study participant reads: the study owner's decision, per
environment.

| Switch | What it turns on |
| --- | --- |
| `opening_contract` | P1: one "How this works" screen before the first session |
| `perception_indicator` | P2: a constant indicator of what the assistant can hear |
| `honest_endings` | P3: one end screen per way a session can end |

All new participant wording is in `src/shared/participantWording.ts` (`listParticipantWording()` returns every
string). English only: the participant app has no translation layer.

## P1 Opening contract

- Shown between consent and the check-in, once per participant. It does not replace or change consent, and it
  gates nothing on the server: consent stays the only server-side gate on starting a session.
- Three blocks: what this is, what it will not do, when a person steps in. The third block was written against
  `docs/crisis.md` and says only what the code does: the study team is alerted, a person **may** make contact,
  and neither that nor a time is promised.
- The acknowledgement is recorded with its time, the wording version (`OPENING_CONTRACT_VERSION`) and a sha256
  of the exact text, in `opening_contract_acknowledgements` and on the browser's session
  (`services/openingContract.service.ts`). A test pins the version to the text's hash: changing the text
  without changing the version fails. A new version is shown to everyone once.
- If the record cannot be written (database down, migration 144 not applied) the participant is not held up;
  the answer says `recorded: false` and they are asked again on a later visit.
- Off in a clinical deployment (`deployment_mode`) whatever the switch says: the wording names a research study.
- The "How this works" link above the Start button re-opens it.

## P2 Perception indicator

- State comes from the real microphone `MediaStreamTrack` (`readyState`, `enabled`, `muted`, and its `mute` /
  `unmute` / `ended` events) and the real connection (the `RTCPeerConnection`'s `connectionState`, or the Grok
  socket's link state), never from the mic button's own state (`src/client/main/lib/perception.ts`).
- `enabled` has no change event, so the track is re-read every 400 ms while a session is on screen, and at once
  on a device change, a permission change and the tab coming back.
- A state that cannot be determined is "not confirmed, treat it as on", never "off".
- On typed chat it says "not in use" only once no microphone capture is open.
- Camera: the app has no camera code path and none was added. The indicator can render a camera state if a
  later prototype passes it one; nothing does.

## P3 Honest endings

### What is recorded (always, whatever the switch)

`session_endings` (migration 144) holds one row per ended session: `category` (`finished`, `handed_to_person`,
`paused_our_side`, or `unknown` when nobody could tell), the specific `reason`, who named it (`source`), whether
the session was at high risk when it ended (`safety_path`), and the `screen` the browser reported showing.

- Every server end path calls `recordServerEnding`. The participant end routes pass on the `cause` the browser
  named in the body of `POST /end` (`recordClientEnding`).
- The server decides where it knows better: a vendor termination it recorded itself replaces whatever the
  browser called it, and a session flagged at high risk ended on the safety path whatever the mechanical cause.
  The automatic high stamp on a recovery voice call is not counted by itself; the incident it continues is.
- Writes are bounded (1.5 s), never throw and tolerate the table not existing (nothing is recorded; reads answer
  `not_recorded`).

For staff and the session trace: `getSessionEnding(sessionId)` in `services/sessionEnding.service.ts` returns the
category, reason, source, `ended_by`, the raw server reason and browser cause, the screen shown, the session it
continued in, and whether it ended on a generic message.

**Sessions that ended on a generic message** are counted by `summarizeEndings(since, until)`: an ending shown
the old screen (`legacy`) whose cause that screen had no words for (a lost connection, a vendor close, a
monitoring loss, an end by staff, anything on the safety path). A session whose browser never reported a screen
is `unknown`, not `no`. This works with the switch off, which is how the number is known before turning it on.

### What is shown (switch on)

| Ending | Screen | Says |
| --- | --- | --- |
| Finished | "Session finished" | who or what ended it |
| Handed to a person | "The study team has been alerted" **only** when a page about the incident is recorded as delivered; otherwise "Support is available right now" and "We cannot confirm that anyone on the study team has seen an alert" | crisis lines, always; no promise of a reply |
| Paused because something failed | "This session stopped early because of a technical problem" | not caused by the participant; what was saved (from the server's count); how to continue; crisis lines |

A call that carries on in typed chat is a continuation, not an ending: `shared/textHandoff.ts` words it and
nothing here changes that.

### Every way a session can end

| Path | Recorded by | Reason | Category (not at high risk) |
| --- | --- | --- | --- |
| Participant presses End | browser cause | `participant_ended` | finished |
| Participant closes or leaves the page | browser beacon | `page_closed` | finished (nobody there to read a screen) |
| Time limit: voice | `sessionAutoTerminate.hardEnd` | `duration_limit` | finished |
| Time limit: typed chat | browser timer | `duration_limit` | finished |
| Model `end_session`, approved by the server | `serverEndSession` | `model_ended` | finished |
| Vendor content cut, conversation hands off to typed chat | server evidence (overrides the browser) | `vendor_cut_content` | paused; screen `continuation` |
| Vendor content cut, hand-off fails or is unavailable | server evidence | `vendor_cut_content` | paused; screen `recovery` (the recovery screen with crisis lines) |
| Vendor session ceiling | server evidence | `vendor_cut_expired` | paused |
| Vendor closes the call with no reason | browser cause | `vendor_closed` | paused |
| Browser's connection to the call fails | browser cause; Grok: also `client_disconnected` on the server | `connection_lost` | paused |
| Monitoring connection lost (GPT-Live sideband) | `serverEndSession` (`sideband_lost`) | `monitoring_lost` | paused |
| Grok upstream lost or unreachable | `serverEndSession` (`upstream_lost`, `upstream_unavailable`) | `voice_service_failed` | paused |
| Start fails after the session row exists (monitoring attach, no `session.started`, orphan release) | route or browser cause | `start_failed` | paused; the start-failed notice |
| Start fails before a session row exists (mint failure) | nothing to record against | none | the start-failed notice |
| Server restart or deploy (harness wave 4) | the server's own evidence, in two cases: the monitoring gap watch ended a GPT-Live call whose sideband was "not back after a server restart"; or the abandon sweep closed a session that was live before this server process started, has no message since, and was never seen by this process | `server_restarted` | paused (the existing sentence for a failure of our system). `detail.reported_reason` keeps what it would have been called. A Grok call that drops on a restart is still named by the browser (`connection_lost`); its row carries `detail.spanned_server_restart` |
| Any ending whose risk state could not be read, in a session where the crisis was known to this server process (it sent the high card) or to the browser (`crisisActive` on the end request: the high-risk signal arrived in THAT session, or in the one it continues; `client/main/lib/crisisSeen.ts`, voice and typed chat alike) | the server, at the write and again at the read | the reported reason | handed to a person (`safety_path` true, `detail.safety_path_from`). Unknown risk with nothing known anywhere stays unknown |
| No activity (the abandoned-session sweep) | `finalizeAbandonedSession` | `abandoned` | unknown: the sweep cannot tell a participant who left from a session orphaned by a failure |
| Study team ends it from the admin page | admin route | `admin_ended` | finished |
| Researcher's crisis wind-down | `serverEndSession` | `crisis_wind_down` | handed to a person |
| Account removed or changed mid-session | `serverEndSession` | `account_changed` | finished; the signed-out screen |
| Age-eligibility end | `minorSafeguard` | `eligibility_end` | finished |
| Typed hand-off chat returns to a voice call | browser cause | `continued_in_voice` | not an ending |

Any of these in a session at high risk is `handed_to_person`, except a continuation and a session that never
started.
