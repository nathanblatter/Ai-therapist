// "Last changed by" for every system_config key (harness PRD R3 review, A2).
//
// Any researcher can change any key on this page, and until this panel the
// page showed who last saved one of them (the crisis contact). It lists every
// key GET /admin/api/config returns with:
//   - who last CHANGED it and when, from the data-access audit (last_change).
//     The audit of these changes began with this panel, so an older change is
//     "not recorded";
//   - who last SAVED it (system_config.updated_by). Saving this page writes
//     every section, so this names whoever pressed Save last, whether or not
//     they changed that setting. Shown so the two are not confused.
// Newest change first. The full history is in the data-access audit under
// "System configuration changed": the old and the new value of every change,
// except that contact details and credentials are recorded only as changed
// or unchanged (server/utils/configAuditMask.ts).
import { Clock } from 'react-feather';

export interface ConfigChangeRow {
  key: string;
  changedAt: string | null;
  changedBy: string | null;
  savedAt: string | null;
  savedBy: string | null;
}

const validTime = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const name = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** One row per key: audited changes first, newest first; then keys with no
 *  audited change, most recently saved first; then by name. */
export function configChangeRows(config: unknown): ConfigChangeRow[] {
  if (!config || typeof config !== 'object') return [];
  const rows: ConfigChangeRow[] = [];
  for (const [key, entry] of Object.entries(config as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as { updated_at?: unknown; updated_by?: unknown; last_change?: { by?: unknown; at?: unknown } };
    const changedAt = validTime(e.last_change?.at);
    rows.push({
      key,
      changedAt,
      changedBy: changedAt ? name(e.last_change?.by) : null,
      savedAt: validTime(e.updated_at),
      savedBy: name(e.updated_by),
    });
  }
  const newestFirst = (a: string | null, b: string | null): number => {
    if (a && b) return Date.parse(b) - Date.parse(a);
    if (a) return -1;
    if (b) return 1;
    return 0;
  };
  return rows.sort(
    (a, b) => newestFirst(a.changedAt, b.changedAt) || newestFirst(a.savedAt, b.savedAt) || a.key.localeCompare(b.key),
  );
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'numeric',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

export default function ConfigChangeLog({ config }: { config: unknown }) {
  const rows = configChangeRows(config);
  if (rows.length === 0) return null;
  return (
    <div className="mt-6 bg-white rounded-lg shadow p-6" data-testid="config-change-log">
      <h3 className="text-lg font-semibold text-gray-900 mb-1 flex items-center gap-2">
        <Clock size={16} />
        Last changed by
      </h3>
      <p className="text-sm text-gray-600 mb-3">
        Who last changed each setting, newest first. Saving this page writes every section, so &ldquo;last saved&rdquo;
        names whoever pressed Save most recently, whether or not they changed that setting. Every change, with the old
        and the new value, is in the data-access audit under &ldquo;System configuration changed&rdquo;; phone numbers,
        addresses and credentials are recorded there only as changed or unchanged.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-gray-500 border-b border-gray-200">
              <th className="py-1 pr-4 font-medium">Setting</th>
              <th className="py-1 pr-4 font-medium">Last changed by</th>
              <th className="py-1 pr-4 font-medium">Changed</th>
              <th className="py-1 font-medium">Last saved</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-b border-gray-100">
                <td className="py-1 pr-4 font-mono text-xs text-gray-800">{r.key}</td>
                <td className="py-1 pr-4 text-gray-800">
                  {r.changedAt ? (r.changedBy ?? 'Unknown') : <span className="text-gray-500">No change recorded</span>}
                </td>
                <td className="py-1 pr-4 text-gray-600">{r.changedAt ? formatWhen(r.changedAt) : ''}</td>
                <td className="py-1 text-gray-600">
                  {r.savedAt ? `${formatWhen(r.savedAt)}${r.savedBy ? ` by ${r.savedBy}` : ''}` : 'Not recorded'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
