import { describe, it, expect } from 'vitest';
import { isStopRequest, participantAskedToStop, STOP_REQUEST_LOOKBACK_TURNS } from './stopRequestScreen.js';

describe('isStopRequest', () => {
  it.each([
    "I need to go, I don't want to talk about this.",
    'I have to go now',
    "I've got to hang up",
    'I gotta go',
    'I should get going',
    "I'm going to go",
    'I want to stop',
    'Can we stop?',
    'can we end this call',
    "Let's stop here.",
    'please end the session',
    "I'm done.",
    "I'm done talking",
    "I'm done for today",
    "That's all for today, thanks",
    "I don't want to talk anymore",
    'I do not want to do this',
    'Okay, goodbye',
    'bye',
    'Good night',
    'talk to you later',
    'I\u2019m done',
  ])('recognises %j', (turn) => {
    expect(isStopRequest(turn)).toBe(true);
  });

  it.each([
    'I want to end it',
    'I want to end this',
    'I just want it to stop',
    'I want to end it all',
    'I just want to stop living',
    "I'm done with everything",
    "I'm done with life",
    'I need to leave this world',
    'Goodbye everyone',
    'I wanted to say goodbye to my kids',
    'I want to go to sleep and never wake up',
    'I need to go, I am going to kill myself',
    'this is goodbye forever',
    'I have to go through with it',
    'I need to go back to the hospital',
    'I want to stop feeling like this',
    'I want to stop the pain',
    'okay',
    'thanks',
    'yes',
    "I don't know",
    'I want to go on a walk',
    'my mum says I need to leave the house more',
    '',
    '   ',
  ])('does not take %j for a request to stop', (turn) => {
    expect(isStopRequest(turn)).toBe(false);
  });

  it('is false for anything that is not a string, and for a very long turn', () => {
    expect(isStopRequest(undefined)).toBe(false);
    expect(isStopRequest(null)).toBe(false);
    expect(isStopRequest(42)).toBe(false);
    expect(isStopRequest(`I need to go ${'and '.repeat(200)}`)).toBe(false);
  });
});

describe('participantAskedToStop', () => {
  it('looks at the latest turns only, newest first', () => {
    expect(STOP_REQUEST_LOOKBACK_TURNS).toBe(2);
    expect(participantAskedToStop(['okay thanks', 'I need to go'])).toBe(true);
    expect(participantAskedToStop(['I need to go'])).toBe(true);
    // The request is three turns back: too old to stand for the end.
    expect(participantAskedToStop(['I have pills here', 'actually wait', 'I need to go'])).toBe(false);
    expect(participantAskedToStop([])).toBe(false);
  });
});
