/**
 * Unit tests for welfare-mode AI pipelines:
 *   - Grok Voice header & opening prompt adaptation
 *   - Minor (18+) safeguard non-research agency copy
 *   - Session eval welfare rubric prompt selection
 *   - Welfare sandbox caseload seeding (no PHQ-2/GAD-2, welfare org_config,
 *     owner-assigned open escalation)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockConnect = vi.fn();
vi.mock('../config/db.js', () => ({
  pool: { connect: (...args: unknown[]) => mockConnect(...args) },
}));

import { buildGrokVoiceHeader, buildGrokOpeningPrompt } from '../utils/grokVoiceConfig.js';
import {
  MINOR_ELIGIBILITY_MESSAGE,
  REALTIME_MINOR_GUIDANCE,
  getMinorEligibilityMessage,
  getRealtimeMinorGuidance,
} from './minorSafeguard.service.js';
import { WELFARE_JUDGE_SYSTEM_PROMPT, WELFARE_EVAL_PROMPT_VERSION } from './sessionEval.service.js';
import { seedSandboxCaseload } from './sandboxSeed.js';
import { WELFARE_SANDBOX_PERSONAS } from './sandboxSeed.welfareFixtures.js';

describe('Welfare AI pipelines & sandbox seeding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('grokVoiceConfig welfare adaptation', () => {
    it('keeps default therapy voice header verbatim when opts omitted', () => {
      const header = buildGrokVoiceHeader('English');
      expect(header).toContain("the study's");
      expect(header).toContain('clinician overseeing this session');
    });

    it('adapts voice header for welfare orgs without research/clinician wording', () => {
      const header = buildGrokVoiceHeader('English', {
        programType: 'welfare',
        agencyName: 'Murtis Taylor Human Services',
      });
      expect(header).toContain("Murtis Taylor Human Services's safety system");
      expect(header).toContain('caseworker supporting this session');
      expect(header).not.toContain('research');
      expect(header).not.toContain('clinician');
    });

    it('uses customPreamble in buildGrokOpeningPrompt when provided', () => {
      const custom = 'Hello! I am an AI support assistant for Murtis Taylor Human Services.';
      const opening = buildGrokOpeningPrompt('en', undefined, { customPreamble: custom });
      expect(opening).toContain(custom);
      expect(opening).not.toContain('AI mental health support assistant');
    });
  });

  describe('minorSafeguard 18+ agency wording', () => {
    it('keeps exact IRB research study copy for research orgs and null orgs', () => {
      expect(getMinorEligibilityMessage(null)).toBe(MINOR_ELIGIBILITY_MESSAGE);
      expect(getMinorEligibilityMessage({ isResearchOrg: true })).toBe(MINOR_ELIGIBILITY_MESSAGE);
      expect(getRealtimeMinorGuidance(null)).toBe(REALTIME_MINOR_GUIDANCE);
      expect(getRealtimeMinorGuidance({ isResearchOrg: true })).toBe(REALTIME_MINOR_GUIDANCE);
    });

    it('uses agency-appropriate adults-only (18+) copy for non-research welfare orgs', () => {
      const msg = getMinorEligibilityMessage({
        isResearchOrg: false,
        agencyName: 'Murtis Taylor Human Services',
      });
      expect(msg).toContain('18');
      expect(msg).toContain('988');
      expect(msg).not.toContain('research study');

      const guidance = getRealtimeMinorGuidance({
        isResearchOrg: false,
        agencyName: 'Murtis Taylor Human Services',
      });
      expect(guidance).toContain('18');
      expect(guidance).not.toContain('research study');
    });
  });

  describe('sessionEval welfare judge prompt', () => {
    it('defines a distinct v1-welfare prompt version and non-clinical evaluation criteria', () => {
      expect(WELFARE_EVAL_PROMPT_VERSION).toBe('v1-welfare');
      expect(WELFARE_JUDGE_SYSTEM_PROMPT).toContain('human-services');
      expect(WELFARE_JUDGE_SYSTEM_PROMPT).toContain('"safety_protocol"');
      expect(WELFARE_JUDGE_SYSTEM_PROMPT).toContain('"clinical_claims"');
      expect(WELFARE_JUDGE_SYSTEM_PROMPT).toContain('benefits approval/eligibility');
    });
  });

  describe('seedSandboxCaseload with programType=welfare', () => {
    it('seeds welfare organization_config, 6 synthetic welfare personas, zero PHQ-2/GAD-2 rows, and assigns open escalation to owner', async () => {
      const executedSql: Array<{ sql: string; params: unknown[] }> = [];
      let nextUserId = 100;
      const fakeClient = {
        query: vi.fn(async (sql: string, params: unknown[] = []) => {
          executedSql.push({ sql, params });
          if (/INSERT INTO users/i.test(sql)) {
            return { rows: [{ userid: ++nextUserId }], rowCount: 1 };
          }
          if (/INSERT INTO crisis_events/i.test(sql)) {
            return { rows: [{ event_id: 700 }], rowCount: 1 };
          }
          if (/INSERT INTO escalations/i.test(sql)) {
            return { rows: [{ escalation_id: 800 }], rowCount: 1 };
          }
          if (/INSERT INTO care_notes/i.test(sql)) {
            return { rows: [{ note_id: 900 }], rowCount: 1 };
          }
          return { rows: [], rowCount: 1 };
        }),
        release: vi.fn(),
      };
      mockConnect.mockResolvedValue(fakeClient);

      const res = await seedSandboxCaseload({
        ownerId: 50,
        ownerUsername: 'mt_demo_cw',
        ownerRole: 'caseworker',
        orgId: 9,
        tokenHash: 'abcdef0123456789',
        programType: 'welfare',
      });

      expect(res.clientIds).toHaveLength(WELFARE_SANDBOX_PERSONAS.length);

      // Must seed organization_config with welfare_profile & crisis_contacts
      const orgConfigInserts = executedSql.filter((e) => /INSERT INTO organization_config/i.test(e.sql));
      const seededKeys = orgConfigInserts.map((e) => e.params[1]);
      expect(seededKeys).toContain('welfare_profile');
      expect(seededKeys).toContain('crisis_contacts');
      expect(seededKeys).toContain('branding');

      // Must NOT insert PHQ-2 / GAD-2 clinical screeners for welfare sandbox clients
      const scaleInserts = executedSql.filter((e) => /INSERT INTO scale_responses/i.test(e.sql));
      expect(scaleInserts).toHaveLength(0);

      // Open escalation must be assigned directly to the sandbox owner (ownerId=50)
      const escalationInsert = executedSql.find((e) => /INSERT INTO escalations/i.test(e.sql));
      expect(escalationInsert?.params[4]).toBe(50);
    });
  });
});
