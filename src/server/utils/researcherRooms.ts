// Names of the researcher monitoring rooms, and the one emit that addresses
// all of them. No imports on purpose: services that only raise a system alert
// (paging, health) can use this without pulling in the database layer. What
// each room carries is described at the top of utils/adminBroadcast.ts.

/** The slice of a socket.io Server an emit needs. */
export interface RoomEmitter {
  to: (room: string) => { emit: (event: string, payload: unknown) => unknown };
}

/** Room of the irb-study organization's researchers (legacy name, kept). */
export const ADMIN_BROADCAST_ROOM = 'admin-broadcast';

/** Every researcher socket outside the irb-study room, any organization. */
export const OTHER_ORG_RESEARCHERS_ROOM = 'researchers:other-orgs';

/** Researcher sockets whose organization is not resolved. */
export const UNSCOPED_RESEARCHERS_ROOM = 'researchers:unscoped';

/** The three rooms that together hold every researcher socket exactly once. */
export const ALL_RESEARCHER_ROOMS: readonly string[] = [
  ADMIN_BROADCAST_ROOM,
  OTHER_ORG_RESEARCHERS_ROOM,
  UNSCOPED_RESEARCHERS_ROOM,
];

/** Room of one non-irb-study organization's researchers. */
export function researcherOrgRoom(orgId: number): string {
  return `researchers:org:${orgId}`;
}

/**
 * Emit a system health alert that carries NO participant data (paging or a
 * safety component is degraded) to every researcher socket, whatever its
 * organization and whether or not its organization has resolved.
 */
export function broadcastSystemAlert(io: RoomEmitter, event: string, payload: unknown): void {
  for (const room of ALL_RESEARCHER_ROOMS) io.to(room).emit(event, payload);
}
