// Which monitoring rooms a staff socket sits in (docs/caseload-rbac.md,
// ai-therapist-498). The rooms and what each carries are described at the top
// of utils/adminBroadcast.ts; this module is the only place a socket joins
// them, so room membership can be tested without booting the server.
//
//   therapist  -> `therapist:<id>` only (events for their caseload).
//   caseworker -> `caseworker:<id>` only (summary-tier events).
//   researcher -> the researcher room of THEIR organization, never another's:
//                 'admin-broadcast' for the irb-study organization, otherwise
//                 `researchers:org:<id>` plus 'researchers:other-orgs'.
//
// A researcher's organization is read from their login session (orgIdFor).
// Until it resolves the socket sits in 'researchers:unscoped', which carries
// safety-critical events only: a failed lookup never puts a researcher in an
// organization's room, and never leaves them deaf to a crisis alert either.
// The lookup is retried for as long as the socket stays connected.
import {
  ADMIN_BROADCAST_ROOM,
  OTHER_ORG_RESEARCHERS_ROOM,
  UNSCOPED_RESEARCHERS_ROOM,
  researcherRoomForOrg,
  therapistRoom,
  caseworkerRoom,
} from './adminBroadcast.js';
import { createLogger } from './logger.js';

const log = createLogger('staffSocketRooms');

/** The slice of a socket.io Socket this module uses. */
export interface StaffSocket {
  id: string;
  userId?: number;
  username?: string;
  userRole?: string;
  connected: boolean;
  join: (room: string) => unknown;
  leave: (room: string) => unknown;
  to: (room: string) => { emit: (event: string, payload: unknown) => unknown };
  /** Close the socket (socket.io's disconnect). Optional: tests leave it out. */
  disconnect?: (close?: boolean) => unknown;
}

export interface StaffRoomOptions {
  /** The socket user's organization (orgIdFor on the handshake session).
   *  Throws on a lookup failure; null only when unauthenticated. */
  resolveOrgId: () => Promise<number | null>;
  /** Pauses before each retry of a failed researcher lookup; the last one
   *  repeats until the socket disconnects. */
  retryDelaysMs?: readonly number[];
  /** Timer seam for tests. */
  schedule?: (fn: () => void, ms: number) => void;
  /** Called once a researcher socket has joined its organization's room, with
   *  that room (the duty rooms of utils/staffFeedGate.ts hang off it). */
  onResearcherRoom?: (room: string) => void;
}

/** What a staff socket ended up in, for the disconnect notice. */
export interface StaffRoomState {
  /** The researcher room of the socket user's organization, once known. */
  presenceRoom: string | null;
}

/** middleware/org.ts AccountGoneError, matched by its code (no import: this
 *  module stays free of the request layer). */
function isAccountGone(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'account_not_found';
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1000, 5000, 15_000, 30_000];

function defaultSchedule(fn: () => void, ms: number): void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
}

async function resolveResearcherRoom(resolveOrgId: () => Promise<number | null>): Promise<string> {
  const orgId = await resolveOrgId();
  if (typeof orgId !== 'number') throw new Error('no organization on the socket session');
  return researcherRoomForOrg(orgId);
}

/**
 * Put a freshly connected staff socket in its rooms and tell the researchers
 * of its own organization that it joined. Resolves after the first attempt;
 * a researcher whose organization could not be resolved stays in
 * 'researchers:unscoped' while retries run in the background. Never throws.
 */
export async function joinStaffRooms(socket: StaffSocket, options: StaffRoomOptions): Promise<StaffRoomState> {
  const state: StaffRoomState = { presenceRoom: null };
  const role = socket.userRole;
  const announce = (room: string): void => {
    state.presenceRoom = room;
    // Carries no participant data; own-organization researchers only.
    socket.to(room).emit('admin:joined', { username: socket.username, role });
  };

  if (role === 'therapist' || role === 'caseworker') {
    // Fail closed: a care-team socket never joins a researcher room, and a
    // caseworker never joins a full-tier therapist room.
    if (typeof socket.userId === 'number') {
      socket.join(role === 'therapist' ? therapistRoom(socket.userId) : caseworkerRoom(socket.userId));
    }
    try {
      announce(await resolveResearcherRoom(options.resolveOrgId));
    } catch (err) {
      log.warn({ err }, `Could not resolve the organization of ${role} socket ${socket.id}; join not announced`);
    }
    return state;
  }
  if (role !== 'researcher') return state;

  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const schedule = options.schedule ?? defaultSchedule;
  // Before anything can fail or wait: crisis alerts reach this socket now.
  socket.join(UNSCOPED_RESEARCHERS_ROOM);

  const attempt = async (failures: number): Promise<void> => {
    if (!socket.connected) return;
    try {
      const room = await resolveResearcherRoom(options.resolveOrgId);
      // Join before leaving the unscoped room: a safety-critical event in the
      // gap is delivered twice rather than not at all.
      socket.join(room);
      if (room !== ADMIN_BROADCAST_ROOM) socket.join(OTHER_ORG_RESEARCHERS_ROOM);
      socket.leave(UNSCOPED_RESEARCHERS_ROOM);
      announce(room);
      try {
        options.onResearcherRoom?.(room);
      } catch (err) {
        log.error({ err }, `onResearcherRoom failed for researcher socket ${socket.id}`);
      }
    } catch (err) {
      if (isAccountGone(err)) {
        // Not a lookup that failed: the account has no row (deleted while the
        // socket was open). No retry can succeed, so the socket does not stay
        // in the unscoped room receiving every organization's minimal alerts:
        // it is taken out and closed (harness audit row 12).
        log.error(`Researcher socket ${socket.id} (${socket.username}) belongs to an account with no row; closed`);
        socket.leave(UNSCOPED_RESEARCHERS_ROOM);
        try {
          socket.disconnect?.(true);
        } catch (closeErr) {
          log.error({ err: closeErr }, `could not close researcher socket ${socket.id}`);
        }
        return;
      }
      log.error(
        { err },
        `Could not resolve the organization of researcher socket ${socket.id} (${socket.username}); ` +
          'it receives safety-critical events only until the lookup succeeds',
      );
      if (delays.length === 0) return;
      const delay = delays[Math.min(failures, delays.length - 1)];
      schedule(() => void attempt(failures + 1), delay);
    }
  };
  await attempt(0);
  return state;
}
