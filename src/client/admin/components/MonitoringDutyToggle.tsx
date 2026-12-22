// Safety-monitoring duty (harness PRD R3): a researcher's own, explicit
// declaration that they are monitoring live sessions for safety. While the
// researcher redaction gate is on, raw content of an active session is shown
// only to a researcher whose declaration is in force (it lapses after a fixed
// number of hours); each declaration and its end is recorded in the Data
// Access audit. With the gate off this renders nothing: duty changes nothing
// then, and the header stays as it was.
import { useCallback, useEffect, useState } from 'react';
import { Eye, EyeOff } from 'react-feather';
import { deleteJson, getJson, postJson } from '../../shared/http';
import { toast } from '../../shared/components/Toast';
import { MONITORING_DUTY_HOURS, type MonitoringDutyState } from '../../../shared/researcherRedactionGate';

/** Fired on window after the caller's duty state changes, so an open session
 *  view can re-read what it is allowed to show. */
export const MONITORING_DUTY_CHANGED_EVENT = 'monitoring-duty-changed';

const DUTY_URL = '/admin/api/monitoring-duty';

function timeOf(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export default function MonitoringDutyToggle() {
  const [state, setState] = useState<MonitoringDutyState | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await getJson<MonitoringDutyState>(DUTY_URL));
    } catch {
      // Unknown: show nothing rather than a control that may not be true.
      setState(null);
    }
  }, []);

  useEffect(() => {
    void load();
    // Re-read every few minutes so a lapsed declaration stops showing as on.
    const timer = setInterval(() => void load(), 5 * 60_000);
    // The control can be on the page twice (the header, and the notice on a
    // session whose live room was refused): each follows the other.
    const onChanged = () => void load();
    window.addEventListener(MONITORING_DUTY_CHANGED_EVENT, onChanged);
    return () => {
      clearInterval(timer);
      window.removeEventListener(MONITORING_DUTY_CHANGED_EVENT, onChanged);
    };
  }, [load]);

  if (!state || !state.gate_enabled) return null;

  const change = async (declare: boolean) => {
    setBusy(true);
    try {
      const next = declare
        ? await postJson<MonitoringDutyState>(DUTY_URL, { declared: true })
        : await deleteJson<MonitoringDutyState>(DUTY_URL);
      setState(next);
      window.dispatchEvent(new CustomEvent(MONITORING_DUTY_CHANGED_EVENT));
      toast.success(
        declare
          ? `You are on safety-monitoring duty for ${MONITORING_DUTY_HOURS} hours. This is recorded in the Data Access audit.`
          : 'Safety-monitoring duty ended.',
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not change safety-monitoring duty');
    } finally {
      setBusy(false);
    }
  };

  if (state.on_duty) {
    return (
      <button
        onClick={() => void change(false)}
        disabled={busy}
        className="flex items-center gap-1.5 px-2 sm:px-3 py-2 min-h-[44px] rounded-full text-xs sm:text-sm font-semibold bg-green-700 hover:bg-green-600 text-white disabled:opacity-60"
        title="You have declared safety-monitoring duty: live sessions show unredacted content. Click to end duty."
        aria-label="End safety-monitoring duty"
      >
        <Eye size={16} aria-hidden="true" />
        <span className="hidden md:inline">On monitoring duty until {timeOf(state.expires_at)}</span>
      </button>
    );
  }
  return (
    <button
      onClick={() => void change(true)}
      disabled={busy}
      className="flex items-center gap-1.5 px-2 sm:px-3 py-2 min-h-[44px] rounded-full text-xs sm:text-sm font-semibold bg-gray-700 hover:bg-gray-600 text-white disabled:opacity-60"
      title="Declare that you are on safety-monitoring duty. Live sessions show unredacted content only while you are. Recorded in the Data Access audit."
      aria-label="I am on safety-monitoring duty"
    >
      <EyeOff size={16} aria-hidden="true" />
      <span className="hidden md:inline">I am on safety-monitoring duty</span>
    </button>
  );
}
