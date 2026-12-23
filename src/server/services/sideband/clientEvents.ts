// Ids for the events we send to the Live API.

/**
 * A client event id that is unique within this process. `${prefix}_${Date.now()}`
 * collides when two appends go out in the same millisecond (a steer and its
 * resume check, a fallback and a steer), and replayed or acknowledged events
 * are matched on it.
 */
let clientEventSeq = 0;
export function clientEventId(prefix: string): string {
  clientEventSeq = (clientEventSeq + 1) % Number.MAX_SAFE_INTEGER;
  return `${prefix}_${Date.now()}_${clientEventSeq.toString(36)}`;
}
