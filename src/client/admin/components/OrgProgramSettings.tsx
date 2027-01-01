import { useCallback, useEffect, useState } from 'react';
import { Briefcase, Plus, Save, Trash2, CheckCircle, AlertCircle, Phone, Globe } from 'react-feather';
import { getJson, postJson, requestJson } from '../../shared/http';
import {
  WELFARE_DOMAINS,
  type CaseworkerTranscriptAccess,
  type CrisisContactEntry,
  type LocalResourceEntry,
  type OrgBrandingConfig,
  type OrgCrisisAlertConfig,
  type OrgQuietHoursConfig,
  type OrgUxConfig,
  type ProgramType,
  type StaffModel,
  type WelfareOrgProfile,
} from '../../../shared/programProfiles';

interface OrganizationItem {
  org_id: number;
  slug: string;
  name: string;
  kind: 'research' | 'practice' | 'service' | 'sandbox';
  program_type?: ProgramType;
  created_at: string;
}

interface ResolvedConfigPayload {
  org: OrganizationItem;
  orgKind: OrganizationItem['kind'];
  programType: ProgramType;
  staffModel: StaffModel;
  caseworkerTranscriptAccess: CaseworkerTranscriptAccess;
  branding: OrgBrandingConfig;
  welfareProfile: WelfareOrgProfile;
  ux: OrgUxConfig;
  quietHours: OrgQuietHoursConfig;
  crisisAlert: OrgCrisisAlertConfig;
  promptOverrides: { realtime?: string; chat?: string; opening_preamble?: string };
}

