// Marks the built-in defaults getSystemConfig returns when the database read
// failed, so a caller that must not mistake "could not read" for "nothing is
// configured" can tell the two apart (ai-therapist-497: the tool kill switch).
//
// A symbol key: it survives the object spreads getSystemConfig applies for
// test overrides, never appears in JSON, and cannot collide with a config key.
const UNAVAILABLE = Symbol.for('ai-therapist.systemConfig.unavailable');

/** Stamp a fallback config as "the read failed". */
export function markSystemConfigUnavailable<T extends object>(config: T): T {
  (config as Record<symbol, unknown>)[UNAVAILABLE] = true;
  return config;
}

/** True when this config is the fallback for a failed read. */
export function isSystemConfigUnavailable(config: unknown): boolean {
  return typeof config === 'object' && config !== null && (config as Record<symbol, unknown>)[UNAVAILABLE] === true;
}
