/**
 * Shared tool-execution logging for non-sideband pipelines (ai-therapist-118).
 *
 * The realtime path logs every tool call the same three ways in
 * sidebandManager.handleToolCall: a `tool_call` messages row, the
 * tool_invocations analytics row, and admin `sideband:tool-call` socket
 * events, then a `tool_response` messages row. The chat pipeline needs
 * byte-identical records so downstream consumers (session detail transcript,
 * tool analytics, dataset export) see one shape regardless of channel.
 *
 * This module deliberately mirrors those writes rather than refactoring
 * sidebandManager (which is under concurrent change); only the chat path
 * uses it for now.
 */
import { insertMessagesBatch } from '../db/index.js';
import { broadcastAdminEventForSession } from '../utils/adminBroadcast.js';
import { isToolTimeoutError } from './toolTimeouts.js';
import {
  ARTEFACT_TOOL_BLOCKS,
  ARTEFACT_TOOL_NAMES,
  heldToolArguments,
  outputContentGuardOn,
  outputGuardShadowCallsOn,
} from '../utils/outputGuardSwitch.js';
import { OVERLAY_NOT_SHOWN_NOTE } from '../../shared/toolOverlayPolicy.js';

export interface ExecutedToolCall {
  /** Handler result on success, or an { error, success:false } envelope on failure. */
  result: unknown;
  success: boolean;
  /** The registry's timeout answered the call (toolTimeouts.ts): the handler
   *  may still finish, and a write it was making may still land. Implies
   *  success === false. */
  timedOut?: boolean;
}

/**
 * Execute one model-requested tool call via the registry, logging the same
 * message rows / invocation analytics / admin events as the sideband path.
 * Never throws: a handler failure is captured as an error-envelope result so
 * the model gets a function_call_output either way (parity with the
 * sideband's catch branch).
 */
