// The end screens (harness PRD P3 "Honest endings"), behind the
// `honest_endings` switch.
//
// A session ends in one of three ways and each has its own words:
//   finished   the participant ended it, or a planned rule did;
//   safety     it ended on the safety path: what was done, said only as far
//              as the server confirmed it, and how to reach a person now;
//   paused     a technical problem stopped it: that it was technical and not
//              the participant's doing, what was saved, how to continue.
//
// This is the HEADER of the post-session screen: it replaces "Session
// complete / Thank you for taking this time for yourself", which was shown
// for every ending alike, and leaves the rest of that screen (download,
// feedback) as it was. The wording is in shared/participantWording.ts and is
// resolved from the server's classification (lib/sessionEnding.ts).
//
// A call that carries on in typed chat is not an ending and never reaches
// this file (shared/textHandoff.ts words that).
import { AlertCircle, CheckCircle, LifeBuoy, MessageSquare, Phone } from 'react-feather';
import type { CrisisContact } from '../../../shared/systemConfig';
import { crisisTextLineWords } from '../../../shared/openingPrompt';
import {
  ENDING_CRISIS_LINES,
  START_FAILED_NOTICE,
  endingScreenWording,
  type EndingScreenWording,
} from '../../../shared/participantWording';
import type { ResolvedEnding } from '../lib/sessionEnding';

const DEFAULT_HOTLINE = '988 Suicide & Crisis Lifeline';
const DEFAULT_PHONE = '988';
const DEFAULT_TEXT = 'HOME to 741741';

/** Digits only, for tel:/sms: hrefs. Falls back when a label has no number. */
function dialable(value: string, fallback: string): string {
  const digits = value.replace(/[^0-9]/g, '');
  return digits.length > 0 ? digits : fallback;
}

/** The crisis lines to show: the study's configured contact when it is
 *  enabled, the national defaults for anything missing. Never empty. */
export function endingCrisisLines(crisisContact: CrisisContact | null | undefined) {
  const enabled = !!crisisContact && crisisContact.enabled !== false;
  return {
    hotline: (enabled && crisisContact.hotline) || DEFAULT_HOTLINE,
    phone: (enabled && crisisContact.phone) || DEFAULT_PHONE,
    textLine: (enabled && crisisTextLineWords(crisisContact.text)) || DEFAULT_TEXT,
  };
}

const SCREEN_STYLE: Record<EndingScreenWording['screen'], { icon: typeof CheckCircle; tint: string; ink: string }> = {
  finished: { icon: CheckCircle, tint: 'bg-emerald-50', ink: 'text-emerald-700' },
  safety: { icon: LifeBuoy, tint: 'bg-indigo-50', ink: 'text-indigo-700' },
  paused: { icon: AlertCircle, tint: 'bg-amber-50', ink: 'text-amber-700' },
};

/** Splits a wording template on `{name}` so the value can be a link. */
function fill(template: string, values: Record<string, React.ReactNode>): React.ReactNode[] {
  return template.split(/(\{[a-z]+\})/g).map((part, i) => {
    const key = /^\{([a-z]+)\}$/.exec(part)?.[1];
    return <span key={i}>{key && key in values ? values[key] : part}</span>;
  });
}

function CrisisLines({ crisisContact }: { crisisContact: CrisisContact | null | undefined }) {
  const { hotline, phone, textLine } = endingCrisisLines(crisisContact);
  const link = 'font-semibold underline py-3 px-2 -mx-2';
  return (
    <div
      className="bg-red-50 rounded-xl p-4 text-left"
      data-testid="ending-crisis-lines"
      data-crisis-numbers="end_screen"
    >
      <p className="text-sm font-semibold text-red-900 mb-2">{ENDING_CRISIS_LINES.heading}</p>
      <ul className="space-y-2 text-sm text-red-900">
        <li className="flex items-center gap-2">
          <Phone size={14} className="text-red-500 flex-shrink-0" aria-hidden="true" />
          <span>
            {fill(ENDING_CRISIS_LINES.call, {
              phone: (
                <a href={`tel:${dialable(phone, DEFAULT_PHONE)}`} className={link}>
                  {phone}
                </a>
              ),
              hotline,
            })}
          </span>
        </li>
        <li className="flex items-center gap-2">
          <MessageSquare size={14} className="text-red-500 flex-shrink-0" aria-hidden="true" />
          <span>
            {fill(ENDING_CRISIS_LINES.text, {
              text: (
                <a href={`sms:${dialable(textLine, '741741')}`} className={link}>
                  {textLine}
                </a>
              ),
            })}
          </span>
        </li>
        <li className="flex items-center gap-2">
          <Phone size={14} className="text-red-500 flex-shrink-0" aria-hidden="true" />
          <span>
            {fill(ENDING_CRISIS_LINES.emergency, {
              emergency: (
                <a href="tel:911" className={link}>
                  911
                </a>
              ),
            })}
          </span>
        </li>
      </ul>
    </div>
  );
}

interface SessionEndingHeaderProps {
  ending: ResolvedEnding;
  crisisContact: CrisisContact | null | undefined;
}

/** The header of the post-session screen for one ending. */
export default function SessionEndingHeader({ ending, crisisContact }: SessionEndingHeaderProps) {
  const wording = endingScreenWording(ending.category, ending.reason, ending.facts);
  const style = SCREEN_STYLE[wording.screen];
  const Icon = style.icon;
  const [why, ...rest] = wording.lines;
  return (
    <div
      className="text-center space-y-3"
      role="status"
      data-testid="session-ending"
      data-ending={wording.screen}
      data-reason={ending.reason}
    >
      <div className={`mx-auto flex h-12 w-12 items-center justify-center rounded-full ${style.tint} ${style.ink}`}>
        <Icon size={24} aria-hidden="true" />
      </div>
      <h2 className="text-2xl font-semibold text-gray-800">{wording.title}</h2>
      <p className="text-gray-700">{why}</p>
      {rest.map((line) => (
        <p key={line} className="text-sm text-gray-600">
          {line}
        </p>
      ))}
      {wording.showCrisisLines && <CrisisLines crisisContact={crisisContact} />}
    </div>
  );
}

/**
 * The session was asked for and never came up, so there is no conversation
 * and no post-session screen: a small dismissible notice in place of the
 * "check your connection" toast.
 */
export function StartFailedNotice({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div
      className="mb-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-sm px-3 py-3 flex items-start gap-3"
      role="alert"
      data-testid="start-failed-notice"
    >
      <AlertCircle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
      <div className="flex-1">
        <p className="font-semibold">{START_FAILED_NOTICE.title}</p>
        <p className="mt-0.5">{START_FAILED_NOTICE.body}</p>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="min-h-[44px] min-w-[44px] -my-2 -mr-1 px-2 text-sm font-medium text-amber-900 underline"
      >
        {START_FAILED_NOTICE.dismiss}
      </button>
    </div>
  );
}
