// Which copy of a session's conversation a staff viewer is served: the one
// decision behind the admin transcript (GET /admin/api/sessions/:sessionId)
// and the session trace (GET /admin/api/sessions/:sessionId/trace), so the two
// cannot drift apart.
//
// Therapists always see raw content. Researchers see raw content while the
// session is still active (live monitoring is exempt from redaction by
// approval) and the redacted column only once the session has ended, when the
// per-session batch redaction has populated it.
import type { MessageContentColumn } from '../db/adminSessions.queries.js';

export function transcriptContentColumn(
  viewerRole: string | undefined,
  sessionStatus: string | null | undefined,
  caseworkerFullTranscript = false,
): MessageContentColumn {
  const liveExempt =
    viewerRole === 'therapist' ||
    (viewerRole === 'caseworker' && caseworkerFullTranscript) ||
    sessionStatus === 'active';
  return liveExempt ? 'content' : 'content_redacted';
}
