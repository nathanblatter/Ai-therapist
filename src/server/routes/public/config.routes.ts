// Public (bot-facing) configuration endpoints. No auth required.
import { Router, type RequestHandler } from 'express';
import { getSystemConfig, peekCachedSystemConfig } from '../../utils/sessionHelpers.js';
import { isSystemConfigUnavailable } from '../../utils/systemConfigFallback.js';
import { getQuietHoursStatus, getQuietHoursStatusForOrgConfig } from '../../utils/quietHours.js';
import { getAiModel, getOrganizationBySlug, type VoicesConfig, type LanguagesConfig } from '../../db/index.js';
import { getOrgConfig, toProgramClientConfig } from '../../utils/orgConfig.js';
import { defaultProgramClientConfig } from '../../../shared/programProfiles.js';
import { DEFAULT_CRISIS_CONTACT } from '../../../shared/openingPrompt.js';

import { createLogger } from '../../utils/logger.js';

const log = createLogger('configRoutes');

/** How long the crisis contact waits for the config read. Longer than the
 *  pool's own limit for getting a connection (3 s); it is there for a read on
 *  a connection whose other end has gone, which nothing else cuts short. */
const CRISIS_CONTACT_READ_MS = 4_000;

/** Stands in for a missing name: the label of the app's own crisis button
 *  (client/main/components/Header.tsx). */
const UNNAMED_LINE = 'Crisis Resources';

/**
 * The stored contact, or the default when it has no phone. A name is optional
 * in the admin form, so a contact without one keeps its number and gets a
 * neutral name: with the field blank the browser's end and recovery screens
 * put the 988 Lifeline's name beside the stored number, and with the field
 * absent the opening says "undefined".
 */
function usableContact(stored: unknown): unknown {
  const contact = (stored ?? {}) as { hotline?: unknown; phone?: unknown };
  const text = (value: unknown): string =>
    typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  const phone = text(contact.phone);
  if (!phone) return DEFAULT_CRISIS_CONTACT;
  if (typeof contact.phone === 'string' && text(contact.hotline)) return stored;
  const unnamed = phone === DEFAULT_CRISIS_CONTACT.phone ? DEFAULT_CRISIS_CONTACT.hotline : UNNAMED_LINE;
  return { ...contact, phone, hotline: text(contact.hotline) || unnamed };
}

/**
 * The crisis contact, whatever the database does. The configured one when the
 * config can be read; otherwise the configured one this process last read, at
 * any age; otherwise the built-in default (the same one the server-side
 * GPT-Live opening falls back to). Never throws and never answers empty.
 */
async function crisisContact(): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const config = await Promise.race([
      getSystemConfig(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CRISIS_CONTACT_READ_MS);
      }),
    ]);
    if (config && !isSystemConfigUnavailable(config)) return usableContact(config.crisis_contact);
    if (!config) log.error('The crisis contact could not be read in time; serving the last known one or the default');
  } catch (err) {
    log.error({ err }, 'Failed to read the crisis contact; serving the last known one or the default');
  } finally {
    clearTimeout(timer);
  }
  return usableContact(peekCachedSystemConfig()?.crisis_contact);
}

/** GET /api/config/crisis. Uses nothing from the session. */
export const crisisContactHandler: RequestHandler = async (_req, res) => {
  res.json(await crisisContact());
};

