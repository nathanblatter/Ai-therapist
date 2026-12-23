// App.tsx has no test harness of its own (no DOM in this suite), so the
// switch-off guarantee for the harness PRD's participant changes (P1-P3) is
// pinned in two halves:
//   - participantExperience.test.ts: with every switch off,
//     participantSurfaces() equals SURFACES_AS_BEFORE;
//   - here: App.tsx takes every switch-dependent decision from that value
//     and from nowhere else, and each new piece of UI is mounted only under
//     its surface.
// This file reads the source. If it fails after an edit to App.tsx, a switch
// is being consulted some other way: route it through participantSurfaces().
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const mainDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(mainDir, 'components', 'App.tsx'), 'utf8');
/** App.tsx without its comments. */
const code = app.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const count = (needle: string | RegExp) =>
  typeof needle === 'string' ? code.split(needle).length - 1 : (code.match(needle) ?? []).length;

describe('App.tsx reads the switches only through participantSurfaces()', () => {
  it('the flags state is handed to participantSurfaces and read nowhere else', () => {
    expect(count('participantSurfaces(experience, contractStatus)')).toBe(1);
    expect(count(/\bexperience\b/g)).toBe(2); // its useState and that one call
    expect(count(/\bflags\.(perceptionIndicator|honestEndings)\b/g)).toBe(0);
    // The one direct read: whether to fetch the contract's status at all.
    expect(count('flags.openingContract')).toBe(1);
  });

  it('P1: the contract gate and the re-read link are under their surfaces', () => {
    expect(code).toMatch(/if \(!surfaces\.openingContractGate\) \{\s*setIsCheckInOpen\(true\);\s*return;\s*\}/);
    expect(code).toMatch(/!isSessionActive && surfaces\.howThisWorksLink && \(\s*<HowThisWorksLink/);
    expect(count('<HowThisWorksLink')).toBe(1);
    // The screen is opened only by the gate and by that link.
    expect(count("setContractMode('first')")).toBe(1);
    expect(count("setContractMode('reread')")).toBe(1);
  });

  // Review of PR 198, F1: a crisis seen in one session is never told about another.
  it('what an end request, the end screen and the page-close beacon say about a crisis is asked for THAT session', () => {
    expect(code).not.toMatch(/(endRequestBody|placeholderEnding|resolveEnding)\([^;]*crisisActiveRef/);
    expect(count('crisisSeenRef.current.seenIn(')).toBe(6);
    for (const id of ['endingSessionId', 'endedSessionId', 'sessionId', 'postSessionData.sessionId']) {
      expect(code).toContain(`crisisSeenRef.current.seenIn(${id})`);
    }
    // Set by both high-signal handlers, for the session the handler belongs to.
    expect(count('if (crisisEmergencyMarksCrisis(data)) crisisSeenRef.current.mark(chatSessionId);')).toBe(1);
    expect(count('crisisSeenRef.current.mark(')).toBe(2);
    // Passed on only by the three continuations: hand-off chat, recovery call, return to voice.
    expect(count('crisisSeenRef.current.carry(')).toBe(3);
    // A fresh typed chat starts clear.
    expect(code).toMatch(/async function startChatSession\([^)]*\) \{\s*crisisActiveRef\.current = false;/);
  });

  it('P2: the tracker runs only under its surface, and the indicator shows only what it returns', () => {
    expect(code).toMatch(/usePerception\(\{\s*enabled: surfaces\.perceptionIndicator,/);
    expect(count('usePerception(')).toBe(1);
    expect(count('<PerceptionIndicator snapshot={perception} />')).toBe(1);
    expect(count('<PerceptionIndicator')).toBe(1);
  });

  it('P3: the end header, the server lookup and the start-failed notice are under their surfaces', () => {
    expect(code).toMatch(/surfaces\.endingHeader \? \(\s*<SessionEndingHeader/);
    expect(count('<SessionEndingHeader')).toBe(1);
    // The server is asked how the session ended only with the switch on.
    expect(count('fetchSessionEnding(')).toBe(1);
    expect(code).toMatch(
      /const honest = surfacesRef\.current\.endingHeader;\s*if \(honest\) \{\s*ending = resolveEnding\(\s*await fetchSessionEnding\(/,
    );
    // Every setStartFailed(true) sits behind the surface.
    const sets = code.match(/.*setStartFailed\(true\).*/g) ?? [];
    expect(sets.length).toBe(2);
    for (const line of sets) expect(line).toContain('surfacesRef.current.startFailedNotice');
  });

  it('P3: every end toast the screens replace goes through legacyEndToast, which shows it while the switch is off', () => {
    expect(code).toMatch(
      /const legacyEndToast = [^;]*\{\s*if \(surfacesRef\.current\.legacyEndToasts\) toast\[kind\]\(message\);\s*\};/,
    );
    for (const phrase of [
      'The connection to your session was lost',
      'Your session has been remotely ended by',
      'Your session time has ended',
      'Your session has ended due to time limit',
    ]) {
      const uses = code.split(phrase).length - 1;
      expect(uses, phrase).toBeGreaterThan(0);
      // None of them is a bare toast call any more.
      expect(code).not.toMatch(new RegExp(`toast\\.(error|warning)\\(\\s*[\`'"]?[^)]{0,40}${phrase}`));
    }
  });

  it('P3: the Grok lost-connection notices (lib/grokSession.ts) reach the participant only the same way', () => {
    const grok = readFileSync(new URL('./grokSession.ts', import.meta.url), 'utf8');
    expect(grok.split('The connection to your session was lost').length - 1).toBe(2);
    expect(grok).not.toMatch(/toast/i); // the module shows nothing itself
    expect(count('lost.notice')).toBe(1);
    expect(count("legacyEndToast('error', lost.notice);")).toBe(1);
  });

  it('P3: the no-activity notice ends the session on screen only under its surface', () => {
    expect(code).toMatch(/return surfacesRef\.current\.endOnInactivitySweep && data\.reason === 'abandoned';/);
  });
});

// Changed on purpose by the video prototype (stage only, not part of the
// study; shared/videoPrototype.ts). This block used to pin "nothing in the
// participant app asks the browser for video". There is now exactly one place
// that does, lib/videoGrant.ts openCameraTrack(), and it can only run after
// the server said every lock holds and the participant said yes in the app.
// What is pinned now: it is the ONLY place, and App.tsx reaches it only
// through the grant controller, which exists only on a call the server said
// had video negotiated.
describe('the camera: one place, behind the server and the participant', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
  }
  const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const GRANT = join(mainDir, 'lib', 'videoGrant.ts');

  it('nothing in the participant app asks the browser for video, except openCameraTrack in lib/videoGrant.ts', () => {
    for (const file of sources(mainDir)) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/getDisplayMedia\(/);
      const calls = text.match(/getUserMedia\(\s*\{[\s\S]{0,400}?\}\s*\)/g) ?? [];
      if (file === GRANT) continue;
      for (const call of calls) expect(call, file).not.toMatch(/\bvideo\s*:\s*(?!false)/);
    }
    const grant = strip(readFileSync(GRANT, 'utf8'));
    expect(grant.match(/getUserMedia\(/g)?.length).toBe(1);
    // Video only: the call already has the microphone.
    expect(grant).toMatch(
      /getUserMedia\(\{\s*video: \{[^}]*\{[^}]*\}[^}]*\{[^}]*\}[^}]*\{[^}]*\}[^}]*\},\s*audio: false,\s*\}\)/,
    );
    expect(grant).toMatch(/export async function openCameraTrack\(\)/);
  });

  it('the perception code opens no media at all', () => {
    for (const name of ['lib/perception.ts', 'components/PerceptionIndicator.tsx', 'components/VideoGrantPanel.tsx']) {
      const text = readFileSync(join(mainDir, name), 'utf8').replace(/\/\/.*$/gm, '');
      expect(text).not.toMatch(/getUserMedia|enumerateDevices/);
    }
  });

  it('App.tsx never opens the camera itself: openCameraTrack is only handed to the controller', () => {
    expect(count('openCameraTrack')).toBe(2); // the import and the controller's dependency
    expect(code).toMatch(/createVideoGrantController\(\{\s*openCamera: openCameraTrack,/);
    expect(count('createVideoGrantController(')).toBe(1);
  });

  it('the controller exists only for a call the server said had video negotiated, and whose answer accepted it', () => {
    // Created in one place: at session.started, from pendingVideoRef, when the
    // transceiver's own direction says the vendor accepted video.
    expect(code).toMatch(
      /if \(pendingVideo && pendingVideo\.transceiver\.currentDirection === 'sendonly'\) \{\s*videoGrantRef\.current \?\?= createVideoGrantController\(/,
    );
    // pendingVideoRef is set only from the server's answer to the mint.
    const sets = code.match(/pendingVideoRef\.current =[^;]*;/g) ?? [];
    expect(sets.filter((s) => !/= null;$/.test(s))).toHaveLength(1);
    expect(code).toMatch(/pendingVideoRef\.current =\s*videoTransceiver && answer\.videoInput\s*\?/);
    // Everywhere else the controller is reached through `?.`: null, so nothing.
    const uses = code.match(/videoGrantRef\.current\S*/g) ?? [];
    expect(uses.length).toBeGreaterThan(10);
    for (const use of uses) {
      expect(use, use).toMatch(/^videoGrantRef\.current(\?\.|\.attach\(| \?\?=|$)/);
    }
  });

  it('the video line is added to the offer only when the server said the prototype is open for this page', () => {
    // App.tsx adds no transceiver itself: the one place is negotiateVideo in
    // lib/videoGrant.ts (exercised against a fake connection in
    // videoGrant.startPath.test.ts), and no other file in the app adds one.
    expect(count('addTransceiver(')).toBe(0);
    expect(count('negotiateVideo(')).toBe(1);
    expect(code).toMatch(
      /const videoTransceiver = negotiateVideo\(call\.pc, \{\s*serverSaidOpen: videoPrototypeRef\.current,\s*perceptionIndicator: surfacesRef\.current\.perceptionIndicator,\s*recovery,\s*resumeFromChat: resumeFromChat !== null,\s*withoutVideo,\s*\}\);/,
    );
    for (const file of sources(mainDir)) {
      const uses = strip(readFileSync(file, 'utf8')).match(/addTransceiver\(/g) ?? [];
      // The interface line and the one call, both inside negotiateVideo.
      expect(uses.length, file).toBe(file === GRANT ? 2 : 0);
    }
    // What the server said: read once, from the participant-experience answer
    // the page already fetched; after that it can only be withdrawn.
    const writes = code.match(/videoPrototypeRef\.current = [^;]*;/g) ?? [];
    expect(writes.sort()).toEqual([
      'videoPrototypeRef.current = false;',
      'videoPrototypeRef.current = false;',
      'videoPrototypeRef.current = false;',
      'videoPrototypeRef.current = videoPrototype;',
    ]);
    expect(code).toMatch(/useRef\(false\);\s*const videoGrantRef/);
    // No request is added to learn it.
    expect(count("fetch('/api/config/participant-experience'")).toBe(0);
    expect(count('fetchParticipantExperience(')).toBe(1);
    expect(code).not.toMatch(/video-grant|video-prototype/);
  });

  it('a start with video is tried again without it ONLY when the server said no vendor session exists', () => {
    // When the server's answer allows it is lib/liveStart.ts's to decide
    // (liveStart.test.ts); here is that App.tsx retries on that answer alone,
    // once, told whether this offer carried video.
    expect(code).toMatch(/\{ videoOffered: videoTransceiver !== null \},/);
    expect(code).toMatch(
      /if \(answer\.kind === 'retry_without_video'\) \{[\s\S]{0,200}videoPrototypeRef\.current = false;\s*abortStart\(true\);\s*return startRealtimeSession\(checkin, recovery, resumeFromChat, true\);\s*\}/,
    );
    expect(count('startRealtimeSession(checkin, recovery, resumeFromChat, true)')).toBe(1);
    expect(count('requestLiveSession(')).toBe(1);
    // Every other failed start with video stops asking for video, and is then
    // the ordinary start error.
    expect(code).toMatch(
      /if \(videoTransceiver && \(answer\.kind === 'refused' \|\| answer\.kind === 'failed'\)\) videoPrototypeRef\.current = false;\s*if \(answer\.kind === 'failed'\) throw answer\.error;/,
    );
  });

  it('every release path is wired', () => {
    const wired: Array<[string, RegExp]> = [
      [
        'exercise end, any way the overlay closes',
        /if \(!groundingOpen\) videoGrantRef\.current\?\.release\('exercise_end'\);/,
      ],
      ['decline', /onDecline=\{\(\) => videoGrantRef\.current\?\.decline\(\)\}/],
      ['Turn camera off', /onTurnOff=\{\(\) => videoGrantRef\.current\?\.release\('participant_stopped'\)\}/],
      [
        'any screen that takes precedence (crisis card, safety plan, recovery, hand-off, ending, other overlays)',
        /if \(videoYieldsTo\) videoGrantRef\.current\?\.release\(videoYieldsTo\);\s*\}, \[videoYieldsTo\]\);/,
      ],
      [
        'the resource card the model opens',
        /show_resource_card: async \(args: unknown\) => \{[^;]*;\s*videoGrantRef\.current\?\.release\('safety'\);\s*setToolUI\(/,
      ],
      [
        'the safety plan',
        /create_safety_plan: async \([^)]*\) => \{[^;]*;\s*videoGrantRef\.current\?\.release\('safety'\);\s*presentToolUI\(/,
      ],
      [
        'the socket to the server drops (the lease)',
        /socket\.on\('disconnect', \(\) => \{[^}]*videoGrantRef\.current\?\.linkLost\(\);/,
      ],
      [
        'crisis signal (high, medium, vendor stop)',
        /socket\.on\('session:crisis-emergency', \(data[^)]*\) => \{\s*videoGrantRef\.current\?\.release\('safety'\);/,
      ],
      [
        'the server ends the grant (a clinical steer)',
        /socket\.on\(VIDEO_GRANT_END_EVENT, \(data[^)]*\) => \{\s*videoGrantRef\.current\?\.release\(isVideoGrantReason\(data\?\.reason\) \? data\.reason : 'safety'\);/,
      ],
      [
        'vendor cut (takeover)',
        /moderationHandledRef\.current = true;\s*videoGrantRef\.current\?\.release\('vendor_cut'\);/,
      ],
      [
        'vendor close',
        /onClosed: \(\{ reason, usage \}\) => \{\s*videoGrantRef\.current\?\.release\(reason === 'content' \? 'vendor_cut' : 'call_end'\);/,
      ],
      [
        'vendor error (a stopped reply)',
        /onApiError: \(err\) => \{\s*videoGrantRef\.current\?\.release\('vendor_cut'\);/,
      ],
      [
        'call end',
        /videoGrantRef\.current\?\.detach\('call_end'\);\s*pendingVideoRef\.current = null;\s*isTearingDownRef\.current = true;/,
      ],
      ['a new call', /voiceBackendRef\.current = 'live';\s*videoGrantRef\.current\?\.detach\('call_end'\);/],
      ['tab hidden', /videoGrantRef\.current\?\.setHidden\(document\.visibilityState === 'hidden'\)/],
      ['page going away', /const onPageHide = \(\) => videoGrantRef\.current\?\.release\('tab_hidden'\);/],
      [
        'reconnect',
        /call\.pc\.addEventListener\('connectionstatechange', \(\) => \{\s*if \(liveCallRef\.current === call\) videoGrantRef\.current\?\.connectionChanged\(call\.pc\.connectionState\);/,
      ],
    ];
    for (const [name, pattern] of wired) expect(code, name).toMatch(pattern);
  });

  it('the safety releases come first in their handlers: the camera goes off before anything else is done', () => {
    // In each of these handlers the release is the first statement.
    expect(code).toMatch(/socket\.on\('session:crisis-emergency', \(data[^)]*\) => \{\s*videoGrantRef/);
    // The vendor's two: lib/liveEvents.ts calls these in the tick the event
    // arrives and before anything else (liveEvents.test.ts).
    expect(code).toMatch(/onApiError: \(err\) => \{\s*videoGrantRef/);
    expect(code).toMatch(/onClosed: \(\{ reason, usage \}\) => \{\s*videoGrantRef/);
    expect(code).toMatch(/message: createLiveEventRouter\(liveHandlers\(call, recovery, resumeFromChat\)\),/);
  });

  it('a vendor cut puts the crisis screen up in the same tick: nothing is awaited on the way', () => {
    const between = (start: string, end: string) => {
      const from = code.indexOf(start);
      expect(from, start).toBeGreaterThan(-1);
      const to = code.indexOf(end, from);
      expect(to, end).toBeGreaterThan(from);
      return code.slice(from, to);
    };
    const closed = between('onClosed: ({ reason, usage }) => {', 'onApiError: (err) => {');
    expect(closed).toMatch(
      /if \(closeDisposition\(reason, crisisActiveRef\.current\) === 'recover'\) \{\s*void moderationHandlerRef\.current\(liveSessionIdRef\.current, reason\);/,
    );
    expect(closed).not.toMatch(/await|\.then\(|setTimeout/);
    const takeover = between('async function handleModerationTermination(', 'setModerationRecovery(plan);');
    expect(takeover).not.toMatch(/await|\.then\(|setTimeout/);
    const stopped = between('onApiError: (err) => {', "setToolUI({ kind: 'resource', resourceType: 'all' });");
    expect(stopped).toMatch(/if \(isModerationStop\(err\)\) \{/);
    expect(stopped).not.toMatch(/await|\.then\(|setTimeout/);
  });

  it('a grant is offered only from the grounding exercise, and not while a crisis signal is up', () => {
    expect(count('.offer()')).toBe(1);
    expect(code).toMatch(
      /start_grounding_exercise: async \(\) => \{\s*setActiveExercise\(\{ type: 'grounding' \}\);\s*if \(!crisisActiveRef\.current && !openingCrisisRef\.current\) void videoGrantRef\.current\?\.offer\(\);/,
    );
  });

  it('the indicator is given a camera track only on a call that had video negotiated', () => {
    expect(code).toMatch(/cameraTrack: videoGrant\?\.attached \? videoGrant\.track : undefined,/);
    expect(count('<VideoGrantPanel')).toBe(1);
    expect(code).toMatch(/<VideoGrantPanel\s*grant=\{videoGrant\}\s*camera=\{perception\?\.camera \?\? null\}/);
  });

  it('the camera panel draws nothing while any other screen takes precedence, decided from the same state that draws those screens', () => {
    expect(code).toMatch(
      /const videoYieldsTo = videoGrantYieldsTo\(\{\s*toolKind: toolUI\?\.kind \?\? null,\s*moderationRecovery: moderationRecovery !== null,\s*postSession: postSessionData !== null \|\| isEndingSession,\s*statusBlock: studyStatusBlock !== null \|\| signedOutNotice !== null,\s*chat: sessionType === 'chat' \|\| handoff !== null,\s*\}\);/,
    );
    expect(code).toMatch(/<VideoGrantPanel[^>]*yielding=\{videoYieldsTo !== null\}/);
    // The screens it yields to are drawn from those same values.
    expect(code).toMatch(/<ToolOverlays\s*ui=\{toolUI\}/);
    expect(code).toMatch(/\{moderationRecovery && \(\s*<ModerationRecoveryScreen/);
  });

  it('the lease: renewals reach the controller, which is told whether the socket is up and waits for a paint before sending', () => {
    expect(code).toMatch(
      /socket\.on\(VIDEO_GRANT_LEASE_EVENT, \(data[^)]*\) => \{\s*videoGrantRef\.current\?\.leaseRenewed\(data\?\.sessionId\);/,
    );
    expect(code).toMatch(/linkUp: \(\) => socketRef\.current\?\.connected === true,/);
    expect(code).toMatch(
      /indicatorShown: \(\) =>\s*new Promise<void>\(\(resolve\) => requestAnimationFrame\(\(\) => requestAnimationFrame\(\(\) => resolve\(\)\)\)\),/,
    );
  });
});
