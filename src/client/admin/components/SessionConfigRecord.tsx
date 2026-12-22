// Session Detail: the version record of this session (PRD "the delightful
// harness", R1): the model ids, prompt versions, app commit and the value of
// every safety switch it STARTED under. Backed by
// GET /admin/api/sessions/:sessionId/config-record (configuration only, no
// participant content) and GET /admin/api/prompt-versions/:hash for wording.
//
// When there is no record the panel says "Not recorded" and why. It never
// shows the current configuration in its place: that would be a guess.
import { useEffect, useState } from 'react';
import { AlertTriangle, GitCommit, Sliders } from 'react-feather';
import { getJson } from '../../shared/http';
import CopyButton from '../../shared/components/CopyButton';

export type SwitchReading = { state: 'set'; value: unknown } | { state: 'absent' } | { state: 'unknown' };

export interface ConfigRecord {
  config_hash: string | null;
  record_version: number;
  channel: string | null;
  variant: string | null;
  voice_vendor: string | null;
  chat_model: string | null;
  voice_model: string | null;
  voice_model_reported: string | null;
  voice_backend_model: string | null;
  assessor_model: string | null;
  redaction_model: string | null;
  base_prompt_hash: string | null;
  base_prompt_label: string | null;
  session_prompt_hash: string | null;
  evaluated_config_fingerprint: string | null;
  app_commit: string | null;
  recorded_at: string;
  snapshot: {
    prompts?: { safety?: Record<string, string> };
    switches?: Record<string, SwitchReading>;
  } | null;
}

export interface ConfigRecordResponse {
  state: 'recorded' | 'failed' | 'not_recorded';
  reason?: 'no_record' | 'migration_missing' | 'write_failed';
  error?: string | null;
  record?: ConfigRecord;
  registry?: { switches: string[]; descriptions: Record<string, string> };
}

/** Why a session has no version record, in a sentence. Null when it has one. */
export function notRecordedReason(res: Pick<ConfigRecordResponse, 'state' | 'reason' | 'error'>): string | null {
  if (res.state === 'recorded') return null;
  if (res.state === 'failed') {
    return `The record could not be written when this session started${res.error ? ` (${res.error})` : ''}. The configuration it ran under is not known.`;
  }
  if (res.reason === 'migration_missing') {
    return 'This environment does not have the version-record table yet (migration 140 is not applied). No session here has a record.';
  }
  return 'This session has no version record: it started before records were kept, or the record could not be written.';
}

/** One switch value as shown in the table. Unknown and absent are words, never a default. */
export function formatSwitch(reading: SwitchReading | undefined): string {
  if (!reading) return 'not recorded';
  if (reading.state === 'unknown') return 'unknown (could not be read)';
  if (reading.state === 'absent') return 'absent (code default)';
  return typeof reading.value === 'string' ? reading.value : JSON.stringify(reading.value);
}

/** Registry switches first, in registry order, then anything else the record holds. */
export function orderedSwitchIds(record: ConfigRecord, registry: string[]): string[] {
  const held = Object.keys(record.snapshot?.switches ?? {});
  const known = new Set(registry);
  return [...registry, ...held.filter((id) => !known.has(id)).sort()];
}

const short = (hash: string | null | undefined) => (hash ? hash.slice(0, 12) : '');

function Field({ label, value, copy }: { label: string; value: string | null | undefined; copy?: string | null }) {
  return (
    <div className="text-sm">
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className="text-gray-800 flex items-center gap-1 break-all">
        {value ? <code className="bg-gray-100 px-1.5 py-0.5 rounded">{value}</code> : <span>not applicable</span>}
        {copy && <CopyButton textToCopy={copy} />}
      </dd>
    </div>
  );
}

function PromptWording({ hash }: { hash: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);

  const toggle = () => {
    setOpen(!open);
    if (text !== null || open) return;
    getJson<{ content: string }>(`/admin/api/prompt-versions/${encodeURIComponent(hash)}`)
      .then((data) => setText(data.content))
      .catch(() => setError(true));
  };

  return (
    <span>
      <button type="button" className="text-xs text-navy underline" onClick={toggle}>
        {open ? 'Hide wording' : 'View wording'}
      </button>
      {open && (
        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap text-xs bg-gray-50 border border-gray-200 rounded p-2">
          {error ? 'The wording for this hash is not stored.' : (text ?? 'Loading...')}
        </pre>
      )}
    </span>
  );
}

