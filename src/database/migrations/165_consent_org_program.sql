-- Migration 165: per-organization & welfare consent documents.
-- Date: 2027-01-01
--
-- 1. Widen consent_documents.audience to include 'welfare'.
-- 2. Add nullable organization_id so an agency can publish its own custom
--    consent text while falling back to the shared audience default when NULL.
-- 3. Seed a plain-language default 'welfare' consent document (18+ adult
--    service framing, no IRB research claims, clear crisis & mandatory
--    reporting disclosure).

BEGIN;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  FOR con_name IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.consent_documents'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%audience%'
  LOOP
    EXECUTE format('ALTER TABLE consent_documents DROP CONSTRAINT %I', con_name);
  END LOOP;

  ALTER TABLE consent_documents
    ADD CONSTRAINT consent_documents_audience_check
    CHECK (audience IN ('research', 'clinical', 'welfare'));
END $$;

ALTER TABLE consent_documents
  ADD COLUMN IF NOT EXISTS organization_id INTEGER
  REFERENCES organizations(org_id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_consent_documents_org_audience
  ON consent_documents (organization_id, audience, effective_at DESC);

INSERT INTO consent_documents (version, body, body_hash, effective_at, published_by, audience, organization_id)
VALUES (
  '2027-01-01.w1',
  $consent$## Before we begin

Please review and accept before starting your support session.

- **What this is.** This service provides an AI support assistant to help you navigate practical needs, resources, and next steps alongside your agency care team. It is **not** a licensed therapist, doctor, lawyer, or government benefits decision-maker, and it cannot diagnose conditions, provide medical or legal advice, or submit official applications on your behalf.
- **Eligibility.** This service is for adults aged 18 and older.
- **Recording and transcription.** What you say or write is transcribed so the assistant can respond and so your assigned care team can review summaries and follow up with you. Voice sessions may be recorded for safety review and service quality according to your agency's records policy.
- **Your support team.** Your assigned caseworker or care coordinator can review session summaries, agreed action steps, and safety alerts to help coordinate services for you.
- **Safety monitoring and mandatory reporting.** Conversations are automatically monitored for signs of an immediate safety concern or crisis. If the system detects that you or someone else may be in danger, it will display crisis resources (including the 988 Suicide & Crisis Lifeline and local support numbers) and alert your agency's support team. If you share information regarding ongoing abuse, neglect, or imminent risk of harm to yourself or others, agency staff may be required by law to report it to protect safety.
- **Data handling and voluntary use.** Using this assistant is voluntary; you may stop at any time without losing access to your human caseworker or agency services. Your information is stored securely and handled under your agency's privacy policy.

Please ask your caseworker or agency contact if you have any questions before accepting.$consent$,
  encode(sha256(convert_to($consent$## Before we begin

Please review and accept before starting your support session.

- **What this is.** This service provides an AI support assistant to help you navigate practical needs, resources, and next steps alongside your agency care team. It is **not** a licensed therapist, doctor, lawyer, or government benefits decision-maker, and it cannot diagnose conditions, provide medical or legal advice, or submit official applications on your behalf.
- **Eligibility.** This service is for adults aged 18 and older.
- **Recording and transcription.** What you say or write is transcribed so the assistant can respond and so your assigned care team can review summaries and follow up with you. Voice sessions may be recorded for safety review and service quality according to your agency's records policy.
- **Your support team.** Your assigned caseworker or care coordinator can review session summaries, agreed action steps, and safety alerts to help coordinate services for you.
- **Safety monitoring and mandatory reporting.** Conversations are automatically monitored for signs of an immediate safety concern or crisis. If the system detects that you or someone else may be in danger, it will display crisis resources (including the 988 Suicide & Crisis Lifeline and local support numbers) and alert your agency's support team. If you share information regarding ongoing abuse, neglect, or imminent risk of harm to yourself or others, agency staff may be required by law to report it to protect safety.
- **Data handling and voluntary use.** Using this assistant is voluntary; you may stop at any time without losing access to your human caseworker or agency services. Your information is stored securely and handled under your agency's privacy policy.

Please ask your caseworker or agency contact if you have any questions before accepting.$consent$, 'UTF8')), 'hex'),
  CURRENT_TIMESTAMP,
  'system-seed-165',
  'welfare',
  NULL
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
