import { useState, useEffect } from 'react';
import {
  Save,
  RotateCcw,
  AlertCircle,
  CheckCircle,
  Trash2,
  Clock,
  Shield,
  RefreshCw,
  AlertTriangle,
} from 'react-feather';
import { formatDateTime } from '../../shared/format';
import { getJson, postJson } from '../../shared/http';
import RedactionVerificationPanel, { type RedactionVerification } from './RedactionVerificationPanel';

interface RetentionSettings {
  enabled: boolean;
  retention_hours: number;
  wipe_time: string;
  require_redaction_complete: boolean;
  last_wipe_at: string | null;
  last_wipe_count: number;
}

interface RetentionStats {
  pending_wipe: number;
  awaiting_redaction: number;
  redaction_errors: number;
}

// Redaction health (ai-therapist-485), from the same endpoint. Counts and the
// error class only: the server never sends message text or session ids here.
interface RedactionHealth {
  job: {
    status: 'ok' | 'degraded';
    failedSessions: number;
    failingSince: string | null;
    lastError: { kind: string; status: number | null; code: string | null } | null;
  };
  backlog: {
    minAgeMinutes: number;
    sessions: number;
    sessionsWithNoRedactedMessage: number;
    sessionsAwaitingReviewOnly: number;
    pendingMessages: number;
    rejectedMessages: number;
    oldestPendingEndedAt: string | null;
  } | null;
}

function describeError(e: RedactionHealth['job']['lastError']): string {
  if (!e) return 'unknown error';
  return [e.kind, e.status, e.code].filter((x) => x !== null && x !== undefined && x !== '').join(' / ');
}

interface WipeRecord {
  wipe_id: string | number;
  started_at: string;
  triggered_by: string;
  triggered_by_user?: string;
  status: string;
  messages_wiped: number;
  messages_skipped: number;
  retention_hours: number;
}

interface SchedulerInfo {
  nextScheduledWipe?: string;
}

