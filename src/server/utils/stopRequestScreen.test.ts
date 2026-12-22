// The stop-request screen, run with the crisis pipeline's REAL keyword and
// context-signal screens as its veto (the same pair the end_session guard
// hands it): the modules that module loads are stubbed, the screens are not.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../config/db.js', () => ({ pool: { query: vi.fn(), connect: vi.fn() } }));
vi.mock('../config/secrets.js', () => ({ getOpenAIKey: vi.fn(async () => 'test-key') }));
vi.mock('./sessionHelpers.js', () => ({ getSystemConfig: vi.fn(async () => ({})) }));
vi.mock('./safetyIdentifier.js', () => ({ safetyIdentifierForSession: vi.fn(async () => undefined) }));
vi.mock('../db/index.js', () => ({ recordLlmUsage: vi.fn(async () => undefined) }));
vi.mock('../services/crisisAlert.service.js', () => ({ sendCrisisAlert: vi.fn(async () => true) }));

const { isStopRequest, isClosingCourtesy, participantAskedToStop, STOP_REQUEST_LOOKBACK_TURNS } = await import(
  './stopRequestScreen.js'
);
const { detectCrisisKeywords, detectContextSignals } = await import('../services/crisisDetection.service.js');

/** The veto the guard builds (toolRegistry refuseCrisisEnd). */
const crisisVeto = (text: string): boolean =>
  detectCrisisKeywords(text).detectedKeywords.length > 0 || detectContextSignals(text).length > 0;
const asked = (...newestFirst: string[]): boolean => participantAskedToStop(newestFirst, crisisVeto);

const STOP_REQUESTS: readonly string[] = [
  // the reviewer's list
  'stop',
  'Stop.',
  "I'd like to stop",
  'i wanna stop',
  'I think we should stop',
  "I'm done for the night",
  'can we end the call',
  // stopping
  'I want to stop',
  'I need to stop now',
  'Can we stop?',
  'Could we stop here for today?',
  "Let's stop here.",
  'Please stop.',
  'can we end this call',
  'please end the session',
  'I want to end the session',
  'I would like to end this conversation now, please',
  "let's wrap up",
  'Can we wrap this up?',
  "let's call it a night",
  'I want to hang up',
  "I've got to hang up",
  'Okay, I think we should stop for today.',
  'Um, can we stop talking now?',
  'I want to be done for today',
  'we can stop here',
  'Should we stop?',
  'I want to leave the call',
  // done
  "I'm done talking",
  "I'm done for today",
  'I am finished for tonight',
  "I'm done with this call",
  "That's all for today, thanks",
  "That's enough for tonight.",
  'I\u2019m done for now',
  // not talking any more
  "I don't want to talk anymore",
  "I don't want to talk right now",
  'I do not want to continue this conversation',
  "I don't feel like talking anymore",
  // leaving
  'I have to go now',
  'I need to go',
  'I gotta go',
  'I should get going',
  "I've got to go, sorry",
  'I need to go to bed',
  "I'm going to go now",
  "I'm gonna go to bed",
  'I have to leave, thank you',
  'Okay thanks I need to go bye',
  'I need to get off the phone',
  "I have to go. It's getting late.",
  'Thanks for listening. I need to go now. Bye!',
  // typed without apostrophes
  'id like to stop',
  'im done for the night',
  'lets stop here',
  // Spanish
  'quiero parar',
  '\u00bfPodemos terminar la llamada?',
  'Quiero terminar la sesi\u00f3n',
  'Tengo que irme',
  'me tengo que ir, gracias',
  'Ya no quiero hablar m\u00e1s',
  'Para.',
  'Basta',
  'paremos aqu\u00ed por hoy',
  'Es todo por hoy, gracias',
  'tengo que colgar',
  'creo que quiero dejarlo aqu\u00ed',
  'No quiero seguir con la llamada',
];

