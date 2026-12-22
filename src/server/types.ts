// Project-wide ambient type augmentations for the server.
import 'express-session';
import type { Server as SocketIOServer } from 'socket.io';
import type { UserRole } from '../shared/roles.js';

// The role/tier vocabulary lives in src/shared/roles.ts (caseworker portal
// foundation); re-exported here so existing `from '../types.js'` imports keep
// working.
export type { UserRole, CareTeamRole, DataTier, CareTeamMember } from '../shared/roles.js';
export { isCareTeamRole, dataTierFor } from '../shared/roles.js';

// Fields we store on the express session (set at login / MFA).
declare module 'express-session' {
  interface SessionData {
    userId?: number;
    username?: string;
    userRole?: string;
    user?: SessionUser;
    mfaVerified?: boolean;
    tempMFASecret?: string;
    /** The user's organization (069); stamped at login, lazily backfilled for
     *  pre-069 sessions by middleware/org.ts. */
    orgId?: number;
    /** Denormalized users.is_sandbox (077); stamped at login/join. */
    isSandbox?: boolean;
    /** Therapy sessions created by this (possibly anonymous) browser session. */
    ownedSessions?: string[];
    /** Has this browser session accepted the current consent screen? */
    consentAccepted?: boolean;
    /** Version of the consent copy that was accepted. */
    consentVersion?: string;
    /** When consent was accepted (ISO string). */
    consentAcceptedAt?: string;
    /** Wording version of the opening contract this browser session
     *  acknowledged (harness PRD P1; services/openingContract.service.ts). */
    openingContractVersion?: string;
    /** When it was acknowledged (ISO string). */
    openingContractAckAt?: string;
    /** In-flight Squawk authorization (auth-service-33): PKCE verifier and
     *  state, written by /api/auth/squawk/start, consumed by the callback. */
    squawkAuth?: { state: string; verifier: string; startedAt: number };
    /** In-flight Cognito sign-in (ai-therapist-387): PKCE verifier, state and
     *  nonce, written by /api/auth/cognito/start, consumed by the callback. */
    cognitoAuth?: { state: string; verifier: string; nonce: string; startedAt: number };
    /** A staff member who signed in at Cognito with a password and has no
     *  passkey set up through this app yet. NOT a signed-in session: no userId
     *  is set. It only lets /api/auth/cognito/passkey/* set one up, with the
     *  access token of that sign-in, which never leaves the server. */
    cognitoEnrol?: { userId: number; username: string; accessToken: string; startedAt: number };
  }
}

// `io` is published on globalThis in index.ts for cross-module event emission.
declare global {
  // eslint-disable-next-line no-var
  var io: SocketIOServer;
}

export interface SessionUser {
  userid: number;
  username: string;
  role: UserRole;
  organizationId?: number;
}
