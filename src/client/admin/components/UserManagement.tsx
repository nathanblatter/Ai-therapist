import { useState, useEffect, useRef } from 'react';
import { Users, Plus, Edit2, Trash2, X, Save, Key, Search, Shield, Filter, Info, Eye, Cpu, Clock } from 'react-feather';
import { deleteJson, getJson, postJson } from '../../shared/http';
import { auditActionLabel, auditActorText, auditDetailText, type AccountAuditRow } from '../utils/accountAudit';

const VOICE_OPTIONS = [
  { value: 'alloy', label: 'Alloy' },
  { value: 'ash', label: 'Ash' },
  { value: 'ballad', label: 'Ballad' },
  { value: 'cedar', label: 'Cedar' },
  { value: 'coral', label: 'Coral' },
  { value: 'echo', label: 'Echo' },
  { value: 'marin', label: 'Marin' },
  { value: 'sage', label: 'Sage' },
  { value: 'shimmer', label: 'Shimmer' },
  { value: 'verse', label: 'Verse' },
];

const LANGUAGE_OPTIONS = [
  { value: 'en', label: 'English (US)' },
  { value: 'es-ES', label: 'Spanish (Spain)' },
  { value: 'es-419', label: 'Spanish (Latin America)' },
  { value: 'fr-FR', label: 'French (France)' },
  { value: 'fr-CA', label: 'French (Canada)' },
  { value: 'pt-BR', label: 'Portuguese (Brazil)' },
  { value: 'pt-PT', label: 'Portuguese (Portugal)' },
  { value: 'de', label: 'German' },
  { value: 'it', label: 'Italian' },
  { value: 'zh', label: 'Chinese' },
  { value: 'ja', label: 'Japanese' },
  { value: 'ko', label: 'Korean' },
  { value: 'ar', label: 'Arabic' },
  { value: 'hi', label: 'Hindi' },
  { value: 'ru', label: 'Russian' },
];

const ROLE_OPTIONS = [
  { value: 'participant', label: 'Participant / Client' },
  { value: 'caseworker', label: 'Caseworker' },
  { value: 'therapist', label: 'Therapist' },
  { value: 'researcher', label: 'Researcher / Org Admin' },
];

interface User {
  userid: number;
  username: string;
  role: string;
  preferred_voice?: string;
  preferred_language?: string;
  mfa_enabled: boolean;
  risk_context_share_enabled?: boolean;
  memory_enabled?: boolean;
  /** Staff address on the study domain (ai-therapist-283); never for participants. */
  email?: string | null;
  /** A therapy session of theirs is open right now (as of the last list load). */
  in_active_session?: boolean;
  created_at: string;
}

interface UserManagementProps {
  /** Opens the participant-profile drill-down for a row (ai-therapist-110). */
  onViewUser?: (user: User) => void;
}

const RISK_CONTEXT_EXPLANATION =
  "When on, a brief note about this participant's prior crisis flags is shared " +
  'with the AI at the start of their future sessions so it can be appropriately ' +
  'attentive. Off by default; enable only after clinical review.';

interface UserUpdates {
  username: string;
  role: string;
  password?: string;
  /** Set to a string to change, null to clear; omitted = untouched. */
  email?: string | null;
}

const STAFF_ROLES = new Set(['researcher', 'therapist', 'caseworker']);

interface OrgOption {
  id: number;
  slug: string;
  name: string;
  program_type?: string;
}

interface UserFormData {
  username: string;
  password: string;
  role: string;
  organization_id?: number;
}

interface Filters {
  search: string;
  roles: string[];
  voices: string[];
  languages: string[];
  mfaStatus: string;
}

interface EditModalProps {
  user: User;
  onClose: () => void;
  onSave: (userid: number, updates: UserUpdates) => void;
}

