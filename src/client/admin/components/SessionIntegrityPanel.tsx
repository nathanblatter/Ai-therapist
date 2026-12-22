// Session Detail: this session's integrity flags and the events behind them
// (harness PRD S2 / R2). Backed by GET /admin/api/sessions/:id/integrity:
// kinds and reasons from a fixed vocabulary, times and ids; no message text.
import { useEffect, useState } from 'react';
import { HelpCircle, Shield } from 'react-feather';
import { getJson } from '../../shared/http';
import { describeIntegrityEvent, type SessionIntegrityFlags } from '../../../shared/sessionIntegrity';
import IntegrityBadges from './IntegrityBadges';

export interface IntegrityEvent {
  event_id: string;
  message_id: string | null;
  kind: string;
  reason: string | null;
  occurred_at: string;
}

export interface SessionIntegrity {
  recorded: boolean;
  flags: SessionIntegrityFlags | null;
  events: IntegrityEvent[];
}

export default function SessionIntegrityPanel({ sessionId }: { sessionId: string }) {
  const [data, setData] = useState<SessionIntegrity | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setData(null);
    setFailed(false);
    getJson<SessionIntegrity>(`/admin/api/sessions/${encodeURIComponent(sessionId)}/integrity`)
      .then((d) => live && setData(d))
      .catch((err) => {
        console.error('Failed to fetch session integrity:', err);
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [sessionId]);

  if (!data && !failed) return null;
  const recorded = data?.recorded === true;

  return (
    <div className="mb-4 bg-white border border-gray-200 rounded-lg p-3" data-testid="session-integrity">
      <div className="flex items-center gap-2 flex-wrap">
        <Shield size={16} className="text-navy" aria-hidden="true" />
        <span className="font-semibold text-navy">Integrity</span>
        <IntegrityBadges flags={recorded ? data?.flags : null} showClean />
      </div>
      {!recorded && (
        <p className="text-xs text-gray-600 mt-2">
          {failed
            ? 'The integrity record could not be read. Nothing is known either way.'
            : 'Integrity flags are not recorded on this database yet (migration 141). Nothing is known either way: this is not the same as a clean session.'}
        </p>
      )}
      {recorded && data && data.events.length > 0 && (
        <ul className="mt-2 space-y-1">
          {data.events.map((event) => (
            <li key={event.event_id} className="flex items-start gap-2 text-sm">
              <HelpCircle size={14} className="mt-0.5 flex-shrink-0 text-violet-700" aria-hidden="true" />
              <span className="text-gray-800">
                {describeIntegrityEvent(event)}
                <span className="text-xs text-gray-500 ml-2">{new Date(event.occurred_at).toLocaleString()}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
