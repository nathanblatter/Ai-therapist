import { useState, useEffect } from 'react';
import { postJson } from '../../shared/http';
import { afterLogout } from '../../main/lib/signInMode';
import { HelpCircle, LogOut, Menu, Moon, Shield, Sun } from 'react-feather';
import { getStoredTheme, setTheme, ADMIN_THEME_STORAGE_KEY } from '../../shared/theme';
import NotificationBell from './NotificationBell';
import useAuth from '../hooks/useAuth';
import MonitoringDutyToggle from './MonitoringDutyToggle';

interface AdminHeaderProps {
  onMenuClick?: () => void;
  // Opens the MFA Security (MFASetup) view; account-level, so it lives here
  // next to Logout instead of in the main nav (ai-therapist-120).
  onMfaClick?: () => void;
  // Navigate when a notification is clicked (opens the work queue view).
  onNotificationNavigate?: () => void;
  /** Organization-aware portal title (falls back to default therapy title). */
  portalTitle?: string;
}

export default function AdminHeader({
  onMenuClick,
  onMfaClick,
  onNotificationNavigate,
  portalTitle,
}: AdminHeaderProps) {
  const { username, role: userRole } = useAuth();
  const [isDark, setIsDark] = useState(false);

  // Theme was already applied pre-paint by admin.html's bootstrap; sync the toggle.
  useEffect(() => {
    setIsDark(getStoredTheme(ADMIN_THEME_STORAGE_KEY) === 'dark');
  }, []);

  const toggleDarkMode = () => {
    const next = !isDark;
    setIsDark(next);
    setTheme(next ? 'dark' : 'default', ADMIN_THEME_STORAGE_KEY);
  };

  const handleLogout = async () => {
    try {
      // With Cognito the server names the provider's sign-out page, so the
      // hosted session ends too (lib/signInMode.ts).
      const body = await postJson('/api/auth/logout');
      window.location.href = afterLogout(body);
    } catch (error) {
      console.error('Logout failed:', error);
    }
  };

  const capitalizeFirst = (str: string | null) => {
    if (!str || typeof str !== 'string') return str;
    return str.charAt(0).toUpperCase() + str.slice(1);
  };

  return (
    <header className="bg-navy text-white px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] sm:p-4 md:p-6">
      <div className="flex justify-between items-center gap-2 sm:gap-3">
        <div className="flex items-center gap-1 sm:gap-3 min-w-0">
          {onMenuClick && (
            <button
              onClick={onMenuClick}
              className="md:hidden p-2 -ml-2 shrink-0 text-white hover:bg-white/10 rounded-lg min-h-[44px] min-w-[44px] flex items-center justify-center"
              aria-label="Open navigation menu"
            >
              <Menu size={24} />
            </button>
          )}
          <div className="min-w-0">
            <h1 className="text-base sm:text-2xl md:text-4xl font-bold leading-tight truncate sm:whitespace-normal">
              {portalTitle || 'AI Therapist Research & Therapist Audit Portal'}
            </h1>
            {username && (
              <p className="hidden sm:block text-lightBlue mt-1 md:mt-2 text-sm md:text-lg truncate">
                Welcome, {capitalizeFirst(username)}{' '}
                {userRole && <span className="text-xs md:text-sm">({userRole})</span>}
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center sm:gap-2 shrink-0">
          {/* In-app notification bell (caseworker portal). Hidden for demo
              accounts — their /admin/api/* is fixture-intercepted and has no
              notifications surface. */}
          {userRole && userRole !== 'demo' && <NotificationBell onNavigate={() => onNotificationNavigate?.()} />}
          {/* Safety-monitoring duty (harness PRD R3): researchers only, and it
              renders nothing unless the researcher redaction gate is on. */}
          {userRole === 'researcher' && <MonitoringDutyToggle />}
          {onMfaClick && (
            <button
              onClick={onMfaClick}
              className="flex items-center justify-center gap-1.5 p-2 min-h-[44px] min-w-[44px] text-white hover:bg-white/10 rounded-full text-sm font-semibold"
              title="MFA Security"
              aria-label="MFA Security"
            >
              <Shield size={20} />
              <span className="hidden md:inline">MFA</span>
            </button>
          )}
          {/* Role-appropriate tutorial (narrated video + written guide).
              Therapists and caseworkers get their own tour; every other admin
              role (researcher, demo, sandbox variants) gets the researcher one. */}
          <a
            href={`/tutorial/staff/${userRole === 'therapist' ? 'therapist' : userRole === 'caseworker' ? 'caseworker' : 'researcher'}/`}
            target="_blank"
            rel="noopener noreferrer"
            className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center text-white hover:bg-white/10 rounded-full"
            title="Portal tutorial"
            aria-label="Portal tutorial"
          >
            <HelpCircle size={20} />
          </a>
          <button
            onClick={toggleDarkMode}
            className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center text-white hover:bg-white/10 rounded-full"
            title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
            aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
          >
            {isDark ? <Sun size={20} /> : <Moon size={20} />}
          </button>
          <button
            onClick={handleLogout}
            className="bg-gray-700 hover:bg-gray-600 p-2 sm:px-3 md:px-4 sm:py-2 min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 ml-1 sm:ml-0 rounded-full text-sm font-semibold text-center flex items-center justify-center"
            title="Logout"
            aria-label="Logout"
          >
            <LogOut size={18} className="sm:hidden" aria-hidden="true" />
            <span className="hidden sm:inline">Logout</span>
          </button>
        </div>
      </div>
    </header>
  );
}
