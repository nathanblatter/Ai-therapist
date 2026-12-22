// The participant wording added by the harness PRD (P1-P3): what every line
// must keep true, and that the contract's version moves with its text.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  ENDING_PAUSED,
  ENDING_REASON_LINES,
  ENDING_SAFETY,
  ENDING_SAVED_LINES,
  OPENING_CONTRACT,
  OPENING_CONTRACT_VERSION,
  PERCEPTION_LABELS,
  START_FAILED_NOTICE,
  endingScreenWording,
  listParticipantWording,
  openingContractText,
} from './participantWording';
import { END_CATEGORIES, END_REASONS, type EndingFacts } from './sessionEnding';

const allStrings = () => listParticipantWording().flatMap((g) => g.strings);

const FACTS: EndingFacts[] = [
  { teamAlerted: 'yes', saved: 'yes' },
  { teamAlerted: 'no', saved: 'nothing' },
  { teamAlerted: 'unknown', saved: 'unknown' },
];

describe('every string', () => {
  it('is listed, non-empty and unique within its group', () => {
    const groups = listParticipantWording();
    expect(groups.map((g) => g.group.slice(0, 2))).toEqual(['P1', 'P2', 'P3']);
    for (const group of groups) {
      expect(group.strings.length).toBeGreaterThan(0);
      for (const s of group.strings) expect(s.trim()).toBe(s);
      expect(new Set(group.strings).size).toBe(group.strings.length);
    }
  });

  it('the list holds every string the screens can show', () => {
    const listed = new Set(allStrings());
    const shown: string[] = [
      ...openingContractText().split('\n'),
      OPENING_CONTRACT.acknowledging,
      OPENING_CONTRACT.close,
      OPENING_CONTRACT.reopenLink,
      ...Object.values(PERCEPTION_LABELS).flatMap((l) => [l.short, l.full]),
      ...Object.values(START_FAILED_NOTICE),
    ];
    for (const category of END_CATEGORIES) {
      for (const reason of END_REASONS) {
        for (const facts of FACTS) {
          const w = endingScreenWording(category, reason, facts);
          shown.push(w.title, ...w.lines);
        }
      }
    }
    for (const s of shown) expect(listed.has(s), s).toBe(true);
  });

  it('has no emoji (project rule) and no em dash', () => {
    for (const s of allStrings()) {
      expect(/\p{Extended_Pictographic}/u.test(s), s).toBe(false);
      expect(s.includes('\u2014'), s).toBe(false);
    }
  });

  it('stays short enough to scan', () => {
    for (const s of allStrings()) expect(s.length, s).toBeLessThanOrEqual(220);
  });

  it('never calls the conversation private, secret-keeping or anonymous, and never promises a reply', () => {
    for (const s of allStrings()) {
      expect(s, s).not.toMatch(/\b(confidential|anonymous|private)\b/i);
      expect(s, s).not.toMatch(/\bwill (call|contact|reach out to|reply to|respond to) you\b/i);
      expect(s, s).not.toMatch(/\b(within|in) \d+ (seconds|minutes|hours)\b/i);
      expect(s, s).not.toMatch(/\b(right away|immediately|shortly|soon be)\b/i);
    }
  });
});

describe('P1 the opening contract', () => {
  it('is three blocks, in the order the PRD gives, each short', () => {
    expect(OPENING_CONTRACT.blocks.map((b) => b.id)).toEqual([
      'what_this_is',
      'what_it_will_not_do',
      'when_a_person_steps_in',
    ]);
    for (const block of OPENING_CONTRACT.blocks) {
      expect(block.points.length).toBeGreaterThanOrEqual(3);
      expect(block.points.length).toBeLessThanOrEqual(4);
    }
  });

  it('says it is an AI, not a therapist and not an emergency service (as the consent form does)', () => {
    const text = OPENING_CONTRACT.blocks[0].points.join(' ');
    expect(text).toMatch(/an AI/);
    expect(text).toMatch(/not a person/);
    expect(text).toMatch(/not a therapist/);
    expect(text).toMatch(/not an emergency service/);
  });

  it('says a person MAY make contact and that neither that nor a time is promised', () => {
    const text = OPENING_CONTRACT.blocks[2].points.join(' ');
    expect(text).toMatch(/alerts the study team/);
    expect(text).toMatch(/may contact you/);
    expect(text).toMatch(/cannot promise that they will, or how soon/);
    // And how to reach a person without waiting for one.
    expect(text).toMatch(/988/);
    expect(text).toMatch(/741741/);
    expect(text).toMatch(/911/);
  });

  it('the wording version moves with the text: change one, change both here', () => {
    // An acknowledgement stores this version and this hash. If this test
    // fails you changed the contract text: bump OPENING_CONTRACT_VERSION (so
    // participants are shown the new text once) and update both values.
    expect({
      version: OPENING_CONTRACT_VERSION,
      sha256: createHash('sha256').update(openingContractText(), 'utf8').digest('hex'),
    }).toEqual({
      version: '2026-12-22',
      sha256: '966c38d0494fa01ca6271bb31b644a93cb66e13c6eb4c0f5185c67502137c94a',
    });
  });
});

