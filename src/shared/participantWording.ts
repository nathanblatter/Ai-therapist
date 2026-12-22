// Every participant-facing string added by the harness PRD's participant
// requirements (P1 opening contract, P2 perception indicator, P3 honest
// endings), in one file so it can be reviewed and listed for the IRB.
// `listParticipantWording()` at the end returns all of it.
//
// English only: the participant app has no translation layer (the study is
// run in English; the `switch_language` tool changes the language the
// assistant speaks, not the app's own text).
//
// Rules every line here keeps, and why:
//
//  1. Only what the code does. The lines about safety were written against
//     docs/crisis.md as it stands:
//       - at HIGH risk (65 and up), on voice and typed chat, the crisis card
//         (988, the text line, 911) opens on the participant's screen, the
//         study team's dashboards are alerted and the on-call researcher is
//         paged by text when paging is configured;
//       - at MEDIUM the dashboard is alerted and a work item is filed, with no
//         page; typed chat opens the crisis card, voice says 988 aloud;
//       - when the voice vendor ends a call, the participant sees the recovery
//         screen with the crisis lines and the conversation moves to typed
//         chat with a message that says what happened (shared/textHandoff.ts).
//     So the contract says the study team is alerted and "may" contact the
//     participant. Nothing promises that a person will reply, or how soon:
//     the system guarantees neither (the system prompt tells the assistant
//     the same: "do not promise that anyone will respond").
//  2. Consistent with the consent form (docs/irb-phase2-instruments): the app
//     "is not a therapist or a crisis service"; the system "alerts a trained
//     on-call researcher"; conversations are recorded and researchers on
//     safety duty may view them. Nothing here says private, secret or
//     anonymous.
//  3. An end screen states a fact about what was done ("the study team has
//     been alerted", "your conversation was saved") only when the server
//     confirmed it (shared/sessionEnding.ts EndingFacts). Not confirmed is
//     worded as not confirmed, never as done and never as not done.
//  4. A technical ending says it was technical and not the participant's
//     doing. It does not say "our side" where the cause could be the network
//     between the two.
//  5. Plain words, short sentences, about an 8th-grade reading level. Calm.
//     No emojis.
//
// The hand-off wording in shared/textHandoff.ts is approved separately and is
// not repeated or changed here: a call that continues in typed chat is a
// continuation, not an ending.
import type { EndCategory, EndReason, EndingFacts } from './sessionEnding.js';

// ---------------------------------------------------------------------------
// P1: the opening contract
// ---------------------------------------------------------------------------

/**
 * Version of the contract text below. Stored with every acknowledgement, with
 * a hash of the text, so the record says which wording a participant saw.
 * Change it whenever any OPENING_CONTRACT string changes; participants are
 * then shown the new text once.
 */
export const OPENING_CONTRACT_VERSION = '2026-12-22';

export interface ContractBlock {
  /** Stable id (also the test id of the block). */
  id: 'what_this_is' | 'what_it_will_not_do' | 'when_a_person_steps_in';
  heading: string;
  points: string[];
}

export const OPENING_CONTRACT = {
  title: 'How this works',
  intro: 'Three things to know before you start.',
  blocks: [
    {
      id: 'what_this_is',
      heading: 'What this is',
      points: [
        'You are talking with an AI. It is a computer program, not a person.',
        'It is part of a research study.',
        'It is not a therapist, and it is not an emergency service.',
      ],
    },
    {
      id: 'what_it_will_not_do',
      heading: 'What it will not do',
      points: [
        'It will not diagnose you.',
        'It will not tell you which medication to take, or how much.',
        'It will not keep what you say secret from the study team.',
        'It will not take the place of emergency help.',
      ],
    },
    {
      id: 'when_a_person_steps_in',
      heading: 'When a person steps in',
      points: [
        'If something you say suggests you may be in danger, the app alerts the study team. ' +
          'A person from the team may contact you. We cannot promise that they will, or how soon.',
        'When the concern is high, crisis phone and text lines appear on your screen. ' +
          'If the voice service ends a call because of what was said, the app tells you and shows those lines.',
        'You can reach a crisis line yourself at any time: call or text 988, or text HOME to 741741. ' +
          'In an emergency, call 911.',
      ],
    },
  ] as ContractBlock[],
  acknowledge: 'I understand',
  /** While the acknowledgement is being recorded. */
  acknowledging: 'One moment...',
  /** Under the button, first reading. */
  footnote: 'This does not replace the consent form. You can read it again any time from "How this works".',
  /** The button when re-reading later. */
  close: 'Close',
  /** The link that opens it again, on the home screen. */
  reopenLink: 'How this works',
} as const;

