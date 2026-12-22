// What a system_config value looks like in its audit row (data_access_log
// 'config_flag_change', written by routes/admin/config.routes.ts).
//
// The audit is read by every researcher of every organisation, and it is
// kept. A config value can hold contact details (the on-call number in
// crisis_alert, the crisis contact text, notification recipients) or a
// credential, and the audit must record THAT such a value changed without
// becoming a second copy of it. So the old and the new value are stored as a
// tree of the same shape in which:
//
//   - booleans, null, numbers and ordinary strings (a model id, a mode, a
//     prompt) are kept as they are: these are the settings the audit is for;
//   - a leaf is MASKED when it sits under a key whose name suggests contact
//     details or a secret (SENSITIVE_KEY, the config key itself included), or
//     when it is a string that looks like a phone number, an email address, a
//     URL carrying credentials, or a token. A boolean is never masked: it
//     cannot hold either.
//
// A masked leaf is `{ masked: 'changed' | 'unchanged', fp: <12 hex> }`:
// whether it differs from the leaf at the same place in the other value, and
// a fingerprint that lets two audit rows be compared without the value. The
// fingerprint is an HMAC-SHA-256 keyed with the server's session secret, cut
// to 12 hex characters. Keyed, because a bare SHA-256 of a phone number is
// reversible by trying every number; without the secret set (local dev,
// tests) it is a plain SHA-256.
//
// Erring towards masking is deliberate: a key called `max_number_of_turns`
// or a string holding a date reads as sensitive here and is masked. The row
// still says it changed.
import { createHash, createHmac } from 'node:crypto';
import { canonicalJson } from './evaluatedConfig.js';

/** A key under which every string and number is masked. */
export const SENSITIVE_KEY = /phone|number|email|contact|recipient|token|secret|key|password/i;

// Every test below is linear in the length of the text: a config value can be
// a prompt of many thousand characters, and this runs inside a request.
const LOCAL_PART_CHAR = /[A-Z0-9._%+-]/i;
const EMAIL_DOMAIN = /^[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/i;
// Seven or more digits, allowing the usual separators between them.
const PHONE = /(?:\+?\d[\s().-]{0,2}){6,}\d/;
// Dates and timestamps are digits with separators too; they are taken out
// before the phone test so a dated model id or a time is not read as a number
// to call.
const DATE_OR_TIME = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g;
const USERINFO_AFTER_SCHEME = /^[^/\s:@]+:[^/\s@]+@/;
const URL_WITH_SECRET_PARAM = /[?&](?:access_token|token|key|api_key|apikey|secret|password|sig|signature)=/i;
const TOKEN_PREFIX = /\b(?:sk|pk|rk|xai|ghp|gho|github_pat|xox[abprs]|AKIA|Bearer)[-_ ][A-Za-z0-9_-]{8,}/;
// One unbroken run of 24 or more key-like characters holding both a letter
// and a digit: an API key, a signing secret, a hash. No hyphen or dot in the
// run: a dated model id ("gpt-realtime-mini-2025-10-06") is a setting, not a
// secret, and hyphenated keys are caught by their prefix.
const TOKEN_RUN = /[A-Za-z0-9_+/=]{24,}/g;

function hasEmail(text: string): boolean {
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    if (at > 0 && LOCAL_PART_CHAR.test(text[at - 1]) && EMAIL_DOMAIN.test(text.slice(at + 1, at + 256))) return true;
  }
  return false;
}

function hasUrlWithCredentials(text: string): boolean {
  for (let i = text.indexOf('://'); i !== -1; i = text.indexOf('://', i + 3)) {
    if (USERINFO_AFTER_SCHEME.test(text.slice(i + 3, i + 515))) return true;
  }
  return false;
}

function hasTokenRun(text: string): boolean {
  for (const run of text.match(TOKEN_RUN) ?? []) {
    if (/[A-Za-z]/.test(run) && /\d/.test(run)) return true;
  }
  return false;
}

/** Does this string look like a contact detail or a credential? */
export function looksSensitive(text: string): boolean {
  return (
    hasEmail(text) ||
    PHONE.test(text.replace(DATE_OR_TIME, ' ')) ||
    hasUrlWithCredentials(text) ||
    URL_WITH_SECRET_PARAM.test(text) ||
    TOKEN_PREFIX.test(text) ||
    hasTokenRun(text)
  );
}

export interface MaskedLeaf {
  masked: 'changed' | 'unchanged';
  fp: string;
}

const ABSENT = Symbol('absent');
type Other = unknown | typeof ABSENT;

function fingerprint(value: unknown, secret: string | null): string {
  const text = canonicalJson(value ?? null);
  const digest = secret
    ? createHmac('sha256', secret).update(text).digest('hex')
    : createHash('sha256').update(text).digest('hex');
  return digest.slice(0, 12);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function maskLeaf(value: unknown, other: Other, secret: string | null): MaskedLeaf {
  const same = other !== ABSENT && canonicalJson(other ?? null) === canonicalJson(value ?? null);
  return { masked: same ? 'unchanged' : 'changed', fp: fingerprint(value, secret) };
}

function walk(value: unknown, other: Other, underSensitiveKey: boolean, secret: string | null): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const o = Array.isArray(other) ? other : null;
    return value.map((item, i) => walk(item, o && i < o.length ? o[i] : ABSENT, underSensitiveKey, secret));
  }
  if (isObject(value)) {
    const o = isObject(other) ? other : null;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = walk(child, o && key in o ? o[key] : ABSENT, underSensitiveKey || SENSITIVE_KEY.test(key), secret);
    }
    return out;
  }
  if (typeof value === 'number') return underSensitiveKey ? maskLeaf(value, other, secret) : value;
  if (typeof value === 'string') {
    return underSensitiveKey || looksSensitive(value) ? maskLeaf(value, other, secret) : value;
  }
  // Nothing else survives JSON; if it somehow does, it is not copied.
  return maskLeaf(String(value), other, secret);
}

/**
 * The old and the new value of one config key as the audit row stores them.
 * `configKey` counts as a key too: everything in `crisis_contact` is under a
 * key that says "contact".
 */
export function maskConfigChangeForAudit(
  configKey: string,
  oldValue: unknown,
  newValue: unknown,
  secret: string | null = process.env.SESSION_SECRET || null,
): { old: unknown; new: unknown } {
  const sensitiveRoot = SENSITIVE_KEY.test(configKey);
  return {
    old: walk(oldValue, newValue === undefined ? ABSENT : newValue, sensitiveRoot, secret),
    new: walk(newValue, oldValue === undefined ? ABSENT : oldValue, sensitiveRoot, secret),
  };
}

/** One side only (the other could not be read): every masked leaf says
 *  'changed', because sameness cannot be shown. */
export function maskConfigValueForAudit(
  configKey: string,
  value: unknown,
  secret: string | null = process.env.SESSION_SECRET || null,
): unknown {
  return walk(value, ABSENT, SENSITIVE_KEY.test(configKey), secret);
}

/** Fingerprint of a whole value, for one too large to store even masked. */
export function configValueFingerprint(
  value: unknown,
  secret: string | null = process.env.SESSION_SECRET || null,
): string {
  return fingerprint(value, secret);
}
