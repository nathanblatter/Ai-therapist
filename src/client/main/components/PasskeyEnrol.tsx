import { useEffect, useState } from 'react';
import { Key, LogIn } from 'react-feather';
import { getJson, postJson } from '../../shared/http';
import { COGNITO_START } from '../lib/signInMode';

// Passkey setup for staff under Cognito sign-in (decided 2026-12-02). The
// server holds a staff password sign-in and sends the browser to
// /login?enrol=passkey; "Continue" hands it to the study sign-in page, which
// saves the passkey and comes back to the server. Nothing here is a signed-in
// session: the person signs in with the new passkey afterwards.
type Step = 'loading' | 'ready' | 'expired';

/** What the server said when the sign-in page came back without finishing
 *  (?setup=). */
const SETUP_NOTICES: Record<string, string> = {
  none: 'No passkey was added. Add one to finish signing in.',
  failed: 'The passkey setup did not finish. Try again.',
};

export default function PasskeyEnrol({ setup }: { setup: string | null }) {
  const [step, setStep] = useState<Step>('loading');
  const [username, setUsername] = useState('');
  const [error, setError] = useState(setup ? (SETUP_NOTICES[setup] ?? '') : '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getJson<{ pending: boolean; username?: string }>('/api/auth/cognito/passkey/status')
      .then((status) => {
        if (cancelled) return;
        setUsername(status.username ?? '');
        setStep(status.pending ? 'ready' : 'expired');
      })
      .catch(() => {
        if (!cancelled) setStep('expired');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const begin = async () => {
    setError('');
    setBusy(true);
    try {
      const { redirect } = await postJson<{ redirect?: string }>('/api/auth/cognito/passkey/begin');
      // Only ever the study sign-in page.
      if (typeof redirect !== 'string' || !/^https:\/\/[^/]/.test(redirect)) throw new Error('Setup could not start.');
      window.location.assign(redirect);
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'Setup could not start.');
      setStep('expired');
    }
  };

  if (step === 'loading') {
    return (
      <p className="text-sm text-gray-500 text-center" role="status">
        Preparing your passkey setup...
      </p>
    );
  }

  if (step === 'expired') {
    return (
      <div className="space-y-6">
        <div className="rounded-lg bg-red-50 border border-red-200 p-4">
          <p className="text-sm text-red-800 font-medium">
            {error || 'This setup step expired. Sign in again to set up your passkey.'}
          </p>
        </div>
        <a
          href={COGNITO_START}
          className="w-full flex items-center justify-center gap-2 py-3 px-4 border border-transparent text-base font-semibold rounded-lg text-white bg-royal hover:bg-navy focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-royal transition-all shadow-lg"
        >
          <LogIn size={18} />
          Sign in again
        </a>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 flex items-start gap-3">
        <Key className="text-royal flex-shrink-0 mt-0.5" size={20} />
        <div>
          <p className="text-sm text-blue-900 font-medium">Set up your passkey</p>
          <p className="text-xs text-blue-700 mt-1">
            Staff accounts{username ? ` (${username})` : ''} sign in with a passkey, not a password. A passkey is saved
            on this device and unlocked with your fingerprint, face or screen lock.
          </p>
          <p className="text-xs text-blue-700 mt-1">
            Once it is saved, your password stops working and any passkey already on this account is removed.
          </p>
        </div>
      </div>
      {error && (
        <div className="rounded-lg bg-red-50 border border-red-200 p-4" role="alert">
          <p className="text-sm text-red-800 font-medium">{error}</p>
        </div>
      )}
      <button
        type="button"
        onClick={begin}
        disabled={busy}
        className="w-full flex items-center justify-center gap-2 py-3 px-4 border border-transparent text-base font-semibold rounded-lg text-white bg-royal hover:bg-navy focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-royal transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-lg"
      >
        <Key size={18} />
        {busy ? 'Opening the sign-in page...' : 'Continue'}
      </button>
    </div>
  );
}
