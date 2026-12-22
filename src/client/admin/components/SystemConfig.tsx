import { useState, useEffect, useRef } from 'react';
import { Save, RotateCcw, AlertCircle, CheckCircle } from 'react-feather';
import { getJson, postJson } from '../../shared/http';
import ConfigEvalNotice from './ConfigEvalNotice';
import ConfigChangeLog from './ConfigChangeLog';
import { useSocket } from '../hooks/useSocket';
// Canonical config-blob shapes are shared with the server (src/shared).
// Fields the stored blob may omit are optional there; the form state below
// keeps every field present and default-fills on read.
import type {
  CrisisContact,
  SessionLimits,
  VoiceOption,
  LanguageOption,
  VoicesConfig,
  LanguagesConfig,
} from '../../../shared/systemConfig';
import { DEFAULT_VENDOR_CEILING_MINUTES } from '../../../shared/systemConfig';

type CrisisContactForm = Required<CrisisContact>;
type SessionLimitsForm = Required<SessionLimits>;
type VoicesForm = Required<VoicesConfig>;
type LanguagesForm = Required<LanguagesConfig>;
type VoiceEntry = VoiceOption;
type LanguageEntry = LanguageOption;

/** On-call crisis paging (ai-therapist-25a): who gets an SMS when a session
 *  is flagged high-severity, and whether that's on at all. Distinct from
 *  CrisisContact above, which is the number shown TO participants. */
interface CrisisAlert {
  enabled: boolean;
  phone: string | null;
}

interface Features {
  voice_enabled: boolean;
  chat_enabled: boolean;
  session_recording_enabled: boolean;
  output_modalities: string[];
  /** AI tools removed from new sessions (ai-therapist-32). */
  disabled_tools?: string[];
  /** Phase 2 research telemetry gates (migration 095). Default off; enable
   *  only under an IRB protocol that authorizes the stream. */
  telemetry_interaction_timing?: boolean;
  telemetry_engagement_events?: boolean;
  telemetry_acoustic_features?: boolean;
  /** De-identified admin-app usage telemetry (migration 096). Staff-facing
   *  product telemetry, default on; stores no user identity. */
  telemetry_admin_usage?: boolean;
  /** Periodic role re-grounding over the sideband (sidebandManager.service). */
  regrounding_enabled?: boolean;
  /** Lead-conversation steering for new sessions (sessionHelpers resolveLeadConversation). Default off. */
  lead_conversation_enabled?: boolean;
  /** Participant-facing reflections view (ai-therapist-204). Default off;
   *  changes what participants see, so enable only with IRB sign-off. */
  participant_reflections_enabled?: boolean;
  /** Voice sessions that end without usable participant audio also get an
   *  automatic technical_failure row on the Study Ops deviation list
   *  (ai-therapist-372). Default off: that list feeds the IRB packet and its
   *  auto rows cannot be deleted. The server logs the problem either way. */
  participant_audio_auto_deviation?: boolean;
  /** Admin assistant on the OpenAI Agents API backend (docs/agents-api-evaluation.md). Default off.
   *  Shown here, but never changed by saving this object: the server ignores it
   *  in a `features` save and only its own endpoint switches it. */
  assistant_agents_api_enabled?: boolean;
}

interface AiToolInfo {
  name: string;
  description: string;
  enabled: boolean;
  invocations: number;
  sessions: number;
  last_used: string | null;
}

interface AiModel {
  model: string;
  description: string;
}

interface ClientLogging {
  enabled: boolean;
}

interface ConfigEntry<T> {
  value: T;
  updated_at?: string;
  updated_by?: string;
}

interface SystemConfigData {
  crisis_contact?: ConfigEntry<CrisisContact>;
  crisis_alert?: ConfigEntry<CrisisAlert>;
  session_limits?: ConfigEntry<SessionLimits>;
  features?: ConfigEntry<Features>;
  ai_model?: ConfigEntry<AiModel>;
  transcription_model?: ConfigEntry<AiModel>;
  client_logging?: ConfigEntry<ClientLogging>;
  grok_voice?: ConfigEntry<Record<string, unknown>>;
  voices?: ConfigEntry<VoicesConfig>;
  languages?: ConfigEntry<LanguagesConfig>;
}

// Latest OpenAI Realtime + transcription models, offered as a good/cheap pair
// each. Kept in sync with the migration 030 defaults and the server fallbacks
// in db/stats.queries.ts.
//
// The voice BACKEND is selected by this same value (docs/gpt-live.md,
// docs/grok-voice.md): a gpt-live-* id runs OpenAI GPT-Live over WebRTC with a
// delegated reasoning backend; a grok-voice-* id runs xAI's Grok Voice through
// the server-side proxy. Switching is this one field — no redeploy, and each
// new session picks up the current value.
const REALTIME_MODEL_OPTIONS = [
  {
    model: 'gpt-live-1.2',
    tier: 'OpenAI GPT-Live',
    description: 'Full-duplex voice model; delegates reasoning to the backend in live_backend_model',
  },
  {
    model: 'gpt-live-1.1',
    tier: 'OpenAI GPT-Live (previous)',
    description: 'The voice model before gpt-live-1.2 (code default from 2026-12-01); kept for rolling back',
  },
  {
    model: 'gpt-live-1',
    tier: 'OpenAI GPT-Live (previous)',
    description: 'The voice model sessions ran on until 2026-12-01; OpenAI shuts it down on 2027-06-01',
  },
  {
    model: 'grok-voice-3.0',
    tier: 'xAI Grok Voice',
    description: 'Grok Voice 3.0 (pinned release) via the server-side proxy; needs XAI_API_KEY on the server',
  },
  {
    model: 'grok-voice-latest',
    tier: 'xAI Grok Voice',
    description:
      "Speech-to-speech model via the server-side proxy, following xAI's latest release (3.0 since 2026-10-14); needs XAI_API_KEY on the server",
  },
  { model: 'gpt-realtime-2.1-mini', tier: 'Legacy', description: 'Realtime API (no longer wired to a session path)' },
  { model: 'gpt-realtime-2.1', tier: 'Legacy', description: 'Realtime API (no longer wired to a session path)' },
];

const TRANSCRIPTION_MODEL_OPTIONS = [
  { model: 'gpt-4o-mini-transcribe', tier: 'Cheaper', description: 'Latest cost-effective transcription model' },
  { model: 'gpt-4o-transcribe', tier: 'Best accuracy', description: 'Latest highest-accuracy transcription model' },
];

// Description stored alongside an admin-entered pinned snapshot so it is
// recognisable in config exports and on reload.
const PINNED_DESCRIPTION = 'Pinned snapshot (admin-entered)';

// Free-text "pinned snapshot" card rendered under each model radio list
// (ai-therapist-61): lets a researcher enter an exact dated model string so
// the model stays frozen for a study period instead of floating with the alias.
function PinnedModelOption({
  radioGroup,
  currentModel,
  presetModels,
  placeholder,
  onSelect,
}: {
  radioGroup: string;
  currentModel: string;
  presetModels: string[];
  placeholder: string;
  onSelect: (model: string) => void;
}) {
  const isCustom = !presetModels.includes(currentModel);
  return (
    <div
      className={`p-4 rounded-lg border-2 transition ${
        isCustom ? 'border-royal bg-blue-50' : 'border-gray-200 hover:border-gray-300 bg-white'
      }`}
    >
      <div className="flex items-center justify-between mb-2">
        <div>
          <p className="font-medium text-gray-900">Pinned snapshot</p>
          <p className="text-xs text-gray-500">
            Enter an exact dated model string to freeze the model for a study period. Upgrades then become a deliberate
            config change instead of following the alias.
          </p>
        </div>
        <input
          type="radio"
          name={radioGroup}
          checked={isCustom}
          onChange={() => onSelect('')}
          className="w-4 h-4 text-royal border-gray-300 focus:ring-royal"
        />
      </div>
      <input
        type="text"
        value={isCustom ? currentModel : ''}
        onChange={(e) => onSelect(e.target.value)}
        placeholder={placeholder}
        className="w-full px-3 py-2 border border-gray-300 rounded-lg font-mono text-sm focus:outline-none focus:ring-2 focus:ring-royal"
      />
      {isCustom && !currentModel.trim() && (
        <p className="text-xs text-red-600 mt-1">Enter a model string (or pick a preset above) before saving.</p>
      )}
    </div>
  );
}

