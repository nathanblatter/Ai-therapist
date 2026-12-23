// Tells a researcher, on whatever admin page they are, that adverse-event
// drafts are missing. The lasting record is the work-queue item.
import { useEffect } from 'react';
import { useSocket } from '../hooks/useSocket';
import { toast } from '../../shared/components/Toast';
import { AE_DRAFTS_MISSING_EVENT, aeDraftsMissingNotice } from '../../../shared/aeDraftsMissing';

/** Long enough to be read by somebody who looks up from another window. */
const SHOWN_MS = 60_000;

export function showMissingDrafts(data: unknown): void {
  const text = aeDraftsMissingNotice(data);
  if (text) toast.warning(text, SHOWN_MS);
}

export default function MissingDraftsNotice(): null {
  const { socket } = useSocket();
  useEffect(() => {
    if (!socket) return;
    socket.on(AE_DRAFTS_MISSING_EVENT, showMissingDrafts);
    return () => {
      socket.off(AE_DRAFTS_MISSING_EVENT, showMissingDrafts);
    };
  }, [socket]);
  return null;
}