export default function DataRetention() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [wiping, setWiping] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);

  // Data from server
  const [stats, setStats] = useState<RetentionStats | null>(null);
  const [recentWipes, setRecentWipes] = useState<WipeRecord[]>([]);
  const [scheduler, setScheduler] = useState<SchedulerInfo | null>(null);
  const [redactionHealth, setRedactionHealth] = useState<RedactionHealth | null>(null);
  const [verification, setVerification] = useState<RedactionVerification | null>(null);

  // Editable settings
  const [settings, setSettings] = useState<RetentionSettings>({
    enabled: true,
    retention_hours: 24,
    wipe_time: '03:00',
    require_redaction_complete: true,
    last_wipe_at: null,
    last_wipe_count: 0,
  });

  useEffect(() => {
    fetchData();
  }, []);

  const fetchData = async () => {
    setLoading(true);
    setError(null);

    try {
      const data = await getJson<{
        settings: RetentionSettings;
        stats: RetentionStats;
        recent_wipes?: WipeRecord[];
        scheduler: SchedulerInfo;
        redaction_health?: RedactionHealth;
        redaction_verification?: RedactionVerification;
      }>('/admin/api/content-retention', { fallback: 'Failed to fetch retention data' });
      setSettings(data.settings);
      setStats(data.stats);
      setRecentWipes(data.recent_wipes || []);
      setScheduler(data.scheduler);
      setRedactionHealth(data.redaction_health ?? null);
      setVerification(data.redaction_verification ?? null);
      setHasChanges(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSaveSuccess(null);

    try {
      await postJson(
        '/admin/api/content-retention',
        { settings },
        { method: 'PUT', fallback: 'Failed to save settings' },
      );

      setSaveSuccess('Settings saved successfully!');
      setHasChanges(false);
      await fetchData();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleWipeNow = async () => {
    if (
      !window.confirm(
        'Are you sure you want to wipe original content now?\n\n' +
          'This will permanently delete original message content for all messages ' +
          `older than ${settings.retention_hours} hours that have been redacted.\n\n` +
          'This action cannot be undone.',
      )
    ) {
      return;
    }

    setWiping(true);
    setError(null);

    try {
      const data = await postJson<{ messagesWiped: number; messagesSkipped: number }>(
        '/admin/api/content-retention/wipe',
        undefined,
        { fallback: 'Wipe failed' },
      );
      setSaveSuccess(`Wipe completed: ${data.messagesWiped} messages wiped, ${data.messagesSkipped} skipped`);
      await fetchData();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWiping(false);
    }
  };

  const updateSetting = <K extends keyof RetentionSettings>(key: K, value: RetentionSettings[K]) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
    setHasChanges(true);
  };

  // Semantic empty value: "never wiped" reads better than the shared em dash.
  const formatDate = (dateStr: string | null | undefined) => (dateStr ? formatDateTime(dateStr) : 'Never');

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-gray-500">Loading retention settings...</p>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-4xl">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-2xl font-bold text-gray-900">Data Retention & Content Wipe</h2>
          <p className="text-sm text-gray-600 mt-1">
            Automated deletion of original message content for IRB compliance
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={fetchData}
            disabled={loading}
            className="flex items-center gap-2 px-3 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 transition"
          >
            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            onClick={() => fetchData()}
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

      {saveSuccess && (
        <div className="mb-4 p-4 bg-green-50 border border-green-200 rounded-lg flex items-start gap-3">
          <CheckCircle className="text-green-600 flex-shrink-0 mt-0.5" size={20} />
          <div>
            <p className="text-green-800 font-semibold">Success</p>
            <p className="text-green-700 text-sm">{saveSuccess}</p>
          </div>
        </div>
      )}

      {/* Redaction health (ai-therapist-485): the end-of-session redaction job
          keeps failing, or ended sessions are still waiting for a redacted
          transcript after the sweep had its chance. */}
      {redactionHealth &&
        (redactionHealth.job.status === 'degraded' || (redactionHealth.backlog?.pendingMessages ?? 0) > 0) && (
          <div
            className="mb-4 p-4 bg-red-50 border border-red-200 rounded-lg flex items-start gap-3"
            data-testid="redaction-health-alert"
          >
            <AlertTriangle className="text-red-600 flex-shrink-0 mt-0.5" size={20} />
            <div>
              <p className="text-red-800 font-semibold">Session redaction is not keeping up</p>
              {redactionHealth.job.status === 'degraded' && (
                <p className="text-red-700 text-sm mt-1">
                  The redaction job has failed for {redactionHealth.job.failedSessions} session(s) in a row
                  {redactionHealth.job.failingSince ? ` since ${formatDate(redactionHealth.job.failingSince)}` : ''} (
                  {describeError(redactionHealth.job.lastError)}).
                </p>
              )}
              {redactionHealth.backlog && redactionHealth.backlog.sessions > 0 && (
                <p className="text-red-700 text-sm mt-1">
                  {redactionHealth.backlog.sessions} ended session(s) have messages without a redacted version (
                  {redactionHealth.backlog.sessionsWithNoRedactedMessage} with none at all;{' '}
                  {redactionHealth.backlog.pendingMessages} message(s) to retry,{' '}
                  {redactionHealth.backlog.rejectedMessages} awaiting review)
                  {redactionHealth.backlog.oldestPendingEndedAt
                    ? `, oldest ended ${formatDate(redactionHealth.backlog.oldestPendingEndedAt)}`
                    : ''}
                  .
                </p>
              )}
              <p className="text-red-700 text-sm mt-1">
                Until it clears, those messages are missing from redacted views and exports, and their original text is
                not wiped. The sweep retries them every 15 minutes.
              </p>
            </div>
          </div>
        )}

      {/* Redaction verified before research use (harness PRD R3): the
          unverified-session count, by reason. */}
      {verification && <RedactionVerificationPanel verification={verification} formatDate={formatDate} />}

      {/* Status Overview */}
      <div className="mb-6 grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-white rounded-lg shadow p-4">
          <div className="flex items-center gap-2 text-gray-600 mb-1">
            <Shield size={16} />
            <span className="text-xs font-medium uppercase">Scheduler</span>
          </div>
          <p className={`text-lg font-bold ${settings.enabled ? 'text-green-600' : 'text-gray-400'}`}>
            {settings.enabled ? 'Active' : 'Disabled'}
          </p>
          {scheduler?.nextScheduledWipe && settings.enabled && (
            <p className="text-xs text-gray-500 mt-1">Next: {formatDate(scheduler.nextScheduledWipe)}</p>
          )}
        </div>

        <div className="bg-white rounded-lg shadow p-4">
          <div className="flex items-center gap-2 text-gray-600 mb-1">
            <Trash2 size={16} />
            <span className="text-xs font-medium uppercase">Ready to Wipe</span>
          </div>
          <p className="text-lg font-bold text-amber-600">{stats?.pending_wipe || 0}</p>
          <p className="text-xs text-gray-500 mt-1">messages eligible</p>
        </div>

        <div className="bg-white rounded-lg shadow p-4">
          <div className="flex items-center gap-2 text-gray-600 mb-1">
            <Clock size={16} />
            <span className="text-xs font-medium uppercase">Awaiting Redaction</span>
          </div>
          <p className="text-lg font-bold text-blue-600">{stats?.awaiting_redaction || 0}</p>
          <p className="text-xs text-gray-500 mt-1">in redaction queue</p>
        </div>

        <div className="bg-white rounded-lg shadow p-4">
          <div className="flex items-center gap-2 text-gray-600 mb-1">
            <AlertTriangle size={16} />
            <span className="text-xs font-medium uppercase">With Errors</span>
          </div>
          <p className={`text-lg font-bold ${(stats?.redaction_errors ?? 0) > 0 ? 'text-red-600' : 'text-gray-400'}`}>
            {stats?.redaction_errors || 0}
          </p>
          <p className="text-xs text-gray-500 mt-1">need attention</p>
        </div>
      </div>

      {/* IRB Compliance Notice */}
      <div className="mb-6 p-4 bg-blue-50 border border-blue-200 rounded-lg">
        <div className="flex items-start gap-3">
          <Shield className="text-blue-600 flex-shrink-0 mt-0.5" size={20} />
          <div>
            <p className="text-blue-800 font-semibold">IRB Compliance</p>
            <p className="text-blue-700 text-sm mt-1">
              This system automatically deletes original message content after the retention period, leaving only the
              redacted (anonymized) content. This ensures PII is not retained longer than necessary for clinical
              purposes.
            </p>
          </div>
        </div>
      </div>

      {/* Settings */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Retention Settings</h3>

        <div className="space-y-6">
          {/* Enable/Disable */}
          <div className="flex items-center justify-between p-4 bg-gray-50 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Enable Automated Content Wipe</p>
              <p className="text-xs text-gray-600 mt-1">
                When enabled, original message content is automatically deleted on schedule
              </p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                type="checkbox"
                checked={settings.enabled}
                onChange={(e) => updateSetting('enabled', e.target.checked)}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none peer-focus:ring-4 peer-focus:ring-blue-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-royal"></div>
            </label>
          </div>

          {/* Retention Period */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">Retention Period (Hours)</label>
            <div className="flex items-center gap-4">
              <input
                type="number"
                value={settings.retention_hours}
                onChange={(e) => updateSetting('retention_hours', parseInt(e.target.value) || 24)}
                min="1"
                max="8760"
                className="w-32 px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
              />
              <div className="flex gap-2">
                <button
                  onClick={() => updateSetting('retention_hours', 24)}
                  className={`px-3 py-1 text-sm rounded ${settings.retention_hours === 24 ? 'bg-royal text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
                >
                  24h
                </button>
                <button
                  onClick={() => updateSetting('retention_hours', 48)}
                  className={`px-3 py-1 text-sm rounded ${settings.retention_hours === 48 ? 'bg-royal text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
                >
                  48h
                </button>
                <button
                  onClick={() => updateSetting('retention_hours', 72)}
                  className={`px-3 py-1 text-sm rounded ${settings.retention_hours === 72 ? 'bg-royal text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
                >
                  72h
                </button>
                <button
                  onClick={() => updateSetting('retention_hours', 168)}
                  className={`px-3 py-1 text-sm rounded ${settings.retention_hours === 168 ? 'bg-royal text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
                >
                  1 week
                </button>
              </div>
            </div>
            <p className="text-xs text-gray-500 mt-1">
              Original content is deleted after this many hours (only if redaction is complete)
            </p>
          </div>

          {/* Wipe Time */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">Daily Wipe Time</label>
            <input
              type="time"
              value={settings.wipe_time}
              onChange={(e) => updateSetting('wipe_time', e.target.value)}
              className="w-32 px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
            />
            <p className="text-xs text-gray-500 mt-1">Automated wipe runs daily at this time (server timezone)</p>
          </div>

          {/* Require Redaction Complete */}
          <div className="flex items-center justify-between p-4 bg-yellow-50 border border-yellow-200 rounded-lg">
            <div>
              <p className="font-medium text-gray-900">Require Redaction Complete</p>
              <p className="text-xs text-gray-600 mt-1">
                Only wipe content after AI redaction has completed successfully.
                <strong className="text-yellow-700"> Strongly recommended.</strong>
              </p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                type="checkbox"
                checked={settings.require_redaction_complete}
                onChange={(e) => updateSetting('require_redaction_complete', e.target.checked)}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none peer-focus:ring-4 peer-focus:ring-yellow-300 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-yellow-500"></div>
            </label>
          </div>
        </div>
      </div>

      {/* Manual Wipe */}
      <div className="mb-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Manual Content Wipe</h3>
        <p className="text-sm text-gray-600 mb-4">
          Trigger an immediate content wipe using current settings. This will delete original content for all eligible
          messages (older than {settings.retention_hours} hours with completed redaction).
        </p>

        <div className="flex items-center gap-4">
          <button
            onClick={handleWipeNow}
            disabled={wiping || stats?.pending_wipe === 0}
            className="flex items-center gap-2 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Trash2 size={16} />
            {wiping ? 'Wiping...' : `Wipe Now (${stats?.pending_wipe || 0} messages)`}
          </button>

          {stats?.pending_wipe === 0 && <span className="text-sm text-gray-500">No messages eligible for wipe</span>}
        </div>

        {settings.last_wipe_at && (
          <p className="text-xs text-gray-500 mt-4">
            Last wipe: {formatDate(settings.last_wipe_at)} ({settings.last_wipe_count} messages)
          </p>
        )}
      </div>

      {/* Wipe History */}
      <div className="bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">Wipe History (Audit Log)</h3>

        {recentWipes.length === 0 ? (
          <p className="text-sm text-gray-500">No wipe operations recorded yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-200">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Time</th>
                  <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Triggered By</th>
                  <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Status</th>
                  <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Wiped</th>
                  <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Skipped</th>
                  <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Retention</th>
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-gray-200">
                {recentWipes.map((wipe) => (
                  <tr key={wipe.wipe_id}>
                    <td className="px-4 py-2 text-sm text-gray-900">{formatDate(wipe.started_at)}</td>
                    <td className="px-4 py-2 text-sm text-gray-600">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                          wipe.triggered_by === 'manual' ? 'bg-purple-100 text-purple-800' : 'bg-blue-100 text-blue-800'
                        }`}
                      >
                        {wipe.triggered_by}
                      </span>
                      {wipe.triggered_by_user && <span className="ml-1 text-gray-500">({wipe.triggered_by_user})</span>}
                    </td>
                    <td className="px-4 py-2 text-sm">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                          wipe.status === 'completed'
                            ? 'bg-green-100 text-green-800'
                            : wipe.status === 'failed'
                              ? 'bg-red-100 text-red-800'
                              : 'bg-yellow-100 text-yellow-800'
                        }`}
                      >
                        {wipe.status}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-sm text-gray-900 font-medium">{wipe.messages_wiped}</td>
                    <td className="px-4 py-2 text-sm text-gray-500">{wipe.messages_skipped}</td>
                    <td className="px-4 py-2 text-sm text-gray-500">{wipe.retention_hours}h</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Recordings & wiped-user retention (ai-therapist-97) */}
      <RecordingRetentionCard />
    </div>
  );
}

interface DataRetentionSettings {
  enabled: boolean;
  recordings_retention_days: number;
  wiped_user_grace_days: number;
  run_time: string;
  last_run_at: string | null;
  last_run_deletions: number;
}

interface DeletionLogEntry {
  deletion_id: string;
  executed_at: string;
  artifact_type: string;
  artifact_ref: string;
  reason: string;
  triggered_by: string;
  triggered_by_user: string | null;
  success: boolean;
  error_message: string | null;
}

function RecordingRetentionCard() {
  const [settings, setSettings] = useState<DataRetentionSettings | null>(null);
  const [log, setLog] = useState<DeletionLogEntry[]>([]);
  const [scheduler, setScheduler] = useState<{ running: boolean; nextScheduledRun: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const fetchData = async () => {
    setErr(null);
    try {
      // The deletion log is best-effort: a failure there keeps the stale list.
      const [s, l] = await Promise.all([
        getJson<{ settings: DataRetentionSettings; scheduler: { running: boolean; nextScheduledRun: string | null } }>(
          '/admin/api/data-retention',
          { fallback: 'Failed to load data retention settings' },
        ),
        getJson<{ entries: DeletionLogEntry[] }>('/admin/api/data-retention/log?limit=25').catch(() => null),
      ]);
      setSettings(s.settings);
      setScheduler(s.scheduler);
      if (l) setLog(l.entries);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  const save = async () => {
    if (!settings) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await postJson('/admin/api/data-retention', { settings }, { method: 'PUT', fallback: 'Save failed' });
      setMsg('Retention settings saved.');
      await fetchData();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const runNow = async () => {
    if (!window.confirm('Run retention enforcement now? This permanently deletes recordings past the window.')) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const d = await postJson<{ recordingsDeleted: number; graceDeleted: number; failures: number }>(
        '/admin/api/data-retention/run',
        undefined,
        { fallback: 'Run failed' },
      );
      setMsg(`Run complete: ${d.recordingsDeleted} aged-out, ${d.graceDeleted} grace, ${d.failures} failures.`);
      await fetchData();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const update = <K extends keyof DataRetentionSettings>(k: K, v: DataRetentionSettings[K]) =>
    setSettings((prev) => (prev ? { ...prev, [k]: v } : prev));

  if (!settings) {
    return (
      <div className="mt-6 bg-white rounded-lg shadow p-6">
        <h3 className="text-lg font-semibold text-gray-900">Recording & Account Retention</h3>
        <p className="text-sm text-gray-500 mt-2">{err ?? 'Loading…'}</p>
      </div>
    );
  }

  return (
    <div className="mt-6 bg-white rounded-lg shadow p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-lg font-semibold text-gray-900">Recording & Account Retention</h3>
          <p className="text-sm text-gray-600 mt-1">
            Nightly age-out of session recordings + wiped-user grace deletion. Ships disabled.
          </p>
        </div>
        <span
          className={`px-2 py-1 rounded text-xs font-medium ${settings.enabled ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'}`}
        >
          {settings.enabled ? 'Enabled' : 'Disabled'}
        </span>
      </div>

      {err && <div className="mb-3 p-3 bg-red-50 border border-red-200 rounded text-sm text-red-700">{err}</div>}
      {msg && <div className="mb-3 p-3 bg-green-50 border border-green-200 rounded text-sm text-green-700">{msg}</div>}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
        <label className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
          <span className="text-sm font-medium text-gray-900">Enable nightly enforcement</span>
          <input
            type="checkbox"
            checked={settings.enabled}
            onChange={(e) => update('enabled', e.target.checked)}
            className="w-5 h-5"
          />
        </label>
        <label className="block text-sm">
          <span className="text-gray-700">Run time (HH:MM)</span>
          <input
            type="time"
            value={settings.run_time}
            onChange={(e) => update('run_time', e.target.value)}
            className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg"
          />
        </label>
        <label className="block text-sm">
          <span className="text-gray-700">Recordings retention (days)</span>
          <input
            type="number"
            min={1}
            value={settings.recordings_retention_days}
            onChange={(e) => update('recordings_retention_days', parseInt(e.target.value) || 90)}
            className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg"
          />
        </label>
        <label className="block text-sm">
          <span className="text-gray-700">Wiped-user grace (days)</span>
          <input
            type="number"
            min={0}
            value={settings.wiped_user_grace_days}
            onChange={(e) => update('wiped_user_grace_days', parseInt(e.target.value) || 0)}
            className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg"
          />
        </label>
      </div>

      <div className="flex items-center gap-3 mb-4">
        <button
          onClick={save}
          disabled={busy}
          className="px-4 py-2 bg-royal text-white rounded-lg hover:bg-navy disabled:opacity-50"
        >
          Save
        </button>
        <button
          onClick={runNow}
          disabled={busy}
          className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
        >
          Run now
        </button>
        {scheduler?.nextScheduledRun && settings.enabled && (
          <span className="text-xs text-gray-500">Next: {new Date(scheduler.nextScheduledRun).toLocaleString()}</span>
        )}
        {settings.last_run_at && (
          <span className="text-xs text-gray-500">
            Last: {new Date(settings.last_run_at).toLocaleString()} ({settings.last_run_deletions} deleted)
          </span>
        )}
      </div>

      <h4 className="text-sm font-semibold text-gray-700 mb-2">Deletion log</h4>
      {log.length === 0 ? (
        <p className="text-sm text-gray-500">No deletions recorded yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead className="bg-gray-50">
              <tr>
                {['Time', 'Type', 'Ref', 'Reason', 'By', 'Result'].map((h) => (
                  <th key={h} className="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200">
              {log.map((e) => (
                <tr key={e.deletion_id}>
                  <td className="px-3 py-2 text-gray-600 whitespace-nowrap">
                    {new Date(e.executed_at).toLocaleString()}
                  </td>
                  <td className="px-3 py-2 text-gray-700">{e.artifact_type}</td>
                  <td className="px-3 py-2 text-gray-500 font-mono text-xs max-w-xs truncate">{e.artifact_ref}</td>
                  <td className="px-3 py-2 text-gray-700">{e.reason}</td>
                  <td className="px-3 py-2 text-gray-600">
                    {e.triggered_by}
                    {e.triggered_by_user ? ` (${e.triggered_by_user})` : ''}
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={`px-2 py-0.5 rounded text-xs ${e.success ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}`}
                    >
                      {e.success ? 'ok' : 'failed'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
