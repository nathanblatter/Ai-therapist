// The output content guard's gate for GPT-Live tool calls (harness wave 4,
// audit recount 3 path 13: "GPT-Live artefact tools ungated").
//
// Typed chat (toolExecution.helpers.ts) and Grok voice
// (grokVoiceManager.service.ts) already send a tool call whose arguments are
// text the model wrote for the participant through
// outputContentGuard.enforceToolArtefact before the call is logged, announced
// or run. The GPT-Live sideband did not. This is that same gate, kept out of
// sidebandManager.service.ts so the manager's part is one call and a few
// conditionals.
//
//   output_content_guard OFF (the default): nothing is awaited and nothing
//   changes; with output_content_guard_shadow on as well, the screen records
//   in shadow in the background (as on chat and Grok).
//
//   ON: the text is screened before the call is logged, announced to staff or
//   run. Flagged or unscreenable holds the call (a gate that cannot be loaded
//   holds it too): it is not run, its arguments are written nowhere (the
//   transcript row carries a marker and a hash, utils/outputGuardSwitch
//   heldToolArguments), and the model gets the existing "nothing is on the
//   participant's screen" result.
//
// ONE THING IS DIFFERENT ON GPT-LIVE. The browser hears of the call from the
// vendor's data channel, arguments included, at the same moment the server
// does, and for a display-only overlay (shared/toolOverlayPolicy.ts
// `show_after_bound`: the journaling prompt, the session recap) it shows the
// overlay by itself when the server's outcome has not arrived after
// VOICE_OVERLAY_FALLBACK_MS. The server cannot stop those arguments reaching
// the browser. What it can do is answer first: for those tools the screen is
// given LIVE_DISPLAY_SCREEN_TIMEOUT_MS, under the browser's bound (a screen
// that has not answered by then is a failed screen, and a failed screen holds
// the call, as everywhere), and the "hidden" outcome of a held call is sent
// the moment the gate decides, before anything is written. A browser that the
// outcome does not reach in time (and whose HTTP poll at the bound fails too)
// still shows the overlay: that residue cannot be closed from the server.
import { ARTEFACT_TOOL_BLOCKS, ARTEFACT_TOOL_NAMES, outputContentGuardOn } from '../utils/outputGuardSwitch.js';
import { outputGuardShadowCallsOn } from '../utils/outputGuardSwitch.js';
import { OVERLAY_NOT_SHOWN_NOTE, TOOL_OVERLAYS, VOICE_OVERLAY_FALLBACK_MS } from '../../shared/toolOverlayPolicy.js';
import { reportVoiceToolOutcome, voiceOverlayEvent } from './toolOverlays.js';

/**
 * How long the screen of a display-only overlay's text may take on GPT-Live.
 * One second: a moderation call normally answers in a few hundred
 * milliseconds, and this leaves the rest of the browser's
 * VOICE_OVERLAY_FALLBACK_MS for the outcome to travel.
 */
export const LIVE_DISPLAY_SCREEN_TIMEOUT_MS = 1_000;

/** The tool result the model gets for a held call (the chat and Grok one). */
export const LIVE_HELD_RESULT = { success: false, error: OVERLAY_NOT_SHOWN_NOTE } as const;

export interface LiveToolGate {
  /** The call must not run, and its arguments must go nowhere. */
  held: boolean;
}

/** The screen's time allowance for this tool on GPT-Live; undefined: the guard's own. */
export function liveScreenTimeoutMs(toolName: string): number | undefined {
  return TOOL_OVERLAYS[toolName]?.withoutOutcome === 'show_after_bound'
    ? Math.min(LIVE_DISPLAY_SCREEN_TIMEOUT_MS, VOICE_OVERLAY_FALLBACK_MS)
    : undefined;
}

/**
 * Before a GPT-Live tool call is logged, announced or run. Never throws.
 * `argumentsUnparseable`: the arguments could not be parsed, so there is no
 * text to screen and the call is refused or handled where it always was.
 */
export async function gateLiveToolCall(
  sessionId: string,
  callId: string,
  toolName: string,
  args: Record<string, unknown>,
  argumentsUnparseable: boolean,
): Promise<LiveToolGate> {
  try {
    if (!ARTEFACT_TOOL_NAMES.has(toolName) || argumentsUnparseable) return { held: false };
    if (!outputContentGuardOn()) {
      if (outputGuardShadowCallsOn()) {
        void import('./outputContentGuard.service.js')
          .then((guard) => guard.shadowToolArtefact(sessionId, toolName, args))
          .catch((err: unknown) => console.error('[Live] output content guard shadow failed:', err));
      }
      return { held: false };
    }
    let held: boolean;
    try {
      const guard = await import('./outputContentGuard.service.js');
      const timeoutMs = liveScreenTimeoutMs(toolName);
      held = (
        await guard.enforceToolArtefact(
          sessionId,
          toolName,
          args,
          'voice',
          timeoutMs === undefined ? {} : { timeoutMs },
        )
      ).held;
    } catch (err) {
      console.error('[Live] output content guard could not be consulted; holding the call:', err);
      held = ARTEFACT_TOOL_BLOCKS.get(toolName) === true;
    }
    if (held) {
      // Tell the browser now, without the held text: it may be about to show
      // the overlay from the vendor's own copy of the arguments.
      const outcome = voiceOverlayEvent(callId, toolName, {}, { result: LIVE_HELD_RESULT, success: true });
      if (outcome) reportVoiceToolOutcome(sessionId, outcome);
    }
    return { held };
  } catch (err) {
    console.error('[Live] the output content guard gate failed; holding the call:', err);
    return { held: ARTEFACT_TOOL_BLOCKS.get(toolName) === true && outputContentGuardOn() };
  }
}
