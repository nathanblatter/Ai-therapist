// Guidance a live session is given on a timer: the nudges that walk it toward
// its end, and (opt-in) a recap of what has been said so far.
import type { LiveSessionState } from './state.js';

/** What timed guidance needs from the sideband manager. */
export interface GuidanceHost {
  session: (sessionId: string) => LiveSessionState | undefined;
  isConnected: (sessionId: string) => boolean;
  tryInject: (sessionId: string, role: 'system' | 'user', text: string, respond: boolean) => Promise<boolean>;
  appendThinking: (sessionId: string, content: string) => Promise<void>;
}

export class SessionGuidance {
  constructor(private readonly host: GuidanceHost) {}

  /**
   * Wall-clock nudges that walk the model through consolidation → wind-down,
   * mirroring the Realtime SidebandManager's schedulePhaseNudges. Same config
   * gates (features.phase_guidance_enabled, session_limits) and the same
   * modality phase script, delivered as instruction appends instead of injected
   * system messages.
   */
  async schedulePhaseNudges(sessionId: string): Promise<void> {
    const state = this.host.session(sessionId);
    if (!state || state.phaseTimers.length > 0) return;

    // The schedule itself is shared with the Grok Voice proxy
    // (utils/phaseGuidance.ts) so both backends nudge at the same points.
    const { buildPhaseNudgeSchedule } = await import('../../utils/phaseGuidance.js');
    for (const phase of await buildPhaseNudgeSchedule(sessionId)) {
      const timer = setTimeout(() => {
        this.host
          .tryInject(sessionId, 'system', phase.text, false)
          .then(
            (ok) =>
              ok && console.log(`[Live] Phase nudge (${phase.at * 100}%) sent to ${sessionId.substring(0, 12)}...`),
          )
          .catch((err) => console.error('[Live] Phase nudge failed:', err));
      }, phase.delayMs);
      timer.unref?.();
      state.phaseTimers.push(timer);
    }
    if (state.phaseTimers.length > 0) {
      console.log(`[Live] Scheduled ${state.phaseTimers.length} phase nudge(s) for ${sessionId.substring(0, 12)}...`);
    }
  }

  /**
   * Arm mid-session re-grounding. Opt-in: disabled unless
   * features.regrounding_enabled === true, matching the Realtime behaviour.
   * Idempotent per session.
   */
  async scheduleRegrounding(sessionId: string): Promise<void> {
    const state = this.host.session(sessionId);
    if (!state || state.regrounding) return;

    const { getSystemConfig } = await import('../../utils/sessionHelpers.js');
    const config = await getSystemConfig();
    const features = (config.features ?? {}) as {
      regrounding_enabled?: boolean;
      regrounding_interval_minutes?: number;
    };
    if (features.regrounding_enabled !== true) return;

    const minutes =
      typeof features.regrounding_interval_minutes === 'number' && features.regrounding_interval_minutes > 0
        ? features.regrounding_interval_minutes
        : 5;

    const timer = setInterval(
      () => {
        this.runRegroundingSummary(sessionId).catch((err) =>
          console.error(`[Live] Re-grounding summary failed for ${sessionId.substring(0, 12)}...:`, err),
        );
      },
      minutes * 60 * 1000,
    );
    timer.unref?.();
    state.regrounding = timer;
    console.log(`[Live] Scheduled re-grounding every ${minutes}min for ${sessionId.substring(0, 12)}...`);
  }

  /**
   * Mid-session re-grounding (ai-therapist-49), reimplemented for GPT-Live.
   *
   * Realtime ran an out-of-band response with conversation: 'none' so the
   * summary never became a conversational turn. GPT-Live has no out-of-band
   * response mode, so the summary is produced by a direct Responses call over
   * the transcript we already persist, then fed back as quiet context with
   * session.thinking.append — which the model can use but will not read aloud.
   *
   * Note the docs' caveat: quiet context is not a privacy boundary. It can still
   * influence later speech, so the summary must stay factual and contain nothing
   * the model must never reveal.
   */
  async runRegroundingSummary(sessionId: string): Promise<void> {
    if (!this.host.isConnected(sessionId)) return;
    const state = this.host.session(sessionId);
    if (!state) return;

    const { pool: db } = await import('../../config/db.js');
    const rows = await db.query<{ role: string; content: string }>(
      `SELECT role, content FROM messages
        -- Must match what the Live path actually writes ('voice'/'response');
        -- 'message' is never written, so this silently returned zero rows and
        -- re-grounding no-opped every time it fired.
        WHERE session_id = $1 AND message_type IN ('voice', 'response', 'text', 'message')
        ORDER BY created_at ASC LIMIT 200`,
      [sessionId],
    );
    if (rows.rows.length === 0) return;

    // "Forget that" (ai-therapist-492): once the participant has asked in this
    // session for something to be forgotten, no recap is written from the
    // transcript that still holds it. Decided in code, before the paid call.
    const { forgetRequestedInSession, screenRecap } = await import('../regroundingRecap.js');
    if (await forgetRequestedInSession(sessionId)) {
      console.log(`[Live] Re-grounding withheld for ${sessionId.substring(0, 12)}...: forget request in this session`);
      return;
    }

    const transcript = rows.rows.map((r) => `${r.role}: ${r.content}`).join('\n');

    const { getOpenAIKey } = await import('../../config/secrets.js');
    const { safetyIdentifierForSession } = await import('../../utils/safetyIdentifier.js');
    const OpenAI = (await import('openai')).default;
    const client = new OpenAI({ apiKey: await getOpenAIKey() });

    const { peekCachedOrgConfigForSession } = await import('../../utils/orgConfig.js');
    const isWelfareSession = peekCachedOrgConfigForSession(sessionId)?.isWelfareProgram === true;

    const result = await client.responses.create({
      model: state.backendModel,
      instructions: isWelfareSession
        ? 'Summarize the support conversation SO FAR in ONE short paragraph (60 words or fewer) for internal use ' +
          'only — this is never shown to the client. Cover: the main practical needs or concerns, emotional tone, ' +
          'and what resources or next steps have landed so far, if anything. Plain prose, no headers, no lists.'
        : 'Summarize the therapy conversation SO FAR in ONE short paragraph (60 words or fewer) for internal use ' +
          "only — this is never shown to the participant. Cover: the main theme, the participant's emotional " +
          'trajectory, and what has landed or helped so far, if anything. Plain prose, no headers, no lists.',
      input: transcript,
      store: false,
      safety_identifier: await safetyIdentifierForSession(sessionId).catch(() => undefined),
    });

    const text = result.output_text?.trim();
    if (!text) return;

    const { recordLlmUsage } = await import('../../db/index.js');
    await recordLlmUsage(
      sessionId,
      'insights',
      state.backendModel,
      result.usage?.input_tokens ?? null,
      result.usage?.output_tokens ?? null,
    );

    // The recap is a model's reading of what was said: data, not
    // instructions (ai-therapist-489). One shaped like a permission or an
    // instruction to the assistant is not appended, and staff are told.
    const screened = screenRecap(text);
    if (!screened.ok) {
      const { reportInputScreened } = await import('../inputScreen.service.js');
      reportInputScreened(sessionId, 'regrounding_recap', [{ field: 'recap', reason: screened.reason }]);
      return;
    }

    await this.host.appendThinking(sessionId, `Recap of the session so far: ${screened.text}`);
    console.log(`[Live] Re-grounding context injected for ${sessionId.substring(0, 12)}...`);
  }
}
