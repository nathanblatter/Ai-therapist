// The voice sideband connections Live Monitoring lists, and how a connect and
// a disconnect change them. Both events go through lib/staffFeedOrder.ts in
// one group per session, so a late care-team copy of a disconnect
// (src/server/utils/adminBroadcast.ts) that arrives after the reconnect does
// not show a live session as disconnected.

/** The feed-order group shared by `sideband:connected` and `sideband:disconnected`. */
export const SIDEBAND_FEED_GROUP = 'sideband';

export interface SidebandConnection {
  sessionId: string;
  callId: string;
  connectedAt: string;
  status: string;
  disconnectedAt?: string;
  closeCode?: number;
  closeReason?: string;
  error?: string;
  lastUpdate?: string;
  /**
   * 'client' marks a GPT-Live crisis RECOVERY session: no backend, no tools
   * (ai-therapist-282). Absent for older servers and other voice backends.
   */
  delegationMode?: 'responses' | 'client' | null;
}

/** The session is connected: a new entry, or its own entry connected again. */
export function withSidebandConnected(
  list: SidebandConnection[],
  data: Pick<SidebandConnection, 'sessionId' | 'callId' | 'connectedAt' | 'delegationMode'>,
): SidebandConnection[] {
  const { sessionId, callId, connectedAt, delegationMode } = data;
  const entry: SidebandConnection = { sessionId, callId, connectedAt, status: 'connected', delegationMode };
  return list.some((c) => c.sessionId === sessionId)
    ? list.map((c) => (c.sessionId === sessionId ? entry : c))
    : [...list, entry];
}

/** The session is disconnected: its entry stays listed, for debugging. */
export function withSidebandDisconnected(
  list: SidebandConnection[],
  data: { sessionId: string; disconnectedAt: string; code: number; reason: string },
): SidebandConnection[] {
  return list.map((c) =>
    c.sessionId === data.sessionId
      ? {
          ...c,
          status: 'disconnected',
          disconnectedAt: data.disconnectedAt,
          closeCode: data.code,
          closeReason: data.reason,
        }
      : c,
  );
}
