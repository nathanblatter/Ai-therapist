// Socket event names for the crisis-resource card that the server and the
// participant app must agree on.

/**
 * Opens the crisis card on a MEDIUM turn of a voice call, and does nothing
 * else (harness PRD P5, ai-therapist-495). Deliberately not
 * `session:crisis-emergency`, which on voice is also read by the opening
 * watch and the speaker counters. Server: services/crisisResources.ts
 * emitVoiceMediumResources. Client: main/lib/mediumCrisisCard.ts.
 */
export const VOICE_MEDIUM_RESOURCES_EVENT = 'session:crisis-resources';
