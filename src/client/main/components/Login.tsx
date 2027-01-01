import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import { Shield, Key, Lock, User, LogIn, CheckCircle } from 'react-feather';
import { decodeAssertionOptions, encodeAssertion, isCancelled, passkeysSupported } from '../../shared/lib/webauthn';
import { savePendingDeepLink } from '../../admin/utils/pendingDeepLink';
import { COGNITO_RESTART, COGNITO_START, cognitoRetryUrl, planSignIn } from '../lib/signInMode';
import PasskeyEnrol from './PasskeyEnrol';
import { useProgramConfig } from '../hooks/useProgramConfig';

/** How long the page waits to learn which sign-in runs before offering a retry. */
const CONFIG_TIMEOUT_MS = 8000;

// Errors a sign-in provider's callback can send us back with (?error=).
const CALLBACK_ERRORS: Record<string, string> = {
  access_denied: 'Sign-in was cancelled.',
  state_mismatch: 'This sign-in attempt expired or was already used. Start over.',
  invalid_token: 'The sign-in service returned a token this app could not verify.',
  invalid_grant: 'The sign-in code was rejected. Start over.',
  invalid_request: 'Malformed sign-in response. Start over.',
  no_account: 'That sign-in has no account in this app.',
  no_role: 'That account has not been given a role yet. Ask the study team.',
  sign_in_failed: 'Sign-in did not complete. Try again.',
  owner_not_mapped: 'The owner passkey is not mapped to an account here yet.',
  server_error: 'The sign-in service is unavailable. Try again shortly.',
  too_many_attempts: 'Too many sign-in attempts from this network. Wait a few minutes and try again.',
  // Staff under Cognito sign in with a passkey.
  passkey_required:
    'This account signs in with a passkey, not a password. If you no longer have it, a study researcher can reset it.',
  passkey_setup_needed:
    'This account has no passkey set up here yet. Sign in with your password (choose "Use password instead" on the sign-in page) to set one up, or ask a study researcher to reset it.',
  setup_expired: 'The passkey setup expired. Sign in again.',
};

interface SquawkConfig {
  enabled: boolean;
  owner: boolean;
}

interface LoginBody {
  username: string;
  password: string;
  backupCode?: string;
  mfaToken?: string;
}

// Staff roles live in the admin SPA; landing them on the participant home
// after login strands them (most visibly sandbox demo accounts that log out).
function destinationFor(role?: string): string {
  return role === 'therapist' || role === 'caseworker' || role === 'researcher' ? '/admin' : '/';
}

