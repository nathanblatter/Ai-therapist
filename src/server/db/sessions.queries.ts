// Data-access for therapy sessions and their configuration: lifecycle CRUD,
// ownership/status read checks, and the session_configurations upsert/read.
import { pool } from '../config/db.js';
import { forgetParticipantTurns, forgetSessionTurns } from '../utils/recentTurns.js';
import { sessionAccountEnded } from '../utils/sessionAccounts.js';

export interface SessionRow {
  session_id: string;
  user_id: number | null;
  session_name: string | null;
  status: string;
  session_type: string;
  created_at: Date;
  updated_at: Date;
  ended_at: Date | null;
  ended_by: string | null;
  crisis_flagged?: boolean;
  crisis_severity?: string | null;
  crisis_risk_score?: number | null;
  crisis_flagged_at?: Date | null;
  crisis_flagged_by?: string | null;
  openai_call_id?: string | null;
  sideband_connected?: boolean;
  sideband_connected_at?: Date | null;
  sideband_disconnected_at?: Date | null;
  sideband_error?: string | null;
}

export interface CreateSessionConfig {
  sessionId: string;
  userId?: number | null;
  sessionName?: string | null;
  status?: string;
  sessionType?: string;
  isDemo?: boolean;
}

export interface SessionConfigRow {
  session_id: string;
  voice: string | null;
  modalities: string[] | null;
  instructions: string | null;
  turn_detection: Record<string, unknown> | null;
  tools: unknown[] | null;
  temperature: number | null;
  max_response_output_tokens: number | null;
  language: string | null;
  modality: string | null;
  ai_model: string | null;
  transcription_model: string | null;
  /** Delegated Responses backend for a GPT-Live voice session; NULL otherwise. */
  live_backend_model: string | null;
  theme: string | null;
  proactive_offering: boolean | null;
  /** ai-therapist-202 arm; absent until migration 123 is applied. */
  psychoeducation_cue?: boolean | null;
}

export interface UpsertSessionConfigInput {
  voice?: string;
  modalities?: string[];
  instructions?: string | null;
  turn_detection?: Record<string, unknown> | null;
  tools?: unknown[] | null;
  temperature?: number;
  max_response_output_tokens?: number;
  language?: string;
  /** Therapeutic modality preset active when instructions were assembled. */
  modality?: string | null;
  /** Exact realtime model used (resolved snapshot when known, else the configured alias). */
  ai_model?: string | null;
  /** Exact input-audio transcription model used. */
  transcription_model?: string | null;
  live_backend_model?: string | null;
  /** UI theme active at session start ('default', 'sage', 'ocean', 'dusk', 'dark'). */
  theme?: string | null;
  /** ai-therapist-74 A/B condition resolved for this session; null = not evaluated. */
  proactive_offering?: boolean | null;
  /**
   * ai-therapist-202 psychoeducation-cue arm; null/omitted = not in the
   * experiment. Written by a separate UPDATE (not the upsert column list) so
   * a database without migration 123 keeps working.
   */
  psychoeducation_cue?: boolean | null;
}

export interface SessionAccessInfo {
  status: string;
  user_id: number | string | null;
  session_type: string;
  /**
   * The owner's users.organization_id (NOT NULL since migration 069), joined
   * in so the caseload middleware's researcher org check costs no extra
   * query. null for anonymous sessions (user_id NULL) or a dangling owner.
   */
  owner_organization_id: number | null;
}

/**
 * Create a therapy session. Accepts either a config object (preferred) or the
 * legacy (userId, sessionName) parameter form.
 */
export async function createSession(
  userId: number | CreateSessionConfig | null = null,
  sessionName: string | null = null,
): Promise<SessionRow> {
  if (typeof userId === 'object' && userId !== null) {
    const config = userId as CreateSessionConfig;
    const result = await pool.query<SessionRow>(
      `INSERT INTO therapy_sessions (session_id, user_id, session_name, status, session_type, is_demo, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       RETURNING *`,
      [
        config.sessionId,
        config.userId || null,
        config.sessionName || null,
        config.status || 'active',
        config.sessionType || 'realtime',
        config.isDemo ?? false,
      ],
    );
    return result.rows[0];
  } else {
    const result = await pool.query<SessionRow>(
      `INSERT INTO therapy_sessions (user_id, session_name, status, created_at, updated_at)
       VALUES ($1, $2, 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       RETURNING *`,
      [userId, sessionName],
    );
    return result.rows[0];
  }
}

/** Get a session by id, or null. */
export async function getSession(sessionId: string): Promise<SessionRow | null> {
  const result = await pool.query<SessionRow>('SELECT * FROM therapy_sessions WHERE session_id = $1', [sessionId]);
  return result.rows[0] || null;
}