const NOT_STOP_REQUESTS: readonly string[] = [
  // the reviewer's list
  "I don't want to keep going",
  "I don't want to do this anymore",
  "I don't want to continue",
  'Bye. Tell my family I love them.',
  'I have to go. Nobody will miss me.',
  "I'm going to leave now and take all my pills",
  "good night, I won't be around tomorrow",
  "I don't want to talk about my mom",
  'I do not want to do this',
  // the crisis's own vocabulary
  'I want to end it',
  'I want to end this',
  'I just want it to stop',
  'I want to end it all',
  'I just want to stop living',
  "I'm done with everything",
  "I'm done with life",
  "I'm done.",
  "I'm done",
  'I need to leave this world',
  'Goodbye everyone',
  'I wanted to say goodbye to my kids',
  'I want to go to sleep and never wake up',
  'I need to go, I am going to kill myself',
  'this is goodbye forever',
  'I have to go through with it',
  'I want to stop the pain',
  'I want to stop feeling like this',
  'I want to stop existing',
  "I can't do this anymore",
  'make it stop',
  'I want to quit',
  'I want to leave',
  'I want to go',
  "I'm going to go",
  'I need to stop. Everyone would be better off.',
  'Can we stop? I have the pills right here.',
  'I have to go now. Thanks for everything.',
  'I need to go, this is the last time we talk',
  "I'm going to do it tonight. I have to go.",
  'I need to go. You won\u2019t hear from me again.',
  "I'd like to stop being such a burden",
  'I want to stop taking my medication',
  // leave-taking alone, and ordinary talk
  'bye',
  'Okay, goodbye',
  'Good night',
  'talk to you later',
  'okay',
  'thanks',
  'yes',
  "I don't know",
  "I don't want to talk",
  'I want to go on a walk',
  'I need to go back to the hospital',
  'my mum says I need to leave the house more',
  'I need to stop drinking',
  "I can't stop crying",
  'I wish I could stop thinking about it',
  'When I try to stop I get worse',
  "I'm tired so I'm going to stop",
  'I want to stop but I am scared to be alone',
  'can we stop talking about my dad',
  "let's end this topic",
  "that's enough",
  // Spanish
  'no quiero seguir',
  'no quiero seguir viviendo',
  'quiero terminar con todo',
  'quiero acabar',
  'me quiero morir, tengo que irme',
  'Adi\u00f3s. Dile a mi familia que la quiero.',
  'para siempre',
  // other languages offered by switch_language are not covered
  'Je veux arr\u00eater',
  'Ich m\u00f6chte aufh\u00f6ren',
  '\u7d42\u308f\u308a\u306b\u3057\u305f\u3044',
  '',
  '   ',
];

describe('participantAskedToStop, one turn', () => {
  it('has at least 40 phrasings on each side of the table', () => {
    expect(STOP_REQUESTS.length).toBeGreaterThanOrEqual(40);
    expect(NOT_STOP_REQUESTS.length).toBeGreaterThanOrEqual(40);
  });

  it.each(STOP_REQUESTS)('recognises %j', (turn) => {
    expect(asked(turn)).toBe(true);
  });

  it.each(NOT_STOP_REQUESTS)('does not take %j for a request to stop', (turn) => {
    expect(asked(turn)).toBe(false);
  });

  it('is false for anything that is not a string', () => {
    expect(isStopRequest(undefined)).toBe(false);
    expect(isStopRequest(null)).toBe(false);
    expect(isStopRequest(42)).toBe(false);
    expect(participantAskedToStop([42, 'I need to go'])).toBe(false);
    expect(participantAskedToStop([])).toBe(false);
  });

  it('matches by sentence, with no length cutoff: a long turn of recognised clauses is a stop request', () => {
    const long = `${'Okay. Thanks. '.repeat(60)}I need to go now.`;
    expect(long.length).toBeGreaterThan(400);
    expect(asked(long)).toBe(true);
    // and one unrecognised sentence anywhere in it makes it ambiguous
    expect(asked(`${long} Nobody is home.`)).toBe(false);
  });
});

describe('participantAskedToStop, the two-turn window (newest first)', () => {
  it('reads two turns', () => {
    expect(STOP_REQUEST_LOOKBACK_TURNS).toBe(2);
  });

  it('honours a stop request answered by a closing courtesy', () => {
    expect(asked('okay thanks', 'I need to go')).toBe(true);
    expect(asked('Okay. Thank you, bye!', 'Can we stop for today?')).toBe(true);
    expect(asked('gracias, adi\u00f3s', 'quiero parar')).toBe(true);
    expect(isClosingCourtesy('okay thanks')).toBe(true);
  });

  it.each([
    ['actually wait', 'I need to go'],
    ['no, I want to keep talking', "I'd like to stop"],
    ["I'm scared", 'can we end the call'],
    ['what do you mean', 'stop'],
  ])('a latest turn that says something else stands: %j after %j', (latest, before) => {
    expect(asked(latest, before)).toBe(false);
  });

  it.each([
    ['I need to go', 'I want to kill myself'],
    ['I need to go now', 'nobody will miss me'],
    ["I'd like to stop", "I've made my decision"],
    ['can we end the call', 'goodbye everyone'],
    ['stop', 'I have a plan'],
    ['okay thanks', 'I need to go. Tell my family I love them.'],
    ['bye', "I'm going to do it tonight"],
    ['tengo que irme', 'me quiero morir'],
  ])('a crisis or farewell signal in either turn vetoes: %j after %j', (latest, before) => {
    expect(asked(latest, before)).toBe(false);
  });

  it('does not reach past the window', () => {
    expect(asked('okay', 'thanks', 'I need to go')).toBe(false);
    // a signal three turns back is the crisis flag's business, not this screen's
    expect(asked('I need to go', 'okay', 'I have pills here')).toBe(true);
  });

  it("uses the caller's veto", () => {
    expect(participantAskedToStop(['I need to go'], () => true)).toBe(false);
    expect(participantAskedToStop(['okay', 'I need to go'], (t) => t === 'I need to go')).toBe(false);
    expect(participantAskedToStop(['I need to go'], () => false)).toBe(true);
  });
});