export default function OrgProgramSettings() {
  const [orgs, setOrgs] = useState<OrganizationItem[]>([]);
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);
  const [selectedOrgId, setSelectedOrgId] = useState<number | null>(null);
  const [resolved, setResolved] = useState<ResolvedConfigPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create-org modal state
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [newKind, setNewKind] = useState<'service' | 'practice' | 'research'>('service');
  const [newProgramType, setNewProgramType] = useState<ProgramType>('welfare');
  const [newRegion, setNewRegion] = useState('');

  // Editable form state for selected org
  const [orgName, setOrgName] = useState('');
  const [programType, setProgramType] = useState<ProgramType>('therapy');
  const [orgKind, setOrgKind] = useState<OrganizationItem['kind']>('service');
  const [welfareProfile, setWelfareProfile] = useState<WelfareOrgProfile | null>(null);
  const [branding, setBranding] = useState<OrgBrandingConfig | null>(null);
  const [ux, setUx] = useState<OrgUxConfig | null>(null);
  const [quietHours, setQuietHours] = useState<OrgQuietHoursConfig | null>(null);
  const [crisisAlert, setCrisisAlert] = useState<OrgCrisisAlertConfig | null>(null);
  const [promptOverrides, setPromptOverrides] = useState<{ realtime: string; chat: string; opening_preamble: string }>({
    realtime: '',
    chat: '',
    opening_preamble: '',
  });

  // New local resource draft
  const [draftRes, setDraftRes] = useState<{
    name: string;
    domain: string;
    phone: string;
    url: string;
    eligibility: string;
    notes: string;
  }>({ name: '', domain: 'housing', phone: '', url: '', eligibility: '', notes: '' });

  const loadOrgs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await getJson<{ organizations: OrganizationItem[]; isPlatformAdmin: boolean }>(
        '/admin/api/organizations',
      );
      setOrgs(data.organizations ?? []);
      setIsPlatformAdmin(Boolean(data.isPlatformAdmin));
      setSelectedOrgId((prev) => prev ?? data.organizations?.[0]?.org_id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load organizations');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadOrgConfig = useCallback(async (orgId: number) => {
    setError(null);
    try {
      const data = await getJson<{ organization: OrganizationItem; resolved: ResolvedConfigPayload }>(
        `/admin/api/organizations/${orgId}/config`,
      );
      const r = data.resolved;
      setResolved(r);
      setOrgName(data.organization.name);
      setProgramType(r.programType);
      setOrgKind(r.orgKind);
      setWelfareProfile(r.welfareProfile);
      setBranding(r.branding);
      setUx(r.ux);
      setQuietHours(r.quietHours);
      setCrisisAlert(r.crisisAlert);
      setPromptOverrides({
        realtime: r.promptOverrides?.realtime ?? '',
        chat: r.promptOverrides?.chat ?? '',
        opening_preamble: r.promptOverrides?.opening_preamble ?? '',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load organization settings');
    }
  }, []);

  useEffect(() => {
    void loadOrgs();
  }, [loadOrgs]);

  useEffect(() => {
    if (selectedOrgId !== null) {
      void loadOrgConfig(selectedOrgId);
    }
  }, [selectedOrgId, loadOrgConfig]);

  const handleCreateOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const created = await postJson<{ organization: OrganizationItem }>('/admin/api/organizations', {
        name: newName.trim(),
        slug: newSlug.trim() || undefined,
        kind: newKind,
        program_type: newProgramType,
        config:
          newProgramType === 'welfare'
            ? {
                welfare_profile: {
                  agency_name: newName.trim(),
                  service_region: newRegion.trim(),
                  domains: [
                    'housing',
                    'food_assistance',
                    'benefits_navigation',
                    'employment',
                    'healthcare_access',
                    'family_support',
                  ],
                  staff_model: 'caseworker_led',
                  caseworker_transcript_access: 'full',
                },
              }
            : undefined,
      });
      setShowCreate(false);
      setNewName('');
      setNewSlug('');
      setNewRegion('');
      await loadOrgs();
      setSelectedOrgId(created.organization.org_id);
      setNotice(`Created organization "${created.organization.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create organization');
    } finally {
      setSaving(false);
    }
  };

  const toggleDomain = (domainId: string) => {
    if (!welfareProfile) return;
    const exists = welfareProfile.domains.includes(domainId);
    const next = exists
      ? welfareProfile.domains.filter((id) => id !== domainId)
      : [...welfareProfile.domains, domainId];
    setWelfareProfile({ ...welfareProfile, domains: next });
  };

  const addLocalResource = () => {
    if (!welfareProfile || !draftRes.name.trim()) return;
    const entry: LocalResourceEntry = {
      id: `res-${Date.now()}`,
      name: draftRes.name.trim(),
      domain: draftRes.domain,
      ...(draftRes.phone.trim() ? { phone: draftRes.phone.trim() } : {}),
      ...(draftRes.url.trim() ? { url: draftRes.url.trim() } : {}),
      ...(draftRes.eligibility.trim() ? { eligibility: draftRes.eligibility.trim() } : {}),
      ...(draftRes.notes.trim() ? { notes: draftRes.notes.trim() } : {}),
    };
    setWelfareProfile({ ...welfareProfile, local_resources: [...welfareProfile.local_resources, entry] });
    setDraftRes({ name: '', domain: 'housing', phone: '', url: '', eligibility: '', notes: '' });
  };

  const removeLocalResource = (id: string) => {
    if (!welfareProfile) return;
    setWelfareProfile({
      ...welfareProfile,
      local_resources: welfareProfile.local_resources.filter((r) => r.id !== id),
    });
  };

  const updateCrisisContact = (idx: number, patch: Partial<CrisisContactEntry>) => {
    if (!welfareProfile) return;
    const next = welfareProfile.crisis_contacts.map((c, i) => (i === idx ? { ...c, ...patch } : c));
    setWelfareProfile({ ...welfareProfile, crisis_contacts: next });
  };

  const handleSaveAll = async () => {
    if (selectedOrgId === null || !welfareProfile || !branding || !ux || !quietHours || !crisisAlert) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await requestJson(`/admin/api/organizations/${selectedOrgId}`, {
        method: 'PATCH',
        body: {
          name: orgName.trim(),
          program_type: programType,
          ...(resolved?.org.slug !== 'irb-study' && orgKind !== 'sandbox' ? { kind: orgKind } : {}),
        },
      });
      await Promise.all([
        requestJson(`/admin/api/organizations/${selectedOrgId}/config/welfare_profile`, {
          method: 'PUT',
          body: { value: welfareProfile },
        }),
        requestJson(`/admin/api/organizations/${selectedOrgId}/config/branding`, {
          method: 'PUT',
          body: { value: branding },
        }),
        requestJson(`/admin/api/organizations/${selectedOrgId}/config/ux`, {
          method: 'PUT',
          body: { value: ux },
        }),
        requestJson(`/admin/api/organizations/${selectedOrgId}/config/quiet_hours`, {
          method: 'PUT',
          body: { value: quietHours },
        }),
        requestJson(`/admin/api/organizations/${selectedOrgId}/config/crisis_alert`, {
          method: 'PUT',
          body: { value: crisisAlert },
        }),
        requestJson(`/admin/api/organizations/${selectedOrgId}/config/system_prompts`, {
          method: 'PUT',
          body: { value: promptOverrides },
        }),
      ]);
      await loadOrgs();
      await loadOrgConfig(selectedOrgId);
      setNotice('Organization settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save organization settings');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
            <Briefcase size={22} className="text-royal" aria-hidden="true" />
            Organizations &amp; Program Setup
          </h2>
          <p className="text-sm text-gray-600 mt-1">
            Configure therapy and non-therapy welfare programs per organization. Each organization is isolated from the
            IRB research study.
          </p>
        </div>
        {isPlatformAdmin && (
          <button
            type="button"
            onClick={() => setShowCreate((v) => !v)}
            className="bg-royal hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 min-h-[44px]"
          >
            <Plus size={16} aria-hidden="true" />
            New Organization
          </button>
        )}
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg flex items-center gap-2 text-sm">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="bg-green-50 border border-green-200 text-green-800 px-4 py-3 rounded-lg flex items-center gap-2 text-sm">
          <CheckCircle size={16} aria-hidden="true" />
          <span>{notice}</span>
        </div>
      )}

      {showCreate && (
        <form onSubmit={handleCreateOrg} className="bg-white rounded-xl shadow p-5 border border-gray-200 space-y-4">
          <h3 className="text-base font-semibold text-gray-900">Create New Organization</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Organization Name</label>
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g. Murtis Taylor Human Services"
                className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Slug (optional)</label>
              <input
                type="text"
                value={newSlug}
                onChange={(e) => setNewSlug(e.target.value)}
                placeholder="e.g. murtis-taylor"
                className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Program Type</label>
              <select
                value={newProgramType}
                onChange={(e) => setNewProgramType(e.target.value as ProgramType)}
                className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
              >
                <option value="welfare">Welfare / Non-Therapy Case Support</option>
                <option value="therapy">Therapy / Clinical Companion</option>
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Governance Kind</label>
              <select
                value={newKind}
                onChange={(e) => setNewKind(e.target.value as 'service' | 'practice' | 'research')}
                className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
              >
                <option value="service">Service Agency (non-IRB)</option>
                <option value="practice">Clinical Practice (non-IRB)</option>
                <option value="research">IRB Research Study</option>
              </select>
            </div>
            {newProgramType === 'welfare' && (
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-gray-700 mb-1">Service Region</label>
                <input
                  type="text"
                  value={newRegion}
                  onChange={(e) => setNewRegion(e.target.value)}
                  placeholder="e.g. Cuyahoga County / Cleveland, Ohio"
                  className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                />
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="px-4 py-2 text-sm text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-md"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-sm font-semibold text-white bg-royal hover:bg-blue-700 rounded-md disabled:opacity-50"
            >
              Create Organization
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="text-center py-12 text-gray-500">Loading organizations...</div>
      ) : (
        <>
          <div className="bg-white rounded-xl shadow p-4 border border-gray-200 flex flex-wrap items-center gap-3">
            <label htmlFor="org-select" className="text-sm font-medium text-gray-700">
              Organization:
            </label>
            <select
              id="org-select"
              value={selectedOrgId ?? ''}
              onChange={(e) => setSelectedOrgId(Number(e.target.value))}
              className="border border-gray-300 rounded-md px-3 py-2 text-sm min-w-[260px]"
            >
              {orgs.map((o) => (
                <option key={o.org_id} value={o.org_id}>
                  {o.name} ({o.program_type ?? 'therapy'} · {o.kind})
                </option>
              ))}
            </select>
            {resolved && (
              <span className="text-xs px-2.5 py-1 rounded-full bg-gray-100 text-gray-700 font-medium">
                slug: {resolved.org.slug}
              </span>
            )}
          </div>

          {resolved && welfareProfile && branding && ux && quietHours && crisisAlert && (
            <div className="space-y-6">
              {/* 1. Core Program & Staffing */}
              <section className="bg-white rounded-xl shadow p-5 border border-gray-200 space-y-4">
                <h3 className="text-lg font-semibold text-gray-900">1. Program &amp; Staffing Model</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Organization Name</label>
                    <input
                      type="text"
                      value={orgName}
                      onChange={(e) => setOrgName(e.target.value)}
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Program Type</label>
                    <select
                      value={programType}
                      onChange={(e) => setProgramType(e.target.value as ProgramType)}
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    >
                      <option value="welfare">Welfare / Non-Therapy Case Support</option>
                      <option value="therapy">Therapy / Clinical Companion</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Agency Display Name</label>
                    <input
                      type="text"
                      value={welfareProfile.agency_name}
                      onChange={(e) => setWelfareProfile({ ...welfareProfile, agency_name: e.target.value })}
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Service Region</label>
                    <input
                      type="text"
                      value={welfareProfile.service_region}
                      onChange={(e) => setWelfareProfile({ ...welfareProfile, service_region: e.target.value })}
                      placeholder="e.g. Cuyahoga County / Cleveland, Ohio"
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Staffing Model</label>
                    <select
                      value={welfareProfile.staff_model}
                      onChange={(e) =>
                        setWelfareProfile({ ...welfareProfile, staff_model: e.target.value as StaffModel })
                      }
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    >
                      <option value="caseworker_led">
                        Caseworker-led (caseworkers handle escalations &amp; crises)
                      </option>
                      <option value="clinical_two_tier">
                        Clinical two-tier (therapists full, caseworkers summary)
                      </option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Caseworker Transcript Access</label>
                    <select
                      value={welfareProfile.caseworker_transcript_access}
                      onChange={(e) =>
                        setWelfareProfile({
                          ...welfareProfile,
                          caseworker_transcript_access: e.target.value as CaseworkerTranscriptAccess,
                        })
                      }
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    >
                      <option value="full">Full transcripts &amp; case notes</option>
                      <option value="summary">Summary &amp; signals only</option>
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Data / Privacy Steward Contact (shown when clients ask about data removal)
                    </label>
                    <input
                      type="text"
                      value={welfareProfile.steward_contact}
                      onChange={(e) => setWelfareProfile({ ...welfareProfile, steward_contact: e.target.value })}
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                </div>
              </section>

              {/* 2. Broad Welfare Domains */}
              {programType === 'welfare' && (
                <section className="bg-white rounded-xl shadow p-5 border border-gray-200 space-y-4">
                  <div>
                    <h3 className="text-lg font-semibold text-gray-900">2. Configured Welfare Domains</h3>
                    <p className="text-sm text-gray-600">
                      Select the service domains this agency supports. Selected domains shape the AI&apos;s prompt,
                      pre-session check-in options, and case summaries.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {WELFARE_DOMAINS.map((d) => {
                      const checked = welfareProfile.domains.includes(d.id);
                      return (
                        <label
                          key={d.id}
                          className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer ${
                            checked ? 'border-royal bg-blue-50/40' : 'border-gray-200 hover:bg-gray-50'
                          }`}
                        >
                          <input
                            type="checkbox"
                            className="mt-1"
                            checked={checked}
                            onChange={() => toggleDomain(d.id)}
                          />
                          <div>
                            <div className="text-sm font-medium text-gray-900">{d.label}</div>
                            <div className="text-xs text-gray-500">{d.shortDescription}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Agency-Specific Scope Notes (optional)
                    </label>
                    <textarea
                      rows={3}
                      value={welfareProfile.custom_scope_notes}
                      onChange={(e) => setWelfareProfile({ ...welfareProfile, custom_scope_notes: e.target.value })}
                      placeholder="e.g. Mention Murtis Taylor walk-in intake hours, local Cuyahoga County offices, or specific referral rules."
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                </section>
              )}

              {/* 3. Local Community Resource Directory */}
              {programType === 'welfare' && (
                <section className="bg-white rounded-xl shadow p-5 border border-gray-200 space-y-4">
                  <div>
                    <h3 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
                      <Globe size={18} className="text-royal" aria-hidden="true" />
                      3. Local Community Resource Directory
                    </h3>
                    <p className="text-sm text-gray-600">
                      Vetted local programs returned by the AI&apos;s resource-lookup tool so it shares accurate phone
                      numbers and eligibility info.
                    </p>
                  </div>
                  {welfareProfile.local_resources.length > 0 && (
                    <ul className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
                      {welfareProfile.local_resources.map((r) => (
                        <li key={r.id} className="p-3 flex items-start justify-between gap-3 text-sm">
                          <div>
                            <div className="font-semibold text-gray-900">
                              {r.name} <span className="text-xs font-normal text-gray-500">({r.domain})</span>
                            </div>
                            <div className="text-xs text-gray-600 space-x-3">
                              {r.phone && <span>Phone: {r.phone}</span>}
                              {r.url && <span>URL: {r.url}</span>}
                              {r.eligibility && <span>Eligibility: {r.eligibility}</span>}
                            </div>
                            {r.notes && <div className="text-xs text-gray-500 mt-0.5">{r.notes}</div>}
                          </div>
                          <button
                            type="button"
                            onClick={() => removeLocalResource(r.id)}
                            className="text-red-600 hover:text-red-800 p-1"
                            aria-label={`Remove ${r.name}`}
                          >
                            <Trash2 size={16} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-gray-50 p-3 rounded-lg border border-gray-200">
                    <input
                      type="text"
                      value={draftRes.name}
                      onChange={(e) => setDraftRes({ ...draftRes, name: e.target.value })}
                      placeholder="Program name"
                      className="border border-gray-300 rounded-md px-2.5 py-1.5 text-sm bg-white"
                    />
                    <select
                      value={draftRes.domain}
                      onChange={(e) => setDraftRes({ ...draftRes, domain: e.target.value })}
                      className="border border-gray-300 rounded-md px-2.5 py-1.5 text-sm bg-white"
                    >
                      {WELFARE_DOMAINS.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={draftRes.phone}
                      onChange={(e) => setDraftRes({ ...draftRes, phone: e.target.value })}
                      placeholder="Phone (optional)"
                      className="border border-gray-300 rounded-md px-2.5 py-1.5 text-sm bg-white"
                    />
                    <input
                      type="text"
                      value={draftRes.url}
                      onChange={(e) => setDraftRes({ ...draftRes, url: e.target.value })}
                      placeholder="Website URL (optional)"
                      className="border border-gray-300 rounded-md px-2.5 py-1.5 text-sm bg-white"
                    />
                    <input
                      type="text"
                      value={draftRes.eligibility}
                      onChange={(e) => setDraftRes({ ...draftRes, eligibility: e.target.value })}
                      placeholder="Eligibility notes (optional)"
                      className="border border-gray-300 rounded-md px-2.5 py-1.5 text-sm bg-white"
                    />
                    <button
                      type="button"
                      onClick={addLocalResource}
                      className="bg-gray-800 hover:bg-gray-900 text-white rounded-md px-3 py-1.5 text-sm font-medium"
                    >
                      Add Resource
                    </button>
                  </div>
                </section>
              )}

              {/* 4. Crisis Contacts & Org On-Call Pager */}
              <section className="bg-white rounded-xl shadow p-5 border border-gray-200 space-y-4">
                <h3 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
                  <Phone size={18} className="text-red-600" aria-hidden="true" />
                  4. Crisis Routing &amp; On-Call Alerting
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <label className="flex items-center gap-2 text-sm text-gray-800">
                    <input
                      type="checkbox"
                      checked={crisisAlert.enabled}
                      onChange={(e) => setCrisisAlert({ ...crisisAlert, enabled: e.target.checked })}
                    />
                    Enable out-of-band SMS/iMessage on-call paging for this organization
                  </label>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Organization On-Call Phone (E.164, e.g. +12165550100)
                    </label>
                    <input
                      type="text"
                      value={crisisAlert.phone ?? ''}
                      onChange={(e) => setCrisisAlert({ ...crisisAlert, phone: e.target.value || null })}
                      placeholder="+1..."
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <p className="text-xs font-medium text-gray-600">Crisis hotlines shown to clients:</p>
                  {welfareProfile.crisis_contacts.slice(0, 5).map((c, idx) => (
                    <div key={idx} className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        value={c.name}
                        onChange={(e) => updateCrisisContact(idx, { name: e.target.value })}
                        className="border border-gray-200 rounded px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="text"
                        value={c.phone ?? ''}
                        onChange={(e) => updateCrisisContact(idx, { phone: e.target.value })}
                        placeholder="Phone"
                        className="border border-gray-200 rounded px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="text"
                        value={c.description}
                        onChange={(e) => updateCrisisContact(idx, { description: e.target.value })}
                        placeholder="Description"
                        className="border border-gray-200 rounded px-2.5 py-1.5 text-xs"
                      />
                    </div>
                  ))}
                </div>
              </section>

              {/* 5. Branding, UX & Quiet Hours */}
              <section className="bg-white rounded-xl shadow p-5 border border-gray-200 space-y-4">
                <h3 className="text-lg font-semibold text-gray-900">5. Branding, UX &amp; Hours</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Client App Name</label>
                    <input
                      type="text"
                      value={branding.appName}
                      onChange={(e) => setBranding({ ...branding, appName: e.target.value })}
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Staff Portal Title</label>
                    <input
                      type="text"
                      value={branding.adminPortalTitle}
                      onChange={(e) => setBranding({ ...branding, adminPortalTitle: e.target.value })}
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-sm font-medium text-gray-700 mb-1">Home Tagline</label>
                    <input
                      type="text"
                      value={branding.tagline}
                      onChange={(e) => setBranding({ ...branding, tagline: e.target.value })}
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                  <label className="flex items-center gap-2 text-sm text-gray-800">
                    <input
                      type="checkbox"
                      checked={ux.screenersEnabled}
                      onChange={(e) => setUx({ ...ux, screenersEnabled: e.target.checked })}
                    />
                    Enable PHQ-2 / GAD-2 clinical screeners
                  </label>
                  <label className="flex items-center gap-2 text-sm text-gray-800">
                    <input
                      type="checkbox"
                      checked={ux.preSessionMoodEnabled}
                      onChange={(e) => setUx({ ...ux, preSessionMoodEnabled: e.target.checked })}
                    />
                    Show 1–10 mood slider in pre-session check-in
                  </label>
                  <label className="flex items-center gap-2 text-sm text-gray-800">
                    <input
                      type="checkbox"
                      checked={quietHours.enabled}
                      onChange={(e) => setQuietHours({ ...quietHours, enabled: e.target.checked })}
                    />
                    Enable scheduled quiet hours ({quietHours.startHour}:00–{quietHours.endHour}:00)
                  </label>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Timezone</label>
                    <input
                      type="text"
                      value={quietHours.timezone}
                      onChange={(e) => setQuietHours({ ...quietHours, timezone: e.target.value })}
                      placeholder="e.g. America/New_York"
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    Custom Opening Greeting Override (optional — leave blank for generated program greeting)
                  </label>
                  <textarea
                    rows={2}
                    value={promptOverrides.opening_preamble}
                    onChange={(e) => setPromptOverrides({ ...promptOverrides, opening_preamble: e.target.value })}
                    className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
                  />
                </div>
              </section>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveAll()}
                  className="bg-royal hover:bg-blue-700 text-white px-6 py-2.5 rounded-lg text-sm font-semibold flex items-center gap-2 min-h-[44px] disabled:opacity-50"
                >
                  <Save size={16} aria-hidden="true" />
                  {saving ? 'Saving...' : 'Save Organization Settings'}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