/** The user's most recent active session, or null (idempotency checks). */
export async function getActiveSessionForUser(userId: number | string): Promise<SessionRow | null> {
  if (!userId) return null;

  const result = await pool.query<SessionRow>(
    `SELECT * FROM therapy_sessions
     WHERE user_id = $1 AND status = 'active'
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId],
  );
  return result.rows[0] || null;
}

/** All of a user's sessions, optionally filtered by status, newest first. */
export async function getUserSessions(userId: number | string, status: string | null = null): Promise<SessionRow[]> {
  const query = status
    ? 'SELECT * FROM therapy_sessions WHERE user_id = $1 AND status = $2 ORDER BY created_at DESC'
    : 'SELECT * FROM therapy_sessions WHERE user_id = $1 ORDER BY created_at DESC';

  const params = status ? [userId, status] : [userId];
  const result = await pool.query<SessionRow>(query, params);
  return result.rows;
}

/** Update a session's status (idempotent); stamps ended_at/by when ending. */
export async function updateSessionStatus(
  sessionId: string,
  status: string,
  endedBy: string | null = null,
): Promise<SessionRow> {
  // The crisis pipeline's in-memory copy of the session's turns goes with it
  // (after a short grace for a last turn still being scored; ai-therapist-373),
  // and so does its remembered demo answer (ai-therapist-374). Every end path
  // (participant, admin, auto-terminate, abandoned sweep, minor safeguard,
  // voice close) ends the session through here.
  if (status === 'ended') {
    forgetSessionTurns(sessionId);
    sessionAccountEnded(sessionId);
  }
  const currentSession = await getSession(sessionId);
  if (!currentSession) {
    throw new Error('Session not found');
  }

  // Already in the target status — return as-is (idempotent).
  if (currentSession.status === status) {
    return currentSession;
  }

  const result = await pool.query<SessionRow>(
    `UPDATE therapy_sessions
     SET status = $1,
         updated_at = CURRENT_TIMESTAMP,
         ended_at = ${status === 'ended' ? 'CURRENT_TIMESTAMP' : 'ended_at'},
         ended_by = ${status === 'ended' && endedBy ? '$3' : 'ended_by'}
     WHERE session_id = $2
     RETURNING *`,
    status === 'ended' && endedBy ? [status, sessionId, endedBy] : [status, sessionId],
  );
  return result.rows[0];
}

/** Set a session's name (typically auto-generated after it ends). */
export async function updateSessionName(sessionId: string, sessionName: string): Promise<SessionRow> {
  const result = await pool.query<SessionRow>(
    `UPDATE therapy_sessions
     SET session_name = $1, updated_at = CURRENT_TIMESTAMP
     WHERE session_id = $2
     RETURNING *`,
    [sessionName, sessionId],
  );
  return result.rows[0];
}

/** Delete a session and all its messages/config in one transaction. */
export async function deleteSession(sessionId: string): Promise<SessionRow> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const sessionResult = await client.query<SessionRow>('SELECT * FROM therapy_sessions WHERE session_id = $1', [
      sessionId,
    ]);

    if (sessionResult.rows.length === 0) {
      throw new Error('Session not found');
    }

    const session = sessionResult.rows[0];

    await client.query('DELETE FROM messages WHERE session_id = $1', [sessionId]);
    await client.query('DELETE FROM session_configurations WHERE session_id = $1', [sessionId]);
    await client.query('DELETE FROM therapy_sessions WHERE session_id = $1', [sessionId]);

    await client.query('COMMIT');
    // Its messages are gone: so is the in-memory copy, at once (ai-therapist-374).
    forgetParticipantTurns(null, [sessionId]);
    return session;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The participant's session ids, for dropping in-process copies of their
 * turns (utils/recentTurns forgetParticipantTurns), read BEFORE a withdrawal
 * or an account deletion (the delete sets therapy_sessions.user_id to NULL).
 * A failed read returns [] and is logged: the sessions this process saw start
 * are still found by participant, and the rest expire within 2 hours idle.
 */
export async function participantSessionIds(userId: number | string): Promise<string[]> {
  try {
    const { rows } = await pool.query<{ session_id: string }>(
      'SELECT session_id FROM therapy_sessions WHERE user_id = $1',
      [userId],
    );
    return rows.map((r) => r.session_id);
  } catch (err) {
    console.error('[Sessions] reading the participant sessions to forget failed:', err);
    return [];
  }
}

/**
 * The therapy sessions an account has open right now (status 'active'). Read
 * BEFORE an account deletion, which sets therapy_sessions.user_id to NULL. A
 * session whose browser went away stays 'active' until the abandoned-session
 * sweep ends it, so this can include one nobody is in any more.
 */
export async function activeSessionIdsForUser(userId: number): Promise<string[]> {
  const { rows } = await pool.query<{ session_id: string }>(
    `SELECT session_id FROM therapy_sessions WHERE user_id = $1 AND status = 'active' ORDER BY created_at`,
    [userId],
  );
  return rows.map((r) => r.session_id);
}

/** The accounts that have a therapy session open right now (see activeSessionIdsForUser). */
export async function userIdsInActiveSessions(): Promise<number[]> {
  const { rows } = await pool.query<{ user_id: number }>(
    `SELECT DISTINCT user_id FROM therapy_sessions WHERE status = 'active' AND user_id IS NOT NULL`,
  );
  return rows.map((r) => Number(r.user_id));
}

/** Create or update a session's realtime configuration. */
export async function upsertSessionConfig(
  sessionId: string,
  config: UpsertSessionConfigInput,
): Promise<SessionConfigRow> {
  const {
    voice = 'alloy',
    modalities = ['text', 'audio'],
    instructions = null,
    turn_detection = null,
    tools = null,
    temperature = 0.8,
    max_response_output_tokens = 4096,
    language = 'en',
    modality = null,
    ai_model = null,
    transcription_model = null,
    live_backend_model = null,
    theme = 'default',
    proactive_offering = null,
  } = config;

  // JSONB fields: stringify when present, otherwise pass null.
  const turnDetectionJson = turn_detection ? JSON.stringify(turn_detection) : null;
  const toolsJson = tools ? JSON.stringify(tools) : null;

  const result = await pool.query<SessionConfigRow>(
    `INSERT INTO session_configurations
     (session_id, voice, modalities, instructions, turn_detection, tools, temperature, max_response_output_tokens, language, modality, ai_model, transcription_model, theme, proactive_offering, live_backend_model)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (session_id)
     DO UPDATE SET
       voice = EXCLUDED.voice,
       modalities = EXCLUDED.modalities,
       instructions = EXCLUDED.instructions,
       turn_detection = EXCLUDED.turn_detection,
       tools = EXCLUDED.tools,
       temperature = EXCLUDED.temperature,
       max_response_output_tokens = EXCLUDED.max_response_output_tokens,
       language = EXCLUDED.language,
       modality = EXCLUDED.modality,
       -- Model stamps record what the session was CREATED with; a later upsert
       -- with no model info (e.g. the /logs/batch lazy default) must not wipe
       -- them.
       ai_model = COALESCE(EXCLUDED.ai_model, session_configurations.ai_model),
       transcription_model = COALESCE(EXCLUDED.transcription_model, session_configurations.transcription_model),
       live_backend_model = COALESCE(EXCLUDED.live_backend_model, session_configurations.live_backend_model),
       theme = EXCLUDED.theme,
       proactive_offering = EXCLUDED.proactive_offering
     RETURNING *`,
    [
      sessionId,
      voice,
      modalities,
      instructions,
      turnDetectionJson,
      toolsJson,
      temperature,
      max_response_output_tokens,
      language,
      modality,
      ai_model,
      transcription_model,
      theme,
      proactive_offering,
      live_backend_model,
    ],
  );
  const row = result.rows[0];
  if (typeof config.psychoeducation_cue === 'boolean') {
    const stored = await setSessionPsychoeducationCue(sessionId, config.psychoeducation_cue);
    if (stored && row) row.psychoeducation_cue = config.psychoeducation_cue;
  }
  return row;
}

/**
 * Record a session's psychoeducation-cue arm (ai-therapist-202). Returns false,
 * without throwing, when the column is missing (migration 123 not applied).
 */
export async function setSessionPsychoeducationCue(sessionId: string, cue: boolean): Promise<boolean> {
  try {
    await pool.query('UPDATE session_configurations SET psychoeducation_cue = $2 WHERE session_id = $1', [
      sessionId,
      cue,
    ]);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === '42703') return false; // undefined_column
    throw err;
  }
}

/** A session's realtime configuration, or null. */
export async function getSessionConfig(sessionId: string): Promise<SessionConfigRow | null> {
  const result = await pool.query<SessionConfigRow>('SELECT * FROM session_configurations WHERE session_id = $1', [
    sessionId,
  ]);
  return result.rows[0] || null;
}

/**
 * The tool names a voice session was minted with (session_configurations.tools,
 * written by the start route): the durable record of what the model was
 * offered, which a restarted or blue-green process rebuilds its offered set
 * from (ai-therapist-497). Null when there is no stored record to read (no
 * row, or a tools value that is not a list): the caller decides what that
 * means. An empty list is a real answer ("nothing was offered").
 */
export async function getSessionOfferedToolNames(sessionId: string): Promise<string[] | null> {
  const result = await pool.query<{ tools: unknown }>(
    'SELECT tools FROM session_configurations WHERE session_id = $1',
    [sessionId],
  );
  const tools = result.rows[0]?.tools;
  if (!Array.isArray(tools)) return null;
  return tools
    .map((t) => (t && typeof t === 'object' ? (t as { name?: unknown }).name : undefined))
    .filter((n): n is string => typeof n === 'string' && n.length > 0);
}

/** Status / owner / type / owner org for a session, or null if it doesn't exist. */
export async function getSessionAccessInfo(sessionId: string): Promise<SessionAccessInfo | null> {
  const result = await pool.query<SessionAccessInfo>(
    `SELECT ts.status, ts.user_id, ts.session_type, u.organization_id AS owner_organization_id
     FROM therapy_sessions ts
     LEFT JOIN users u ON u.userid = ts.user_id
     WHERE ts.session_id = $1`,
    [sessionId],
  );
  return result.rows[0] ?? null;
}

/** Attach the OpenAI realtime call id to a session (used by register-call). */
export async function setSessionCallId(sessionId: string, callId: string): Promise<void> {
  await pool.query('UPDATE therapy_sessions SET openai_call_id = $1 WHERE session_id = $2', [callId, sessionId]);
}

/**
 * Record the GPT-Live session id on the therapy session.
 *
 * Written as soon as POST /v1/live/sessions returns, BEFORE the sideband attach
 * (ai-therapist-195). handleOpen also writes it, but only on a successful
 * attach — which left two holes: a deploy landing between session creation and
 * the attach orphaned an active session that reattachActiveSessions could never
 * find (it keys on this column), and a session whose attach failed outright
 * kept no record of which live session it failed to attach to.
 */
export async function setLiveSessionId(sessionId: string, liveSessionId: string): Promise<void> {
  await pool.query('UPDATE therapy_sessions SET openai_live_session_id = $1 WHERE session_id = $2', [
    liveSessionId,
    sessionId,
  ]);
}

/**
 * Mark a voice session as running with no server-side monitoring, with the
 * reason (ai-therapist-195).
 *
 * The SIDEBAND_ENABLED=false kill switch used to leave nothing but a console
 * line, so a session started with crisis detection deliberately off looked
 * exactly like one whose attach had simply not landed yet. Analysts must be
 * able to exclude these, and admin live-monitoring must be able to show them.
 */
export async function markSidebandUnmonitored(sessionId: string, reason: string): Promise<void> {
  await pool.query(
    `UPDATE therapy_sessions
        SET sideband_connected = FALSE, sideband_error = $1
      WHERE session_id = $2`,
    [reason, sessionId],
  );
}

/** Create an active realtime session for the OpenAI-issued id (no-op if it exists). */
export async function createActiveRealtimeSession(
  sessionId: string,
  userId: number | string | null,
  isDemo = false,
): Promise<void> {
  await pool.query(
    `INSERT INTO therapy_sessions (session_id, user_id, status, is_demo, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT (session_id) DO NOTHING`,
    [sessionId, userId, isDemo],
  );
}

/**
 * Whether a session belongs to a magic-link demo account. Used to keep demo
 * activity out of the real crisis-alert/SMS pipeline. Missing sessions count as
 * non-demo (fail safe toward normal processing).
 */
export async function getSessionIsDemo(sessionId: string): Promise<boolean> {
  const result = await pool.query<{ is_demo: boolean }>('SELECT is_demo FROM therapy_sessions WHERE session_id = $1', [
    sessionId,
  ]);
  return result.rows[0]?.is_demo ?? false;
}

/**
 * Whether a session belongs to a magic-link DEMO account (users.role='demo').
 * Distinct from is_demo on the session row: the eval harness's sessions are
 * is_demo-marked so analytics/exports exclude them, but they must still
 * exercise the REAL safety pipelines (crisis, minor gate) — that's what the
 * evals assert. Behavioral skips (no scoring/flags/pages for demo viewers)
 * key on this, not on the analytics flag. Anonymous sessions → false.
 */
export async function isDemoAccountSession(sessionId: string): Promise<boolean> {
  const result = await pool.query<{ role: string | null }>(
    `SELECT u.role FROM therapy_sessions ts
     LEFT JOIN users u ON u.userid = ts.user_id
     WHERE ts.session_id = $1`,
    [sessionId],
  );
  return result.rows[0]?.role === 'demo';
}

/**
 * Which of the given session ids are still `active`. Used by the in-memory
 * chat-transcript eviction backstop (ai-therapist-224) to find entries whose
 * session ended through a path that never called endChatSession.
 */
export async function getActiveSessionIdsAmong(sessionIds: string[]): Promise<string[]> {
  if (sessionIds.length === 0) return [];
  const result = await pool.query<{ session_id: string }>(
    `SELECT session_id FROM therapy_sessions WHERE session_id = ANY($1::text[]) AND status = 'active'`,
    [sessionIds],
  );
  return result.rows.map((r) => r.session_id);
}
