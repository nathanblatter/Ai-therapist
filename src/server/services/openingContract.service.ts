// The opening contract's acknowledgement record (harness PRD P1).
//
// The "How this works" screen (wording: shared/participantWording.ts) is shown
// once per participant, before their first session, and acknowledged with one
// button. The acknowledgement is recorded on the server with its time, the
// wording version and a hash of the exact text, so the record says which
// contract text a participant saw. Changing the wording changes the version,
// and everyone is shown the new text once.
//
// Two places hold it, like consent (routes/public/consent.routes.ts):
//   - the browser's express-session, which is all an anonymous participant
//     has, and what stops the screen from showing twice in one sitting;
//   - opening_contract_acknowledgements (migration 144), the durable record,
//     which also lets a signed-in participant on a new device skip the screen.
//
// It sits beside consent and gates nothing on the server: consent stays the
// only server-side gate on starting a session. If the durable write fails (or
// migration 144 is not applied) the participant is not held up: the
// acknowledgement stays on their browser session, `recorded` is false, and
// they are asked again on a later visit, when it can be recorded.
import { createLogger } from '../utils/logger.js';
import { sha256Hex } from '../utils/crypto.js';
import { getOpeningContractAck, insertOpeningContractAck, isMissingTable } from '../db/openingContract.queries.js';
import { OPENING_CONTRACT_VERSION, openingContractText } from '../../shared/participantWording.js';

const log = createLogger('openingContract');

/** sha256 of the exact text a participant is asked to acknowledge. */
export function openingContractBodyHash(): string {
  return sha256Hex(openingContractText());
}

/** The fields kept on the browser's express-session. */
export interface OpeningContractSessionState {
  userId?: number;
  openingContractVersion?: string;
  openingContractAckAt?: string;
}

export interface OpeningContractStatus {
  version: string;
  acknowledged: boolean;
  acknowledgedAt: string | null;
}

/**
 * Has this participant acknowledged the current wording? Promotes a durable
 * acknowledgement onto a fresh browser session (a new device). Never throws:
 * a failed lookup answers from the browser session alone, which can only
 * mean the screen is shown once more.
 */
export async function getOpeningContractStatus(session: OpeningContractSessionState): Promise<OpeningContractStatus> {
  if (session.openingContractVersion !== OPENING_CONTRACT_VERSION && session.userId) {
    try {
      const ack = await getOpeningContractAck(session.userId, OPENING_CONTRACT_VERSION);
      if (ack) {
        session.openingContractVersion = ack.contract_version;
        session.openingContractAckAt =
          ack.acknowledged_at instanceof Date ? ack.acknowledged_at.toISOString() : String(ack.acknowledged_at);
      }
    } catch (err) {
      if (!isMissingTable(err)) log.warn({ err }, 'could not read the opening contract acknowledgement');
    }
  }
  const acknowledged = session.openingContractVersion === OPENING_CONTRACT_VERSION;
  return {
    version: OPENING_CONTRACT_VERSION,
    acknowledged,
    acknowledgedAt: acknowledged ? (session.openingContractAckAt ?? null) : null,
  };
}

export type AcknowledgeResult =
  /** The browser showed a different wording than the current one. */
  | { ok: false; reason: 'stale_version'; currentVersion: string }
  | { ok: true; version: string; acknowledgedAt: string; recorded: boolean };

/** Record an acknowledgement of `version`. Never throws. */
export async function acknowledgeOpeningContract(
  session: OpeningContractSessionState,
  version: unknown,
): Promise<AcknowledgeResult> {
  if (version !== OPENING_CONTRACT_VERSION) {
    return { ok: false, reason: 'stale_version', currentVersion: OPENING_CONTRACT_VERSION };
  }
  let acknowledgedAt = new Date().toISOString();
  let recorded = false;
  try {
    const row = await insertOpeningContractAck({
      userId: session.userId ?? null,
      contractVersion: OPENING_CONTRACT_VERSION,
      bodyHash: openingContractBodyHash(),
    });
    recorded = true;
    if (row?.acknowledged_at instanceof Date) acknowledgedAt = row.acknowledged_at.toISOString();
  } catch (err) {
    if (isMissingTable(err)) {
      log.warn('opening_contract_acknowledgements does not exist (migration 144 not applied): not recorded durably');
    } else {
      log.error({ err }, 'could not record an opening contract acknowledgement');
    }
  }
  session.openingContractVersion = OPENING_CONTRACT_VERSION;
  session.openingContractAckAt = acknowledgedAt;
  return { ok: true, version: OPENING_CONTRACT_VERSION, acknowledgedAt, recorded };
}