export default function UserManagement({ onViewUser }: UserManagementProps = {}) {
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [formData, setFormData] = useState<UserFormData>({ username: '', password: '', role: 'participant' });
  const [formError, setFormError] = useState<string | null>(null);
  const [orgs, setOrgs] = useState<OrgOption[]>([]);
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);

  // Filter state
  const [filters, setFilters] = useState<Filters>({
    search: '',
    roles: [],
    voices: [],
    languages: [],
    mfaStatus: '', // '', 'enabled', 'disabled'
  });
  const [showFilters, setShowFilters] = useState(false);
  // With Cognito signing people in, staff use a passkey: setting a password
  // for one here resets it, and the app's own MFA flag means nothing.
  const [cognitoMode, setCognitoMode] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // The account audit trail (who changed which account), loaded when opened.
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditRows, setAuditRows] = useState<AccountAuditRow[] | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  // false when the server has no audit table yet (migration 132 not applied).
  const [auditAvailable, setAuditAvailable] = useState(true);

  const loadAudit = async () => {
    setAuditError(null);
    try {
      const data = await getJson<{ audit: AccountAuditRow[]; available?: boolean }>('/api/users/audit?limit=100', {
        fallback: 'Failed to load account changes',
      });
      setAuditAvailable(data.available !== false);
      setAuditRows(data.audit ?? []);
    } catch (err: unknown) {
      setAuditError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleAudit = () => {
    const next = !auditOpen;
    setAuditOpen(next);
    if (next) void loadAudit();
  };

  useEffect(() => {
    fetchUsers();
    getJson<{ enabled: boolean }>('/api/auth/cognito/config')
      .then((cfg) => setCognitoMode(cfg.enabled === true))
      .catch(() => setCognitoMode(false));
    getJson<{ organizations?: OrgOption[]; isPlatformAdmin?: boolean }>('/admin/api/organizations')
      .then((data) => {
        if (Array.isArray(data?.organizations)) setOrgs(data.organizations);
        setIsPlatformAdmin(data?.isPlatformAdmin === true);
      })
      .catch(() => {
        /* non-admin or unavailable */
      });
    // Once, on mount: fetchUsers is recreated every render.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const generateSecurePassword = (): string => {
    const length = 16;
    const charset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()_+-=[]{}|;:,.<>?';
    const array = new Uint8Array(length);
    crypto.getRandomValues(array);
    let password = '';
    for (let i = 0; i < length; i++) {
      password += charset[array[i] % charset.length];
    }
    return password;
  };

  const fetchUsers = async () => {
    try {
      setLoading(true);
      const data = await getJson<{ users: User[] }>('/api/users', { fallback: 'Failed to fetch users' });
      setUsers(data.users);
      // Every list refresh follows an account change: keep the open trail current.
      if (auditOpen) void loadAudit();
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleAddUser = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormError(null);

    if (!formData.username || !formData.password || !formData.role) {
      setFormError('All fields are required');
      return;
    }

    try {
      const payload: Record<string, unknown> = {
        username: formData.username,
        password: formData.password,
        role: formData.role,
      };
      if (isPlatformAdmin && formData.organization_id) {
        payload.organization_id = formData.organization_id;
      }
      await postJson('/api/users', payload, { fallback: 'Failed to create user' });

      setShowAddModal(false);
      setFormData({ username: '', password: '', role: 'participant' });
      await fetchUsers();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  /** Whether this account has a therapy session open right now, read fresh
   *  (the list on screen may be minutes old). False when it cannot be read:
   *  the warning is a courtesy, never a gate. */
  const isInSessionNow = async (userid: number): Promise<boolean> => {
    try {
      const data = await getJson<{ users: User[] }>('/api/users', { fallback: 'Failed to fetch users' });
      return data.users.find((u) => u.userid === userid)?.in_active_session === true;
    } catch {
      return users.find((u) => u.userid === userid)?.in_active_session === true;
    }
  };

  const handleEditUser = async (userid: number, updates: UserUpdates) => {
    setFormError(null);

    // A role change signs the account out everywhere and ends a session it is
    // in the middle of: say so first when this person is in one right now.
    const current = users.find((u) => u.userid === userid);
    if (current && updates.role !== undefined && updates.role !== current.role && (await isInSessionNow(userid))) {
      if (
        !confirm(
          `"${current.username}" is in a session right now. Changing their role will end that session and sign them out. Continue?`,
        )
      ) {
        return;
      }
    }

    try {
      await postJson(`/api/users/${userid}`, updates, { method: 'PUT', fallback: 'Failed to update user' });
      const roleAfter = updates.role ?? current?.role ?? '';
      setNotice(
        cognitoMode && updates.password && STAFF_ROLES.has(roleAfter)
          ? `Passkey reset for ${current?.username ?? 'this account'}. They sign in once with the new password and set up a new passkey.`
          : null,
      );

      setEditingUser(null);
      await fetchUsers();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteUser = async (userid: number, username: string) => {
    const inSession = await isInSessionNow(userid);
    const warning = inSession
      ? `"${username}" is in a session right now. Deleting the account will end that session and sign them out.\n\n`
      : '';
    if (!confirm(`${warning}Are you sure you want to delete user "${username}"? This action cannot be undone.`)) {
      return;
    }

    try {
      await deleteJson(`/api/users/${userid}`, undefined, { fallback: 'Failed to delete user' });

      await fetchUsers();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const provisionEmail = async (userid: number) => {
    try {
      await postJson(`/api/users/${userid}/provision-email`, {}, { fallback: 'Failed to provision email address' });
      await fetchUsers();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleRiskContext = async (userid: number, enabled: boolean) => {
    try {
      await postJson(
        `/admin/api/users/${userid}/risk-context`,
        { enabled },
        { fallback: 'Failed to update risk-context sharing' },
      );
      await fetchUsers();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const EditModal = ({ user, onClose, onSave }: EditModalProps) => {
    const [editData, setEditData] = useState<UserUpdates>({
      username: user.username,
      role: user.role,
      password: '',
      email: user.email ?? '',
    });
    const usernameInputRef = useRef<HTMLInputElement>(null);

    // Focus first input when modal opens
    useEffect(() => {
      if (usernameInputRef.current) {
        usernameInputRef.current.focus();
      }
    }, []);

    // Handle Escape key to close modal
    useEffect(() => {
      const handleEscape = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          onClose();
        }
      };

      document.addEventListener('keydown', handleEscape);
      return () => document.removeEventListener('keydown', handleEscape);
    }, [onClose]);

    const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const updates: UserUpdates = { username: editData.username, role: editData.role };
      if (editData.password) {
        updates.password = editData.password;
      }
      // Staff only; a blank field clears the address. Untouched = not sent.
      if (STAFF_ROLES.has(editData.role)) {
        const next = (editData.email ?? '').trim();
        if (next !== (user.email ?? '')) updates.email = next ? next : null;
      }
      onSave(user.userid, updates);
    };

    return (
      <div
        className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50"
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-user-modal-title"
      >
        <div className="bg-white rounded-lg p-6 max-w-md w-full mx-4">
          <div className="flex justify-between items-center mb-4">
            <h2 id="edit-user-modal-title" className="text-xl font-bold">
              Edit User
            </h2>
            <button
              onClick={onClose}
              className="text-gray-500 hover:text-gray-700 min-h-[44px] min-w-[44px] flex items-center justify-center"
              aria-label="Close edit user dialog"
            >
              <X size={24} />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="edit-username" className="block text-sm font-medium text-gray-700 mb-1">
                Username
              </label>
              <input
                ref={usernameInputRef}
                id="edit-username"
                type="text"
                value={editData.username}
                onChange={(e) => setEditData((prev) => ({ ...prev, username: e.target.value }))}
                aria-label="Username"
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
                required
              />
            </div>

            <div>
              <label htmlFor="edit-role" className="block text-sm font-medium text-gray-700 mb-1">
                Role
              </label>
              <select
                id="edit-role"
                value={editData.role}
                onChange={(e) => setEditData((prev) => ({ ...prev, role: e.target.value }))}
                aria-label="User role"
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
              >
                <option value="participant">Participant / Client</option>
                <option value="caseworker">Caseworker</option>
                <option value="therapist">Therapist</option>
                <option value="researcher">Researcher / Org Admin</option>
              </select>
            </div>

            {isPlatformAdmin && orgs.length > 1 && (
              <div>
                <label htmlFor="add-org" className="block text-sm font-medium text-gray-700 mb-1">
                  Organization
                </label>
                <select
                  id="add-org"
                  value={formData.organization_id ?? ''}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      organization_id: e.target.value ? Number(e.target.value) : undefined,
                    }))
                  }
                  aria-label="New user organization"
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
                >
                  <option value="">My current organization</option>
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} ({o.program_type === 'welfare' ? 'Welfare' : 'Therapy'})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {STAFF_ROLES.has(editData.role) && (
              <div>
                <label htmlFor="edit-email" className="block text-sm font-medium text-gray-700 mb-1">
                  Email (study address or external; blank to clear)
                </label>
                <input
                  id="edit-email"
                  type="email"
                  value={editData.email ?? ''}
                  onChange={(e) => setEditData((prev) => ({ ...prev, email: e.target.value }))}
                  aria-label="Email address"
                  placeholder="name@study-domain"
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
                />
              </div>
            )}

            <div>
              <label htmlFor="edit-password" className="block text-sm font-medium text-gray-700 mb-1">
                {cognitoMode && STAFF_ROLES.has(editData.role)
                  ? 'New password (resets the passkey; leave blank to keep it)'
                  : 'New Password (leave blank to keep current)'}
              </label>
              <div className="flex gap-2">
                <input
                  id="edit-password"
                  type="text"
                  value={editData.password ?? ''}
                  onChange={(e) => setEditData((prev) => ({ ...prev, password: e.target.value }))}
                  aria-label="New password (optional)"
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
                  placeholder="Leave blank to keep current password"
                />
                <button
                  type="button"
                  onClick={() => {
                    const newPassword = generateSecurePassword();
                    setEditData((prev) => ({ ...prev, password: newPassword }));
                  }}
                  className="px-3 py-2 bg-green-600 text-white rounded-md hover:bg-green-700 flex items-center gap-1 whitespace-nowrap min-h-[44px]"
                  aria-label="Generate secure password"
                >
                  <Key size={16} aria-hidden="true" />
                  Generate
                </button>
              </div>
              {cognitoMode && STAFF_ROLES.has(editData.role) && (
                <p className="mt-1 text-xs text-gray-500">
                  Staff sign in with a passkey and have no password. Setting one here signs this account out and removes
                  its passkey at the next sign-in: the person signs in once with this password and sets up a new
                  passkey.
                </p>
              )}
              {cognitoMode && STAFF_ROLES.has(user.role) && !STAFF_ROLES.has(editData.role) && (
                <p className="mt-1 text-xs text-gray-500">
                  This account keeps signing in with its passkey. It has no password: set one here if the person needs
                  it.
                </p>
              )}
            </div>

            {formError && (
              <div className="text-red-600 text-sm" role="alert">
                {formError}
              </div>
            )}

            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-gray-700 bg-gray-200 rounded-md hover:bg-gray-300 min-h-[44px]"
                aria-label="Cancel editing"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 bg-royal text-white rounded-md hover:bg-blue-700 flex items-center gap-2 min-h-[44px]"
                aria-label="Save user changes"
              >
                <Save size={16} aria-hidden="true" />
                Save Changes
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  };

  const AddUserModal = () => {
    const addUsernameInputRef = useRef<HTMLInputElement>(null);

    // Focus first input when modal opens
    useEffect(() => {
      if (addUsernameInputRef.current) {
        addUsernameInputRef.current.focus();
      }
    }, []);

    // Handle Escape key to close modal
    useEffect(() => {
      const handleEscape = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          setShowAddModal(false);
        }
      };

      document.addEventListener('keydown', handleEscape);
      return () => document.removeEventListener('keydown', handleEscape);
    }, []);

    return (
      <div
        className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-user-modal-title"
      >
        <div className="bg-white rounded-lg p-6 max-w-md w-full mx-4">
          <div className="flex justify-between items-center mb-4">
            <h2 id="add-user-modal-title" className="text-xl font-bold">
              Add New User
            </h2>
            <button
              onClick={() => setShowAddModal(false)}
              className="text-gray-500 hover:text-gray-700 min-h-[44px] min-w-[44px] flex items-center justify-center"
              aria-label="Close add user dialog"
            >
              <X size={24} />
            </button>
          </div>

          <form onSubmit={handleAddUser} className="space-y-4">
            <div>
              <label htmlFor="add-username" className="block text-sm font-medium text-gray-700 mb-1">
                Username
              </label>
              <input
                ref={addUsernameInputRef}
                id="add-username"
                type="text"
                value={formData.username}
                onChange={(e) => setFormData((prev) => ({ ...prev, username: e.target.value }))}
                aria-label="New user username"
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
                required
              />
            </div>

            <div>
              <label htmlFor="add-password" className="block text-sm font-medium text-gray-700 mb-1">
                Password
              </label>
              <div className="flex gap-2">
                <input
                  id="add-password"
                  type="text"
                  value={formData.password}
                  onChange={(e) => setFormData((prev) => ({ ...prev, password: e.target.value }))}
                  aria-label="New user password"
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
                  required
                />
                <button
                  type="button"
                  onClick={() => {
                    const newPassword = generateSecurePassword();
                    setFormData((prev) => ({ ...prev, password: newPassword }));
                  }}
                  className="px-3 py-2 bg-green-600 text-white rounded-md hover:bg-green-700 flex items-center gap-1 whitespace-nowrap min-h-[44px]"
                  aria-label="Generate secure random password"
                >
                  <Key size={16} aria-hidden="true" />
                  Generate
                </button>
              </div>
              <p className="mt-1 text-xs text-gray-500">Click "Generate" to create a secure random password</p>
            </div>

            <div>
              <label htmlFor="add-role" className="block text-sm font-medium text-gray-700 mb-1">
                Role
              </label>
              <select
                id="add-role"
                value={formData.role}
                onChange={(e) => setFormData((prev) => ({ ...prev, role: e.target.value }))}
                aria-label="New user role"
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
              >
                <option value="participant">Participant / Client</option>
                <option value="caseworker">Caseworker</option>
                <option value="therapist">Therapist</option>
                <option value="researcher">Researcher / Org Admin</option>
              </select>
            </div>

            {isPlatformAdmin && orgs.length > 1 && (
              <div>
                <label htmlFor="add-org" className="block text-sm font-medium text-gray-700 mb-1">
                  Organization
                </label>
                <select
                  id="add-org"
                  value={formData.organization_id ?? ''}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      organization_id: e.target.value ? Number(e.target.value) : undefined,
                    }))
                  }
                  aria-label="New user organization"
                  className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-royal min-h-[44px]"
                >
                  <option value="">My current organization</option>
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} ({o.program_type === 'welfare' ? 'Welfare' : 'Therapy'})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {formError && (
              <div className="text-red-600 text-sm" role="alert">
                {formError}
              </div>
            )}

            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="px-4 py-2 text-gray-700 bg-gray-200 rounded-md hover:bg-gray-300 min-h-[44px]"
                aria-label="Cancel adding user"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 bg-royal text-white rounded-md hover:bg-blue-700 flex items-center gap-2 min-h-[44px]"
                aria-label="Submit new user"
              >
                <Plus size={16} aria-hidden="true" />
                Add User
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  };

  // Filter users based on current filters
  const filteredUsers = users.filter((user) => {
    // Search filter (username or userid)
    if (filters.search) {
      const searchLower = filters.search.toLowerCase();
      const matchesUsername = user.username.toLowerCase().includes(searchLower);
      const matchesUserId = user.userid.toString().includes(searchLower);
      if (!matchesUsername && !matchesUserId) return false;
    }

    // Role filter
    if (filters.roles.length > 0 && !filters.roles.includes(user.role)) {
      return false;
    }

    // Voice filter
    if (filters.voices.length > 0) {
      const userVoice = user.preferred_voice || 'cedar';
      if (!filters.voices.includes(userVoice)) return false;
    }

    // Language filter
    if (filters.languages.length > 0) {
      const userLanguage = user.preferred_language || 'en';
      if (!filters.languages.includes(userLanguage)) return false;
    }

    // MFA status filter
    if (filters.mfaStatus === 'enabled' && !user.mfa_enabled) {
      return false;
    }
    if (filters.mfaStatus === 'disabled' && user.mfa_enabled) {
      return false;
    }

    return true;
  });

  const toggleFilter = (filterKey: keyof Pick<Filters, 'roles' | 'voices' | 'languages'>, value: string) => {
    setFilters((prev) => {
      const currentValues = prev[filterKey];
      const newValues = currentValues.includes(value)
        ? currentValues.filter((v: string) => v !== value)
        : [...currentValues, value];
      return { ...prev, [filterKey]: newValues };
    });
  };

  const clearFilters = () => {
    setFilters({
      search: '',
      roles: [],
      voices: [],
      languages: [],
      mfaStatus: '',
    });
  };

  const activeFilterCount =
    (filters.search ? 1 : 0) +
    filters.roles.length +
    filters.voices.length +
    filters.languages.length +
    (filters.mfaStatus ? 1 : 0);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <p className="text-gray-500">Loading users...</p>
      </div>
    );
  }

  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-6">
        <div>
          <h2 className="text-2xl font-bold text-gray-900">User Management</h2>
          <p className="text-gray-600 mt-1">
            {filteredUsers.length} of {users.length} users
          </p>
        </div>
        <button
          onClick={() => setShowAddModal(true)}
          className="bg-royal text-white px-4 py-2 rounded-md hover:bg-blue-700 flex items-center gap-2 min-h-[44px]"
          aria-label="Add new user"
        >
          <Plus size={20} aria-hidden="true" />
          Add User
        </button>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">{error}</div>}
      {notice && (
        <div className="bg-green-50 border border-green-200 text-green-800 px-4 py-3 rounded mb-4">{notice}</div>
      )}

      {/* Filters */}
      <div className="mb-4 space-y-4">
        {/* Search and Filter Toggle Row */}
        <div className="flex gap-3 items-center">
          <div className="flex-1 relative">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400" size={20} />
            <input
              type="text"
              placeholder="Search by username or user ID..."
              value={filters.search}
              onChange={(e) => setFilters((prev) => ({ ...prev, search: e.target.value }))}
              className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal"
            />
          </div>
          <button
            onClick={() => setShowFilters(!showFilters)}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg border ${
              showFilters || activeFilterCount > 0
                ? 'bg-royal text-white border-royal'
                : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
            }`}
          >
            <Filter size={20} />
            <span>Filters</span>
            {activeFilterCount > 0 && (
              <span className="bg-white text-royal rounded-full px-2 py-0.5 text-xs font-bold">
                {activeFilterCount}
              </span>
            )}
          </button>
          {activeFilterCount > 0 && (
            <button onClick={clearFilters} className="text-sm text-gray-600 hover:text-gray-800 underline">
              Clear all
            </button>
          )}
        </div>

        {/* Advanced Filters (Collapsible) */}
        {showFilters && (
          <div className="bg-gray-50 border border-gray-200 rounded-lg p-4 grid grid-cols-4 gap-4">
            {/* Role Filter */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Role</label>
              <div className="space-y-2">
                {ROLE_OPTIONS.map((role) => (
                  <label key={role.value} className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={filters.roles.includes(role.value)}
                      onChange={() => toggleFilter('roles', role.value)}
                      className="rounded border-gray-300 text-royal focus:ring-royal"
                    />
                    <span className="text-sm text-gray-700">{role.label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Voice Filter */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Preferred Voice</label>
              <div className="space-y-2 max-h-32 overflow-y-auto">
                {VOICE_OPTIONS.map((voice) => (
                  <label key={voice.value} className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={filters.voices.includes(voice.value)}
                      onChange={() => toggleFilter('voices', voice.value)}
                      className="rounded border-gray-300 text-royal focus:ring-royal"
                    />
                    <span className="text-sm text-gray-700">{voice.label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Language Filter */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Language</label>
              <div className="space-y-2 max-h-32 overflow-y-auto">
                {LANGUAGE_OPTIONS.map((lang) => (
                  <label key={lang.value} className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={filters.languages.includes(lang.value)}
                      onChange={() => toggleFilter('languages', lang.value)}
                      className="rounded border-gray-300 text-royal focus:ring-royal"
                    />
                    <span className="text-sm text-gray-700">{lang.label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* MFA Status Filter */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">MFA Status</label>
              <div className="space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="mfaStatus"
                    checked={filters.mfaStatus === ''}
                    onChange={() => setFilters((prev) => ({ ...prev, mfaStatus: '' }))}
                    className="border-gray-300 text-royal focus:ring-royal"
                  />
                  <span className="text-sm text-gray-700">All</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="mfaStatus"
                    checked={filters.mfaStatus === 'enabled'}
                    onChange={() => setFilters((prev) => ({ ...prev, mfaStatus: 'enabled' }))}
                    className="border-gray-300 text-royal focus:ring-royal"
                  />
                  <span className="text-sm text-gray-700">MFA Enabled</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="mfaStatus"
                    checked={filters.mfaStatus === 'disabled'}
                    onChange={() => setFilters((prev) => ({ ...prev, mfaStatus: 'disabled' }))}
                    className="border-gray-300 text-royal focus:ring-royal"
                  />
                  <span className="text-sm text-gray-700">MFA Disabled</span>
                </label>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="bg-white rounded-lg shadow overflow-hidden" role="region" aria-label="User management table">
        <table className="min-w-full divide-y divide-gray-200" role="table">
          <thead className="bg-gray-50">
            <tr>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                User ID
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                Username
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                Role
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                Email
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                Preferred Voice
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                Language
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                MFA Status
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                <span
                  className="inline-flex items-center gap-1"
                  title="Whether this participant has opted into cross-session AI memory."
                >
                  Memory
                  <Info
                    size={13}
                    className="text-gray-400"
                    aria-label="Whether this participant has opted into cross-session AI memory."
                  />
                </span>
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                <span className="inline-flex items-center gap-1" title={RISK_CONTEXT_EXPLANATION}>
                  Risk context
                  <Info size={13} className="text-gray-400" aria-label={RISK_CONTEXT_EXPLANATION} />
                </span>
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                Created At
              </th>
              <th
                className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                scope="col"
              >
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-gray-200">
            {filteredUsers.map((user) => (
              <tr key={user.userid} className="hover:bg-gray-50">
                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-900">{user.userid}</td>
                <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">
                  {onViewUser ? (
                    <button
                      onClick={() => onViewUser(user)}
                      className="text-royal hover:underline font-medium"
                      aria-label={`View profile for ${user.username}`}
                    >
                      {user.username}
                    </button>
                  ) : (
                    user.username
                  )}
                </td>
                <td className="px-6 py-4 whitespace-nowrap">
                  <span
                    className={`px-2 py-1 inline-flex text-xs leading-5 font-semibold rounded-full ${
                      user.role === 'researcher'
                        ? 'bg-purple-100 text-purple-800'
                        : user.role === 'therapist'
                          ? 'bg-blue-100 text-blue-800'
                          : 'bg-green-100 text-green-800'
                    }`}
                  >
                    {user.role}
                  </span>
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-700">
                  {STAFF_ROLES.has(user.role) ? (
                    user.email ? (
                      <span className="font-mono text-xs">{user.email}</span>
                    ) : (
                      <button
                        onClick={() => provisionEmail(user.userid)}
                        className="text-royal hover:underline text-xs font-medium"
                        aria-label={`Provision a study email address for ${user.username}`}
                      >
                        Provision study address
                      </button>
                    )
                  ) : (
                    <span className="text-gray-400 text-xs">anonymous</span>
                  )}
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-700">
                  <span className="capitalize">{user.preferred_voice || 'cedar'}</span>
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-700">{user.preferred_language || 'en'}</td>
                <td className="px-6 py-4 whitespace-nowrap text-sm">
                  {cognitoMode ? (
                    STAFF_ROLES.has(user.role) ? (
                      <button
                        onClick={() => setEditingUser(user)}
                        className="text-royal hover:underline text-xs font-medium"
                        aria-label={`Reset the passkey for ${user.username}: set a new password`}
                      >
                        Reset passkey
                      </button>
                    ) : (
                      <span className="text-gray-400 text-xs">Not required</span>
                    )
                  ) : user.role === 'therapist' || user.role === 'researcher' ? (
                    user.mfa_enabled ? (
                      <span className="flex items-center gap-1 text-green-700">
                        <Shield size={16} className="text-green-600" />
                        <span className="font-medium">Enabled</span>
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 text-yellow-700">
                        <Shield size={16} className="text-yellow-600" />
                        <span>Disabled</span>
                      </span>
                    )
                  ) : (
                    <span className="text-gray-400 text-xs">N/A</span>
                  )}
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm">
                  {user.role === 'participant' ? (
                    <span
                      className={`px-2 py-1 inline-flex items-center gap-1 text-xs leading-5 font-semibold rounded-full ${
                        user.memory_enabled ? 'bg-indigo-100 text-indigo-800' : 'bg-gray-100 text-gray-500'
                      }`}
                    >
                      <Cpu size={12} />
                      {user.memory_enabled ? 'On' : 'Off'}
                    </span>
                  ) : (
                    <span className="text-gray-400 text-xs" aria-hidden="true">
                      —
                    </span>
                  )}
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm">
                  {user.role === 'participant' ? (
                    <button
                      type="button"
                      onClick={() => toggleRiskContext(user.userid, !user.risk_context_share_enabled)}
                      title={RISK_CONTEXT_EXPLANATION}
                      aria-pressed={!!user.risk_context_share_enabled}
                      aria-label={`Risk context sharing for ${user.username}: ${user.risk_context_share_enabled ? 'on' : 'off'}`}
                      className={`px-2.5 py-1 inline-flex items-center gap-1 text-xs leading-5 font-semibold rounded-full transition ${
                        user.risk_context_share_enabled
                          ? 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200'
                          : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${user.risk_context_share_enabled ? 'bg-emerald-500' : 'bg-gray-400'}`}
                      />
                      {user.risk_context_share_enabled ? 'On' : 'Off'}
                    </button>
                  ) : (
                    <span className="text-gray-400 text-xs" aria-hidden="true">
                      —
                    </span>
                  )}
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                  {new Date(user.created_at).toLocaleDateString()}
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                  <div className="flex gap-2">
                    {onViewUser && (
                      <button
                        onClick={() => onViewUser(user)}
                        className="text-royal hover:text-blue-700 flex items-center gap-1 min-h-[44px]"
                        aria-label={`View profile for ${user.username}`}
                      >
                        <Eye size={16} aria-hidden="true" />
                        View profile
                      </button>
                    )}
                    <button
                      onClick={() => setEditingUser(user)}
                      className="text-royal hover:text-blue-700 flex items-center gap-1 min-h-[44px]"
                      aria-label={`Edit user ${user.username}`}
                    >
                      <Edit2 size={16} aria-hidden="true" />
                      Edit
                    </button>
                    <button
                      onClick={() => handleDeleteUser(user.userid, user.username)}
                      className="text-red-600 hover:text-red-800 flex items-center gap-1 min-h-[44px]"
                      aria-label={`Delete user ${user.username}`}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                      Delete
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {filteredUsers.length === 0 && (
          <div className="text-center py-8 text-gray-500">
            <Users size={48} className="mx-auto mb-2 text-gray-400" />
            <p>{users.length === 0 ? 'No users found' : 'No users match the current filters'}</p>
          </div>
        )}
      </div>

      <div className="mt-6 mb-16 bg-white rounded-lg shadow">
        <button
          type="button"
          onClick={toggleAudit}
          aria-expanded={auditOpen}
          className="w-full flex items-center justify-between px-6 py-4 text-left min-h-[44px]"
        >
          <span className="flex items-center gap-2 font-semibold text-gray-900">
            <Clock size={18} className="text-royal" aria-hidden="true" />
            Recent account changes
          </span>
          <span className="text-sm text-royal">{auditOpen ? 'Hide' : 'Show'}</span>
        </button>
        {auditOpen && (
          <div className="px-6 pb-6">
            <p className="text-sm text-gray-600 mb-3">
              Who created, deleted or changed an account in your organisation, newest first. Passwords and email
              addresses are never recorded here.
            </p>
            {auditError && (
              <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-3">{auditError}</div>
            )}
            {auditRows === null && !auditError && <p className="text-sm text-gray-500">Loading...</p>}
            {auditRows !== null && auditRows.length === 0 && (
              <p className="text-sm text-gray-500">
                {auditAvailable
                  ? 'No account changes have been recorded yet.'
                  : 'Account changes are not being recorded on this server yet (the audit table has not been set up).'}
              </p>
            )}
            {auditRows !== null && auditRows.length > 0 && (
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      {['When', 'Change', 'Account', 'By', 'Details'].map((h) => (
                        <th
                          key={h}
                          scope="col"
                          className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200">
                    {auditRows.map((row) => (
                      <tr key={row.audit_id}>
                        <td className="px-4 py-2 whitespace-nowrap text-gray-700">
                          {new Date(row.created_at).toLocaleString()}
                        </td>
                        <td className="px-4 py-2 whitespace-nowrap font-medium text-gray-900">
                          {auditActionLabel(row.action)}
                        </td>
                        <td className="px-4 py-2 whitespace-nowrap text-gray-700">
                          {row.target_username ?? (row.target_user_id !== null ? `user ${row.target_user_id}` : '')}
                        </td>
                        <td className="px-4 py-2 whitespace-nowrap text-gray-700">{auditActorText(row)}</td>
                        <td className="px-4 py-2 text-gray-700">{auditDetailText(row)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {showAddModal && <AddUserModal />}
      {editingUser && <EditModal user={editingUser} onClose={() => setEditingUser(null)} onSave={handleEditUser} />}
    </div>
  );
}
