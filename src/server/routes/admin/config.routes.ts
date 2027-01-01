// System configuration admin API (therapist/researcher). Reads and edits the
// system_config key/value store that drives crisis contacts, voices, languages
// and system prompts. Public read-only config endpoints live in
// routes/public/config.routes.ts; this router is the privileged write side.
import { Router } from 'express';
import { requireRole } from '../../middleware/auth.js';
import {
  getAllSystemConfig,
  getSystemConfigByKey,
  updateSystemConfig,
  upsertSystemConfig,
  upsertFeaturesKeepingGuardedFlags,
  setGuardedFeatureFlagAudited,
  ASSISTANT_AGENTS_API_FLAG,
  logDataAccess,
  getLastConfigChanges,
  type ConfigLastChange,
  type VoiceOption,
  type LanguageOption,
} from '../../db/index.js';
import { getSystemPrompt, invalidateConfigCache, DEFAULT_MODALITY_PRESETS } from '../../utils/sessionHelpers.js';

import { broadcastSystemAlert } from '../../utils/researcherRooms.js';
import { canonicalJson } from '../../utils/evaluatedConfig.js';
import {
  configValueFingerprint,
  maskConfigChangeForAudit,
  maskConfigValueForAudit,
} from '../../utils/configAuditMask.js';
import {
  AE_DRAFT_RETRY_CONFIG_ERROR,
  AE_DRAFT_RETRY_CONFIG_KEY,
  isValidAeDraftRetryConfig,
} from '../../utils/aeDraftRetryConfig.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('adminConfigRoutes');

/**
 * Keys the admin PUT may CREATE when the row is missing (ai-therapist-275):
 * every key docs/system-config-keys.md lists as admin-editable through this
 * route, with the description a freshly created row gets. Migration 110 seeds
 * most of them, but a database that predates it (or a key such as
 * live_backend_model that no migration seeds) must still be writable from the
 * UI instead of 404ing after the form reports success.
 *
 * Deliberately absent:
 *   crisis_alert  on-call paging; seeded by 044, semantics in docs/on-call-sop.md.
 *                 Stays UPDATE-only so this route can never create a paging
 *                 config that no migration or SOP placed.
 *   content_retention, data_retention, study_protocol  own dedicated routes.
 *   qualtrics.*, work_queue.*, sim_session_*  runtime-written internals.
 * Any key outside the allowlist keeps today's behaviour: updated when the row
 * exists, 404 when it does not.
 */
export const UPSERTABLE_CONFIG_KEYS: Readonly<Record<string, string>> = {
  ai_model: 'Voice/session model id (grok-voice-* selects the Grok proxy, gpt-live-* GPT-Live)',
  live_backend_model: 'Delegated reasoning model behind GPT-Live',
  live_backend_reasoning_effort:
    'GPT-Live backend reasoning.effort (none|low|medium|high; xhigh|max run as high in voice); unset = model default',
  chat_model: 'Typed-chat therapy model (Responses API); code default gpt-5.2',
  transcription_model: 'Transcription model (unused since migration 099: GPT-Live and Grok transcribe internally)',
  transcription_context: 'Transcription prompt/keyword overrides (unused since migration 099)',
  system_prompts: 'System prompts for realtime and chat sessions, plus modality presets',
  features: 'Feature flags to enable/disable functionality',
  session_limits: 'Session duration and frequency limits',
  crisis_contact: 'Crisis contact information displayed to users',
  crisis: 'Crisis risk assessor model and risk-check trigger score',
  voices: 'Available voice options',
  languages: 'Available language options',
  client_logging: 'Enable client-side console logging for debugging',
  deployment_mode: 'Deployment posture: research or clinical',
  evals: 'Eval-system settings (drift monitoring, harness schedule)',
  message_embeddings: 'Background embedding of redacted messages for semantic search',
  redaction_verifier: 'LLM leak check on redacted transcripts',
  shadow_risk_scorer: 'Shadow risk scorer: a second opinion per participant turn, recorded only (default off)',
  attention_ranking: 'Needs-attention scoring for the caseworker dashboard roster',
  email_notifications: 'Kill switch for all outbound email',
  coping_strategies: 'Per-category overrides for the built-in coping technique library',
  grok_voice: 'Grok Voice turn-taking and latency knobs forwarded to session.update',
  grok_refusal_guard: 'Grok Voice refusal-loop breaker',
  adverse_event_draft_retry: 'Late adverse-event drafts for high flags that got none (default off)',
};