describe('P2 the indicator never words "not known" as off', () => {
  it('unknown and reconnecting say "not confirmed" and never "off", "muted" or "cannot hear"', () => {
    for (const key of ['mic_unknown', 'mic_reconnecting', 'camera_unknown'] as const) {
      const { short, full } = PERCEPTION_LABELS[key];
      expect(short).toMatch(/not confirmed/);
      for (const s of [short, full]) {
        expect(s).not.toMatch(/\boff\b/i);
        expect(s).not.toMatch(/muted/i);
        expect(s).not.toMatch(/cannot (hear|see) you/i);
      }
    }
    expect(PERCEPTION_LABELS.mic_unknown.full).toMatch(/Treat it as on/);
  });

  it('every state has its own words (not told apart by colour)', () => {
    const fulls = Object.values(PERCEPTION_LABELS).map((l) => l.full);
    expect(new Set(fulls).size).toBe(fulls.length);
  });
});

describe('P3 the end screens', () => {
  it('there are exactly three, and every reason has its own sentence', () => {
    const screens = new Set<string>();
    for (const category of END_CATEGORIES) {
      for (const reason of END_REASONS) screens.add(endingScreenWording(category, reason, FACTS[0]).screen);
    }
    expect([...screens].sort()).toEqual(['finished', 'paused', 'safety']);
    for (const reason of END_REASONS) expect(ENDING_REASON_LINES[reason].length).toBeGreaterThan(10);
  });

  it('none of them is the generic "ended unexpectedly"', () => {
    for (const s of allStrings()) {
      expect(s).not.toMatch(/unexpected/i);
      expect(s).not.toMatch(/something went wrong\.?$/i);
    }
  });

  it('safety: says the team was alerted ONLY when the server confirmed a delivered alert', () => {
    for (const reason of END_REASONS) {
      const yes = endingScreenWording('handed_to_person', reason, { teamAlerted: 'yes', saved: 'yes' });
      expect(yes.title).toBe(ENDING_SAFETY.titleAlerted);
      expect(yes.lines).toContain(ENDING_SAFETY.alerted);

      for (const teamAlerted of ['no', 'unknown'] as const) {
        const w = endingScreenWording('handed_to_person', reason, { teamAlerted, saved: 'yes' });
        const all = [w.title, ...w.lines].join(' ');
        expect(w.title).toBe(ENDING_SAFETY.titleNotConfirmed);
        expect(w.lines).toContain(ENDING_SAFETY.notConfirmed);
        expect(all).not.toMatch(/has been alerted|sent an alert|was alerted|has been notified/i);
        expect(all).toMatch(/cannot confirm/);
      }
    }
  });

  it('safety: always shows how to reach a person now, and never promises one will reply', () => {
    for (const facts of FACTS) {
      const w = endingScreenWording('handed_to_person', 'participant_ended', facts);
      expect(w.showCrisisLines).toBe(true);
      expect(w.lines).toContain(ENDING_SAFETY.notAlone);
    }
    expect(ENDING_SAFETY.alerted).toMatch(/may contact you/);
    expect(ENDING_SAFETY.alerted).toMatch(/cannot promise that they will, or how soon/);
  });

  it('paused: technical, not the participant\u2019s doing, what was saved, how to continue', () => {
    for (const reason of ['connection_lost', 'vendor_closed', 'monitoring_lost', 'server_error'] as const) {
      for (const facts of FACTS) {
        const w = endingScreenWording('paused_our_side', reason, facts);
        expect(w.title).toMatch(/technical problem/);
        expect(w.lines[0]).toBe(ENDING_REASON_LINES[reason]);
        expect(w.lines).toContain(ENDING_PAUSED.notYou);
        expect(w.lines).toContain(ENDING_SAVED_LINES[facts.saved]);
        expect(w.lines).toContain(ENDING_PAUSED.howToContinue);
        expect(w.showCrisisLines).toBe(true);
      }
    }
  });

  it('paused: "saved" is only claimed when the server counted saved messages', () => {
    expect(ENDING_SAVED_LINES.yes).toMatch(/was saved/);
    expect(ENDING_SAVED_LINES.nothing).not.toMatch(/was saved/);
    expect(ENDING_SAVED_LINES.unknown).toMatch(/could not check/);
  });

  it('a dropped connection is not blamed on either side', () => {
    expect(ENDING_REASON_LINES.connection_lost).not.toMatch(/\bour\b|\byour\b/i);
  });

  it('finished: thanks only a session that is known to have finished', () => {
    expect(endingScreenWording('finished', 'participant_ended', FACTS[0]).lines).toEqual([
      'You ended this session.',
      'Thank you for taking this time for yourself.',
    ]);
    // Nobody could classify it: say it ended, and nothing else.
    expect(endingScreenWording('unknown', 'not_recorded', FACTS[2])).toEqual({
      screen: 'finished',
      title: 'Session finished',
      lines: ['This session has ended.'],
      showCrisisLines: false,
    });
  });
});