export default function configRoutes(): Router {
  const router = Router();

  // GET /api/config/crisis - crisis contact info. A request that needs no
  // session is answered earlier (middleware/aheadOfSession.ts); this is the
  // same handler for the rest (staff outside the US).
  router.get('/api/config/crisis', crisisContactHandler);

  // GET /api/config/program - organization & program-type UI bootstrap
  // (branding, welfare domains, UX toggles, org crisis contacts, quiet hours).
  // Resolves from the authenticated session's orgId, or optional ?org=<slug>
  // for pre-login / join-link branding, defaulting safely to therapy/research.
  router.get('/api/config/program', async (req, res) => {
    try {
      let orgId: number | null = typeof req.session?.orgId === 'number' ? req.session.orgId : null;
      if (orgId === null && typeof req.query.org === 'string' && req.query.org.trim()) {
        const bySlug = await getOrganizationBySlug(req.query.org.trim());
        orgId = bySlug?.org_id ?? null;
      }
      if (orgId !== null) {
        const orgCfg = await getOrgConfig(orgId);
        if (orgCfg) {
          res.json(toProgramClientConfig(orgCfg));
          return;
        }
      }
      res.json(defaultProgramClientConfig('therapy', 'research'));
    } catch (err) {
      log.error({ err }, 'Failed to fetch program config');
      res.json(defaultProgramClientConfig('therapy', 'research'));
    }
  });

  // GET /api/config/quiet-hours - overnight session-blocking window
  // (ai-therapist-152). The client pre-checks this on load so participants
  // see the overnight screen instead of a failed start. blocksYou mirrors the
  // middleware's role logic: only (non-sandbox) participants are gated.
  router.get('/api/config/quiet-hours', async (req, res) => {
    const role = req.session?.userRole ?? 'participant';
    const gated = role === 'participant' && req.session?.isSandbox !== true;
    const orgId = req.session?.orgId;
    if (typeof orgId === 'number') {
      const orgCfg = await getOrgConfig(orgId);
      if (orgCfg && !orgCfg.isResearchOrg) {
        const status = getQuietHoursStatusForOrgConfig(orgCfg.quietHours);
        res.json({ ...status, blocksYou: status.active && gated });
        return;
      }
    }
    const status = getQuietHoursStatus();
    res.json({ ...status, blocksYou: status.active && gated });
  });

  // GET /api/config/features - feature flags
  router.get('/api/config/features', async (_req, res) => {
    try {
      const config = await getSystemConfig();
      const features = config.features || {
        voice_enabled: true,
        chat_enabled: true,
        session_recording_enabled: false,
        output_modalities: ['audio'],
      };
      res.json(features);
    } catch (err) {
      log.error({ err }, 'Failed to fetch features config');
      res.status(500).json({ error: 'Failed to fetch features config' });
    }
  });

  // GET /api/config/ai-model - selected AI model, plus which voice backend it
  // selects. The participant client reads `voice_backend` at session start to
  // choose between the GPT-Live WebRTC path and the Grok Voice proxy — the
  // admin flips system_config.ai_model and nothing else (docs/grok-voice.md).
  router.get('/api/config/ai-model', async (_req, res) => {
    try {
      const [{ isLiveModel }, { isGrokVoiceModel }] = await Promise.all([
        import('../../utils/liveSessionConfig.js'),
        import('../../utils/grokVoiceConfig.js'),
      ]);
      const model = await getAiModel();
      const voice_backend = isGrokVoiceModel(model) ? 'grok' : isLiveModel(model) ? 'live' : 'unknown';
      res.json({ model, voice_backend });
    } catch (err) {
      log.error({ err }, 'Failed to fetch AI model');
      res.status(500).json({ error: 'Failed to fetch AI model configuration' });
    }
  });

  // GET /api/config/client-logging - client logging config
  router.get('/api/config/client-logging', async (_req, res) => {
    try {
      const config = await getSystemConfig();
      const clientLogging = config.client_logging || { enabled: false };
      res.json(clientLogging);
    } catch (err) {
      log.error({ err }, 'Failed to fetch client logging config');
      res.status(500).json({ error: 'Failed to fetch client logging config' });
    }
  });

  // GET /api/config/voices - enabled voices with metadata
  //
  // Two things happen here beyond reading system_config, both added with the
  // GPT-Live migration:
  //
  //  1. Every configured voice is validated against the GPT-Live voice registry
  //     and enriched from it. An admin typo in system_config would otherwise
  //     reach the participant's picker, then 400 the session creation at the
  //     moment they press start — a failure with no useful explanation. Unknown
  //     voices are dropped here instead, and logged.
  //  2. Each voice reports whether a bundled preview clip exists. The twelve
  //     voices introduced with gpt-live-1 ship no preview audio, so the picker
  //     needs to hide the play control for them rather than offer a button that
  //     404s.
  //
  // Optional ?language= filters to voices appropriate for that language: Bossa
  // and Tempo are Brazilian Portuguese and sound wrong reading English.
  //
  // When the configured model is a Grok Voice model the picker gets xAI's
  // roster instead (utils/grokVoiceConfig.ts). system_config.voices stays the
  // GPT-Live catalogue: switching backends is one admin change (ai_model), and
  // the voice list follows it rather than needing a second edit.
  router.get('/api/config/voices', async (req, res) => {
    try {
      const [{ getLiveVoice, liveVoicesForLanguage, LIVE_DEFAULT_VOICE }, { voicePreviewExists }, grok] =
        await Promise.all([
          import('../../utils/liveSessionConfig.js'),
          import('../../utils/voicePreviews.js'),
          import('../../utils/grokVoiceConfig.js'),
        ]);

      if (grok.isGrokVoiceModel(await getAiModel())) {
        return res.json({
          voices: grok.GROK_VOICES.map((v) => ({
            value: v.value,
            label: v.label,
            description: v.description,
            accent: 'Multilingual',
            presentation: v.presentation,
            source: 'generated',
            hasPreview: voicePreviewExists(v.value),
          })),
          default_voice: grok.GROK_DEFAULT_VOICE,
        });
      }

      const config = await getSystemConfig();
      const voicesConfig = config.voices as VoicesConfig | undefined;

      const language = typeof req.query.language === 'string' ? req.query.language : null;
      const allowed = new Set(liveVoicesForLanguage(language).map((v) => v.value));

      const configured = voicesConfig?.voices?.filter((v) => v.enabled) ?? [];
      const unknown: string[] = [];

      const voices = configured
        .filter((v) => {
          if (!getLiveVoice(v.value)) {
            unknown.push(v.value);
            return false;
          }
          return allowed.has(v.value);
        })
        .map((v) => {
          const meta = getLiveVoice(v.value)!;
          return {
            value: v.value,
            // Admin-authored label/description win; the registry fills any gap.
            label: v.label || meta.label,
            description: v.description || meta.description,
            accent: meta.accent,
            presentation: meta.presentation,
            source: meta.source,
            hasPreview: voicePreviewExists(v.value),
          };
        });

      if (unknown.length > 0) {
        log.warn(
          `Dropping voice(s) not supported by GPT-Live: ${unknown.join(', ')}. ` +
            'Fix system_config.voices — these would fail at session creation.',
        );
      }

      // Fall back through: configured default -> first offered voice -> the
      // documented GPT-Live default. Never return a default that is not in the
      // list we just returned, or the picker opens with nothing selected.
      const configuredDefault = voicesConfig?.default_voice;
      const defaultVoice =
        (configuredDefault && voices.some((v) => v.value === configuredDefault) && configuredDefault) ||
        voices[0]?.value ||
        LIVE_DEFAULT_VOICE;

      res.json({ voices, default_voice: defaultVoice });
    } catch (err) {
      log.error({ err }, 'Failed to fetch voices config');
      res.status(500).json({ error: 'Failed to fetch voices config' });
    }
  });

  // GET /api/config/languages - enabled languages with metadata
  router.get('/api/config/languages', async (_req, res) => {
    try {
      const config = await getSystemConfig();
      const languagesConfig = (config.languages as LanguagesConfig | undefined) ?? {
        languages: [{ value: 'en', label: 'English', description: 'English', enabled: true }],
        default_language: 'en',
      };

      const enabledLanguages = languagesConfig.languages
        ? languagesConfig.languages
            .filter((l) => l.enabled)
            .map((l) => ({ value: l.value, label: l.label, description: l.description }))
        : [];

      res.json({ languages: enabledLanguages, default_language: languagesConfig.default_language });
    } catch (err) {
      log.error({ err }, 'Failed to fetch languages config');
      res.status(500).json({ error: 'Failed to fetch languages config' });
    }
  });

  return router;
}