/** Largest value an audit row carries whole; beyond it, its size and hash. */
const AUDIT_VALUE_MAX_BYTES = 100_000;

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * The old and new value of a key as the audit row stores them: masked
 * (utils/configAuditMask.ts: contact details and anything that looks like a
 * credential are recorded as changed / unchanged plus a fingerprint, never
 * copied), and a side too large to store is its size and fingerprint.
 * `oldRead` false: the old value could not be read before the write.
 */
export function auditValues(
  key: string,
  oldRead: boolean,
  oldValue: unknown,
  newValue: unknown,
): { old: unknown; new: unknown } {
  const masked = oldRead
    ? maskConfigChangeForAudit(key, oldValue ?? null, newValue ?? null)
    : { old: { not_read: true }, new: maskConfigValueForAudit(key, newValue ?? null) };
  const capped = (shown: unknown, real: unknown): unknown => {
    const bytes = Buffer.byteLength(JSON.stringify(shown ?? null));
    if (bytes <= AUDIT_VALUE_MAX_BYTES) return shown ?? null;
    return { truncated: true, bytes, fp: configValueFingerprint(real ?? null) };
  };
  return { old: oldRead ? capped(masked.old, oldValue) : masked.old, new: capped(masked.new, newValue) };
}

export default function adminConfigRoutes(): Router {
  const router = Router();

  // GET /admin/api/config/modality-defaults - built-in therapeutic-approach
  // presets, used by the SystemPrompts UI to bootstrap editing before any
  // custom presets have been saved to system_config.
  router.get('/admin/api/config/modality-defaults', requireRole('therapist', 'researcher'), (_req, res) => {
    res.json({ presets: DEFAULT_MODALITY_PRESETS });
  });

  // GET /admin/api/tools - registered AI tools with enabled state + usage
  // counts, for the SystemConfig tools panel (ai-therapist-32).
  router.get('/admin/api/tools', requireRole('therapist', 'researcher'), async (_req, res) => {
    try {
      const { toolRegistry } = await import('../../services/toolRegistry.service.js');
      const { getToolInvocationStats } = await import('../../db/index.js');
      const [enabled, stats] = await Promise.all([toolRegistry.getEnabledToolDefinitions(), getToolInvocationStats()]);
      const enabledNames = new Set(enabled.map((d) => d.name));
      const statsByName = new Map(stats.map((s) => [s.tool_name, s]));
      const tools = toolRegistry.getAllToolDefinitions().map((def) => ({
        name: def.name,
        description: def.description,
        enabled: enabledNames.has(def.name),
        invocations: statsByName.get(def.name)?.invocations ?? 0,
        sessions: statsByName.get(def.name)?.sessions ?? 0,
        last_used: statsByName.get(def.name)?.last_used ?? null,
      }));
      res.json({ tools });
    } catch (err) {
      log.error({ err }, 'Failed to list tools');
      res.status(500).json({ error: 'Failed to list tools' });
    }
  });

  // GET /admin/api/config - all configuration, keyed by config_key
  router.get('/admin/api/config', requireRole('therapist', 'researcher'), async (_req, res) => {
    try {
      const rows = await getAllSystemConfig();
      // Who last changed each key, from the audit (updated_by only says who
      // saved last, and the page saves every section at once). Best-effort:
      // without it the page shows the save stamp alone.
      let lastChanges: Record<string, ConfigLastChange> = {};
      try {
        lastChanges = (await getLastConfigChanges()) ?? {};
      } catch (err) {
        log.error({ err }, 'Could not read the configuration change audit');
      }
      const config: Record<string, unknown> = {};
      rows.forEach((row) => {
        config[row.config_key] = {
          value: row.config_value,
          description: row.description,
          updated_at: row.updated_at,
          updated_by: row.updated_by,
          ...(lastChanges[row.config_key] ? { last_change: lastChanges[row.config_key] } : {}),
        };
      });
      // deployment_mode (migration 060) always appears in the response, even
      // on databases that predate the row — default is the research posture.
      if (!config.deployment_mode) {
        config.deployment_mode = {
          value: { mode: 'research' },
          description:
            'Deployment posture: research or clinical (default; migration 060 seeds the row, this database predates it)',
          updated_at: null,
          updated_by: null,
        };
      }
      res.json(config);
    } catch (err) {
      log.error({ err }, 'Failed to fetch system configuration');
      res.status(500).json({ error: 'Failed to fetch system configuration' });
    }
  });

  // GET /admin/api/config/system-prompt-preview - fully interpolated prompt.
  // Must be registered BEFORE /admin/api/config/:key so it isn't matched as a key.
  router.get('/admin/api/config/system-prompt-preview', requireRole('researcher'), async (req, res) => {
    const sessionType = typeof req.query.sessionType === 'string' ? req.query.sessionType : 'realtime';
    const language = typeof req.query.language === 'string' ? req.query.language : 'en';

    if (!['realtime', 'chat'].includes(sessionType)) {
      return res.status(400).json({ error: 'sessionType must be either "realtime" or "chat"' });
    }

    try {
      const requestedOrgId =
        typeof req.query.orgId === 'string' && /^\d+$/.test(req.query.orgId) ? Number(req.query.orgId) : null;
      const effectiveOrgId = requestedOrgId ?? (typeof req.session?.orgId === 'number' ? req.session.orgId : null);
      const interpolatedPrompt =
        effectiveOrgId !== null
          ? await getSystemPrompt(language, sessionType, undefined, effectiveOrgId)
          : await getSystemPrompt(language, sessionType);
      res.json({
        success: true,
        sessionType,
        language,
        ...(effectiveOrgId !== null ? { orgId: effectiveOrgId } : {}),
        prompt: interpolatedPrompt,
        characterCount: interpolatedPrompt.length,
      });
    } catch (err) {
      log.error({ err }, 'Failed to generate system prompt preview');
      res.status(500).json({ error: 'Failed to generate system prompt preview' });
    }
  });

  // GET /admin/api/config/:key - a single configuration entry
  router.get('/admin/api/config/:key', requireRole('therapist', 'researcher'), async (req, res) => {
    const { key } = req.params;
    try {
      const row = await getSystemConfigByKey(key);
      if (!row) {
        // Same fallback as the list endpoint: deployment_mode reads as
        // 'research' until the migration-060 row exists.
        if (key === 'deployment_mode') {
          return res.json({
            key,
            value: { mode: 'research' },
            description:
              'Deployment posture: research or clinical (default; migration 060 seeds the row, this database predates it)',
            updated_at: null,
            updated_by: null,
          });
        }
        return res.status(404).json({ error: 'Configuration key not found' });
      }
      res.json({
        key: row.config_key,
        value: row.config_value,
        description: row.description,
        updated_at: row.updated_at,
        updated_by: row.updated_by,
      });
    } catch (err) {
      log.error({ err }, 'Failed to fetch configuration');
      res.status(500).json({ error: 'Failed to fetch configuration' });
    }
  });

  // PUT /admin/api/config/features/assistant-agents-api - the ONLY way to turn
  // features.assistant_agents_api_enabled on or off. Body: { enabled: boolean }.
  // The flag moves the staff assistant onto a backend that stores sessions at
  // OpenAI (docs/agents-api-evaluation.md), so the change is explicit (a save
  // of the whole `features` object below never touches it) and audited in the
  // same transaction (data_access_log, action 'config_flag_change': who, when,
  // old and new value). system_config has no organisation column, so the
  // switch applies to every organisation on this server.
  router.put('/admin/api/config/features/assistant-agents-api', requireRole('researcher'), async (req, res) => {
    const enabled: unknown = req.body?.enabled;
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be true or false' });
    }
    try {
      const change = await setGuardedFeatureFlagAudited(
        ASSISTANT_AGENTS_API_FLAG,
        enabled,
        {
          userId: req.session.userId ?? null,
          username: req.session.username ?? null,
          role: req.session.userRole ?? null,
        },
        UPSERTABLE_CONFIG_KEYS.features,
      );
      invalidateConfigCache();
      if (change.changed) {
        log.info(
          `Config flag features.${ASSISTANT_AGENTS_API_FLAG} set to ${enabled} by ${req.session.username} (all organisations)`,
        );
      }
      res.json({
        success: true,
        enabled,
        previous: change.previous,
        changed: change.changed,
        updated_at: change.row.updated_at,
        updated_by: change.row.updated_by,
      });
    } catch (err) {
      log.error({ err }, 'Failed to change the assistant backend flag');
      res.status(500).json({ error: 'Failed to change the assistant backend flag; nothing was changed' });
    }
  });

  // PUT /admin/api/config/:key - update a configuration entry
  router.put('/admin/api/config/:key', requireRole('researcher'), async (req, res) => {
    const { key } = req.params;
    const { value } = req.body;

    if (!value) {
      return res.status(400).json({ error: 'Configuration value is required' });
    }
    if (key === 'features' && (typeof value !== 'object' || Array.isArray(value))) {
      return res.status(400).json({ error: 'features must be an object' });
    }

    if (key === AE_DRAFT_RETRY_CONFIG_KEY && !isValidAeDraftRetryConfig(value)) {
      return res.status(400).json({ error: AE_DRAFT_RETRY_CONFIG_ERROR });
    }

    try {
      // Validate voices config
      if (key === 'voices') {
        if (!value.voices || !Array.isArray(value.voices)) {
          return res.status(400).json({ error: 'voices must be an array' });
        }
        const enabledVoices = (value.voices as VoiceOption[]).filter((v) => v.enabled);
        if (enabledVoices.length === 0) {
          return res.status(400).json({ error: 'At least one voice must be enabled' });
        }
        const defaultVoice = (value.voices as VoiceOption[]).find((v) => v.value === value.default_voice && v.enabled);
        if (!defaultVoice) {
          return res.status(400).json({ error: 'default_voice must be one of the enabled voices' });
        }
        for (const voice of value.voices) {
          if (!voice.value || !voice.label) {
            return res.status(400).json({ error: 'Each voice must have value and label' });
          }
        }
      }

      // Validate languages config
      if (key === 'languages') {
        if (!value.languages || !Array.isArray(value.languages)) {
          return res.status(400).json({ error: 'languages must be an array' });
        }
        const enabledLanguages = (value.languages as LanguageOption[]).filter((l) => l.enabled);
        if (enabledLanguages.length === 0) {
          return res.status(400).json({ error: 'At least one language must be enabled' });
        }
        const defaultLanguage = (value.languages as LanguageOption[]).find(
          (l) => l.value === value.default_language && l.enabled,
        );
        if (!defaultLanguage) {
          return res.status(400).json({ error: 'default_language must be one of the enabled languages' });
        }
        for (const language of value.languages) {
          if (!language.value || !language.label) {
            return res.status(400).json({ error: 'Each language must have value and label' });
          }
        }
      }

      // Validate system_prompts config
      if (key === 'system_prompts') {
        if (!value.realtime || !value.chat) {
          return res.status(400).json({ error: 'system_prompts must have both realtime and chat prompts' });
        }
        for (const promptType of ['realtime', 'chat']) {
          if (!value[promptType].prompt) {
            return res.status(400).json({ error: `${promptType} prompt is required` });
          }
          if (value[promptType].prompt.length < 100) {
            return res.status(400).json({ error: `${promptType} prompt must be at least 100 characters` });
          }
        }
        const now = new Date().toISOString();
        value.realtime.last_modified = now;
        value.chat.last_modified = now;
      }

      // Allowlisted keys are upserted so a fresh database (or one predating
      // the seed migration) gets the row on first save; everything else is an
      // UPDATE that 404s when the row is absent, so arbitrary keys cannot be
      // created from the UI.
      const description = Object.prototype.hasOwnProperty.call(UPSERTABLE_CONFIG_KEYS, key)
        ? UPSERTABLE_CONFIG_KEYS[key]
        : undefined;
      // `features` goes through a save that keeps guarded flags as stored: the
      // screen sends the whole object as it was when the tab loaded, and a
      // stale tab must not switch the assistant backend flag back on (or off).
      // What the row held before this save, for the audit row below. A read
      // that fails does not stop the save: the audit then says the old value
      // was not read, which is different from "there was none".
      let previous: { read: boolean; value: unknown } = { read: false, value: null };
      try {
        previous = { read: true, value: (await getSystemConfigByKey(key))?.config_value ?? null };
      } catch (err) {
        log.error({ err }, `Could not read ${key} before changing it; the audit row will not carry the old value`);
      }
      const updated =
        key === 'features'
          ? await upsertFeaturesKeepingGuardedFlags(value, req.session.username, UPSERTABLE_CONFIG_KEYS.features)
          : description !== undefined
            ? await upsertSystemConfig(key, value, req.session.username, description)
            : await updateSystemConfig(key, value, req.session.username);
      if (!updated) {
        return res.status(404).json({ error: 'Configuration key not found' });
      }

      // Force the public/realtime config cache to reload on next read.
      invalidateConfigCache();

      log.info(`Config updated: ${key} by ${req.session.username}`);

      // Every change to system_config is recorded (harness PRD R3 review):
      // who, which key, the old and the new value, when (the row's
      // created_at). Same log and action as the guarded-flag change above,
      // so the Data Access screen and the IRB packet show both. Until this,
      // the only trace of a researcher switching a safety or privacy switch
      // was updated_by, overwritten by the next save. Best-effort like every
      // logDataAccess row: a failed insert is logged and the save stands.
      //
      // A save that altered nothing writes no row and is not announced: the
      // System Config page saves all its sections at once, and ten rows per
      // click, nine of them saying "no change", would bury the one that
      // matters. When the old value could not be read the row IS written
      // (changed: null), because a change cannot be ruled out.
      const changed = previous.read ? !sameJson(previous.value, updated.config_value) : null;
      if (changed !== false) {
        void logDataAccess({
          accessedBy: req.session.userId ?? null,
          role: req.session.userRole ?? null,
          action: 'config_flag_change',
          detail: {
            key,
            ...auditValues(key, previous.read, previous.value, updated.config_value),
            changed,
            actor_username: req.session.username ?? null,
            scope: 'all organisations',
          },
        });
        // And shown live to every researcher who is signed in: the key and who
        // changed it, never the value.
        try {
          if (global.io) {
            broadcastSystemAlert(global.io, 'system:config-changed', {
              key,
              changedBy: req.session.username ?? null,
              changedAt: updated.updated_at,
            });
          }
        } catch (err) {
          log.error({ err }, 'Failed to announce the configuration change');
        }
      }

      res.json({
        success: true,
        key: updated.config_key,
        value: updated.config_value,
        updated_at: updated.updated_at,
        updated_by: updated.updated_by,
      });
    } catch (err) {
      log.error({ err }, 'Failed to update configuration');
      res.status(500).json({ error: 'Failed to update configuration' });
    }
  });

  return router;
}