export default function SessionConfigRecord({ sessionId }: { sessionId: string }) {
  const [res, setRes] = useState<ConfigRecordResponse | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setRes(null);
    setLoadFailed(false);
    getJson<ConfigRecordResponse>(`/admin/api/sessions/${encodeURIComponent(sessionId)}/config-record`)
      .then((data) => live && setRes(data))
      .catch((err) => {
        console.error('Failed to fetch the session config record:', err);
        if (live) setLoadFailed(true);
      });
    return () => {
      live = false;
    };
  }, [sessionId]);

  if (!res && !loadFailed) return null;

  const record = res?.state === 'recorded' ? res.record : undefined;
  const reason = loadFailed
    ? 'The version record could not be loaded. Whether this session has one is not known.'
    : res
      ? notRecordedReason(res)
      : null;
  const registry = res?.registry?.switches ?? [];
  const descriptions = res?.registry?.descriptions ?? {};

  return (
    <div className="mb-4 bg-white border border-gray-200 rounded-lg p-3" data-testid="session-config-record">
      <div className="flex items-center gap-2 mb-2">
        <Sliders size={16} className="text-navy" aria-hidden="true" />
        <span className="font-semibold text-navy">Configuration at session start</span>
        {record?.config_hash && (
          <span className="text-xs text-gray-500 flex items-center gap-1">
            config <code className="bg-gray-100 px-1.5 py-0.5 rounded">{short(record.config_hash)}</code>
            <CopyButton textToCopy={record.config_hash} />
          </span>
        )}
      </div>

      {!record && (
        <p className="text-sm text-amber-800 flex items-start gap-2" data-testid="session-config-not-recorded">
          <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" aria-hidden="true" />
          <span>
            <span className="font-semibold">{loadFailed ? 'Not loaded.' : 'Not recorded.'}</span> {reason}
          </span>
        </p>
      )}

      {record && (
        <>
          <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            <Field
              label="Channel"
              value={[record.channel, record.voice_vendor, record.variant !== 'standard' ? record.variant : null]
                .filter(Boolean)
                .join(' / ')}
            />
            <Field label="Chat model" value={record.chat_model} />
            <Field label="Voice model (requested)" value={record.voice_model} />
            <Field label="Voice model (reported by vendor)" value={record.voice_model_reported} />
            <Field label="Voice backend model" value={record.voice_backend_model} />
            <Field label="Assessor model" value={record.assessor_model} />
            <Field label="Redaction model" value={record.redaction_model} />
            <div className="text-sm">
              <dt className="text-xs text-gray-500">App commit</dt>
              <dd className="text-gray-800 flex items-center gap-1">
                <GitCommit size={14} className="text-gray-400" aria-hidden="true" />
                <code className="bg-gray-100 px-1.5 py-0.5 rounded">{short(record.app_commit) || 'unknown'}</code>
              </dd>
            </div>
            <Field
              label="Evaluated-config fingerprint"
              value={short(record.evaluated_config_fingerprint)}
              copy={record.evaluated_config_fingerprint}
            />
          </dl>

          <div className="mt-3 text-sm">
            <p className="text-xs text-gray-500">Base prompt</p>
            <div className="text-gray-800">
              <code className="bg-gray-100 px-1.5 py-0.5 rounded">{short(record.base_prompt_hash) || 'unknown'}</code>{' '}
              {record.base_prompt_label}{' '}
              {record.base_prompt_hash && record.base_prompt_hash.length === 64 && (
                <PromptWording hash={record.base_prompt_hash} />
              )}
            </div>
            {record.session_prompt_hash && (
              <div className="text-gray-800 mt-1">
                <code className="bg-gray-100 px-1.5 py-0.5 rounded">{short(record.session_prompt_hash)}</code> as
                assembled for this session, without participant context{' '}
                <PromptWording hash={record.session_prompt_hash} />
              </div>
            )}
          </div>

          <details className="mt-3">
            <summary className="text-sm text-navy cursor-pointer">Safety prompts and switches</summary>
            <table className="mt-2 w-full text-xs">
              <tbody>
                {Object.entries(record.snapshot?.prompts?.safety ?? {}).map(([id, hash]) => (
                  <tr key={`p-${id}`} className="border-t border-gray-100">
                    <td className="py-1 pr-2 text-gray-600">prompt: {id}</td>
                    <td className="py-1">
                      <code>{hash.length === 64 ? short(hash) : hash}</code>{' '}
                      {hash.length === 64 && <PromptWording hash={hash} />}
                    </td>
                  </tr>
                ))}
                {orderedSwitchIds(record, registry).map((id) => (
                  <tr key={`s-${id}`} className="border-t border-gray-100" title={descriptions[id] ?? ''}>
                    <td className="py-1 pr-2 text-gray-600">{id}</td>
                    <td className="py-1">
                      <code>{formatSwitch(record.snapshot?.switches?.[id])}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-2 text-xs text-gray-500">
              Captured once, at {new Date(record.recorded_at).toLocaleString()}. A switch changed while the session was
              running is not shown here.
            </p>
          </details>
        </>
      )}
    </div>
  );
}