export default function Login() {
  const programConfig = useProgramConfig();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const loginChallenge = params.get('login_challenge');
  const callbackError = params.get('error');
  // The Cognito callback is holding a staff password sign-in until a passkey
  // is set up; ?setup= says why the sign-in page came back without one.
  const enrolling = params.get('enrol') === 'passkey';
  const enrolSetup = params.get('setup');
  // The passkey was just saved: the person signs in with it now.
  const passkeyReady = params.get('passkey') === 'ready';
  // null = not asked yet; the sign-in mode is decided once per page load.
  const [squawk, setSquawk] = useState<SquawkConfig | null>(null);
  const [cognitoMode, setCognitoMode] = useState(false);
  // The provider config could not be read: the sign-in mode is unknown, and
  // an unknown mode shows no form (it might be a Cognito deployment).
  const [configFailed, setConfigFailed] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [mfaToken, setMfaToken] = useState('');
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [backupCode, setBackupCode] = useState('');

  // A crisis page link (/admin#session=... or #participant=...) opened while
  // signed out lands here with its hash; keep it for the admin page to
  // restore after sign-in, in either mode (pendingDeepLink.ts). Declared
  // before the Squawk effect below, which may leave the page.
  useEffect(() => {
    try {
      savePendingDeepLink(window.sessionStorage, window.location.hash, Date.now());
    } catch {
      /* storage unavailable: sign-in still lands on /admin, without the link */
    }
  }, []);

  // Cognito flow (ai-therapist-387): the page hands the browser to the study's
  // hosted sign-in page and shows no form of its own. Squawk flow
  // (auth-service-33): without a login_challenge the page sends the browser to
  // /api/auth/squawk/start; Squawk parks the request and comes back here with
  // one, and the form below completes the ceremony. See lib/signInMode.ts.
  useEffect(() => {
    if (callbackError) setError(CALLBACK_ERRORS[callbackError] ?? `Sign-in failed (${callbackError}).`);
    let cancelled = false;
    // null = the question went unanswered (network error or a 5xx). That is
    // not "this provider is off": falling back to the app's own form on a
    // Cognito deployment would invite a password into this page.
    // A stalled request must reach the retry screen too, not sit on
    // "Loading sign-in..." for good. AbortController, not AbortSignal.timeout:
    // that is missing on iOS 15 and older browsers, and calling it there
    // throws inside this effect and blanks the whole page.
    const ask = <T,>(url: string): Promise<T | null> => {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS) : null;
      return fetch(url, { credentials: 'include', ...(controller ? { signal: controller.signal } : {}) })
        .then((r) => (r.ok ? (r.json() as Promise<T>) : null))
        .catch(() => null)
        .finally(() => {
          if (timer) clearTimeout(timer);
        });
    };
    Promise.all([
      ask<{ enabled: boolean }>('/api/auth/cognito/config'),
      ask<SquawkConfig>('/api/auth/squawk/config'),
    ]).then(([cognitoCfg, squawkCfg]) => {
      if (cancelled) return;
      if (!cognitoCfg || !squawkCfg) {
        setConfigFailed(true);
        return;
      }
      const plan = planSignIn({
        cognitoEnabled: cognitoCfg.enabled === true,
        squawkEnabled: squawkCfg.enabled === true,
        loginChallenge,
        callbackError,
        enrolling,
        passkeyReady,
      });
      setCognitoMode(plan.mode === 'cognito');
      // In Cognito mode the Squawk form is never shown, whatever Squawk says.
      setSquawk(plan.mode === 'cognito' ? { enabled: false, owner: false } : squawkCfg);
      if (plan.redirect) window.location.assign(plan.redirect);
    });
    return () => {
      cancelled = true;
    };
  }, [loginChallenge, callbackError, enrolling, passkeyReady]);

  const squawkMode = squawk?.enabled === true;

  const squawkPassword = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!loginChallenge) {
      window.location.assign('/api/auth/squawk/start');
      return;
    }
    setError('');
    setLoading(true);
    try {
      const response = await fetch('/api/auth/squawk/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ login_challenge: loginChallenge, username, password }),
      });
      const data = (await response.json()) as { redirect_to?: string; error?: string; code?: string };
      if (response.ok && data.redirect_to) {
        window.location.assign(data.redirect_to);
        return;
      }
      if (data.code === 'not_found') {
        // The parked request expired: start a fresh one.
        window.location.assign('/api/auth/squawk/start');
        return;
      }
      setError(data.error || 'Login failed');
    } catch {
      setError('An error occurred. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  /** Passkey assertion: `account` for a passkey on an AI Therapist account,
   *  `owner` for Nathan's Squawk owner passkey. */
  const squawkPasskey = async (kind: 'account' | 'owner') => {
    if (!loginChallenge) {
      window.location.assign('/api/auth/squawk/start');
      return;
    }
    setError('');
    setLoading(true);
    try {
      const beginResp = await fetch(`/api/auth/squawk/${kind === 'owner' ? 'owner' : 'passkey'}/begin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ login_challenge: loginChallenge }),
      });
      const begin = (await beginResp.json()) as {
        challenge_id?: string;
        options?: { publicKey: Parameters<typeof decodeAssertionOptions>[0] };
        error?: string;
        code?: string;
      };
      if (!beginResp.ok || !begin.challenge_id || !begin.options) {
        if (begin.code === 'not_found') {
          window.location.assign('/api/auth/squawk/start');
          return;
        }
        throw new Error(begin.error || 'Passkey sign-in failed.');
      }
      const cred = await navigator.credentials.get({ publicKey: decodeAssertionOptions(begin.options.publicKey) });
      if (!cred) throw new Error('No passkey was provided.');
      const finishResp = await fetch(`/api/auth/squawk/${kind === 'owner' ? 'owner' : 'passkey'}/finish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          challenge_id: begin.challenge_id,
          credential: encodeAssertion(cred as PublicKeyCredential),
        }),
      });
      const finish = (await finishResp.json()) as { redirect_to?: string; error?: string };
      if (!finishResp.ok || !finish.redirect_to) throw new Error(finish.error || 'Passkey sign-in failed.');
      window.location.assign(finish.redirect_to);
    } catch (err) {
      setError(
        isCancelled(err)
          ? 'Passkey prompt was cancelled.'
          : err instanceof Error
            ? err.message
            : 'Passkey sign-in failed.',
      );
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ username, password }),
      });

      const data = await response.json();

      // This deployment signs in through Cognito after all (the config said
      // otherwise a moment ago): drop the password and go to the hosted page.
      if (response.status === 410 && data.code === 'use_cognito') {
        setPassword('');
        window.location.assign(COGNITO_START);
        return;
      }

      // Check if MFA is required
      if (data.mfaRequired) {
        setMfaRequired(true);
        setLoading(false);
        return;
      }

      if (response.ok && data.success) {
        // Use full page navigation to ensure proper SSR hydration with authenticated session
        window.location.href = destinationFor(data.user?.role);
      } else {
        setError(data.error || 'Login failed');
      }
    } catch {
      setError('An error occurred. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleMFASubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const body: LoginBody = { username, password };

      if (useBackupCode) {
        body.backupCode = backupCode.trim().toUpperCase();
      } else {
        body.mfaToken = mfaToken.trim();
      }

      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify(body),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        // Use full page navigation to ensure proper SSR hydration with authenticated session
        window.location.href = destinationFor(data.user?.role);
      } else {
        setError(data.error || 'Invalid verification code');
      }
    } catch {
      setError('An error occurred. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="h-dvh overflow-y-auto flex justify-center bg-gradient-to-br from-navy to-royal py-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]">
      <div className="max-w-md w-full mx-4 my-auto">
        <div className="bg-white rounded-2xl shadow-2xl p-6 sm:p-8 space-y-6 sm:space-y-8">
          <div className="text-center">
            <h1 className="text-3xl sm:text-4xl font-bold text-navy mb-2">
              {programConfig.branding?.appName || 'AI Therapist Assistant'}
            </h1>
            <p className="text-lg text-gray-600">
              {mfaRequired
                ? 'Two-Factor Authentication'
                : cognitoMode && enrolling
                  ? 'Set up your passkey'
                  : 'Sign in to start your session'}
            </p>
          </div>

          {configFailed ? (
            <div className="space-y-6">
              <div className="rounded-lg bg-red-50 border border-red-200 p-4">
                <p className="text-sm text-red-800 font-medium">Sign-in could not be loaded. Check your connection.</p>
              </div>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="w-full flex justify-center py-3 px-4 border border-transparent text-base font-semibold rounded-lg text-white bg-royal hover:bg-navy focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-royal transition-all shadow-lg"
              >
                Try again
              </button>
            </div>
          ) : squawk === null ? (
            // Which sign-in runs here is not known yet. Show no form until it
            // is: under Cognito a password must never be typed into this page,
            // and the form would otherwise flash before the browser leaves.
            <p className="text-sm text-gray-500 text-center" role="status">
              Loading sign-in...
            </p>
          ) : cognitoMode && enrolling ? (
            <PasskeyEnrol setup={enrolSetup} />
          ) : cognitoMode && passkeyReady && !error ? (
            <div className="space-y-6">
              <div className="rounded-lg bg-green-50 border border-green-200 p-4 flex items-start gap-3">
                <CheckCircle className="text-green-700 flex-shrink-0 mt-0.5" size={20} />
                <div>
                  <p className="text-sm text-green-900 font-medium">Your passkey is saved.</p>
                  <p className="text-xs text-green-800 mt-1">
                    Sign in with it now. Your password no longer works for this account.
                  </p>
                </div>
              </div>
              <a
                href={COGNITO_RESTART}
                className="w-full flex items-center justify-center gap-2 py-3 px-4 border border-transparent text-base font-semibold rounded-lg text-white bg-royal hover:bg-navy focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-royal transition-all shadow-lg"
              >
                <Key size={18} />
                Sign in with your passkey
              </a>
            </div>
          ) : cognitoMode ? (
            // The password is typed on the study's hosted sign-in page, not here.
            <div className="space-y-6">
              {error && (
                <div className="rounded-lg bg-red-50 border border-red-200 p-4">
                  <p className="text-sm text-red-800 font-medium">{error}</p>
                </div>
              )}
              <a
                href={cognitoRetryUrl(callbackError)}
                className="w-full flex items-center justify-center gap-2 py-3 px-4 border border-transparent text-base font-semibold rounded-lg text-white bg-royal hover:bg-navy focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-royal transition-all shadow-lg"
              >
                <LogIn size={18} />
                {error ? 'Try signing in again' : 'Continue to sign in'}
              </a>
              {!error && <p className="text-xs text-gray-500 text-center">Taking you to the secure sign-in page...</p>}
            </div>
          ) : !mfaRequired ? (
            // Initial login form
            <form className="space-y-6" onSubmit={squawkMode ? squawkPassword : handleSubmit}>
              <div className="space-y-4">
                <div>
                  <label htmlFor="username" className="block text-sm font-medium text-gray-700 mb-1">
                    Username
                  </label>
                  <input
                    id="username"
                    name="username"
                    type="text"
                    required
                    className="appearance-none relative block w-full px-4 py-3 border border-gray-300 placeholder-gray-400 text-gray-900 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal focus:border-transparent transition-all sm:text-sm"
                    placeholder="Enter your username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    disabled={loading}
                  />
                </div>
                <div>
                  <label htmlFor="password" className="block text-sm font-medium text-gray-700 mb-1">
                    Password
                  </label>
                  <input
                    id="password"
                    name="password"
                    type="password"
                    required
                    className="appearance-none relative block w-full px-4 py-3 border border-gray-300 placeholder-gray-400 text-gray-900 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal focus:border-transparent transition-all sm:text-sm"
                    placeholder="Enter your password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    disabled={loading}
                  />
                </div>
              </div>

              {error && (
                <div className="rounded-lg bg-red-50 border border-red-200 p-4">
                  <p className="text-sm text-red-800 font-medium">{error}</p>
                </div>
              )}

              <button
                type="submit"
                disabled={loading || squawk === null}
                className="group relative w-full flex justify-center py-3 px-4 border border-transparent text-base font-semibold rounded-lg text-white bg-royal hover:bg-navy focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-royal transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-lg"
              >
                {loading ? 'Signing in...' : 'Sign in'}
              </button>

              {squawkMode && passkeysSupported() && (
                <div className="flex flex-col gap-2 pt-2 border-t border-gray-200">
                  <button
                    type="button"
                    onClick={() => squawkPasskey('account')}
                    disabled={loading}
                    className="w-full flex items-center justify-center gap-2 py-2.5 px-4 border border-gray-300 text-sm font-semibold rounded-lg text-navy bg-white hover:border-royal hover:text-royal transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Key size={16} />
                    Sign in with a passkey
                  </button>
                  {squawk?.owner && (
                    <button
                      type="button"
                      onClick={() => squawkPasskey('owner')}
                      disabled={loading}
                      className="w-full flex items-center justify-center gap-2 py-2 px-4 text-xs font-medium rounded-lg text-gray-500 hover:text-royal transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Lock size={14} />
                      Sign in as owner
                    </button>
                  )}
                </div>
              )}
              {squawkMode && !loginChallenge && !loading && (
                <p className="text-xs text-gray-500 text-center flex items-center justify-center gap-1">
                  <User size={12} />
                  Starting a sign-in session with Squawk...
                </p>
              )}
            </form>
          ) : (
            // MFA verification form
            <div className="space-y-6">
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 flex items-start gap-3">
                <Shield className="text-royal flex-shrink-0 mt-0.5" size={20} />
                <div>
                  <p className="text-sm text-blue-900 font-medium">Two-factor authentication is enabled</p>
                  <p className="text-xs text-blue-700 mt-1">Enter the verification code from your authenticator app</p>
                </div>
              </div>

              <form className="space-y-4" onSubmit={handleMFASubmit}>
                {!useBackupCode ? (
                  <div>
                    <label htmlFor="mfaToken" className="block text-sm font-medium text-gray-700 mb-1">
                      Authentication Code
                    </label>
                    <input
                      id="mfaToken"
                      name="mfaToken"
                      type="text"
                      required
                      maxLength={6}
                      className="appearance-none relative block w-full px-4 py-3 border border-gray-300 placeholder-gray-400 text-gray-900 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal focus:border-transparent transition-all text-center text-2xl font-mono tracking-widest"
                      placeholder="000000"
                      value={mfaToken}
                      onChange={(e) => setMfaToken(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      disabled={loading}
                      autoFocus
                    />
                  </div>
                ) : (
                  <div>
                    <label htmlFor="backupCode" className="block text-sm font-medium text-gray-700 mb-1">
                      Backup Code
                    </label>
                    <input
                      id="backupCode"
                      name="backupCode"
                      type="text"
                      required
                      maxLength={8}
                      className="appearance-none relative block w-full px-4 py-3 border border-gray-300 placeholder-gray-400 text-gray-900 rounded-lg focus:outline-none focus:ring-2 focus:ring-royal focus:border-transparent transition-all text-center text-xl font-mono tracking-wider uppercase"
                      placeholder="A1B2C3D4"
                      value={backupCode}
                      onChange={(e) => setBackupCode(e.target.value.toUpperCase().slice(0, 8))}
                      disabled={loading}
                      autoFocus
                    />
                  </div>
                )}

                {error && (
                  <div className="rounded-lg bg-red-50 border border-red-200 p-4">
                    <p className="text-sm text-red-800 font-medium">{error}</p>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={
                    loading || (!useBackupCode && mfaToken.length !== 6) || (useBackupCode && backupCode.length !== 8)
                  }
                  className="group relative w-full flex justify-center py-3 px-4 border border-transparent text-base font-semibold rounded-lg text-white bg-royal hover:bg-navy focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-royal transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-lg"
                >
                  {loading ? 'Verifying...' : 'Verify & Sign In'}
                </button>

                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setUseBackupCode(!useBackupCode);
                      setMfaToken('');
                      setBackupCode('');
                      setError('');
                    }}
                    className="text-sm text-royal hover:text-navy font-medium flex items-center justify-center gap-1"
                  >
                    <Key size={14} />
                    {useBackupCode ? 'Use authenticator code instead' : 'Use backup code instead'}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setMfaRequired(false);
                      setMfaToken('');
                      setBackupCode('');
                      setUseBackupCode(false);
                      setError('');
                    }}
                    className="text-sm text-gray-600 hover:text-gray-800"
                  >
                    Back to login
                  </button>
                </div>
              </form>
            </div>
          )}

          <div className="text-center pt-4 border-t border-gray-200">
            <p className="text-sm text-gray-500">
              If you experience emotional distress or crisis, please contact{' '}
              <a href="tel:988" className="text-royal hover:underline font-medium py-4">
                988 Suicide & Crisis Lifeline: 988
              </a>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
