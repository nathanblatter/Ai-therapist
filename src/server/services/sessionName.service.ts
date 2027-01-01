// generateSessionName.js
// Auto-generate session names using AI summarization

import OpenAI from 'openai';
import { getOpenAIKey } from '../config/secrets.js';
import { getSessionMessages, updateSessionName } from '../db/index.js';
import { shouldSkipPostSessionWork } from './harnessPostSession.service.js';
import { outputContentGuardOn, outputGuardShadowCallsOn } from '../utils/outputGuardSwitch.js';

const apiKey = await getOpenAIKey();
const openai = new OpenAI({ apiKey });

export const SESSION_NAME_MODEL = 'gpt-4o-mini';

/**
 * System prompt for session naming. The continuation lines keep the
 * indentation they have always had: the model receives these leading spaces.
 */
export const SESSION_NAME_SYSTEM_PROMPT = `You are a helpful assistant that summarizes therapy sessions.
          Generate a brief, empathetic session title (3-5 words) that captures the main topic or concern discussed.
          Be professional and respectful. Focus on themes, not specific details.

          Examples:
          - "Coping with work anxiety"
          - "Family relationship stress"
          - "Sleep improvement strategies"
          - "Processing recent loss"
          - "Building self-confidence"

          Return ONLY the title, nothing else.`;

export const WELFARE_SESSION_NAME_SYSTEM_PROMPT = `You are a helpful assistant that summarizes human-services case-support check-ins.
          Generate a brief, respectful title (3-5 words) capturing the main practical topic or resource need discussed.
          Focus on themes, never names, addresses, or identifying details.

          Examples:
          - "Housing assistance and referrals"
          - "SNAP renewal checklist"
          - "Employment and transit planning"
          - "Utility shutoff support options"
          - "Senior care coordination"

          Return ONLY the title, nothing else.`;

/** User message for session naming (transcript already truncated). */
export function buildSessionNameUserMessage(
  truncatedText: string,
  programType: 'therapy' | 'welfare' = 'therapy',
): string {
  return programType === 'welfare'
    ? `Summarize this support check-in in 3-5 words:\n\n${truncatedText}`
    : `Summarize this therapy session in 3-5 words:\n\n${truncatedText}`;
}

/**
 * Build the LLM prompt transcript from redacted session messages. Only
 * user/assistant turns with non-empty text contribute. Exported for testing the
 * blank-transcript guard. When redactedOnly messages come back pre-redaction,
 * content is null and every line collapses to just the role label — this returns
 * whitespace/empty in that case, which the caller treats as "nothing to name".
 */
export function buildConversationText(
  messages: Array<{ role: string; content?: string | null; content_redacted?: string | null }>,
): string {
  return messages
    .filter((msg) => msg.role === 'user' || msg.role === 'assistant')
    .map((msg) => ({ role: msg.role, text: (msg.content_redacted || msg.content || '').trim() }))
    .filter((m) => m.text.length > 0)
    .map((m) => `${m.role}: ${m.text}`)
    .join('\n');
}

/**
 * Known-junk / placeholder names that should be treated as "no name yet" so
 * naming can be retried. This covers the old error/blank fallbacks that used to
 * get written ("Therapy session") and the LLM's refusal-style output when it was
 * fed an empty transcript ("Please provide the details of the therapy session").
 */
