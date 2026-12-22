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
  const app = source('App.tsx');

  it('the shell uses z-40 / z-50 unless it is told to raise', () => {
    expect(overlays).toContain(
      "className={`fixed inset-0 bg-black bg-opacity-50 ${raised ? CRISIS_CARD_RAISED_BACKDROP_Z : 'z-40'}`}",
    );
    expect(overlays).toContain(
      "className={`fixed inset-0 ${raised ? CRISIS_CARD_RAISED_Z : 'z-50'} flex items-end sm:items-center justify-center sm:p-4`}",
    );
    expect(overlays.match(/raised = false,/g)).toHaveLength(2); // Shell and ResourceCard
  });

  it('ONLY the dedicated server card is raised: no card in the ordinary overlay slot ever is', () => {
    // One place passes `raised` with no condition: RaisedCrisisCard.
    expect(overlays.match(/ raised \/>/g)).toHaveLength(1);
    expect(overlays).toContain(
      'return <ResourceCard resourceType="all" onClose={onClose} onUnmuteAgentVoice={onUnmuteAgentVoice} raised />;',
    );
    // ResourceCard hands its own prop to the shell, and the slot's dispatcher
    // (the assistant's show_resource_card, a first-arrival server card) passes none.
    expect(overlays.match(/raised=\{raised\}/g)).toHaveLength(1);
    const dispatcher = overlays.slice(overlays.indexOf('export default function ToolOverlays'));
    expect(dispatcher).not.toMatch(/raised/);
    expect(overlays).not.toContain('raiseCrisisCard');
  });

  it('the page mounts the raised card from one state, set in one place, which does nothing with the switch off', () => {
    expect(app).toContain('const [raisedCrisisCard, setRaisedCrisisCard] = useState(false);');
    expect(app.match(/setRaisedCrisisCard\(true\)/g)).toHaveLength(1);
    const ensure = app.slice(
      app.indexOf('const ensureCrisisCardOnScreen = '),
      app.indexOf('setRaisedCrisisCard(true);'),
    );
    // First statement: off means return, before anything is scheduled or touched.
    expect(ensure).toMatch(
      /^const ensureCrisisCardOnScreen = \(afterMs = 0\) => \{\n\s+if \(!cardDelivery\.represent\(\)\) return;\n/,
    );
    expect(app).toContain('{raisedCrisisCard && (');
    expect(app.match(/<RaisedCrisisCard/g)).toHaveLength(1);
  });

  it('a re-sent card that the page already has does nothing on screen: every handler returns on "skip" first', () => {
    expect(app).toContain("if (verdict === 'skip' || handoffRef.current) return;");
    expect(app.match(/if \(verdict === 'skip'\) return;/g)).toHaveLength(2);
  });

  it('the marker is on the 988 entry itself, so only a card that lists 988 is the crisis card', () => {
    expect(overlays).toContain("{...(r.key === 'suicide' ? { [CRISIS_NUMBERS_ATTR]: 'card' } : {})}");
    expect(overlays.match(/CRISIS_NUMBERS_ATTR\]/g)).toHaveLength(1); // not on the dialog
    expect(overlays).toMatch(/key: 'suicide',\s+name: '988 Suicide & Crisis Lifeline'/);
  });
});

describe('switch on: getting the numbers on screen never discards what the participant has open', () => {
  const overlays = source('ToolOverlays.tsx');
  const app = source('App.tsx');
  const ensure = app.slice(
    app.indexOf('const ensureCrisisCardOnScreen = '),
    app.indexOf('};', app.indexOf('setRaisedCrisisCard(true);')),
  );

  it('"reopen" never replaces the overlay slot: all three handlers go to ensureCrisisCardOnScreen', () => {
    expect(app.match(/if \(verdict === 'reopen'\) return ensureCrisisCardOnScreen\(\);/g)).toHaveLength(3);
    // No handler opens the slot card on a reopen any more.
    expect(app).not.toMatch(/verdict === 'reopen'\) \{\s+setToolUI/);
  });

  it('numbers already on screen, or scrollable into view, confirm without a second card', () => {
    const scroll = ensure.indexOf('scrollCrisisNumbersIntoView()');
    const onScreen = ensure.indexOf('if (crisisNumbersOnScreen() !== null) {');
    const raise = ensure.indexOf('setRaisedCrisisCard(true)');
    expect(scroll).toBeGreaterThan(-1);
    expect(onScreen).toBeGreaterThan(scroll);
    expect(ensure.slice(onScreen, onScreen + 120)).toMatch(/cardDelivery\.check\(\);\s+return;/);
    expect(raise).toBeGreaterThan(onScreen); // the raised card is the last resort
  });

  it('the raised card closes only a 988 resource card under it (the same card), never another overlay', () => {
    expect(ensure).toContain(
      "if (shown?.kind === 'resource' && resourceCardListsCrisisNumbers(shown.resourceType)) {\n          applyToolSlot(closeOverlay(toolSlotRef.current));",
    );
    expect(ensure.match(/applyToolSlot|setToolUI|replaceOverlay/g)).toEqual(['applyToolSlot']);
  });

  it('a camera grant ends before the raised card shows, whatever the severity', () => {
    const release = app.indexOf("videoGrantRef.current?.release('safety');\n        setRaisedCrisisCard(true);");
    expect(release).toBeGreaterThan(-1);
  });

  it('a hidden tab raises nothing (there is nothing to show it on)', () => {
    expect(ensure).toContain("if (!cardDelivery.represent() || document.visibilityState !== 'visible') return;");
  });

  it('Escape on the raised card closes it alone', () => {
    expect(overlays).toContain('if (raised) e.stopPropagation();');
    expect(overlays).toContain("window.addEventListener('keydown', onKey, raised);");
  });

  it('closing tells the controller BEFORE the card leaves the screen, and only for a card that lists 988', () => {
    const slotClose = app.slice(app.indexOf('const closing = toolSlotRef.current.shown;'));
    expect(
      slotClose.indexOf('cardDelivery.closed(resourceCardListsCrisisNumbers(closing.resourceType));'),
    ).toBeLessThan(slotClose.indexOf('applyToolSlot(closeOverlay(toolSlotRef.current));'));
    expect(app).toMatch(
      /cardDelivery\.closed\(true\); \/\/ before it leaves the screen\n\s+setRaisedCrisisCard\(false\);/,
    );
    expect(app.match(/cardDelivery\.closed\(/g)).toHaveLength(2);
  });

  it('resourceCardListsCrisisNumbers: the full card and the 988 card do, a narrowed one does not', async () => {
    const { resourceCardListsCrisisNumbers } = await import('./ToolOverlays');
    expect(resourceCardListsCrisisNumbers('all')).toBe(true);
    expect(resourceCardListsCrisisNumbers('suicide')).toBe(true);
    expect(resourceCardListsCrisisNumbers('not_a_type')).toBe(true); // falls back to every resource
    expect(resourceCardListsCrisisNumbers('domestic_violence')).toBe(false);
    expect(resourceCardListsCrisisNumbers('substance_abuse')).toBe(false);
  });
});
