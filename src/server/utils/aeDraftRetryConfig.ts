// The switch of the check for missing adverse-event drafts
// (system_config.adverse_event_draft_retry), read the same way by the route
// that saves it and by the check (adverseEventDraftSweep.service.ts).
export const AE_DRAFT_RETRY_CONFIG_KEY = 'adverse_event_draft_retry';

export const AE_DRAFT_RETRY_CONFIG_ERROR =
  'adverse_event_draft_retry must be {"enabled": true or false}, with an optional "since": ' +
  'a full ISO 8601 time with an offset, for example "2026-08-01T00:00:00Z"';

/** 2026-08-01T00:00:00Z, 2026-08-01T00:00:00.000-06:00. Nothing shorter: a
 *  date without a time or an offset does not say which moment is meant. */
const FULL_ISO = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

function parseFullIso(value: unknown): Date | null {
  const match = typeof value === 'string' ? FULL_ISO.exec(value) : null;
  if (!match) return null;
  // Date accepts 30 February and moves it to March.
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null;
  const at = new Date(value as string);
  return Number.isNaN(at.getTime()) ? null : at;
}

function readFields(value: unknown): { enabled: boolean; since: Date | null } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { enabled, since } = value as { enabled?: unknown; since?: unknown };
  if (typeof enabled !== 'boolean') return null;
  if (since === undefined) return { enabled, since: null };
  const at = parseFullIso(since);
  return at && { enabled, since: at };
}

export const isValidAeDraftRetryConfig = (value: unknown): boolean => readFields(value) !== null;

export type AeDraftRetry = { state: 'off' } | { state: 'invalid' } | { state: 'on'; since: Date };

/** No row or enabled: false is off. Anything that cannot be read is off too,
 *  and said to be invalid. Without `since`: from when the row was saved. */
export function readAeDraftRetry(row: { value: unknown; updatedAt: Date | null } | null): AeDraftRetry {
  if (!row || (row.value as { enabled?: unknown } | null)?.enabled === false) return { state: 'off' };
  const fields = readFields(row.value);
  const since = fields?.since ?? row.updatedAt;
  return fields && since ? { state: 'on', since } : { state: 'invalid' };
}
