// The opening contract (harness PRD P1): one screen before a participant's
// first session, behind the `opening_contract` switch.
//
// Three short blocks and one button: what the assistant is, what it will not
// do, and when a person steps in. It sits beside the consent screen and does
// not replace or change it. The words live in shared/participantWording.ts;
// the acknowledgement is recorded by the server with its time and the wording
// version (services/openingContract.service.ts).
//
// The same screen is opened again from the "How this works" link: then it has
// a Close button and records nothing.
//
// Layout follows the mobile-audit conventions (docs/mobile-audit/README.md):
// a bottom sheet on phones, a centred dialog from sm up, 44px tap targets.
// Each block has its own icon and heading so the three can be told apart at a
// glance and said back afterwards.
import { useEffect, useRef } from 'react';
import { Cpu, Slash, Users } from 'react-feather';
import { OPENING_CONTRACT, type ContractBlock } from '../../../shared/participantWording';

interface OpeningContractScreenProps {
  /** `first`: before the first session, with the acknowledge button.
   *  `reread`: opened from the link, with Close. Null: not shown. */
  mode: 'first' | 'reread' | null;
  /** The acknowledgement is being recorded. */
  busy?: boolean;
  onAcknowledge: () => void;
  onClose: () => void;
}

const BLOCK_STYLE: Record<ContractBlock['id'], { icon: typeof Cpu; tint: string; ink: string }> = {
  what_this_is: { icon: Cpu, tint: 'bg-blue-50', ink: 'text-blue-700' },
  what_it_will_not_do: { icon: Slash, tint: 'bg-gray-100', ink: 'text-gray-700' },
  when_a_person_steps_in: { icon: Users, tint: 'bg-emerald-50', ink: 'text-emerald-700' },
};

export default function OpeningContractScreen({
  mode,
  busy = false,
  onAcknowledge,
  onClose,
}: OpeningContractScreenProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (mode) dialogRef.current?.focus();
  }, [mode]);

  if (!mode) return null;
  const first = mode === 'first';

  return (
    <>
      <div className="fixed inset-0 bg-black bg-opacity-50 z-40" aria-hidden="true" />
      <div
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="opening-contract-title"
        aria-describedby="opening-contract-intro"
        onKeyDown={(e) => {
          // Re-reading can be dismissed with Escape; the first reading ends
          // with the button.
          if (!first && e.key === 'Escape') onClose();
        }}
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          className="bg-white rounded-t-2xl sm:rounded-lg shadow-xl max-w-lg w-full max-h-[92dvh] sm:max-h-[90vh] sheet-safe-bottom overflow-y-auto p-6 focus:outline-none"
          data-testid="opening-contract"
        >
          <h2 id="opening-contract-title" className="text-xl font-semibold text-gray-900 mb-1">
            {OPENING_CONTRACT.title}
          </h2>
          <p id="opening-contract-intro" className="text-sm text-gray-500 mb-4">
            {OPENING_CONTRACT.intro}
          </p>

          <ol className="space-y-3 mb-5 list-none p-0">
            {OPENING_CONTRACT.blocks.map((block, index) => {
              const style = BLOCK_STYLE[block.id];
              const Icon = style.icon;
              return (
                <li key={block.id} className={`rounded-xl p-4 ${style.tint}`} data-testid={`contract-${block.id}`}>
                  <h3 className={`flex items-center gap-2 text-base font-semibold mb-2 ${style.ink}`}>
                    <Icon size={18} aria-hidden="true" className="flex-shrink-0" />
                    <span>
                      {index + 1}. {block.heading}
                    </span>
                  </h3>
                  <ul className="space-y-1.5 text-sm text-gray-800">
                    {block.points.map((point) => (
                      <li key={point} className="flex gap-2">
                        <span aria-hidden="true">•</span>
                        <span>{point}</span>
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ol>

          {first ? (
            <>
              <button
                type="button"
                onClick={onAcknowledge}
                disabled={busy}
                aria-busy={busy}
                className="w-full min-h-[44px] px-4 py-3 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {busy ? OPENING_CONTRACT.acknowledging : OPENING_CONTRACT.acknowledge}
              </button>
              <p className="text-xs text-gray-500 mt-3 text-center">{OPENING_CONTRACT.footnote}</p>
            </>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="w-full min-h-[44px] px-4 py-3 text-sm font-medium text-gray-700 bg-gray-100 rounded-md hover:bg-gray-200"
            >
              {OPENING_CONTRACT.close}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

/** The link that opens the contract again. Rendered only while the switch is on. */
export function HowThisWorksLink({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="flex justify-center mb-1">
      <button
        type="button"
        onClick={onOpen}
        className="min-h-[44px] px-3 text-sm text-blue-700 underline hover:text-blue-900"
        data-testid="how-this-works-link"
      >
        {OPENING_CONTRACT.reopenLink}
      </button>
    </div>
  );
}