export default function SystemConfig() {
  const [config, setConfig] = useState<SystemConfigData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [hasChanges, setHasChanges] = useState(false);

  // Local state for form fields
  const [crisisContact, setCrisisContact] = useState<CrisisContactForm>({
    hotline: '',
    phone: '',
    text: '',
    enabled: true,
  });

  const [crisisAlert, setCrisisAlert] = useState<CrisisAlert>({
    enabled: true,
    phone: null,
  });

  const [sessionLimits, setSessionLimits] = useState<SessionLimitsForm>({
    max_duration_minutes: 30,
    max_sessions_per_day: 3,
    cooldown_minutes: 30,
    vendor_ceiling_minutes: DEFAULT_VENDOR_CEILING_MINUTES,
    enabled: true,
  });

  const [features, setFeatures] = useState<Features>({
    voice_enabled: true,
    chat_enabled: true,
    session_recording_enabled: false,
    output_modalities: ['audio'],
  });

  const [aiModel, setAiModel] = useState<AiModel>({
    model: 'gpt-realtime-2.1-mini',
    description: 'Latest cost-effective realtime model',
  });

  const [transcriptionModel, setTranscriptionModel] = useState<AiModel>({
    model: 'gpt-4o-mini-transcribe',
    description: 'Latest cost-effective transcription model',
  });

  // Grok Voice turn-taking knobs (system_config.grok_voice; docs/grok-voice.md).
  const [grokTuning, setGrokTuning] = useState({
    vad: { threshold: 0.85, silence_duration_ms: 500, prefix_padding_ms: 333 },
    reasoning_effort: 'none' as 'none' | 'high',
    speed: 1.0,
    reconnect_window_s: 75,
  });

  const [clientLogging, setClientLogging] = useState<ClientLogging>({
    enabled: false,
  });

  // The voice backend follows aiModel. Under Grok the participant picker is
  // served xAI's roster from code (utils/grokVoiceConfig.ts), not from
  // system_config.voices, so the OpenAI editor below is hidden and the active
  // roster is shown read-only instead. Under GPT-Live the reverse.
  const grokActive = aiModel.model.startsWith('grok-voice');
  const [grokVoices, setGrokVoices] = useState<Array<{ value: string; label: string; description: string }>>([]);
  useEffect(() => {
    if (!grokActive) return;
    getJson<{ voices?: Array<{ value: string; label: string; description: string }> }>('/api/config/voices')
      .then((data) => setGrokVoices(data.voices ?? []))
      .catch(() => setGrokVoices([]));
  }, [grokActive]);

  const [voices, setVoices] = useState<VoicesForm>({
    voices: [],
    default_voice: 'cedar',
  });

  const [languages, setLanguages] = useState<LanguagesForm>({
    languages: [],
    default_language: 'en',
  });

  // New voice/language form states
  const [aiTools, setAiTools] = useState<AiToolInfo[]>([]);
  const [newVoice, setNewVoice] = useState<Omit<VoiceEntry, 'enabled'>>({ value: '', label: '', description: '' });
  const [newLanguage, setNewLanguage] = useState<Omit<LanguageEntry, 'enabled'>>({
    value: '',
    label: '',
    description: '',
    systemPromptAddition: '',
  });

  // Bumped to read the configuration again without the loading state (a
  // change made elsewhere).
  const [quietReloads, setQuietReloads] = useState(0);
  useEffect(() => {
    fetchConfig({ quiet: quietReloads > 0 });
  }, [quietReloads]);

  // Someone saved a setting (this tab included: the server announces every
  // change to all signed-in researchers). The form is reloaded only when it
  // holds no unsaved edits; otherwise the notice says who changed what, and
  // the reload is the reader's to press, so nothing they typed is discarded.
  const { socket } = useSocket();
  const [remoteChange, setRemoteChange] = useState<{ key: string; changedBy: string | null } | null>(null);
  const hasChangesRef = useRef(false);
  const savingRef = useRef(false);
  useEffect(() => {
    hasChangesRef.current = hasChanges;
    savingRef.current = saving;
  }, [hasChanges, saving]);
  useEffect(() => {
    if (!socket) return;
    const onChanged = (payload: { key?: unknown; changedBy?: unknown }) => {
      if (savingRef.current) return; // our own save reloads when it finishes
      const change = {
        key: typeof payload?.key === 'string' ? payload.key : 'a setting',
        changedBy: typeof payload?.changedBy === 'string' ? payload.changedBy : null,
      };
      if (hasChangesRef.current) {
        setRemoteChange(change);
      } else {
        setRemoteChange(null);
        setQuietReloads((n) => n + 1);
      }
    };
    socket.on('system:config-changed', onChanged);
    return () => {
      socket.off('system:config-changed', onChanged);
    };
  }, [socket]);

  const fetchConfig = async (opts: { quiet?: boolean } = {}) => {
    // quiet: a reload caused by someone else's change keeps the page on
    // screen instead of swapping it for the loading state.
    if (!opts.quiet) setLoading(true);
    setError(null);

    try {
      const data = await getJson<SystemConfigData>('/admin/api/config', { fallback: 'Failed to fetch configuration' });
      setConfig(data);

      // Registered AI tools + usage counts (non-fatal if unavailable).
      getJson<{ tools: AiToolInfo[] }>('/admin/api/tools')
        .then((t) => setAiTools(t.tools))
        .catch(() => {
          /* tools panel just stays empty */
        });

      // Populate form fields (default-fill the optional blob fields so the
      // form state always has every input's value present).
      if (data.crisis_contact) {
        setCrisisContact({ text: '', enabled: true, ...data.crisis_contact.value });
      }
      if (data.crisis_alert) {
        setCrisisAlert(data.crisis_alert.value);
      }
      if (data.session_limits) {
        setSessionLimits({
          max_duration_minutes: 30,
          max_sessions_per_day: 3,
          cooldown_minutes: 30,
          vendor_ceiling_minutes: DEFAULT_VENDOR_CEILING_MINUTES,
          ...data.session_limits.value,
        });
      }
      if (data.features) {
        setFeatures(data.features.value);
      }
      if (data.ai_model) {
        setAiModel(data.ai_model.value);
      }
      if (data.transcription_model) {
        setTranscriptionModel(data.transcription_model.value);
      }
      if (data.client_logging) {
        setClientLogging(data.client_logging.value);
      }
      if (data.grok_voice?.value) {
        const v = data.grok_voice.value as Partial<typeof grokTuning>;
        setGrokTuning((prev) => ({ ...prev, ...v, vad: { ...prev.vad, ...(v.vad ?? {}) } }));
      }
      if (data.voices) {
        setVoices({ voices: [], default_voice: 'cedar', ...data.voices.value });
      }
      if (data.languages) {
        setLanguages({ languages: [], default_language: 'en', ...data.languages.value });
      }

      setHasChanges(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSave = async () => {
    // A blank pinned-snapshot field would silently fall back to the server
    // default — refuse to save until a model string is entered.
    if (!aiModel.model.trim() || !transcriptionModel.model.trim()) {
      setError('Model selection is empty — enter a pinned model string or pick a preset.');
      return;
    }

    setSaving(true);
    setError(null);
    setSaveSuccess(null);

    try {
      const putConfig = (key: string, value: unknown, fallback: string) =>
        postJson(`/admin/api/config/${key}`, { value }, { method: 'PUT', fallback });

      await putConfig('crisis_contact', crisisContact, 'Failed to save crisis contact');
      // Crisis alert (on-call paging)
      await putConfig('crisis_alert', crisisAlert, 'Failed to save crisis alert config');
      await putConfig('session_limits', sessionLimits, 'Failed to save session limits');
      await putConfig('features', features, 'Failed to save features');
      await putConfig('ai_model', aiModel, 'Failed to save AI model');
      await putConfig('transcription_model', transcriptionModel, 'Failed to save transcription model');
      await putConfig('grok_voice', grokTuning, 'Failed to save Grok Voice tuning');
      await putConfig('client_logging', clientLogging, 'Failed to save client logging');
      await putConfig('voices', voices, 'Failed to save voices');
      await putConfig('languages', languages, 'Failed to save languages');

      setSaveSuccess('Configuration saved successfully!');
      setHasChanges(false);

      // Refresh config to get updated timestamps
      await fetchConfig();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    if (window.confirm('Are you sure you want to reset to the last saved configuration?')) {
      fetchConfig();
    }
  };

  const updateCrisisContact = (field: keyof CrisisContact, value: string | boolean) => {
    setCrisisContact((prev) => ({ ...prev, [field]: value }));
    setHasChanges(true);
  };

  const updateCrisisAlert = (field: keyof CrisisAlert, value: string | boolean | null) => {
    setCrisisAlert((prev) => ({ ...prev, [field]: value }));
    setHasChanges(true);
  };

  const updateSessionLimits = (field: keyof SessionLimits, value: number | boolean) => {
    setSessionLimits((prev) => ({ ...prev, [field]: value }));
    setHasChanges(true);
  };

  const updateFeatures = (field: keyof Features, value: boolean | string[]) => {
    setFeatures((prev) => ({ ...prev, [field]: value }));
    setHasChanges(true);
  };

  // The assistant backend switch is not part of the form: it is sent on its own,
  // at once, to its own endpoint (which records who switched it), and Save
  // cannot change it. So a tab left open cannot switch it back later.
  const setAssistantAgentsApi = async (enabled: boolean) => {
    if (
      enabled &&
      !window.confirm(
        'Switch the staff assistant to the OpenAI Agents API backend?\n\n' +
          'OpenAI stores each question and the figures used to answer it until the app deletes them, ' +
          'with no zero-data-retention option. This applies to every organisation on this server, takes ' +
          'effect at once, and is recorded in the Data access audit log. Leave it off for the study ' +
          'unless the IRB has approved it.',
      )
    ) {
      return;
    }
    setError(null);
    try {
      const data = await postJson<{ enabled?: boolean } | null>(
        '/admin/api/config/features/assistant-agents-api',
        { enabled },
        { method: 'PUT', fallback: 'Failed to switch the assistant backend' },
      );
      setFeatures((prev) => ({ ...prev, assistant_agents_api_enabled: data?.enabled === true }));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleTool = (name: string, enabled: boolean) => {
    const disabled = new Set(features.disabled_tools ?? []);
    if (enabled) disabled.delete(name);
    else disabled.add(name);
    updateFeatures('disabled_tools', Array.from(disabled));
  };

  const updateAiModel = (model: string, description: string) => {
    setAiModel({ model, description });
    setHasChanges(true);
  };

  const updateTranscriptionModel = (model: string, description: string) => {
    setTranscriptionModel({ model, description });
    setHasChanges(true);
  };

  const updateClientLogging = (field: keyof ClientLogging, value: boolean) => {
    setClientLogging((prev) => ({ ...prev, [field]: value }));
    setHasChanges(true);
  };

  const updateVoiceField = (index: number, field: keyof VoiceEntry, value: string | boolean) => {
    const updated = { ...voices };
    updated.voices = [...updated.voices];
    updated.voices[index] = { ...updated.voices[index], [field]: value };
    setVoices(updated);
    setHasChanges(true);
  };

  const toggleVoiceEnabled = (index: number) => {
    const updated = { ...voices };
    updated.voices = [...updated.voices];
    updated.voices[index] = { ...updated.voices[index], enabled: !updated.voices[index].enabled };
    setVoices(updated);
    setHasChanges(true);
  };

  const deleteVoice = (index: number) => {
    const updated = { ...voices };
    updated.voices = updated.voices.filter((_, i) => i !== index);
    setVoices(updated);
    setHasChanges(true);
  };

  const addNewVoiceToList = () => {
    if (!newVoice.value || !newVoice.label) {
      alert('Voice code and label are required');
      return;
    }
    const updated = { ...voices };
    updated.voices = [...updated.voices, { ...newVoice, enabled: true }];
    setVoices(updated);
    setNewVoice({ value: '', label: '', description: '' });
    setHasChanges(true);
  };

  const updateLanguageField = (index: number, field: keyof LanguageEntry, value: string | boolean) => {
    const updated = { ...languages };
    updated.languages = [...updated.languages];
    updated.languages[index] = { ...updated.languages[index], [field]: value };
    setLanguages(updated);
    setHasChanges(true);
  };

  const toggleLanguageEnabled = (index: number) => {
    const updated = { ...languages };
    updated.languages = [...updated.languages];
    updated.languages[index] = { ...updated.languages[index], enabled: !updated.languages[index].enabled };
    setLanguages(updated);
    setHasChanges(true);
  };

  const deleteLanguage = (index: number) => {
    const updated = { ...languages };
    updated.languages = updated.languages.filter((_, i) => i !== index);
    setLanguages(updated);
    setHasChanges(true);
  };

  const addNewLanguageToList = () => {
    if (!newLanguage.value || !newLanguage.label) {
      alert('Language code and label are required');
      return;
    }
    const updated = { ...languages };
    updated.languages = [...updated.languages, { ...newLanguage, enabled: true }];
    setLanguages(updated);
    setNewLanguage({ value: '', label: '', description: '', systemPromptAddition: '' });
    setHasChanges(true);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-gray-500">Loading configuration...</p>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-4xl">
      <ConfigEvalNotice refreshKey={saving} />
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-2xl font-bold text-gray-900">System Configuration</h2>
        <div className="flex gap-2">
          <button
            onClick={handleReset}
            disabled={!hasChanges || saving}
            className="flex items-center gap-2 px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 transition disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <RotateCcw size={16} />
            Reset
          </button>
          <button
            onClick={handleSave}
            disabled={!hasChanges || saving}
            className="flex items-center gap-2 px-4 py-2 bg-royal text-white rounded-lg hover:bg-navy transition disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Save size={16} />
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded-lg flex items-start gap-3">
          <AlertCircle className="text-red-600 flex-shrink-0 mt-0.5" size={20} />
          <div>
            <p className="text-red-800 font-semibold">Error</p>
            <p className="text-red-700 text-sm">{error}</p>
          </div>
        </div>
      )}

      {remoteChange && (
        <div
          className="mb-4 p-4 bg-amber-50 border border-amber-200 rounded-lg flex items-start gap-3"
          data-testid="config-remote-change"
        >
          <AlertCircle className="text-amber-600 flex-shrink-0 mt-0.5" size={20} />
          <div className="flex-1">
            <p className="text-amber-900 font-semibold">
              {remoteChange.changedBy ?? 'Someone'} just changed {remoteChange.key}
            </p>
            <p className="text-amber-800 text-sm">
              This page still shows the values from before that change, with your unsaved edits. Reloading discards your
              edits; saving writes them over the sections you changed.
            </p>
          </div>
          <button
            onClick={() => {
              setRemoteChange(null);
              fetchConfig();
            }}
            className="px-3 py-1.5 text-sm border border-amber-300 rounded-lg hover:bg-amber-100 transition"
          >
            Reload
          </button>
        </div>
      )}

      {saveSuccess && (
        <div className="mb-4 p-4 bg-green-50 border border-green-200 rounded-lg flex items-start gap-3">
          <CheckCircle className="text-green-600 flex-shrink-0 mt-0.5" size={20} />
          <div>
            <p className="text-green-800 font-semibold">Success</p>
            <p className="text-green-700 text-sm">{saveSuccess}</p>
          </div>
        </div>
      )}

      {/* Crisis Contact Configuration */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Crisis Contact Information</h3>
        <p className="text-sm text-gray-600 mb-4">
          This information is displayed to users in the AI's initial message and when crisis keywords are detected.
        </p>

        <div className="space-y-4">
          <div className="flex items-center gap-2 mb-4">
            <input
              type="checkbox"
              id="crisis-enabled"
              checked={crisisContact.enabled}
              onChange={(e) => updateCrisisContact('enabled', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
            <label htmlFor="crisis-enabled" className="text-sm font-medium text-gray-700">
              Display crisis information to users
            </label>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Hotline Name</label>
            <input
              type="text"
              value={crisisContact.hotline}
              onChange={(e) => updateCrisisContact('hotline', e.target.value)}
              placeholder="988 Suicide & Crisis Lifeline"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Phone Number</label>
            <input
              type="text"
              value={crisisContact.phone}
              onChange={(e) => updateCrisisContact('phone', e.target.value)}
              placeholder="988"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Crisis Text Line (optional)</label>
            <input
              type="text"
              value={crisisContact.text}
              onChange={(e) => updateCrisisContact('text', e.target.value)}
              placeholder="Text HOME to 741741"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
            />
          </div>
        </div>
      </div>

      {/* On-Call Crisis Paging (ai-therapist-25a) */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">On-Call Crisis Paging</h3>
        <p className="text-sm text-gray-600 mb-4">
          When a session is flagged HIGH severity, an SMS pages this phone via the iMessage relay — in addition to the
          admin dashboard toast, which only reaches someone with the dashboard open. Failure to send never blocks the
          session.
        </p>

        <div className="space-y-4">
          <div className="flex items-center gap-2 mb-4">
            <input
              type="checkbox"
              id="crisis-alert-enabled"
              checked={crisisAlert.enabled}
              onChange={(e) => updateCrisisAlert('enabled', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
            <label htmlFor="crisis-alert-enabled" className="text-sm font-medium text-gray-700">
              Page the on-call phone on high-severity crisis flags
            </label>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">On-Call Phone Number</label>
            <input
              type="text"
              value={crisisAlert.phone ?? ''}
              onChange={(e) => updateCrisisAlert('phone', e.target.value || null)}
              placeholder="+15551234567 (blank = use CRISIS_ALERT_PHONE env var)"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
            />
            <p className="text-xs text-gray-500 mt-1">
              Leave blank to fall back to the server&apos;s CRISIS_ALERT_PHONE environment variable.
            </p>
          </div>
        </div>
      </div>

      {/* Session Limits Configuration */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Session Limits</h3>
        <p className="text-sm text-gray-600 mb-4">
          Control session duration and frequency to prevent overuse or fatigue.
        </p>
        <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg">
          <p className="text-sm text-blue-800">
            <strong>Note:</strong> Researcher accounts are exempt from these limits and can start unlimited sessions.
          </p>
        </div>

        <div className="space-y-4">
          <div className="flex items-center gap-2 mb-4">
            <input
              type="checkbox"
              id="limits-enabled"
              checked={sessionLimits.enabled}
              onChange={(e) => updateSessionLimits('enabled', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
            <label htmlFor="limits-enabled" className="text-sm font-medium text-gray-700">
              Enable session limits
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Max Duration (minutes)</label>
              <input
                type="number"
                value={sessionLimits.max_duration_minutes}
                onChange={(e) => updateSessionLimits('max_duration_minutes', parseInt(e.target.value))}
                min="5"
                max="180"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
              />
              <p className="text-xs text-gray-500 mt-1">Sessions will auto-end after this time</p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Max Sessions/Day</label>
              <input
                type="number"
                value={sessionLimits.max_sessions_per_day}
                onChange={(e) => updateSessionLimits('max_sessions_per_day', parseInt(e.target.value))}
                min="1"
                max="20"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
              />
              <p className="text-xs text-gray-500 mt-1">Per user, per day</p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Cooldown (minutes)</label>
              <input
                type="number"
                value={sessionLimits.cooldown_minutes}
                onChange={(e) => updateSessionLimits('cooldown_minutes', parseInt(e.target.value))}
                min="0"
                max="1440"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
              />
              <p className="text-xs text-gray-500 mt-1">Wait time between sessions</p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Vendor ceiling (minutes)</label>
              <input
                type="number"
                value={sessionLimits.vendor_ceiling_minutes}
                onChange={(e) => updateSessionLimits('vendor_ceiling_minutes', parseInt(e.target.value))}
                min="5"
                max="240"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
              />
              <p className="text-xs text-gray-500 mt-1">
                The voice platform&apos;s own limit (60 on GPT-Live). A crisis flag lifts the duration limit to this.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* AI Model Configuration */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">AI Model Selection</h3>
        <p className="text-sm text-gray-600 mb-4">
          Choose the voice model for all therapy sessions. This also selects the voice backend (OpenAI GPT-Live or xAI
          Grok Voice). Changes apply to all new sessions immediately.
        </p>
        <div className="mb-4 p-3 bg-yellow-50 border border-yellow-200 rounded-lg">
          <p className="text-sm text-yellow-800">
            <strong> Important:</strong> Changing the model affects all active and future sessions. Different models
            have different costs and capabilities.
          </p>
        </div>

        <div className="space-y-3">
          {REALTIME_MODEL_OPTIONS.map((opt) => (
            <div
              key={opt.model}
              onClick={() => updateAiModel(opt.model, opt.description)}
              className={`flex items-center justify-between p-4 rounded-lg border-2 cursor-pointer transition ${
                aiModel.model === opt.model
                  ? 'border-royal bg-blue-50'
                  : 'border-gray-200 hover:border-gray-300 bg-white'
              }`}
            >
              <div>
                <p className="font-medium text-gray-900">{opt.model}</p>
                <p className="text-xs text-gray-500">
                  {opt.tier} — {opt.description}
                </p>
              </div>
              <input
                type="radio"
                name="ai_model"
                checked={aiModel.model === opt.model}
                onChange={() => updateAiModel(opt.model, opt.description)}
                className="w-4 h-4 text-royal border-gray-300 focus:ring-royal"
              />
            </div>
          ))}
          <PinnedModelOption
            radioGroup="ai_model"
            currentModel={aiModel.model}
            presetModels={REALTIME_MODEL_OPTIONS.map((o) => o.model)}
            placeholder="e.g. gpt-realtime-2025-08-28"
            onSelect={(model) => updateAiModel(model, PINNED_DESCRIPTION)}
          />
        </div>
        <p className="text-xs text-gray-500 mt-3">
          For research reproducibility the exact model string used is recorded on every session; pin a dated snapshot
          here during data-collection periods (see docs/model-pinning.md).
        </p>
      </div>

      {/* Transcription Model Configuration */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Transcription Model</h3>
        <p className="text-sm text-gray-600 mb-4">
          Model that transcribes participant audio. This transcription feeds crisis detection and the redaction
          pipeline, so accuracy matters. Applies to new sessions.
        </p>

        <div className="space-y-3">
          {TRANSCRIPTION_MODEL_OPTIONS.map((opt) => (
            <div
              key={opt.model}
              onClick={() => updateTranscriptionModel(opt.model, opt.description)}
              className={`flex items-center justify-between p-4 rounded-lg border-2 cursor-pointer transition ${
                transcriptionModel.model === opt.model
                  ? 'border-royal bg-blue-50'
                  : 'border-gray-200 hover:border-gray-300 bg-white'
              }`}
            >
              <div>
                <p className="font-medium text-gray-900">{opt.model}</p>
                <p className="text-xs text-gray-500">
                  {opt.tier} — {opt.description}
                </p>
              </div>
              <input
                type="radio"
                name="transcription_model"
                checked={transcriptionModel.model === opt.model}
                onChange={() => updateTranscriptionModel(opt.model, opt.description)}
                className="w-4 h-4 text-royal border-gray-300 focus:ring-royal"
              />
            </div>
          ))}
          <PinnedModelOption
            radioGroup="transcription_model"
            currentModel={transcriptionModel.model}
            presetModels={TRANSCRIPTION_MODEL_OPTIONS.map((o) => o.model)}
            placeholder="e.g. gpt-4o-transcribe-2025-06-11"
            onSelect={(model) => updateTranscriptionModel(model, PINNED_DESCRIPTION)}
          />
        </div>
      </div>

      {/* Voice Management — xAI Grok Voice (read-only roster from code) */}
      {grokActive && (
        <div className="mb-6 bg-white rounded-lg shadow p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-1">Voice Configuration</h3>
          <p className="text-sm text-gray-600 mb-4">
            The AI model above is xAI Grok Voice, so participants choose from xAI&apos;s built-in voices. This roster
            comes from the server code (not from this page); the OpenAI voice list is hidden while Grok is active and
            comes back when the model is switched to GPT-Live.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {grokVoices.map((voice) => (
              <div key={voice.value} className="p-3 bg-gray-50 rounded-lg">
                <p className="text-sm font-medium text-gray-900">
                  {voice.label} <span className="text-xs text-gray-500">({voice.value})</span>
                </p>
                <p className="text-xs text-gray-500">{voice.description}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Voice Management — OpenAI catalogue (system_config.voices) */}
      {!grokActive && (
        <div className="mb-6 bg-white rounded-lg shadow p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-4">Voice Configuration</h3>
          <p className="text-sm text-gray-600 mb-4">
            Manage available OpenAI voices for therapy sessions. Users can only select from enabled voices. (Hidden
            automatically while the AI model is xAI Grok Voice.)
          </p>

          {/* Voice List */}
          <div className="space-y-3 mb-6">
            {voices.voices &&
              voices.voices.map((voice, index) => (
                <div key={voice.value} className="flex items-start gap-3 p-3 bg-gray-50 rounded-lg">
                  <input
                    type="checkbox"
                    checked={voice.enabled}
                    onChange={() => toggleVoiceEnabled(index)}
                    disabled={voices.voices.filter((v) => v.enabled).length === 1 && voice.enabled}
                    className="mt-1 w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
                    title={
                      voices.voices.filter((v) => v.enabled).length === 1 && voice.enabled
                        ? 'At least one voice must be enabled'
                        : ''
                    }
                  />
                  <div className="flex-1 grid grid-cols-3 gap-3">
                    <input
                      type="text"
                      value={voice.label}
                      onChange={(e) => updateVoiceField(index, 'label', e.target.value)}
                      placeholder="Label (e.g., Cedar)"
                      className="px-2 py-1 border border-gray-300 rounded text-sm focus:ring-1 focus:ring-royal focus:border-royal"
                    />
                    <input
                      type="text"
                      value={voice.description || ''}
                      onChange={(e) => updateVoiceField(index, 'description', e.target.value)}
                      placeholder="Description (e.g., Warm & natural)"
                      className="px-2 py-1 border border-gray-300 rounded text-sm focus:ring-1 focus:ring-royal focus:border-royal"
                    />
                    <div className="flex items-center gap-2">
                      <code className="text-xs bg-gray-200 px-2 py-1 rounded flex-1">{voice.value}</code>
                      {!voice.enabled && voice.value !== voices.default_voice && (
                        <button
                          onClick={() => deleteVoice(index)}
                          className="text-red-600 hover:text-red-800 text-xs font-medium"
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
          </div>

          {/* Default Voice Selector */}
          <div className="mb-6">
            <label className="block text-sm font-medium text-gray-700 mb-2">Default Voice</label>
            <select
              value={voices.default_voice}
              onChange={(e) => setVoices({ ...voices, default_voice: e.target.value })}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
            >
              {voices.voices &&
                voices.voices
                  .filter((v) => v.enabled)
                  .map((voice) => (
                    <option key={voice.value} value={voice.value}>
                      {voice.label}
                    </option>
                  ))}
            </select>
            <p className="text-xs text-gray-500 mt-1">Used when a user's saved preference is unavailable</p>
          </div>

          {/* Add New Voice Form */}
          <div className="border-t border-gray-200 pt-6">
            <h4 className="text-sm font-semibold text-gray-900 mb-3">Add New Voice</h4>
            <div className="grid grid-cols-3 gap-3">
              <input
                type="text"
                value={newVoice.value}
                onChange={(e) => setNewVoice({ ...newVoice, value: e.target.value })}
                placeholder="Voice code (e.g., nova)"
                className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-1 focus:ring-royal focus:border-royal"
              />
              <input
                type="text"
                value={newVoice.label}
                onChange={(e) => setNewVoice({ ...newVoice, label: e.target.value })}
                placeholder="Label (e.g., Nova)"
                className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-1 focus:ring-royal focus:border-royal"
              />
              <input
                type="text"
                value={newVoice.description}
                onChange={(e) => setNewVoice({ ...newVoice, description: e.target.value })}
                placeholder="Description"
                className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-1 focus:ring-royal focus:border-royal"
              />
            </div>
            <button
              onClick={addNewVoiceToList}
              className="mt-3 px-4 py-2 bg-royal text-white rounded-lg hover:bg-blue-800 text-sm font-medium"
            >
              Add Voice
            </button>
          </div>
        </div>
      )}

      {/* Language Management */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Language Configuration</h3>
        <p className="text-sm text-gray-600 mb-4">
          Manage available languages for therapy sessions. Users can only select from enabled languages.
        </p>

        {/* Language List */}
        <div className="space-y-4 mb-6">
          {languages.languages &&
            languages.languages.map((language, index) => (
              <div key={language.value} className="border border-gray-200 rounded-lg p-4">
                <div className="flex items-start gap-3 mb-3">
                  <input
                    type="checkbox"
                    checked={language.enabled}
                    onChange={() => toggleLanguageEnabled(index)}
                    disabled={languages.languages.filter((l) => l.enabled).length === 1 && language.enabled}
                    className="mt-1 w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
                    title={
                      languages.languages.filter((l) => l.enabled).length === 1 && language.enabled
                        ? 'At least one language must be enabled'
                        : ''
                    }
                  />
                  <div className="flex-1 grid grid-cols-2 gap-3">
                    <input
                      type="text"
                      value={language.label}
                      onChange={(e) => updateLanguageField(index, 'label', e.target.value)}
                      placeholder="Label (e.g., English)"
                      className="px-2 py-1 border border-gray-300 rounded text-sm focus:ring-1 focus:ring-royal focus:border-royal"
                    />
                    <div className="flex items-center gap-2">
                      <code className="text-xs bg-gray-200 px-2 py-1 rounded flex-1">{language.value}</code>
                      {!language.enabled && language.value !== languages.default_language && (
                        <button
                          onClick={() => deleteLanguage(index)}
                          className="text-red-600 hover:text-red-800 text-xs font-medium"
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                <div className="ml-7">
                  <label className="block text-xs text-gray-600 mb-1">System Prompt Addition</label>
                  <textarea
                    value={language.systemPromptAddition || ''}
                    onChange={(e) => updateLanguageField(index, 'systemPromptAddition', e.target.value)}
                    placeholder="e.g., \n\n**IMPORTANT: Please respond in English.**"
                    rows={2}
                    className="w-full px-2 py-1 border border-gray-300 rounded text-xs font-mono focus:ring-1 focus:ring-royal focus:border-royal"
                  />
                </div>
              </div>
            ))}
        </div>

        {/* Default Language Selector */}
        <div className="mb-6">
          <label className="block text-sm font-medium text-gray-700 mb-2">Default Language</label>
          <select
            value={languages.default_language}
            onChange={(e) => setLanguages({ ...languages, default_language: e.target.value })}
            className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
          >
            {languages.languages &&
              languages.languages
                .filter((l) => l.enabled)
                .map((language) => (
                  <option key={language.value} value={language.value}>
                    {language.label}
                  </option>
                ))}
          </select>
          <p className="text-xs text-gray-500 mt-1">Used when a user's saved preference is unavailable</p>
        </div>

        {/* Add New Language Form */}
        <div className="border-t border-gray-200 pt-6">
          <h4 className="text-sm font-semibold text-gray-900 mb-3">Add New Language</h4>
          <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg">
            <p className="text-xs text-blue-800 font-medium mb-2">Example format:</p>
            <code className="text-xs text-blue-900 block bg-white p-2 rounded">
              \n\n**IMPORTANT: Please respond in [Language] ([Native Name]). Use [specific vocabulary notes].**
            </code>
          </div>
          <div className="grid grid-cols-2 gap-3 mb-3">
            <input
              type="text"
              value={newLanguage.value}
              onChange={(e) => setNewLanguage({ ...newLanguage, value: e.target.value })}
              placeholder="Language code (e.g., pt-BR)"
              className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-1 focus:ring-royal focus:border-royal"
            />
            <input
              type="text"
              value={newLanguage.label}
              onChange={(e) => setNewLanguage({ ...newLanguage, label: e.target.value })}
              placeholder="Label (e.g., Português (Brasil))"
              className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-1 focus:ring-royal focus:border-royal"
            />
          </div>
          <textarea
            value={newLanguage.systemPromptAddition}
            onChange={(e) => setNewLanguage({ ...newLanguage, systemPromptAddition: e.target.value })}
            placeholder="System prompt addition for this language..."
            rows={3}
            className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-mono focus:ring-1 focus:ring-royal focus:border-royal mb-3"
          />
          <button
            onClick={addNewLanguageToList}
            className="px-4 py-2 bg-royal text-white rounded-lg hover:bg-blue-800 text-sm font-medium"
          >
            Add Language
          </button>
        </div>
      </div>

      {/* Therapy Mode Selection */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Therapy Session Mode</h3>
        <p className="text-sm text-gray-600 mb-4">
          Choose the primary therapy mode for all users. This setting determines which OpenAI API is used.
        </p>

        {/* Current Mode Indicator */}
        <div
          className={`mb-4 p-4 rounded-lg border-2 ${
            features.voice_enabled ? 'bg-purple-50 border-purple-300' : 'bg-blue-50 border-blue-300'
          }`}
        >
          <div className="flex items-center gap-3">
            <div
              className={`w-3 h-3 rounded-full ${features.voice_enabled ? 'bg-purple-500' : 'bg-blue-500'} animate-pulse`}
            ></div>
            <div>
              <p className="font-semibold text-gray-900">
                Current Mode: {features.voice_enabled ? 'Realtime Voice Therapy' : 'Chat-Only Therapy'}
              </p>
              <p className="text-sm text-gray-700 mt-1">
                {features.voice_enabled
                  ? 'Using OpenAI Realtime API with WebRTC (voice + optional text)'
                  : 'Using OpenAI GPT-5.2 Responses API (text only)'}
              </p>
            </div>
          </div>
        </div>

        {/* Mode Selection */}
        <div className="space-y-3">
          <div
            onClick={() => updateFeatures('voice_enabled', true)}
            className={`p-4 rounded-lg border-2 cursor-pointer transition ${
              features.voice_enabled
                ? 'border-purple-500 bg-purple-50'
                : 'border-gray-200 hover:border-gray-300 bg-white'
            }`}
          >
            <div className="flex items-start justify-between">
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="therapy_mode"
                    checked={features.voice_enabled}
                    onChange={() => updateFeatures('voice_enabled', true)}
                    className="w-4 h-4 text-purple-600 border-gray-300 focus:ring-purple-500 mt-1"
                  />
                  <div>
                    <p className="font-semibold text-gray-900">Realtime Voice Therapy</p>
                    <p className="text-xs text-gray-600 mt-1">
                      Users can speak with AI using voice input and receive audio responses. WebRTC connection with low
                      latency.
                    </p>
                    <div className="mt-2 p-2 bg-white rounded border border-purple-200">
                      <p className="text-xs font-semibold text-purple-800">Features:</p>
                      <ul className="text-xs text-gray-700 mt-1 space-y-1">
                        <li>• Voice input with microphone</li>
                        <li>• AI speaks responses (audio output)</li>
                        <li>• Optional text chat in same session (if "Text Input in Voice Sessions" enabled below)</li>
                        <li>• Real-time voice activity detection</li>
                      </ul>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div
            onClick={() => updateFeatures('voice_enabled', false)}
            className={`p-4 rounded-lg border-2 cursor-pointer transition ${
              !features.voice_enabled ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300 bg-white'
            }`}
          >
            <div className="flex items-start justify-between">
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="therapy_mode"
                    checked={!features.voice_enabled}
                    onChange={() => updateFeatures('voice_enabled', false)}
                    className="w-4 h-4 text-blue-600 border-gray-300 focus:ring-blue-500 mt-1"
                  />
                  <div>
                    <p className="font-semibold text-gray-900">Chat-Only Therapy (Text Only)</p>
                    <p className="text-xs text-gray-600 mt-1">
                      Users communicate entirely via text messages. No voice input or output.
                    </p>
                    <div className="mt-2 p-2 bg-white rounded border border-blue-200">
                      <p className="text-xs font-semibold text-blue-800">Features:</p>
                      <ul className="text-xs text-gray-700 mt-1 space-y-1">
                        <li>• Text-based messaging only</li>
                        <li>• AI responds with text (GPT-5.2 Responses API)</li>
                        <li>• No voice input or audio output</li>
                      </ul>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Additional Features (only shown for Realtime Voice mode) */}
      {/* AI Tools (ai-therapist-32): per-tool enable/disable + usage counts */}
      {aiTools.length > 0 && (
        <div className="mb-6 bg-white rounded-lg shadow p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-1">AI Tools</h3>
          <p className="text-sm text-gray-600 mb-4">
            Functions the AI can call during sessions. Disabling a tool removes it from new sessions (and blocks it in
            running ones) — usable as a study condition.
          </p>
          <div className="space-y-2">
            {aiTools.map((tool) => {
              const enabled = !(features.disabled_tools ?? []).includes(tool.name);
              return (
                <div key={tool.name} className="flex items-start justify-between gap-4 p-3 bg-gray-50 rounded-lg">
                  <div className="min-w-0">
                    <p className="font-medium text-gray-900 font-mono text-sm">{tool.name}</p>
                    <p className="text-xs text-gray-600 mt-0.5">{tool.description}</p>
                    <p className="text-xs text-gray-400 mt-1">
                      {tool.invocations} call{tool.invocations === 1 ? '' : 's'} across {tool.sessions} session
                      {tool.sessions === 1 ? '' : 's'}
                      {tool.last_used ? ` · last used ${new Date(tool.last_used).toLocaleDateString()}` : ''}
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => toggleTool(tool.name, e.target.checked)}
                    aria-label={`Enable ${tool.name}`}
                    className="w-4 h-4 mt-1 flex-shrink-0 text-royal border-gray-300 rounded focus:ring-royal"
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {features.voice_enabled && (
        <div className="mb-6 bg-white rounded-lg shadow p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-4">Realtime Voice Session Options</h3>
          <p className="text-sm text-gray-600 mb-4">Additional features for realtime voice therapy sessions.</p>

          <div className="space-y-3">
            <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
              <div>
                <p className="font-medium text-gray-900">Text Input in Voice Sessions</p>
                <p className="text-xs text-gray-600">
                  Allow users to type messages during voice sessions (in addition to speaking)
                </p>
              </div>
              <input
                type="checkbox"
                checked={features.chat_enabled}
                onChange={(e) => updateFeatures('chat_enabled', e.target.checked)}
                className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
              />
            </div>

            {/* Output Modalities */}
            <div className="p-3 bg-purple-50 rounded-lg border border-purple-200">
              <div>
                <p className="font-medium text-gray-900 mb-2">AI Response Format</p>
                <p className="text-xs text-gray-600 mb-3">How should the AI respond in voice sessions?</p>
              </div>
              <div className="space-y-2">
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="output_modalities"
                    checked={JSON.stringify(features.output_modalities) === JSON.stringify(['audio'])}
                    onChange={() => updateFeatures('output_modalities', ['audio'])}
                    className="w-4 h-4 text-purple-600 border-gray-300 focus:ring-purple-500"
                  />
                  <div>
                    <span className="text-sm text-gray-900 font-medium">Audio Only</span>
                    <p className="text-xs text-gray-600">AI speaks responses (no text transcription shown to user)</p>
                  </div>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="output_modalities"
                    checked={JSON.stringify(features.output_modalities) === JSON.stringify(['text'])}
                    onChange={() => updateFeatures('output_modalities', ['text'])}
                    className="w-4 h-4 text-purple-600 border-gray-300 focus:ring-purple-500"
                  />
                  <div>
                    <span className="text-sm text-gray-900 font-medium">Text Only</span>
                    <p className="text-xs text-gray-600">AI shows text responses (no audio, useful for testing)</p>
                  </div>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="output_modalities"
                    checked={
                      JSON.stringify(features.output_modalities) === JSON.stringify(['audio', 'text']) ||
                      JSON.stringify(features.output_modalities) === JSON.stringify(['text', 'audio'])
                    }
                    onChange={() => updateFeatures('output_modalities', ['audio', 'text'])}
                    className="w-4 h-4 text-purple-600 border-gray-300 focus:ring-purple-500"
                  />
                  <div>
                    <span className="text-sm text-gray-900 font-medium">Audio + Text (Recommended)</span>
                    <p className="text-xs text-gray-600">AI speaks AND shows text transcription for accessibility</p>
                  </div>
                </label>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Other Features */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Additional Features</h3>
        <p className="text-sm text-gray-600 mb-4">Other experimental features (available in both modes).</p>

        <div className="space-y-3">
          {/* Session recording. This flag was typed in the Features interface
              and seeded in migration 007 but had NO control, so the only way to
              enable recording was hand-editing system_config JSON — which meant
              recording, playback, the acoustic-feature pipeline and the voice
              red-team suite were all effectively unreachable (ai-therapist-201). */}
          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Session audio recording</p>
              <p className="text-xs text-gray-600">
                Records voice sessions (mixed track plus a participant-only track for prosody research). Participants
                see an explicit recording disclosure in consent when this is on, and per-session consent is still
                required. Also unblocks the voice red-team suite.
              </p>
            </div>
            <input
              type="checkbox"
              checked={features.session_recording_enabled === true}
              onChange={(e) => updateFeatures('session_recording_enabled', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
          </div>

          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Flag lost participant audio as a protocol deviation</p>
              <p className="text-xs text-gray-600">
                When a voice session ends with its participant track missing, much shorter than the session, or silent
                while the mic was on, add an automatic technical-failure row to the Study Ops deviation list. That list
                feeds the IRB packet and automatic rows cannot be deleted. Off by default; the server log records the
                problem either way.
              </p>
            </div>
            <input
              type="checkbox"
              checked={features.participant_audio_auto_deviation === true}
              onChange={(e) => updateFeatures('participant_audio_auto_deviation', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
          </div>

          {/* Periodic re-grounding: implemented in sidebandManager, previously
              only settable by editing JSON. */}
          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Periodic re-grounding</p>
              <p className="text-xs text-gray-600">
                Sends the model a quiet reminder of its role at a fixed interval during long voice sessions. Requires a
                live sideband connection.
              </p>
            </div>
            <input
              type="checkbox"
              checked={features.regrounding_enabled === true}
              onChange={(e) => updateFeatures('regrounding_enabled', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
          </div>

          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">AI leads the conversation</p>
              <p className="text-xs text-gray-600">
                New sessions get guidance to open with a focus, ask one specific follow-up at a time, move the
                conversation forward when it stalls, and close with a summary. Applies to every session (voice and chat)
                once on; crisis and safety instructions are unchanged and take precedence.
              </p>
            </div>
            <input
              type="checkbox"
              checked={features.lead_conversation_enabled === true}
              onChange={(e) => updateFeatures('lead_conversation_enabled', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
          </div>

          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Admin assistant: OpenAI Agents API backend (beta trial)</p>
              <p className="text-xs text-gray-600">
                Runs staff assistant questions through OpenAI&apos;s Agents API instead of the default stateless
                request. Unlike the default, OpenAI stores each question and the figures used to answer it as a session
                until it is deleted, and the Agents API has no zero-data-retention option. The app deletes each session
                right after the answer, but OpenAI&apos;s physical cleanup is asynchronous with no published deadline,
                on top of the usual 30-day abuse-monitoring copy. To limit what is stored, only the question being asked
                is sent (never earlier turns of the chat, so each question has to stand on its own), and this backend
                only offers the study-wide aggregates tool, with counts rounded to the nearest 5 and anything under 5
                withheld: per-participant lookups (sessions, crisis events, escalations, caseloads, user lookup) are
                unavailable while it is on, and therapists and caseworkers get no data tools. Staff questions are sent
                as typed, so a question that names a participant is stored with the session. Leave off for the study
                unless the IRB has approved it.
              </p>
              <p className="text-xs text-gray-600 mt-1">
                This switch applies to every organisation on this server and takes effect as soon as you change it (it
                is not part of Save). Each change is recorded, with who made it, in the Data access audit log.
              </p>
            </div>
            <input
              type="checkbox"
              checked={features.assistant_agents_api_enabled === true}
              onChange={(e) => void setAssistantAgentsApi(e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
          </div>
        </div>
      </div>

      {/* Phase 2 research telemetry (migration 095) */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Phase 2 Research Telemetry</h3>
        <p className="text-sm text-gray-600 mb-4">
          Streams declared in the Phase 2 IRB application. All default off and are enforced server-side. Enable a stream
          only once the approved protocol and consent authorize it; Phase 1 (2025-519) does not.
        </p>

        <div className="space-y-3">
          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Interaction timing</p>
              <p className="text-xs text-gray-600">
                Participant reply latency and message length per typed turn (no content)
              </p>
            </div>
            <input
              type="checkbox"
              checked={features.telemetry_interaction_timing === true}
              onChange={(e) => updateFeatures('telemetry_interaction_timing', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
          </div>

          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Engagement events</p>
              <p className="text-xs text-gray-600">
                Window focus changes, scroll-back, tool overlay opens, check-in completion/skips
              </p>
            </div>
            <input
              type="checkbox"
              checked={features.telemetry_engagement_events === true}
              onChange={(e) => updateFeatures('telemetry_engagement_events', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
          </div>

          <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Acoustic features</p>
              <p className="text-xs text-gray-600">
                Derived vocal measures (pitch, energy, pauses) from the participant recording track after each session;
                requires recording to be enabled
              </p>
            </div>
            <input
              type="checkbox"
              checked={features.telemetry_acoustic_features === true}
              onChange={(e) => updateFeatures('telemetry_acoustic_features', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
          </div>
        </div>
      </div>

      {/* Participant reflections (ai-therapist-204) */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Participant Reflections</h3>
        <p className="text-sm text-gray-600 mb-4">
          Shows participants a look back at their own conversations on their home screen: topic themes, their own
          check-in words and mood ratings, worksheets finished and how regularly they came. It never shows risk scores,
          crisis flags, the SOAP note, affect inference or any clinician-facing text, and conversations with a safety
          event show no reflective text. This changes what participants see: leave it off until the consent language and
          IRB protocol cover it.
        </p>

        <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
          <div>
            <p className="font-medium text-gray-900">Show reflections to participants</p>
            <p className="text-xs text-gray-600">Off by default; gates both the home-screen section and its API</p>
          </div>
          <input
            type="checkbox"
            checked={features.participant_reflections_enabled === true}
            onChange={(e) => updateFeatures('participant_reflections_enabled', e.target.checked)}
            className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
          />
        </div>
      </div>

      {/* De-identified admin usage telemetry (migration 096) */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Admin Usage Telemetry</h3>
        <p className="text-sm text-gray-600 mb-4">
          De-identified product telemetry for this admin app (view opens, time on screen, errors). Stores no user
          identity — a random per-tab session id and role cohort only, with resource ids stripped — so it cannot
          reconstruct what any specific person did. Separate from the identified access-audit log, which exists for
          accountability and is unaffected.
        </p>

        <div className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
          <div>
            <p className="font-medium text-gray-900">Collect admin usage telemetry</p>
            <p className="text-xs text-gray-600">Staff-facing product telemetry; on by default</p>
          </div>
          <input
            type="checkbox"
            checked={features.telemetry_admin_usage === true}
            onChange={(e) => updateFeatures('telemetry_admin_usage', e.target.checked)}
            className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
          />
        </div>
      </div>

      {/* Grok Voice turn-taking */}
      {grokActive && (
        <div className="mb-6 bg-white rounded-lg shadow p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-1">Grok Voice Turn-Taking</h3>
          <p className="text-sm text-gray-600 mb-4">
            Grok Voice is turn-based: it listens, detects the end of your speech, then replies. These knobs set how
            quickly that boundary is detected and how fast the reply starts. Applied to the next session start (no
            cache). Ranges are xAI&apos;s.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="text-sm">
              <span className="block font-medium text-gray-700">End-of-speech silence (ms)</span>
              <input
                type="number"
                min={0}
                max={10000}
                step={50}
                value={grokTuning.vad.silence_duration_ms}
                onChange={(e) =>
                  setGrokTuning({
                    ...grokTuning,
                    vad: { ...grokTuning.vad, silence_duration_ms: Number(e.target.value) },
                  })
                }
                className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg"
              />
              <span className="block text-xs text-gray-500 mt-1">
                Lower feels snappier; too low splits mid-sentence pauses into separate turns.
              </span>
            </label>
            <label className="text-sm">
              <span className="block font-medium text-gray-700">VAD threshold (0.1–0.9)</span>
              <input
                type="number"
                min={0.1}
                max={0.9}
                step={0.05}
                value={grokTuning.vad.threshold}
                onChange={(e) =>
                  setGrokTuning({ ...grokTuning, vad: { ...grokTuning.vad, threshold: Number(e.target.value) } })
                }
                className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg"
              />
              <span className="block text-xs text-gray-500 mt-1">
                Lower is more sensitive to quiet speech (and to room noise).
              </span>
            </label>
            <label className="text-sm">
              <span className="block font-medium text-gray-700">Prefix padding (ms)</span>
              <input
                type="number"
                min={0}
                max={10000}
                step={50}
                value={grokTuning.vad.prefix_padding_ms}
                onChange={(e) =>
                  setGrokTuning({
                    ...grokTuning,
                    vad: { ...grokTuning.vad, prefix_padding_ms: Number(e.target.value) },
                  })
                }
                className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg"
              />
              <span className="block text-xs text-gray-500 mt-1">
                Audio kept from before speech was detected, so first syllables are not clipped.
              </span>
            </label>
            <label className="text-sm">
              <span className="block font-medium text-gray-700">Voice speed (0.7–1.5)</span>
              <input
                type="number"
                min={0.7}
                max={1.5}
                step={0.05}
                value={grokTuning.speed}
                onChange={(e) => setGrokTuning({ ...grokTuning, speed: Number(e.target.value) })}
                className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg"
              />
            </label>
            <label className="text-sm">
              <span className="block font-medium text-gray-700">Reconnect window (s, 0–600)</span>
              <input
                type="number"
                min={0}
                max={600}
                step={5}
                value={grokTuning.reconnect_window_s}
                onChange={(e) => setGrokTuning({ ...grokTuning, reconnect_window_s: Number(e.target.value) })}
                className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg"
              />
              <span className="block text-xs text-gray-500 mt-1">
                How long a dropped connection (participant or xAI side) may be recovered before the session ends. 0 ends
                it immediately. The xAI session keeps billing while it waits.
              </span>
            </label>
            <div className="text-sm sm:col-span-2">
              <span className="block font-medium text-gray-700 mb-1">Reasoning effort</span>
              <label className="mr-4">
                <input
                  type="radio"
                  name="grok_reasoning"
                  checked={grokTuning.reasoning_effort === 'none'}
                  onChange={() => setGrokTuning({ ...grokTuning, reasoning_effort: 'none' })}
                  className="mr-1"
                />
                none (fastest first word)
              </label>
              <label>
                <input
                  type="radio"
                  name="grok_reasoning"
                  checked={grokTuning.reasoning_effort === 'high'}
                  onChange={() => setGrokTuning({ ...grokTuning, reasoning_effort: 'high' })}
                  className="mr-1"
                />
                high (xAI default; slower, more considered)
              </label>
            </div>
          </div>
          <p className="text-xs text-gray-500 mt-3">
            Measured per-turn latency (end of speech to first audio, and to response done) is recorded in turn_latency
            for every Grok turn; see Analytics.
          </p>
        </div>
      )}

      {/* Client Logging Configuration */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Developer Tools</h3>
        <p className="text-sm text-gray-600 mb-4">
          Control client-side debugging features. These settings only affect the participant interface.
        </p>

        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <input
              type="checkbox"
              id="client-logging-enabled"
              checked={clientLogging.enabled}
              onChange={(e) => updateClientLogging('enabled', e.target.checked)}
              className="w-4 h-4 text-royal border-gray-300 rounded focus:ring-royal"
            />
            <label htmlFor="client-logging-enabled" className="text-sm font-medium text-gray-700">
              Enable client-side console logging
            </label>
          </div>
          <p className="text-xs text-gray-500 ml-6">
            When enabled, the participant interface will output debug messages to the browser console. Keep disabled in
            production for cleaner logs.
          </p>
        </div>
      </div>

      <ConfigChangeLog config={config} />
    </div>
  );
}
