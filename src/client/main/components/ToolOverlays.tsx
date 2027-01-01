// Wave-2 tool UI surfaces, launched from AI function calls (on voice, once the
// server reports the outcome: lib/voiceOverlayGate.ts): crisis resource card, CBT thought
// record, private journal, session recap, safety plan card, and PHQ-2/GAD-2
// screener form. One overlay at a time, dispatched by `kind`.
import { createContext, useContext, useState, useEffect, useRef } from 'react';
import { X, Phone, MessageSquare, CheckCircle, AlertCircle } from 'react-feather';
import { CrisisListenPrompt } from './AgentVoiceMute';
import { CRISIS_NUMBERS_ATTR } from '../../../shared/crisisCardDelivery';
import type { ProgramClientConfig } from '../../../shared/programProfiles';

// ---------- shared ----------

export interface CustomWorksheetSection {
  type: 'text' | 'textarea' | 'scale';
  label: string;
  placeholder?: string;
}

export type ToolUI =
  | { kind: 'resource'; resourceType: string }
  | { kind: 'thought_record' }
  | { kind: 'journal'; prompt: string }
  | { kind: 'recap'; focus: string; techniques?: string[]; takeaway: string }
  | { kind: 'safety_plan'; plan: SafetyPlanData; unconfirmed?: boolean }
  | { kind: 'scale'; scale: string }
  | { kind: 'values_sort' }
  | { kind: 'fear_ladder' }
  | { kind: 'custom_worksheet'; title: string; intro: string | null; sections: CustomWorksheetSection[] };

export interface SafetyPlanData {
  warning_signs?: string[];
  coping_strategies?: string[];
  support_contacts?: string[];
  reasons_worth_living?: string[];
}

interface ToolOverlaysProps {
  ui: ToolUI | null;
  onClose: () => void;
  /** Send text into the conversation as the participant (journal "share"). */
  onShareText: (text: string) => void;
  /** Raw data-channel invisible prompt — FALLBACK ONLY, used when a server
   *  route already handled persistence but couldn't reach the live model
   *  (scale / worksheet responses with injected=false). */
  onInvisibleMessage: (text: string) => void;
  /** Report a tool outcome server-side so the live model is informed over the
   *  sideband (ai-therapist-112); falls back to the data channel internally. */
  onToolEvent: (kind: string, summary: string) => void;
  /** Persist a structured record into the session log. */
  onLogRecord: (type: string, message: string, extras: Record<string, unknown>) => void;
  sessionId: string | null;
  /**
   * The assistant's voice is muted on this device (voice sessions only). The
   * resource card then pins a "Tap to hear the assistant" button at its top;
   * nothing unmutes on the participant's behalf (lib/speakerMute.ts).
   */
  agentVoiceMuted?: boolean;
  onUnmuteAgentVoice?: () => void;
  programConfig?: ProgramClientConfig;
}

// Where the crisis card is drawn when it is raised (harness PRD wave 3). Above
// every participant overlay that does not carry the crisis numbers: the
// ordinary dialogs and modals (z-50), the camera question (z-[55]) and the
// blocking screens (z-[60]). Below the two screens that carry the numbers
// themselves and must stay readable: the recovery screen after a vendor cut
// (z-[70]) and the signed-out screen (z-[1000]).
// components/overlayZOrder.test.ts holds every overlay to this.
//
// Only RaisedCrisisCard is drawn there: the card the SERVER sent, shown again
// by the page above whatever else is open because the page could not get it
// on screen (App.tsx ensureCrisisCardOnScreen, only with
// system_config.crisis_card_redelivery on). The resource card in the ordinary
// overlay slot, whoever opened it (a server card on its first arrival, or the
// assistant's show_resource_card), is drawn where it always was.
export const CRISIS_CARD_RAISED_Z = 'z-[65]';
export const CRISIS_CARD_RAISED_BACKDROP_Z = 'z-[64]';

