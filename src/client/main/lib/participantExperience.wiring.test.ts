// App.tsx has no test harness of its own (no DOM in this suite), so the
// switch-off guarantee for the harness PRD's participant changes (P1-P3) is
// pinned in two halves:
//   - participantExperience.test.ts: with every switch off,
//     participantSurfaces() equals SURFACES_AS_BEFORE;
//   - here: App.tsx takes every switch-dependent decision from that value
//     and from nowhere else, and each new piece of UI is mounted only under
//     its surface.
// This file reads the source. If it fails after an edit to App.tsx, a switch
// is being consulted some other way: route it through participantSurfaces().
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const mainDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(mainDir, 'components', 'App.tsx'), 'utf8');
/** App.tsx without its comments. */
const code = app.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const count = (needle: string | RegExp) =>
  typeof needle === 'string' ? code.split(needle).length - 1 : (code.match(needle) ?? []).length;

describe('App.tsx reads the switches only through participantSurfaces()', () => {
  it('the flags state is handed to participantSurfaces and read nowhere else', () => {
    expect(count('participantSurfaces(experience, contractStatus)')).toBe(1);
    expect(count(/\bexperience\b/g)).toBe(2); // its useState and that one call
    expect(count(/\bflags\.(perceptionIndicator|honestEndings)\b/g)).toBe(0);
    // The one direct read: whether to fetch the contract's status at all.
    expect(count('flags.openingContract')).toBe(1);
  });

  it('P1: the contract gate and the re-read link are under their surfaces', () => {
    expect(code).toMatch(/if \(!surfaces\.openingContractGate\) \{\s*setIsCheckInOpen\(true\);\s*return;\s*\}/);
    expect(code).toMatch(/!isSessionActive && surfaces\.howThisWorksLink && \(\s*<HowThisWorksLink/);
    expect(count('<HowThisWorksLink')).toBe(1);
    // The screen is opened only by the gate and by that link.
    expect(count("setContractMode('first')")).toBe(1);
    expect(count("setContractMode('reread')")).toBe(1);
  });

  it('P2: the tracker runs only under its surface, and the indicator shows only what it returns', () => {
    expect(code).toMatch(/usePerception\(\{\s*enabled: surfaces\.perceptionIndicator,/);
    expect(count('usePerception(')).toBe(1);
    expect(count('<PerceptionIndicator snapshot={perception} />')).toBe(1);
    expect(count('<PerceptionIndicator')).toBe(1);
  });

  it('P3: the end header, the server lookup and the start-failed notice are under their surfaces', () => {
    expect(code).toMatch(/surfaces\.endingHeader \? \(\s*<SessionEndingHeader/);
    expect(count('<SessionEndingHeader')).toBe(1);
    // The server is asked how the session ended only with the switch on.
    expect(count('fetchSessionEnding(')).toBe(1);
    expect(code).toMatch(
      /const honest = surfacesRef\.current\.endingHeader;\s*if \(honest\) \{\s*ending = resolveEnding\(await fetchSessionEnding\(/,
    );
    // Every setStartFailed(true) sits behind the surface.
    const sets = code.match(/.*setStartFailed\(true\).*/g) ?? [];
    expect(sets.length).toBe(2);
    for (const line of sets) expect(line).toContain('surfacesRef.current.startFailedNotice');
  });

  it('P3: every end toast the screens replace goes through legacyEndToast, which shows it while the switch is off', () => {
    expect(code).toMatch(
      /const legacyEndToast = [^;]*\{\s*if \(surfacesRef\.current\.legacyEndToasts\) toast\[kind\]\(message\);\s*\};/,
    );
    for (const phrase of [
      'The connection to your session was lost',
      'Your session has been remotely ended by',
      'Your session time has ended',
      'Your session has ended due to time limit',
    ]) {
      const uses = code.split(phrase).length - 1;
      expect(uses, phrase).toBeGreaterThan(0);
      // None of them is a bare toast call any more.
      expect(code).not.toMatch(new RegExp(`toast\\.(error|warning)\\(\\s*[\`'"]?[^)]{0,40}${phrase}`));
    }
  });

  it('P3: the no-activity notice ends the session on screen only under its surface', () => {
    expect(code).toMatch(/return surfacesRef\.current\.endOnInactivitySweep && data\.reason === 'abandoned';/);
  });
});

describe('no camera', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
  }

  it('nothing in the participant app asks the browser for video', () => {
    for (const file of sources(mainDir)) {
      const text = readFileSync(file, 'utf8');
      for (const call of text.match(/getUserMedia\(\s*\{[\s\S]{0,400}?\}\s*\)/g) ?? []) {
        expect(call, file).not.toMatch(/\bvideo\s*:\s*(?!false)/);
      }
      expect(text, file).not.toMatch(/getDisplayMedia\(/);
    }
  });

  it('the perception code opens no media at all', () => {
    for (const name of ['lib/perception.ts', 'components/PerceptionIndicator.tsx']) {
      const text = readFileSync(join(mainDir, name), 'utf8').replace(/\/\/.*$/gm, '');
      expect(text).not.toMatch(/getUserMedia|enumerateDevices/);
    }
  });
});
