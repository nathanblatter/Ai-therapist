// The output content guard's two staff events (audit row 20,
// ai-therapist-490). Shared so the server that sends them
// (server/services/outputContentGuard.service.ts) and the admin screen that
// shows them (client/admin/utils/outputGuardNotice.ts) cannot drift.

/** The guard DID something, or could not screen (switch on). A
 *  `session:crisis-*` event: safety-critical in utils/adminBroadcast. */
export const OUTPUT_GUARD_STAFF_EVENT = 'session:crisis-output-guard';
/** What the guard would have done (switch off). An ordinary staff event; the
 *  live monitor does not raise a notice for it. */
export const OUTPUT_GUARD_SHADOW_STAFF_EVENT = 'session:output-guard-shadow';
