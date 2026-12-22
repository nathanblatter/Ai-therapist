// What can be drawn over the crisis card (harness PRD wave 3, audit rows 1 and
// 2). A source test: vitest has no DOM here, and the rule is about the
// stacking classes every participant overlay is written with.
//
// The rule, with system_config.crisis_card_redelivery ON (the card raised):
//   every full-screen participant overlay is either BELOW the raised card, or
//   carries the crisis numbers itself (a `data-crisis-numbers` marker).
// With it OFF the card is drawn exactly where main draws it (z-40 backdrop,
// z-50 panel); an overlay above it is then a card that is NOT on screen, which
// the browser does not confirm, so staff are told (lib/crisisCardDelivery.ts).
//
// A new overlay written above the card without the numbers fails here.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CRISIS_CARD_RAISED_BACKDROP_Z, CRISIS_CARD_RAISED_Z } from './ToolOverlays';
import { CARD_SURFACES, CRISIS_NUMBERS_ATTR } from '../../../shared/crisisCardDelivery';

const ROOTS = [join(__dirname), join(__dirname, '..', '..', 'shared', 'components')];

interface Layer {
  file: string;
  line: number;
  z: number;
  fullScreen: boolean;
  text: string;
}

const zOf = (cls: string): number | null => {
  const m = /(?:^|[\s"'`])z-(?:\[(\d+)\]|(\d+))(?=$|[\s"'`])/.exec(cls);
  return m ? Number(m[1] ?? m[2]) : null;
};

function layers(): Layer[] {
  const found: Layer[] = [];
  for (const root of ROOTS) {
    for (const name of readdirSync(root)) {
      if (!name.endsWith('.tsx') || name.includes('.test.')) continue;
      const lines = readFileSync(join(root, name), 'utf8').split('\n');
      lines.forEach((text, i) => {
        if (!/className=/.test(text) || !/\bfixed\b/.test(text)) return;
        // The crisis card's own two layers are template strings: read below.
        if (name === 'ToolOverlays.tsx' && text.includes('CRISIS_CARD_RAISED')) return;
        const z = zOf(text);
        if (z === null) return;
        found.push({ file: name, line: i + 1, z, fullScreen: /\binset-0\b/.test(text), text: text.trim() });
      });
    }
  }
  return found;
}

const source = (name: string) => readFileSync(join(__dirname, name), 'utf8');
const RAISED = zOf(` ${CRISIS_CARD_RAISED_Z} `)!;
const RAISED_BACKDROP = zOf(` ${CRISIS_CARD_RAISED_BACKDROP_Z} `)!;

describe('the crisis card and the overlays that could cover it', () => {
  const all = layers();
  const fullScreen = all.filter((l) => l.fullScreen);

  it('the scan sees the overlays it is about', () => {
    const files = new Set(fullScreen.map((l) => l.file));
    for (const expected of [
      'VideoGrantPanel.tsx', // the camera question, z-[55]
      'ModerationRecoveryScreen.tsx',
      'StudyStatusScreen.tsx',
      'SessionLimitScreen.tsx',
      'QuietHoursScreen.tsx',
      'ConsentScreen.tsx',
      'OpeningContractScreen.tsx',
      'PreSessionCheckIn.tsx',
      'SessionSettings.tsx',
      'ExerciseOverlay.tsx',
      'BugReport.tsx',
      'AccountSignedOutScreen.tsx',
    ]) {
      expect(files, expected).toContain(expected);
    }
    expect(fullScreen.find((l) => l.file === 'VideoGrantPanel.tsx')?.z).toBe(55);
  });

  it('raised, the card and its backdrop are above every dialog, the camera panel and the blocking screens', () => {
    expect(RAISED).toBe(65);
    expect(RAISED_BACKDROP).toBe(64);
    expect(RAISED_BACKDROP).toBeLessThan(RAISED);
    const below = fullScreen.filter((l) => l.z < RAISED_BACKDROP);
    for (const file of [
      'VideoGrantPanel.tsx',
      'SessionLimitScreen.tsx',
      'QuietHoursScreen.tsx',
      'ConsentScreen.tsx',
      'ExerciseOverlay.tsx',
    ]) {
      expect(
        below.map((l) => l.file),
        file,
      ).toContain(file);
    }
  });

  it('EVERY full-screen overlay at or above the raised card carries the crisis numbers itself', () => {
    const above = fullScreen.filter((l) => l.z >= RAISED_BACKDROP);
    // Today: the content-filter recovery screen and the signed-out screen.
    expect([...new Set(above.map((l) => l.file))].sort()).toEqual([
      'AccountSignedOutScreen.tsx',
      'ModerationRecoveryScreen.tsx',
    ]);
    for (const layer of above) {
      const marker = new RegExp(`${CRISIS_NUMBERS_ATTR}="([a-z_]+)"`).exec(source(layer.file));
      expect(
        marker,
        `${layer.file}:${layer.line} is drawn over the crisis card and has no ${CRISIS_NUMBERS_ATTR}`,
      ).not.toBeNull();
      expect(CARD_SURFACES).toContain(marker![1]);
      expect(marker![1]).not.toBe('dismissed');
    }
  });

  it("no overlay sits exactly at the raised card's own two levels", () => {
    expect(all.filter((l) => l.z === RAISED || l.z === RAISED_BACKDROP)).toEqual([]);
  });

  it('anything else above the card is not full-screen and takes no clicks (toasts, the reconnecting pill)', () => {
    const partial = all.filter((l) => !l.fullScreen && l.z > RAISED);
    expect(partial.map((l) => l.file)).toEqual(['Toast.tsx']);
    for (const layer of partial) expect(layer.text).toContain('pointer-events-none');
  });
});

describe('switch off: the card is drawn exactly where main draws it', () => {
  const overlays = source('ToolOverlays.tsx');

  it('the shell uses z-40 / z-50 unless it is told to raise', () => {
    expect(overlays).toContain(
      "className={`fixed inset-0 bg-black bg-opacity-50 ${raised ? CRISIS_CARD_RAISED_BACKDROP_Z : 'z-40'}`}",
    );
    expect(overlays).toContain(
      "className={`fixed inset-0 ${raised ? CRISIS_CARD_RAISED_Z : 'z-50'} flex items-end sm:items-center justify-center sm:p-4`}",
    );
    // `raised` defaults to false at both levels, and only the resource card passes it on.
    expect(overlays.match(/raised = false,/g)).toHaveLength(2);
    expect(overlays.match(/raised=\{raised\}/g)).toHaveLength(1);
    expect(overlays.match(/raised=\{raiseCrisisCard\}/g)).toHaveLength(1);
  });

  it('the page raises it only on what the server said the switch is, and starts lowered', () => {
    const app = source('App.tsx');
    expect(app).toContain('const [crisisCardRaised, setCrisisCardRaised] = useState(false);');
    expect(app.match(/setCrisisCardRaised/g)).toHaveLength(2); // its declaration and the controller's callback
    expect(app).toContain('onRepresentChange: setCrisisCardRaised,');
    expect(app).toContain('raiseCrisisCard={crisisCardRaised}');
  });

  it('a re-sent card that the page already has does nothing on screen: both handlers return on "skip" first', () => {
    const app = source('App.tsx');
    expect(app).toContain("if (verdict === 'skip' || handoffRef.current) return;");
    expect(app.match(/if \(verdict === 'skip'\) return;/g)).toHaveLength(2);
  });

  it('only a card that lists 988 is marked as the crisis card; a narrow resource card is not', () => {
    expect(overlays).toContain("crisisNumbers={list.some((r) => r.key === 'suicide') ? 'card' : undefined}");
    expect(overlays).toMatch(/key: 'suicide',\s+name: '988 Suicide & Crisis Lifeline'/);
  });
});
