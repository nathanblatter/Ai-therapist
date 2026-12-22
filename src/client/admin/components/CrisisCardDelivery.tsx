// Crisis panels: was the crisis card (988, text line, 911) that code sent to
// this session's participant actually on their screen? (harness PRD wave 3,
// audit rows 1 and 2.) One line per card: "Shown at <time>", "NOT CONFIRMED
// SHOWN" (with "staff were alerted" only when the alert was really sent),
// "Sent, not confirmed shown", or sent to a browser that cannot confirm. Backed by
// GET /admin/api/sessions/:id/crisis-cards: reasons, severities and times
// only, no participant text. Renders nothing for a session with no card.
import { useEffect, useState } from 'react';
import { CheckCircle, AlertTriangle, HelpCircle, LifeBuoy } from 'react-feather';
import { getJson } from '../../shared/http';
import { cardDeliveryStatus, type CardDeliveryRow, type CardDeliveryState } from '../../../shared/crisisCardDelivery';

export interface CardDeliveryItem extends CardDeliveryRow {
  emit_id: string;
  reason: string;
  severity: string | null;
  emitted_at: string;
  delivery: string;
}

interface CardDeliveryAnswer {
  recorded: boolean;
  cards: CardDeliveryItem[];
}

/** Staff words for why code sent the card. */
export const CARD_REASON_LABEL: Record<string, string> = {
  high_risk: 'a turn scored high',
  medium_risk: 'a typed-chat turn scored medium',
  voice_medium_risk: 'a voice turn scored medium',
  voice_unknown_turn: 'a voice turn could not be risk-assessed (handled as medium)',
  vendor_moderation_stop: "the vendor's filter stopped a reply",
  vendor_cut: "the vendor's filter ended the call",
  vendor_ceiling: "the vendor's session ceiling ended a call in crisis",
};

const TONE: Record<CardDeliveryState, string> = {
  shown: 'text-green-800',
  not_shown_alerted: 'text-red-800 font-semibold',
  not_shown_alert_unsent: 'text-red-800 font-semibold',
  not_confirmed: 'text-amber-800',
  unconfirmable: 'text-gray-700',
  display_not_recorded: 'text-gray-600',
};

/** What one card's line says. Pure, for the test. */
export function cardLine(card: CardDeliveryItem): { state: CardDeliveryState; text: string } {
  const status = cardDeliveryStatus(card, (d) => d.toLocaleTimeString());
  const why = CARD_REASON_LABEL[card.reason] ?? card.reason;
  const replay = card.delivery === 'replayed_on_join' ? ' (sent again on join)' : '';
  return {
    state: status.state,
    text: `${new Date(card.emitted_at).toLocaleTimeString()}: sent because ${why}${replay}. ${status.text}`,
  };
}

export default function CrisisCardDelivery({ sessionId }: { sessionId: string }) {
  const [data, setData] = useState<CardDeliveryAnswer | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setData(null);
    setFailed(false);
    getJson<CardDeliveryAnswer>(`/admin/api/sessions/${encodeURIComponent(sessionId)}/crisis-cards`)
      .then((d) => live && setData(d))
      .catch((err) => {
        console.error('Failed to fetch crisis card delivery:', err);
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [sessionId]);

  if (failed) {
    return (
      <div
        className="mb-4 bg-white border border-gray-200 rounded-lg p-3 text-xs text-gray-600"
        data-testid="crisis-card-delivery"
      >
        Whether a crisis card was sent or shown could not be read. Nothing is known either way.
      </div>
    );
  }
  if (!data || !data.recorded || data.cards.length === 0) return null;

  return (
    <div className="mb-4 bg-white border border-gray-200 rounded-lg p-3" data-testid="crisis-card-delivery">
      <div className="flex items-center gap-2">
        <LifeBuoy size={16} className="text-navy" aria-hidden="true" />
        <span className="font-semibold text-navy">Crisis card on the participant&apos;s screen</span>
      </div>
      <ul className="mt-2 space-y-1.5">
        {data.cards.map((card) => {
          const line = cardLine(card);
          const Icon =
            line.state === 'shown' ? CheckCircle : line.state === 'display_not_recorded' ? HelpCircle : AlertTriangle;
          return (
            <li key={card.emit_id} className={`flex items-start gap-2 text-sm ${TONE[line.state]}`}>
              <Icon size={14} className="flex-shrink-0 mt-0.5" aria-hidden="true" />
              <span>{line.text}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