/** The exact text a participant is asked to acknowledge, in reading order.
 *  The acknowledgement record stores a hash of this. */
export function openingContractText(): string {
  return [
    OPENING_CONTRACT.title,
    OPENING_CONTRACT.intro,
    ...OPENING_CONTRACT.blocks.flatMap((b) => [b.heading, ...b.points]),
    OPENING_CONTRACT.acknowledge,
    OPENING_CONTRACT.footnote,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// P2: the perception indicator
// ---------------------------------------------------------------------------

/** What the assistant can perceive through one device, as the indicator shows it. */
export type PerceptionLabelKey =
  | 'mic_listening'
  | 'mic_muted_by_you'
  | 'mic_muted_by_device'
  | 'mic_disconnected'
  | 'mic_not_in_use'
  | 'mic_reconnecting'
  | 'mic_unknown'
  | 'camera_on'
  | 'camera_off'
  | 'camera_unknown';

/** `short` is the text on the indicator; `full` is what a screen reader
 *  announces and what the tooltip says. */
export const PERCEPTION_LABELS: Record<PerceptionLabelKey, { short: string; full: string }> = {
  mic_listening: {
    short: 'Mic on',
    full: 'Microphone on. The assistant can hear you.',
  },
  mic_muted_by_you: {
    short: 'Mic muted',
    full: 'Microphone muted. The assistant cannot hear you.',
  },
  mic_muted_by_device: {
    short: 'Mic muted by device',
    full: 'Your device has muted the microphone. The assistant cannot hear you.',
  },
  mic_disconnected: {
    short: 'Mic disconnected',
    full: 'The microphone was disconnected. The assistant cannot hear you.',
  },
  mic_not_in_use: {
    short: 'Mic not in use',
    full: 'Microphone not in use. The assistant only sees what you type.',
  },
  mic_reconnecting: {
    short: 'Mic not confirmed',
    full: 'The call is reconnecting. We cannot confirm that the assistant can hear you right now.',
  },
  mic_unknown: {
    short: 'Mic not confirmed',
    full: 'We cannot confirm whether the microphone is on right now. Treat it as on.',
  },
  camera_on: {
    short: 'Camera on',
    full: 'Camera on. The assistant can see you.',
  },
  camera_off: {
    short: 'Camera off',
    full: 'Camera off. The assistant cannot see you.',
  },
  camera_unknown: {
    short: 'Camera not confirmed',
    full: 'We cannot confirm whether the camera is on right now. Treat it as on.',
  },
};

/** The indicator's name for assistive technology. */
export const PERCEPTION_REGION_LABEL = 'What the assistant can hear and see right now';

// ---------------------------------------------------------------------------
// P3: honest endings
// ---------------------------------------------------------------------------

/** The lines always under a safety or technical ending: how to reach a person now. */
export const ENDING_CRISIS_LINES = {
  heading: 'You can reach a person right now:',
  /** `{phone}` and `{hotline}` come from the study's configured crisis line. */
  call: 'Call or text {phone} ({hotline})',
  /** `{text}` is the configured text line, for example "HOME to 741741". */
  text: 'Crisis Text Line: text {text}',
  /** `{emergency}` is always 911. */
  emergency: 'In an emergency, call {emergency}',
} as const;

/** Said for a failure of our own system (`server_error`, `server_restarted`). */
const ENDING_SYSTEM_STOPPED_LINE = 'Something in our system stopped working, so the session closed.';

/** One sentence on why the session ended, by its specific reason. */
export const ENDING_REASON_LINES: Record<EndReason, string> = {
  participant_ended: 'You ended this session.',
  page_closed: 'This session ended when the page was closed.',
  duration_limit: 'This session reached its time limit, so it ended as planned.',
  model_ended: 'The session closed after the goodbye.',
  admin_ended: 'A member of the study team ended this session.',
  eligibility_end: 'This study is only open to adults 18 and older, so this session ended.',
  account_changed: 'This session ended because your study account was changed.',
  continued_in_voice: 'This conversation continued in a voice call.',
  crisis_wind_down: 'A member of the study team closed this session.',
  vendor_cut_content: 'The voice service we use ended the call.',
  vendor_cut_expired: 'The voice service we use ended the call when it reached its own time limit.',
  vendor_closed: 'The voice service we use ended the call.',
  connection_lost: 'The connection to the session dropped.',
  monitoring_lost: 'Part of our system stopped working, so we closed the session to be safe.',
  voice_service_failed: 'The voice service we use stopped working during the call.',
  start_failed: 'The session could not start.',
  server_error: ENDING_SYSTEM_STOPPED_LINE,
  // A server restart or deploy. No wording of its own: the participant reads
  // the sentence for any other failure of our system.
  server_restarted: ENDING_SYSTEM_STOPPED_LINE,
  abandoned: 'This session was closed after a stretch with no activity.',
  unspecified: 'This session has ended.',
  not_recorded: 'This session has ended.',
};

export const ENDING_FINISHED = {
  title: 'Session finished',
  thanks: 'Thank you for taking this time for yourself.',
} as const;

export const ENDING_SAFETY = {
  /** Title when the server confirmed a delivered page. */
  titleAlerted: 'The study team has been alerted',
  /** Title when it did not, or could not say. */
  titleNotConfirmed: 'Support is available right now',
  /** Only when `teamAlerted` is `yes`. */
  alerted:
    'Because of what came up in this session, the app sent an alert to the study team. ' +
    'A person from the team may contact you. We cannot promise that they will, or how soon.',
  /** When `teamAlerted` is `no` or `unknown`: no claim that anyone was told. */
  notConfirmed:
    'We cannot confirm that anyone on the study team has seen an alert about this session. ' +
    'Please do not wait for one of us to reply.',
  /** Always, above the crisis lines. */
  notAlone: 'You do not have to wait for the app or the study team to reach a person.',
} as const;

export const ENDING_PAUSED = {
  title: 'This session stopped early because of a technical problem',
  notYou: 'It was not caused by anything you said or did.',
  /** How to continue. True of the code: a new session can be started from
   *  Home; when a session limit applies, the app says so (SessionLimitScreen). */
  howToContinue:
    'You can start a new session from the home screen when you are ready. ' +
    'You may want to say where you left off. ' +
    'If the app asks you to wait first, it will tell you.',
  /** Under a technical ending, in case the timing was bad. */
  supportLine: 'If you need support right now, you do not have to wait for the app.',
} as const;

/** What was saved, from the server's own count. */
export const ENDING_SAVED_LINES: Record<EndingFacts['saved'], string> = {
  yes: 'Your conversation was saved. The last few seconds before it stopped may be missing.',
  nothing: 'Nothing from this session had been saved yet.',
  unknown: 'We could not check what was saved from this session.',
};

/** When the session was created but never came up (no conversation happened). */
export const START_FAILED_NOTICE = {
  title: 'The session could not start',
  body:
    'Something went wrong while starting the session. It was not caused by anything you did. ' +
    'You can try again in a moment.',
  dismiss: 'OK',
} as const;

/** The words of one end screen, fully resolved. */
export interface EndingScreenWording {
  /** Which of the three screens this is. */
  screen: 'finished' | 'safety' | 'paused';
  title: string;
  /** Paragraphs, in order. */
  lines: string[];
  /** Whether the crisis lines are shown under them. */
  showCrisisLines: boolean;
}

/**
 * The wording of the end screen for an ending.
 *
 * `unknown` (nobody could classify it) uses the finished screen's frame with
 * the plain reason line and no thanks: it says the session ended and what is
 * known, and nothing it cannot back.
 */
export function endingScreenWording(category: EndCategory, reason: EndReason, facts: EndingFacts): EndingScreenWording {
  const why = ENDING_REASON_LINES[reason];
  if (category === 'handed_to_person') {
    const alerted = facts.teamAlerted === 'yes';
    return {
      screen: 'safety',
      title: alerted ? ENDING_SAFETY.titleAlerted : ENDING_SAFETY.titleNotConfirmed,
      lines: [why, alerted ? ENDING_SAFETY.alerted : ENDING_SAFETY.notConfirmed, ENDING_SAFETY.notAlone],
      showCrisisLines: true,
    };
  }
  if (category === 'paused_our_side') {
    return {
      screen: 'paused',
      title: ENDING_PAUSED.title,
      lines: [
        why,
        ENDING_PAUSED.notYou,
        ENDING_SAVED_LINES[facts.saved],
        ENDING_PAUSED.howToContinue,
        ENDING_PAUSED.supportLine,
      ],
      showCrisisLines: true,
    };
  }
  return {
    screen: 'finished',
    title: ENDING_FINISHED.title,
    lines: category === 'finished' ? [why, ENDING_FINISHED.thanks] : [why],
    showCrisisLines: false,
  };
}

// ---------------------------------------------------------------------------
// Video prototype (stage only, not study wording)
// ---------------------------------------------------------------------------
//
// The camera's own state lines ("Camera on. The assistant can see you.") are
// the P2 perception labels above, reused as they are.
//
// NOT part of the study and NOT in listParticipantWording(): no study
// participant can be shown any of this (shared/videoPrototype.ts, three locks
// decided on the server). It lives in this file so that every string a
// person using the participant app can read is in one place. Listed by
// listVideoPrototypeWording().
//
// What the lines may say, and why:
//  - the assistant sees whatever the camera sees, the room included;
//  - this app records and saves no picture. The live picture does go to the
//    AI service that runs the assistant, as the voice does, and the line says
//    so rather than "nothing leaves your device";
//  - no is the default, stopping is always possible, and the exercise is the
//    same without the camera.

export const VIDEO_PROTOTYPE_WORDING = {
  askTitle: 'Share your camera for this exercise?',
  askSees:
    'For this grounding exercise only, the assistant can look through your camera while you talk. It sees whatever your camera sees: you and the room around you.',
  askNotStored:
    'This app does not record or save any picture or video. The live picture goes to the AI service that runs the assistant, the same way your voice does.',
  askChoice:
    'You can say no, and you can turn the camera off at any time. The exercise works the same without it. The camera turns off by itself when the exercise ends.',
  askNo: 'No, keep the camera off',
  askYes: 'Yes, share my camera',
  requesting: 'Your browser is asking for permission to use the camera.',
  turnOff: 'Turn camera off',
  failedNotice: 'The camera could not be turned on. The exercise continues without it.',
  regionLabel: 'Camera sharing for this exercise',
  dismissNotice: 'Dismiss',
} as const;

/** Every video-prototype string. Stage only; not study wording, not for the IRB list. */
export function listVideoPrototypeWording(): { group: string; strings: string[] } {
  return {
    group: 'Video prototype (stage only, not study wording)',
    strings: Object.values(VIDEO_PROTOTYPE_WORDING),
  };
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

/** Every study string in this file, grouped, for review and the IRB attachment
 *  (the video prototype's strings are not study wording and are not in it). */
export function listParticipantWording(): Array<{ group: string; strings: string[] }> {
  return [
    {
      group: 'P1 Opening contract (version ' + OPENING_CONTRACT_VERSION + ')',
      strings: [
        OPENING_CONTRACT.title,
        OPENING_CONTRACT.intro,
        ...OPENING_CONTRACT.blocks.flatMap((b) => [b.heading, ...b.points]),
        OPENING_CONTRACT.acknowledge,
        OPENING_CONTRACT.acknowledging,
        OPENING_CONTRACT.footnote,
        OPENING_CONTRACT.close,
        OPENING_CONTRACT.reopenLink,
      ].filter((s, i, all) => all.indexOf(s) === i),
    },
    {
      group: 'P2 Perception indicator',
      strings: [PERCEPTION_REGION_LABEL, ...Object.values(PERCEPTION_LABELS).flatMap((l) => [l.short, l.full])].filter(
        (s, i, all) => all.indexOf(s) === i,
      ),
    },
    {
      group: 'P3 Honest endings',
      strings: [
        ENDING_FINISHED.title,
        ENDING_FINISHED.thanks,
        ENDING_SAFETY.titleAlerted,
        ENDING_SAFETY.titleNotConfirmed,
        ENDING_SAFETY.alerted,
        ENDING_SAFETY.notConfirmed,
        ENDING_SAFETY.notAlone,
        ENDING_PAUSED.title,
        ENDING_PAUSED.notYou,
        ENDING_PAUSED.howToContinue,
        ENDING_PAUSED.supportLine,
        ...Object.values(ENDING_SAVED_LINES),
        ...Object.values(ENDING_REASON_LINES),
        ENDING_CRISIS_LINES.heading,
        ENDING_CRISIS_LINES.call,
        ENDING_CRISIS_LINES.text,
        ENDING_CRISIS_LINES.emergency,
        START_FAILED_NOTICE.title,
        START_FAILED_NOTICE.body,
        START_FAILED_NOTICE.dismiss,
      ].filter((s, i, all) => all.indexOf(s) === i),
    },
  ];
}

// ---- the output content guard (audit row 20, ai-therapist-490) --------------

/**
 * NEW WORDING NEEDED: what a participant reads in typed chat in place of an
 * assistant reply the output content guard withheld
 * (server/services/outputContentGuard.service.ts, behind
 * system_config.output_content_guard, off by default).
 *
 * Deliberately null. No text in the codebase was written for this moment, and
 * this is participant wording the owner decides. While it is null the guard
 * shows, verbatim, the message a participant already gets when a typed turn
 * produced no reply (server/utils/databaseRetryMessage.ts: "We could not
 * reach our system just now. Please wait a moment and try again." with the
 * configured crisis contact). Put the approved sentence here to replace it.
 */
export const OUTPUT_WITHHELD_REPLY: string | null = null;
