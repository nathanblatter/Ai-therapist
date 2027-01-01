// Admin view for versioned consent copy (ai-therapist-94; 078 added
// per-audience documents). Researchers can review every published version
// (with acceptance counts) per audience — 'research' (the IRB study copy) or
// 'clinical' (the care-team copy shown when deployment_mode=clinical) — and
// publish a new one into either audience. Publishing with an immediate
// effective date re-consents every participant that audience serves.
import { useState, useEffect, useCallback } from 'react';
import { getJson, postJson, HttpError } from '../../shared/http';
import { CheckCircle, Clock, ChevronDown, ChevronUp } from 'react-feather';
import { toast } from '../../shared/components/Toast';

type Audience = 'research' | 'clinical' | 'welfare';

interface Version {
  document_id: number;
  version: string;
  body: string;
  body_hash: string;
  effective_at: string;
  published_by: string;
  created_at: string;
  acceptance_count: number;
  audience?: Audience;
}

function suggestVersion(audience: Audience): string {
  const d = new Date();
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  if (audience === 'welfare') return `${iso}.w1`;
  return audience === 'clinical' ? `${iso}.c1` : `${iso}.1`;
}

const AUDIENCE_TABS: Array<{ id: Audience; label: string; blurb: string }> = [
  {
    id: 'research',
    label: 'Research (IRB study)',
    blurb: 'Shown to participants in IRB research study organizations.',
  },
  {
    id: 'clinical',
    label: 'Clinical (care team)',
    blurb: 'Shown to participants in clinical therapy practices. Falls back to the research copy if none exists.',
  },
  {
    id: 'welfare',
    label: 'Welfare / Non-Therapy',
    blurb:
      'Shown to clients in welfare and human-services organizations (18+ adult service disclosure, no IRB framing).',
  },
];