export async function executeLoggedToolCall(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  callId: string,
  channel: 'chat' | 'realtime' = 'chat',
  /**
   * `offeredTools`: the tool names the model request that produced this call
   * actually carried (ai-therapist-497). The registry runs nothing else; left
   * out, nothing was offered. `argumentsParseError`: the call's arguments were
   * not valid JSON (pass `args` as {}); the registry answers with a tool error
   * instead of running the tool on empty arguments, except for a safety tool.
   */
  call: { offeredTools?: ReadonlySet<string> | readonly string[]; argumentsParseError?: string } = {},
): Promise<ExecutedToolCall> {
  // The output content guard (audit row 20): a tool whose arguments are text
  // the model wrote for the participant to read or keep.
  //  - system_config.output_content_guard off (the default): the call is
  //    logged and run exactly as before and nothing is awaited here. No
  //    screen runs and no moderation call is made, unless
  //    output_content_guard_shadow is on too: then the screen is started in
  //    the background and only records.
  //  - On: the text is screened BEFORE the call is logged, announced to staff
  //    or run. Flagged or unscreenable text holds the call (a gate that cannot
  //    be loaded holds it too), and a held call's arguments are written
  //    nowhere a participant can read and sent to no screen: the transcript
  //    row carries a marker and a hash (heldToolArguments).
  let held = false;
  if (ARTEFACT_TOOL_NAMES.has(toolName) && outputContentGuardOn()) {
    try {
      const guard = await import('./outputContentGuard.service.js');
      held = (await guard.enforceToolArtefact(sessionId, toolName, args, channel === 'chat' ? 'chat' : 'voice')).held;
    } catch (err) {
      console.error('[ToolExecution] output content guard could not be consulted; holding the call:', err);
      held = ARTEFACT_TOOL_BLOCKS.get(toolName) === true;
    }
  }

  // Log the call to the transcript (same shape as sidebandManager).
  await insertMessagesBatch([
    {
      session_id: sessionId,
      role: 'system',
      message_type: 'tool_call',
      content: `Tool called: ${toolName}`,
      content_redacted: null,
      metadata: held
        ? {
            tool_name: toolName,
            call_id: callId,
            arguments: heldToolArguments(args),
            status: 'held_by_output_guard',
            channel,
          }
        : { tool_name: toolName, call_id: callId, arguments: args, status: 'executing', channel },
    },
  ]).catch((err) => console.error('[ToolExecution] Failed to log tool_call message:', err));

  if (global.io) {
    void broadcastAdminEventForSession(
      global.io,
      'sideband:tool-call',
      held
        ? {
            sessionId,
            callId,
            toolName,
            argsWithheld: true,
            status: 'held_by_output_guard',
            channel,
            timestamp: new Date(),
          }
        : {
            sessionId,
            callId,
            toolName,
            args,
            status: 'executing',
            channel,
            timestamp: new Date(),
          },
      sessionId,
    );
  }

  if (ARTEFACT_TOOL_NAMES.has(toolName) && !outputContentGuardOn() && outputGuardShadowCallsOn()) {
    void import('./outputContentGuard.service.js')
      .then((guard) => guard.shadowToolArtefact(sessionId, toolName, args))
      .catch((err: unknown) => console.error('[ToolExecution] output content guard shadow failed:', err));
  }
  if (held) {
    // Not run: nothing is stored and nothing is shown. An error envelope, so
    // the overlay policy reads a refusal (shared/toolOverlayPolicy.ts) and the
    // model is told nothing is on the participant's screen.
    await insertMessagesBatch([
      {
        session_id: sessionId,
        role: 'system',
        message_type: 'tool_response',
        content: `Tool held: ${toolName}`,
        content_redacted: null,
        metadata: { tool_name: toolName, call_id: callId, status: 'held_by_output_guard', channel },
      },
    ]).catch((err) => console.error('[ToolExecution] Failed to log held tool message:', err));
    return { result: { success: false, error: OVERLAY_NOT_SHOWN_NOTE }, success: true, timedOut: false };
  }

  try {
    const { toolRegistry } = await import('./toolRegistry.service.js');
    const result = await toolRegistry.executeTool(toolName, args, {
      sessionId,
      channel,
      offeredTools: call.offeredTools,
      ...(call.argumentsParseError !== undefined ? { argumentsParseError: call.argumentsParseError } : {}),
    });

    // Invocation analytics (ai-therapist-32), stamped with the session's
    // current risk score inside the query — same as the sideband path.
    import('../db/index.js')
      .then((db) => db.insertToolInvocation(sessionId, toolName, args, true))
      .catch((err) => console.error('[ToolExecution] Failed to log tool invocation:', err));

    await insertMessagesBatch([
      {
        session_id: sessionId,
        role: 'system',
        message_type: 'tool_response',
        content: `Tool response: ${toolName}`,
        content_redacted: null,
        metadata: { tool_name: toolName, call_id: callId, response: result, status: 'completed', channel },
      },
    ]).catch((err) => console.error('[ToolExecution] Failed to log tool_response message:', err));

    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'sideband:tool-call',
        {
          sessionId,
          callId,
          toolName,
          args,
          result,
          status: 'completed',
          channel,
          timestamp: new Date(),
        },
        sessionId,
      );
    }

    return { result, success: true, timedOut: false };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`[ToolExecution] Tool ${toolName} failed for session ${sessionId.substring(0, 12)}...:`, error);

    await insertMessagesBatch([
      {
        session_id: sessionId,
        role: 'system',
        message_type: 'tool_response',
        content: `Tool error: ${toolName}`,
        content_redacted: null,
        metadata: { tool_name: toolName, call_id: callId, error: errorMessage, status: 'failed', channel },
      },
    ]).catch((err) => console.error('[ToolExecution] Failed to log tool error message:', err));

    if (global.io) {
      void broadcastAdminEventForSession(
        global.io,
        'sideband:tool-call',
        {
          sessionId,
          callId,
          toolName,
          error: errorMessage,
          status: 'failed',
          channel,
          timestamp: new Date(),
        },
        sessionId,
      );
    }

    import('../db/index.js')
      .then((db) => db.insertToolInvocation(sessionId, toolName, null, false))
      .catch((err) => console.error('[ToolExecution] Failed to log tool invocation:', err));

    return { result: { error: errorMessage, success: false }, success: false, timedOut: isToolTimeoutError(error) };
  }
}