// Exported for reuse by the between-sessions Home view (ai-therapist-121):
// read-only worksheet and safety-plan modals share this dialog chrome.
export function Shell({
  title,
  onClose,
  children,
  wide = false,
  raised = false,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
  /** Draw this dialog above every participant overlay that does not carry
   *  the crisis numbers (CRISIS_CARD_RAISED_Z). Only RaisedCrisisCard asks
   *  for it. */
  raised?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);

  // Shared modal a11y: Escape closes (same handler as the close button) and
  // focus moves into the dialog on open — unless a child (e.g. an autoFocus
  // textarea) already took it.
  useEffect(() => {
    if (!panelRef.current?.contains(document.activeElement)) {
      panelRef.current?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // A raised dialog is on top of whatever else is open: Escape closes it
      // alone, not the overlay underneath as well.
      if (raised) e.stopPropagation();
      onClose();
    };
    // Capture for a raised dialog, so it hears Escape before anything under it.
    window.addEventListener('keydown', onKey, raised);
    return () => window.removeEventListener('keydown', onKey, raised);
  }, [onClose, raised]);

  return (
    <>
      <div
        className={`fixed inset-0 bg-black bg-opacity-50 ${raised ? CRISIS_CARD_RAISED_BACKDROP_Z : 'z-40'}`}
        aria-hidden="true"
      />
      <div
        className={`fixed inset-0 ${raised ? CRISIS_CARD_RAISED_Z : 'z-50'} flex items-end sm:items-center justify-center sm:p-4`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div
          ref={panelRef}
          tabIndex={-1}
          className={`bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl w-full ${wide ? 'max-w-xl' : 'max-w-md'} max-h-[92dvh] sm:max-h-[90vh] sheet-safe-bottom overflow-y-auto animate-fadeIn focus:outline-none`}
        >
          <header className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
            <h2 className="text-lg font-semibold text-gray-800">{title}</h2>
            <button
              onClick={onClose}
              aria-label="Close"
              className="p-1.5 hover:bg-gray-100 rounded-full transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              <X size={20} className="text-gray-500" />
            </button>
          </header>
          {children}
        </div>
      </div>
    </>
  );
}

// ---------- resource card ----------

const RESOURCES = [
  {
    key: 'suicide',
    name: '988 Suicide & Crisis Lifeline',
    phone: '988',
    sms: { number: '988', body: '' },
    note: 'Free, confidential, 24/7',
  },
  {
    key: 'mental_health',
    name: 'Crisis Text Line',
    phone: null,
    sms: { number: '741741', body: 'HOME' },
    note: 'Text HOME to 741741, 24/7',
  },
  {
    key: 'caps',
    name: 'BYU CAPS Crisis Line',
    phone: '801-422-3035',
    sms: null,
    note: 'BYU Counseling and Psychological Services, 24/7',
  },
  {
    key: 'domestic_violence',
    name: 'National Domestic Violence Hotline',
    phone: '1-800-799-7233',
    sms: { number: '88788', body: 'START' },
    note: '24/7',
  },
  {
    key: 'substance_abuse',
    name: 'SAMHSA National Helpline',
    phone: '1-800-662-4357',
    sms: null,
    note: 'Treatment referrals, 24/7',
  },
];

/** Does a resource card of this type list 988 (the crisis numbers)? A card
 *  narrowed to another resource does not, and is not a crisis card. */
export function resourceCardListsCrisisNumbers(resourceType: string): boolean {
  const shown = resourceType === 'all' ? RESOURCES : RESOURCES.filter((r) => r.key === resourceType);
  return (shown.length > 0 ? shown : RESOURCES).some((r) => r.key === 'suicide');
}

/**
 * The crisis card the server sent, drawn above every overlay that does not
 * carry the crisis numbers, without touching the overlay slot underneath (a
 * safety plan or an exercise in progress keeps its state). Mounted by App.tsx
 * only when system_config.crisis_card_redelivery is on and the card could not
 * be shown any other way.
 */
const ProgramConfigContext = createContext<ProgramClientConfig | undefined>(undefined);

export function RaisedCrisisCard({
  onClose,
  onUnmuteAgentVoice,
  programConfig,
}: {
  onClose: () => void;
  onUnmuteAgentVoice?: () => void;
  programConfig?: ProgramClientConfig;
}) {
  const renderCard = () => {
    return <ResourceCard resourceType="all" onClose={onClose} onUnmuteAgentVoice={onUnmuteAgentVoice} raised />;
  };
  return <ProgramConfigContext.Provider value={programConfig}>{renderCard()}</ProgramConfigContext.Provider>;
}

function ResourceCard({
  resourceType,
  onClose,
  onUnmuteAgentVoice,
  programConfig,
  raised = false,
}: {
  resourceType: string;
  onClose: () => void;
  /** Draw the card above the other overlays (see CRISIS_CARD_RAISED_Z). */
  raised?: boolean;
  /** Given only while the assistant's voice is muted: pins the listen prompt. */
  onUnmuteAgentVoice?: () => void;
  programConfig?: ProgramClientConfig;
}) {
  const ctxProgramConfig = useContext(ProgramConfigContext);
  const effectiveConfig = programConfig ?? ctxProgramConfig;
  const isResearch = effectiveConfig ? effectiveConfig.isResearchOrg : true;
  const baseResources = isResearch
    ? RESOURCES
    : effectiveConfig && effectiveConfig.crisisContacts.length > 0
      ? effectiveConfig.crisisContacts.map((c, idx) => ({
          key: c.category === 'suicide' || c.phone === '988' ? 'suicide' : c.category || `local_${idx}`,
          name: c.name,
          phone: c.phone ?? null,
          sms:
            c.phone === '988'
              ? { number: '988', body: '' }
              : c.text?.includes('741741')
                ? { number: '741741', body: 'HOME' }
                : null,
          note: [c.description, c.availability].filter(Boolean).join(' · ') || c.text || '24/7',
        }))
      : RESOURCES.filter((r) => r.key !== 'caps');
  const shown = resourceType === 'all' ? baseResources : baseResources.filter((r) => r.key === resourceType);
  const list = shown.length > 0 ? shown : baseResources;
  return (
    <Shell title="Support is available" onClose={onClose} raised={raised}>
      <div className="px-6 py-5 space-y-3">
        {onUnmuteAgentVoice && <CrisisListenPrompt onUnmute={onUnmuteAgentVoice} />}
        <p className="text-sm text-gray-500">You can tap any of these, any time — now or later.</p>
        {list.map((r) => (
          // The 988 entry is marked as THE crisis numbers: the page confirms a
          // crisis card to the server only while this element itself is on
          // screen (lib/crisisCardDelivery.ts crisisNumbersOnScreen), so a
          // card narrowed to another resource, or scrolled away from 988,
          // confirms nothing. No visual effect.
          <div
            key={r.key}
            className="border border-gray-200 rounded-xl p-4"
            {...(r.key === 'suicide' ? { [CRISIS_NUMBERS_ATTR]: 'card' } : {})}
          >
            <p className="font-medium text-gray-900">{r.name}</p>
            <p className="text-xs text-gray-500 mb-3">{r.note}</p>
            <div className="flex flex-col sm:flex-row gap-2">
              {r.phone && (
                <a
                  href={`tel:${r.phone.replace(/[^0-9+]/g, '')}`}
                  className="flex-1 flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium px-4 py-2.5 min-h-[44px] rounded-lg"
                >
                  <Phone size={15} className="shrink-0" /> Call {r.phone}
                </a>
              )}
              {r.sms && (
                <a
                  href={`sms:${r.sms.number}${r.sms.body ? `?&body=${r.sms.body}` : ''}`}
                  className="flex-1 flex items-center justify-center gap-2 bg-gray-100 hover:bg-gray-200 text-gray-800 text-sm font-medium px-4 py-2.5 min-h-[44px] rounded-lg"
                >
                  <MessageSquare size={15} className="shrink-0" /> Text {r.sms.body || r.sms.number}
                </a>
              )}
            </div>
          </div>
        ))}
        <p className="text-xs text-gray-400 text-center pt-1">
          In immediate danger? Call{' '}
          <a href="tel:911" className="underline py-4 px-3 -mx-3">
            911
          </a>
          .
        </p>
      </div>
    </Shell>
  );
}

// ---------- thought record ----------

const TR_STEPS = [
  { field: 'situation', label: 'What happened?', hint: 'The situation, briefly — where, when, who.' },
  { field: 'thought', label: 'What went through your mind?', hint: 'The automatic thought, in its own words.' },
  { field: 'feeling', label: 'What did you feel?', hint: 'Feelings and how strong they were (0-100%).' },
  { field: 'evidence_for', label: 'Evidence that the thought is true', hint: 'Facts only, not interpretations.' },
  {
    field: 'evidence_against',
    label: 'Evidence that it might not be the whole story',
    hint: "Facts that don't fit the thought.",
  },
  {
    field: 'balanced_thought',
    label: 'A more balanced thought',
    hint: "Considering both sides, what's a fairer way to see it?",
  },
] as const;

function ThoughtRecord({
  onClose,
  onComplete,
}: {
  onClose: () => void;
  onComplete: (record: Record<string, string>) => void;
}) {
  const [step, setStep] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const current = TR_STEPS[step];
  const isLast = step === TR_STEPS.length - 1;
  const value = values[current.field] ?? '';

  return (
    <Shell title="Thought record" onClose={onClose} wide>
      <div className="px-6 py-5 space-y-4">
        <div className="flex gap-1.5" aria-hidden="true">
          {TR_STEPS.map((s, i) => (
            <div key={s.field} className={`h-1.5 flex-1 rounded-full ${i <= step ? 'bg-blue-500' : 'bg-gray-200'}`} />
          ))}
        </div>
        <div>
          <label className="block text-base font-medium text-gray-800 mb-1">{current.label}</label>
          <p className="text-xs text-gray-500 mb-2">{current.hint}</p>
          <textarea
            value={value}
            onChange={(e) => setValues((v) => ({ ...v, [current.field]: e.target.value }))}
            rows={4}
            maxLength={1000}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
            autoFocus
          />
        </div>
        <div className="flex justify-between">
          <button
            onClick={() => (step === 0 ? onClose() : setStep(step - 1))}
            className="text-sm text-gray-500 hover:text-gray-700 px-3 py-2 min-h-[44px]"
          >
            {step === 0 ? 'Cancel' : 'Back'}
          </button>
          <button
            onClick={() => (isLast ? onComplete(values) : setStep(step + 1))}
            disabled={!value.trim()}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-medium px-5 py-2.5 min-h-[44px] rounded-lg"
          >
            {isLast ? 'Finish' : 'Next'}
          </button>
        </div>
      </div>
    </Shell>
  );
}

// ---------- journal ----------

function Journal({
  prompt,
  onClose,
  onShare,
}: {
  prompt: string;
  onClose: () => void;
  onShare: (text: string) => void;
}) {
  const [text, setText] = useState('');
  return (
    <Shell title="A moment to write" onClose={onClose} wide>
      <div className="px-6 py-5 space-y-4">
        <p className="text-gray-700 italic">&ldquo;{prompt}&rdquo;</p>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={8}
          maxLength={4000}
          placeholder="This space is yours. Nothing is shared unless you choose to."
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
          autoFocus
        />
        <div className="flex justify-between items-center">
          <button onClick={onClose} className="text-sm text-gray-500 hover:text-gray-700 px-3 py-2 min-h-[44px]">
            Keep it private
          </button>
          <button
            onClick={() => onShare(text)}
            disabled={!text.trim()}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-medium px-5 py-2.5 min-h-[44px] rounded-lg"
          >
            Share with the AI
          </button>
        </div>
        <p className="text-xs text-gray-400">
          &ldquo;Keep it private&rdquo; closes this without saving or sending anything.
        </p>
      </div>
    </Shell>
  );
}

// ---------- recap ----------

function Recap({
  focus,
  techniques,
  takeaway,
  onClose,
}: {
  focus: string;
  techniques?: string[];
  takeaway: string;
  onClose: () => void;
}) {
  return (
    <Shell title="Today's conversation" onClose={onClose}>
      <div className="px-6 py-5 space-y-4">
        <div>
          <p className="text-xs uppercase tracking-wide text-gray-400 mb-1">We talked about</p>
          <p className="text-gray-800">{focus}</p>
        </div>
        {techniques && techniques.length > 0 && (
          <div>
            <p className="text-xs uppercase tracking-wide text-gray-400 mb-1">Things we tried</p>
            <div className="flex flex-wrap gap-1.5">
              {techniques.map((t) => (
                <span key={t} className="bg-blue-50 text-blue-800 text-xs px-2.5 py-1 rounded-full">
                  {t}
                </span>
              ))}
            </div>
          </div>
        )}
        <div className="bg-blue-50 rounded-xl p-4">
          <p className="text-xs uppercase tracking-wide text-blue-400 mb-1">Worth keeping</p>
          <p className="text-blue-900">{takeaway}</p>
        </div>
        <p className="text-xs text-gray-400 text-center">
          This recap is included in your post-session download if you&apos;d like to keep it.
        </p>
      </div>
    </Shell>
  );
}

// ---------- safety plan ----------

const PLAN_SECTIONS: { key: keyof SafetyPlanData; label: string }[] = [
  { key: 'warning_signs', label: 'My early warning signs' },
  { key: 'coping_strategies', label: 'What helps me' },
  { key: 'support_contacts', label: 'People I can reach out to' },
  { key: 'reasons_worth_living', label: 'What matters to me' },
];

// Also rendered read-only from the between-sessions Home view (ai-therapist-121).
export function SafetyPlanCard({
  plan,
  onClose,
  unconfirmed = false,
}: {
  plan: SafetyPlanData;
  onClose: () => void;
  /** The save did not confirm (typed chat, ai-therapist-367): say so plainly. */
  unconfirmed?: boolean;
}) {
  return (
    <Shell title="Your safety plan" onClose={onClose} wide>
      <div className="px-6 py-5 space-y-4">
        {unconfirmed && (
          <p role="status" className="flex gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <AlertCircle size={16} className="flex-shrink-0 mt-0.5" aria-hidden="true" />
            <span>This plan may not have been saved. Take a screenshot so you keep it.</span>
          </p>
        )}
        {PLAN_SECTIONS.map(({ key, label }) => {
          const items = plan[key];
          if (!items || items.length === 0) return null;
          return (
            <div key={key}>
              <p className="text-xs uppercase tracking-wide text-gray-400 mb-1">{label}</p>
              <ul className="space-y-1">
                {items.map((item) => (
                  <li key={item} className="text-gray-800 text-sm flex gap-2">
                    <CheckCircle size={15} className="text-blue-500 flex-shrink-0 mt-0.5" /> {item}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
        {/* Marked as carrying the crisis numbers: the lines themselves, so a
            plan scrolled away from them does not confirm a crisis card. */}
        <div className="bg-red-50 rounded-xl p-4 space-y-1.5" data-crisis-numbers="safety_plan">
          <p className="text-xs uppercase tracking-wide text-red-400">If things feel unsafe</p>
          <a href="tel:988" className="flex items-center min-h-[44px] text-sm text-red-900 font-medium underline">
            Call or text 988 — Suicide &amp; Crisis Lifeline
          </a>
          <a href="sms:741741?&body=HOME" className="flex items-center min-h-[44px] text-sm text-red-900 underline">
            Text HOME to 741741 — Crisis Text Line
          </a>
          <a href="tel:911" className="flex items-center min-h-[44px] text-sm text-red-900 underline">
            Call 911 for immediate danger
          </a>
        </div>
        <p className="text-xs text-gray-400 text-center">
          You can download this from the post-session screen so it&apos;s with you when you need it.
        </p>
      </div>
    </Shell>
  );
}

// ---------- scale (PHQ-2 / GAD-2) ----------

interface ScaleDef {
  id: string;
  name: string;
  intro: string;
  items: string[];
  options: { label: string; value: number }[];
  max_score: number;
}

function ScaleForm({
  scale,
  sessionId,
  onClose,
  onResult,
}: {
  scale: string;
  sessionId: string | null;
  onClose: () => void;
  onResult: (summary: string) => void;
}) {
  const [def, setDef] = useState<ScaleDef | null>(null);
  const [answers, setAnswers] = useState<(number | null)[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    fetch(`/api/scales/${scale}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((d: ScaleDef | null) => {
        if (d) {
          setDef(d);
          setAnswers(new Array(d.items.length).fill(null));
        } else onClose();
      })
      .catch(onClose);
  }, [scale, onClose]);

  if (!def) return null;
  const complete = answers.every((a) => a !== null);

  const submit = async () => {
    if (!complete || !sessionId) return;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/scale-response`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scale: def.id, answers }),
      });
      if (res.ok) {
        const data = (await res.json()) as { score: number; max_score: number; injected?: boolean };
        // The server now injects the result to the live model over the
        // sideband (ai-therapist-112); only fall back to the data channel
        // when it couldn't (injected=false — e.g. no sideband connection).
        if (!data.injected) {
          onResult(
            `[${def.name} completed] Score ${data.score}/${data.max_score}. Item answers: ${answers.join(', ')}. Respond supportively and naturally — do not read the score out as a verdict or diagnosis.`,
          );
        }
      }
    } finally {
      setSubmitting(false);
      onClose();
    }
  };

  return (
    <Shell title={def.name} onClose={onClose} wide>
      <div className="px-6 py-5 space-y-5">
        <p className="text-sm text-gray-600">{def.intro}</p>
        {def.items.map((item, i) => (
          <div key={item}>
            <p className="text-sm font-medium text-gray-800 mb-2">{item}</p>
            <div className="grid grid-cols-2 gap-2">
              {def.options.map((opt) => (
                <button
                  key={opt.value}
                  onClick={() => setAnswers((a) => a.map((v, j) => (j === i ? opt.value : v)))}
                  className={`text-xs px-3 py-2.5 min-h-[44px] rounded-lg border transition-colors ${
                    answers[i] === opt.value
                      ? 'bg-blue-600 border-blue-600 text-white'
                      : 'border-gray-200 text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        ))}
        <div className="flex justify-between items-center">
          <button onClick={onClose} className="text-sm text-gray-500 hover:text-gray-700 px-3 py-2 min-h-[44px]">
            Skip
          </button>
          <button
            onClick={() => void submit()}
            disabled={!complete || submitting}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-medium px-5 py-2.5 min-h-[44px] rounded-lg"
          >
            {submitting ? 'Saving…' : 'Done'}
          </button>
        </div>
        <p className="text-xs text-gray-400">A brief check-in, not a diagnosis. Answering is always optional.</p>
      </div>
    </Shell>
  );
}

// ---------- values card sort (ACT) ----------

const VALUE_OPTIONS = [
  'Connection',
  'Family',
  'Health',
  'Growth',
  'Kindness',
  'Honesty',
  'Creativity',
  'Adventure',
  'Independence',
  'Learning',
  'Contribution',
  'Security',
  'Fun',
  'Spirituality',
  'Courage',
  'Nature',
];

function ValuesSort({ onClose, onComplete }: { onClose: () => void; onComplete: (values: string[]) => void }) {
  const [selected, setSelected] = useState<string[]>([]);
  const MAX = 5;
  const toggle = (v: string) =>
    setSelected((cur) => (cur.includes(v) ? cur.filter((x) => x !== v) : cur.length < MAX ? [...cur, v] : cur));

  return (
    <Shell title="What matters most to you?" onClose={onClose} wide>
      <div className="px-6 py-5 space-y-4">
        <p className="text-sm text-gray-600">
          Tap up to {MAX} values that feel most important to you right now. There are no wrong answers.
        </p>
        <div className="flex flex-wrap gap-2">
          {VALUE_OPTIONS.map((v) => {
            const on = selected.includes(v);
            return (
              <button
                key={v}
                onClick={() => toggle(v)}
                className={`px-3 py-2 rounded-full text-sm border transition min-h-[44px] ${on ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-700 border-gray-300 hover:border-blue-400'}`}
              >
                {v}
              </button>
            );
          })}
        </div>
        <div className="flex justify-between items-center">
          <span className="text-xs text-gray-400">
            {selected.length}/{MAX} selected
          </span>
          <button
            onClick={() => onComplete(selected)}
            disabled={selected.length === 0}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-medium px-5 py-2.5 min-h-[44px] rounded-lg"
          >
            Done
          </button>
        </div>
      </div>
    </Shell>
  );
}

// ---------- fear ladder (graded exposure) ----------

interface LadderItem {
  situation: string;
  rating: number;
}

function FearLadder({ onClose, onComplete }: { onClose: () => void; onComplete: (items: LadderItem[]) => void }) {
  const [items, setItems] = useState<LadderItem[]>([{ situation: '', rating: 50 }]);
  const update = (i: number, patch: Partial<LadderItem>) =>
    setItems((cur) => cur.map((it, idx) => (idx === i ? { ...it, ...patch } : it)));
  const add = () => setItems((cur) => (cur.length < 8 ? [...cur, { situation: '', rating: 50 }] : cur));
  const remove = (i: number) => setItems((cur) => (cur.length > 1 ? cur.filter((_, idx) => idx !== i) : cur));
  const filled = items.filter((it) => it.situation.trim());

  return (
    <Shell title="Build your fear ladder" onClose={onClose} wide>
      <div className="px-6 py-5 space-y-4">
        <p className="text-sm text-gray-600">
          List situations you tend to avoid, and rate how much distress each brings (0 = none, 100 = the most).
          We&rsquo;ll order them so you can start small.
        </p>
        <div className="space-y-3">
          {items.map((it, i) => (
            <div key={i} className="space-y-1">
              <div className="flex gap-2 items-center">
                <input
                  value={it.situation}
                  onChange={(e) => update(i, { situation: e.target.value })}
                  placeholder="e.g. making a phone call"
                  maxLength={120}
                  className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                {items.length > 1 && (
                  <button onClick={() => remove(i)} className="text-gray-400 hover:text-red-500 text-xs px-2">
                    Remove
                  </button>
                )}
              </div>
              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={it.rating}
                  onChange={(e) => update(i, { rating: Number(e.target.value) })}
                  className="flex-1 accent-blue-600"
                />
                <span className="text-sm text-gray-600 w-10 text-right">{it.rating}</span>
              </div>
            </div>
          ))}
        </div>
        <button
          onClick={add}
          disabled={items.length >= 8}
          className="text-sm text-blue-600 hover:text-blue-800 disabled:opacity-40"
        >
          + Add another
        </button>
        <div className="flex justify-between items-center">
          <button onClick={onClose} className="text-sm text-gray-500 hover:text-gray-700 px-3 py-2 min-h-[44px]">
            Cancel
          </button>
          <button
            onClick={() => onComplete(filled)}
            disabled={filled.length === 0}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-medium px-5 py-2.5 min-h-[44px] rounded-lg"
          >
            Done
          </button>
        </div>
      </div>
    </Shell>
  );
}

// ---------- personalized worksheet (create_custom_worksheet, ai-therapist-73) ----------
// Same step-through pattern as ThoughtRecord, but the sections and their input
// types come from the model (validated server-side against the vetted
// template's structure) rather than being hardcoded.

function CustomWorksheet({
  title,
  intro,
  sections,
  onClose,
  onComplete,
}: {
  title: string;
  intro: string | null;
  sections: CustomWorksheetSection[];
  onClose: () => void;
  onComplete: (values: Record<string, string>) => void;
}) {
  const [step, setStep] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const current = sections[step];
  const isLast = step === sections.length - 1;
  const key = `s${step}`;
  const value = values[key] ?? (current.type === 'scale' ? '50' : '');

  return (
    <Shell title={title} onClose={onClose} wide>
      <div className="px-6 py-5 space-y-4">
        {intro && step === 0 && <p className="text-sm text-gray-600 italic">{intro}</p>}
        <div className="flex gap-1.5" aria-hidden="true">
          {sections.map((s, i) => (
            <div
              key={`${s.label}-${i}`}
              className={`h-1.5 flex-1 rounded-full ${i <= step ? 'bg-blue-500' : 'bg-gray-200'}`}
            />
          ))}
        </div>
        <div>
          <label className="block text-base font-medium text-gray-800 mb-2">{current.label}</label>
          {current.type === 'scale' ? (
            <div className="flex items-center gap-3">
              <input
                type="range"
                min={0}
                max={100}
                value={Number(value)}
                onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
                className="flex-1 accent-blue-600"
              />
              <span className="text-sm text-gray-600 w-10 text-right">{value}</span>
            </div>
          ) : current.type === 'text' ? (
            <input
              value={value}
              onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
              placeholder={current.placeholder}
              maxLength={300}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              autoFocus
            />
          ) : (
            <textarea
              value={value}
              onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
              placeholder={current.placeholder}
              rows={4}
              maxLength={1000}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
              autoFocus
            />
          )}
        </div>
        <div className="flex justify-between">
          <button
            onClick={() => (step === 0 ? onClose() : setStep(step - 1))}
            className="text-sm text-gray-500 hover:text-gray-700 px-3 py-2 min-h-[44px]"
          >
            {step === 0 ? 'Cancel' : 'Back'}
          </button>
          <button
            onClick={() => (isLast ? onComplete(values) : setStep(step + 1))}
            disabled={current.type !== 'scale' && !value.trim()}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-medium px-5 py-2.5 min-h-[44px] rounded-lg"
          >
            {isLast ? 'Finish' : 'Next'}
          </button>
        </div>
      </div>
    </Shell>
  );
}

// ---------- dispatcher ----------

export default function ToolOverlays({
  ui,
  onClose,
  onShareText,
  onInvisibleMessage,
  onToolEvent,
  onLogRecord,
  sessionId,
  agentVoiceMuted = false,
  onUnmuteAgentVoice,
  programConfig,
}: ToolOverlaysProps) {
  if (!ui) return null;

  switch (ui.kind) {
    case 'resource':
      return (
        <ResourceCard
          resourceType={ui.resourceType}
          onClose={onClose}
          onUnmuteAgentVoice={agentVoiceMuted ? onUnmuteAgentVoice : undefined}
          programConfig={programConfig}
        />
      );
    case 'thought_record':
      return (
        <ThoughtRecord
          onClose={onClose}
          onComplete={(record) => {
            onLogRecord('thought_record', 'Thought record completed', record);
            onToolEvent(
              'thought_record',
              `[Thought record completed by participant] Situation: ${record.situation}. Automatic thought: ${record.thought}. Feeling: ${record.feeling}. Evidence for: ${record.evidence_for}. Evidence against: ${record.evidence_against}. Balanced thought: ${record.balanced_thought}. Respond warmly to their balanced thought.`,
            );
            onClose();
          }}
        />
      );
    case 'journal':
      return (
        <Journal
          prompt={ui.prompt}
          onClose={() => {
            onToolEvent(
              'journal_private',
              '[The participant finished writing privately and chose not to share it. Ask gently how the writing felt — do not ask what they wrote.]',
            );
            onClose();
          }}
          onShare={(text) => {
            onShareText(`I wrote this just now: ${text}`);
            onClose();
          }}
        />
      );
    case 'recap':
      return <Recap focus={ui.focus} techniques={ui.techniques} takeaway={ui.takeaway} onClose={onClose} />;
    case 'safety_plan':
      return <SafetyPlanCard plan={ui.plan} unconfirmed={ui.unconfirmed === true} onClose={onClose} />;
    case 'scale':
      return <ScaleForm scale={ui.scale} sessionId={sessionId} onClose={onClose} onResult={onInvisibleMessage} />;
    case 'values_sort':
      return (
        <ValuesSort
          onClose={onClose}
          onComplete={(vals) => {
            onLogRecord('values_sort', 'Values selected', { values: vals });
            onToolEvent(
              'values_sort',
              `[Participant chose the values that matter most to them: ${vals.join(', ')}. Warmly reflect these back, and help them identify ONE small, concrete action aligned with one of these values. Do not lecture.]`,
            );
            onClose();
          }}
        />
      );
    case 'custom_worksheet':
      return (
        <CustomWorksheet
          title={ui.title}
          intro={ui.intro}
          sections={ui.sections}
          onClose={onClose}
          onComplete={async (values) => {
            const answers = ui.sections.map((s, i) => `${s.label}: ${values[`s${i}`] ?? ''}`);
            const summary = `[Personalized worksheet "${ui.title}" completed by participant] ${answers.join('. ')}. Respond warmly to what they wrote, not the form itself.`;
            onLogRecord('custom_worksheet', 'Personalized worksheet completed', { responses: values });
            onClose();
            // Server persists AND informs the live model over the sideband
            // (ai-therapist-112); the data-channel prompt is fallback only.
            let injected = false;
            if (sessionId) {
              try {
                const res = await fetch(`/api/sessions/${sessionId}/worksheet-response`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ responses: values, summary }),
                });
                if (res.ok) injected = Boolean(((await res.json()) as { injected?: boolean }).injected);
              } catch {
                /* fall through to data-channel fallback */
              }
            }
            if (!injected) onInvisibleMessage(summary);
          }}
        />
      );
    case 'fear_ladder':
      return (
        <FearLadder
          onClose={onClose}
          onComplete={(ladder) => {
            const sorted = [...ladder].sort((a, b) => a.rating - b.rating);
            onLogRecord('fear_ladder', 'Fear ladder built', { items: sorted });
            onToolEvent(
              'fear_ladder',
              `[Participant built a fear ladder (easiest to hardest): ${sorted.map((it, i) => `${i + 1}. ${it.situation} (${it.rating})`).join('; ')}. Praise the courage to name these, and gently offer the lowest rung as a possible first step — only if they're willing.]`,
            );
            onClose();
          }}
        />
      );
    default:
      return null;
  }
}
