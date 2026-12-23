import { AlertTriangle, CheckCircle, X } from 'react-feather';
import type { RoutineChecksPayload } from '../../../shared/routineChecksNotice';
import { routineChecksText } from '../utils/routineChecksNotice';

/** One notice per server for a whole outage (utils/routineChecksNotice.ts). */
export function RoutineChecksNotices({
  notices,
  onDismiss,
}: {
  notices: readonly RoutineChecksPayload[];
  onDismiss: (server: string) => void;
}) {
  if (notices.length === 0) return null;
  return (
    <ul className="space-y-2" data-testid="routine-checks-notices">
      {notices.map((notice) => {
        const failing = notice.state === 'failing';
        const Icon = failing ? AlertTriangle : CheckCircle;
        return (
          <li
            key={notice.server}
            className={`border-l-4 p-4 rounded flex items-center justify-between gap-3 ${
              failing ? 'bg-amber-100 border-amber-500 text-amber-900' : 'bg-green-50 border-green-500 text-green-900'
            }`}
            role={failing ? 'alert' : 'status'}
          >
            <div className="flex items-center gap-3 min-w-0">
              <Icon size={24} aria-hidden="true" className="flex-shrink-0" />
              <p className={failing ? 'font-bold' : 'font-medium'}>{routineChecksText(notice)}</p>
            </div>
            <button
              onClick={() => onDismiss(notice.server)}
              className="p-1 hover:bg-white hover:bg-opacity-25 rounded transition min-h-[44px] min-w-[44px] flex items-center justify-center flex-shrink-0"
              aria-label="Dismiss the routine risk checks notice"
            >
              <X size={20} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