export default function ConsentVersions() {
  const [versions, setVersions] = useState<Version[]>([]);
  const [activeVersions, setActiveVersions] = useState<Record<Audience, string | null>>({
    research: null,
    clinical: null,
    welfare: null,
  });
  const [audienceInEffect, setAudienceInEffect] = useState<Audience>('research');
  const [tab, setTab] = useState<Audience>('research');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [newVersion, setNewVersion] = useState('');
  const [newBody, setNewBody] = useState('');
  const [effectiveAt, setEffectiveAt] = useState('');
  const [publishing, setPublishing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await getJson<{
        versions?: Version[];
        activeVersions?: { research?: string | null; clinical?: string | null; welfare?: string | null };
        activeVersion?: string | null;
        audienceInEffect?: string;
      }>('/admin/api/consent/versions');
      setVersions(data.versions ?? []);
      setActiveVersions({
        research: data.activeVersions?.research ?? data.activeVersion ?? null,
        clinical: data.activeVersions?.clinical ?? null,
        welfare: data.activeVersions?.welfare ?? null,
      });
      setAudienceInEffect(data.audienceInEffect === 'clinical' ? 'clinical' : 'research');
    } catch (e) {
      setError(
        e instanceof HttpError ? `Failed to load (${e.status})` : e instanceof Error ? e.message : 'Failed to load',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const tabVersions = versions.filter((v) => (v.audience ?? 'research') === tab);
  const activeVersion = activeVersions[tab];

  const openForm = () => {
    // Prefill the version suggestion and the active body (for editing).
    setNewVersion(suggestVersion(tab));
    const active = tabVersions.find((v) => v.version === activeVersion);
    setNewBody(active?.body ?? '');
    setEffectiveAt('');
    setShowForm(true);
  };

  const publish = async () => {
    if (!newVersion.trim() || !newBody.trim()) {
      setError('Version and body are required.');
      return;
    }
    setPublishing(true);
    setError(null);
    try {
      await postJson('/admin/api/consent/versions', {
        version: newVersion.trim(),
        body: newBody,
        audience: tab,
        ...(effectiveAt ? { effectiveAt: new Date(effectiveAt).toISOString() } : {}),
      });
      toast.success('Consent version published.');
      setShowForm(false);
      await load();
    } catch (e) {
      setError(
        e instanceof HttpError && !e.body?.error
          ? `Publish failed (${e.status})`
          : e instanceof Error
            ? e.message
            : 'Publish failed',
      );
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="p-6 max-w-5xl mx-auto">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900">Consent Versions</h2>
          <p className="text-sm text-gray-600 mt-1">
            The versioned consent copy participants accept, per audience. The active version is the newest one whose
            effective date has passed. Each acceptance is stored with a hash of the exact text.
          </p>
        </div>
        <button
          onClick={openForm}
          className="shrink-0 px-4 py-2 bg-royal text-white rounded-lg text-sm font-medium hover:bg-blue-700"
        >
          Publish new version
        </button>
      </div>

      <div className="mb-4 border-b border-gray-200 flex gap-1" role="tablist" aria-label="Consent audience">
        {AUDIENCE_TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => {
              setTab(t.id);
              setShowForm(false);
              setExpanded(null);
            }}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px inline-flex items-center gap-2 ${
              tab === t.id ? 'border-royal text-royal' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}
          >
            {t.label}
            {audienceInEffect === t.id && (
              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase bg-blue-100 text-blue-700">
                In effect
              </span>
            )}
          </button>
        ))}
      </div>
      <p className="mb-4 text-xs text-gray-500">{AUDIENCE_TABS.find((t) => t.id === tab)?.blurb}</p>

      {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>}

      {showForm && (
        <div className="mb-6 bg-white rounded-lg shadow p-5 space-y-4">
          <h3 className="font-semibold text-gray-900">
            Publish new {tab === 'clinical' ? 'clinical' : 'research'} consent version
          </h3>
          <div className="p-3 rounded-md bg-red-50 border border-red-200 text-sm text-red-700">
            Publishing immediately blocks participants served by this audience from starting sessions until they
            re-accept. Set a future effective date to schedule instead.
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Version</label>
            <input
              value={newVersion}
              onChange={(e) => setNewVersion(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm"
              placeholder="YYYY-MM-DD.1"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Body (markdown)</label>
            <textarea
              value={newBody}
              onChange={(e) => setNewBody(e.target.value)}
              rows={12}
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm font-mono"
              placeholder="## Before we begin&#10;&#10;- **Disclosure.** ..."
            />
            <p className="text-xs text-gray-400 mt-1">
              The recording-disclosure bullet is added automatically when session recording is enabled — do not include
              it here.
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Effective at (optional — defaults to now)
            </label>
            <input
              type="datetime-local"
              value={effectiveAt}
              onChange={(e) => setEffectiveAt(e.target.value)}
              className="px-3 py-2 border border-gray-300 rounded-md text-sm"
            />
          </div>
          <div className="flex justify-end gap-3">
            <button
              onClick={() => setShowForm(false)}
              className="px-4 py-2 text-sm text-gray-600 hover:text-gray-800"
              disabled={publishing}
            >
              Cancel
            </button>
            <button
              onClick={publish}
              disabled={publishing}
              className="px-4 py-2 bg-royal text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-40"
            >
              {publishing ? 'Publishing…' : 'Publish version'}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="text-gray-500 p-8 text-center">Loading…</div>
      ) : tabVersions.length === 0 ? (
        <div className="text-gray-500 p-8 text-center bg-white rounded-lg shadow">
          {tab === 'clinical'
            ? 'No clinical consent versions yet. The research copy is served as a fallback.'
            : 'No consent versions yet.'}
        </div>
      ) : (
        <div className="space-y-3">
          {tabVersions.map((v) => {
            const isActive = v.version === activeVersion;
            const scheduled = new Date(v.effective_at).getTime() > Date.now();
            return (
              <div key={v.document_id} className="bg-white rounded-lg shadow p-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-gray-900">{v.version}</span>
                    {isActive && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-emerald-100 text-emerald-700">
                        <CheckCircle size={12} /> Active
                      </span>
                    )}
                    {scheduled && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-amber-100 text-amber-700">
                        <Clock size={12} /> Scheduled
                      </span>
                    )}
                  </div>
                  <button
                    onClick={() => setExpanded(expanded === v.document_id ? null : v.document_id)}
                    className="text-sm text-royal inline-flex items-center gap-1 hover:underline"
                  >
                    {expanded === v.document_id ? (
                      <>
                        Hide <ChevronUp size={14} />
                      </>
                    ) : (
                      <>
                        Preview <ChevronDown size={14} />
                      </>
                    )}
                  </button>
                </div>
                <p className="text-xs text-gray-500 mt-1">
                  Effective {new Date(v.effective_at).toLocaleString()} · published by {v.published_by} ·{' '}
                  {v.acceptance_count} acceptance{v.acceptance_count === 1 ? '' : 's'}
                </p>
                {expanded === v.document_id && (
                  <pre className="mt-3 p-3 bg-gray-50 border border-gray-200 rounded text-xs text-gray-700 whitespace-pre-wrap font-mono overflow-x-auto">
                    {v.body}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