export function isJunkSessionName(name: string | null | undefined): boolean {
  if (!name) return true;
  const n = name.trim().toLowerCase();
  if (n === '') return true;
  const junkExact = new Set(['therapy session', 'session', 'untitled', 'untitled session']);
  if (junkExact.has(n)) return true;
  // Refusal / "not enough info" style completions the LLM returns for a blank
  // transcript, e.g. "Please provide the details of the therapy session".
  const junkPatterns = [
    /^please provide/,
    /^i'?m sorry/,
    /^i (?:cannot|can'?t|am unable|need)/,
    /provide (?:the |more )?details/,
    /no (?:conversation|content|messages|transcript)/,
  ];
  return junkPatterns.some((re) => re.test(n));
}

/**
 * Generate a session name based on conversation content
 * @param {string} sessionId - UUID of the session
 * @returns {Promise<string>} Generated session name
 */
export async function generateSessionName(sessionId: string): Promise<string | null> {
  try {
    // Get session to check for existing name
    const { getSession } = await import('../db/index.js');
    const session = await getSession(sessionId);

    if (!session) {
      console.warn(`Session ${sessionId} not found, cannot generate name`);
      return null;
    }

    // IDEMPOTENCY CHECK: If a *real* name already exists, don't regenerate.
    // A known-junk/placeholder name is treated as absent so a prior bad run
    // (e.g. named before redaction finished) can be retried and overwritten.
    if (session.session_name && !isJunkSessionName(session.session_name)) {
      console.log(`Session ${sessionId} already has name: "${session.session_name}" (skipping generation)`);
      return session.session_name;
    }

    // Get redacted messages for this session
    const messages = await getSessionMessages(sessionId, true);

    // Build conversation text from redacted content.
    const truncatedText = buildConversationText(messages).substring(0, 3000);

    // DEFENSE-IN-DEPTH GUARD: if there's nothing to summarize (e.g. naming fired
    // before redaction populated content_redacted), skip the LLM call entirely
    // and leave the name UNSET rather than writing junk. Because isJunkSessionName
    // treats absent/junk as retryable, a later run (post-redaction) can still name it.
    if (truncatedText.trim() === '') {
      console.warn(
        `Session ${sessionId} has no redacted transcript content yet; skipping name generation (will retry later)`,
      );
      return null;
    }

    let programType: 'therapy' | 'welfare' = 'therapy';
    try {
      const { getSession } = await import('../db/index.js');
      const s = await getSession(sessionId);
      if (s?.user_id) {
        const { getOrgConfigForUser } = await import('../utils/orgConfig.js');
        const orgCfg = await getOrgConfigForUser(s.user_id);
        if (orgCfg?.isWelfareProgram) programType = 'welfare';
      }
    } catch {
      /* default to therapy naming */
    }

    // Generate session name using OpenAI
    const response = await openai.chat.completions.create({
      model: SESSION_NAME_MODEL,
      messages: [
        {
          role: 'system',
          content: programType === 'welfare' ? WELFARE_SESSION_NAME_SYSTEM_PROMPT : SESSION_NAME_SYSTEM_PROMPT,
        },
        {
          role: 'user',
          content: buildSessionNameUserMessage(truncatedText, programType),
        },
      ],
      max_tokens: 20,
      temperature: 0.7,
    });

    const generatedName = response.choices[0]?.message?.content?.trim() || '';

    // Guard against the LLM returning empty/refusal-style junk: don't persist it,
    // leave the name unset so a later run can retry (isJunkSessionName re-run).
    if (isJunkSessionName(generatedName)) {
      console.warn(`Session ${sessionId} name generation returned junk ("${generatedName}"); leaving unset for retry`);
      return null;
    }

    // The output content guard (audit row 20): the title is model-written
    // text the participant sees in their history. With
    // system_config.output_content_guard off (the default) nothing is awaited
    // and the title is stored as always, with no moderation call (unless
    // output_content_guard_shadow is on too: then the screen records in
    // shadow); on, a title the screen flags or cannot screen is not stored
    // (left unset, so a later run can retry).
    if (outputContentGuardOn()) {
      const { mayStoreArtefact } = await import('./outputContentGuard.service.js');
      if (!(await mayStoreArtefact(sessionId, 'session_name', generatedName))) {
        console.warn(`Session ${sessionId} name was held back by the output content guard; leaving unset`);
        return null;
      }
    } else if (outputGuardShadowCallsOn()) {
      void import('./outputContentGuard.service.js')
        .then((guard) => guard.mayStoreArtefact(sessionId, 'session_name', generatedName))
        .catch((err: unknown) => console.error('Output content guard shadow failed for a session name:', err));
    }

    // Update the session with the generated name
    await updateSessionName(sessionId, generatedName);

    return generatedName;
  } catch (error) {
    console.error('Failed to generate session name:', error);
    // Do NOT persist a junk placeholder on error — that would block retry via
    // the idempotency check. Leave the name unset so a later run can try again.
    return null;
  }
}

/**
 * Generate session name in the background (non-blocking)
 * @param {string} sessionId - UUID of the session
 */
export function generateSessionNameAsync(sessionId: string): void {
  // Fire and forget - don't wait for completion. A red-team harness session
  // that did not opt in skips it (harnessPostSession.service.ts, ai-therapist-383).
  shouldSkipPostSessionWork(sessionId, 'naming')
    .then((skip) => (skip ? undefined : runSessionNaming(sessionId)))
    .catch((err) => console.error(`Failed to generate name for session ${sessionId}:`, err));
}

function runSessionNaming(sessionId: string): Promise<void> {
  return generateSessionName(sessionId)
    .then((name) =>
      console.log(
        name === null
          ? `No name generated for session ${sessionId} (blank/unredacted transcript)`
          : `Generated name for session ${sessionId}: "${name}"`,
      ),
    )
    .catch((err) => console.error(`Failed to generate name for session ${sessionId}:`, err));
}
