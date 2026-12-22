// The opening contract screen (harness PRD P1): three blocks, one button, and
// nothing rendered unless it is asked for.
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import OpeningContractScreen, { HowThisWorksLink } from './OpeningContractScreen';
import { OPENING_CONTRACT } from '../../../shared/participantWording';

const noop = () => {};
const render = (mode: 'first' | 'reread' | null, busy = false) =>
  renderToStaticMarkup(createElement(OpeningContractScreen, { mode, busy, onAcknowledge: noop, onClose: noop }));

/** Visible text, tags stripped, entities decoded as far as this wording needs. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');

describe('OpeningContractScreen', () => {
  it('renders nothing when not asked for (the switch off, or already acknowledged)', () => {
    expect(render(null)).toBe('');
  });

  it('first reading: a labelled dialog with the three blocks in order and every point', () => {
    const html = render('first');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="opening-contract-title"');
    const order = OPENING_CONTRACT.blocks.map((b) => html.indexOf(`data-testid="contract-${b.id}"`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const visible = text(html);
    for (const block of OPENING_CONTRACT.blocks) {
      expect(visible).toContain(block.heading);
      for (const point of block.points) expect(visible).toContain(point);
    }
  });

  it('first reading: exactly one button, the acknowledgement, at a 44px tap height', () => {
    const html = render('first');
    const buttons = html.match(/<button[^>]*>.*?<\/button>/gs) ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain(OPENING_CONTRACT.acknowledge);
    expect(buttons[0]).toContain('min-h-[44px]');
    expect(text(html)).toContain(OPENING_CONTRACT.footnote);
    expect(html).not.toContain(`>${OPENING_CONTRACT.close}<`);
  });

  it('while the acknowledgement is being recorded the button is disabled and says so', () => {
    const html = render('first', true);
    expect(html).toMatch(/<button[^>]*disabled=""/);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain(OPENING_CONTRACT.acknowledging);
  });

  it('re-reading: the same three blocks, a Close button, and no acknowledgement', () => {
    const html = render('reread');
    for (const block of OPENING_CONTRACT.blocks) expect(html).toContain(`data-testid="contract-${block.id}"`);
    const buttons = html.match(/<button[^>]*>.*?<\/button>/gs) ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain(OPENING_CONTRACT.close);
    expect(html).not.toContain(`>${OPENING_CONTRACT.acknowledge}<`);
  });

  it('each block has its own icon and number (told apart without colour)', () => {
    const html = render('first');
    expect(text(html)).toContain('1. What this is');
    expect(text(html)).toContain('2. What it will not do');
    expect(text(html)).toContain('3. When a person steps in');
    expect((html.match(/<svg/g) ?? []).length).toBe(3);
  });

  it('has no emoji', () => {
    expect(/\p{Extended_Pictographic}/u.test(render('first'))).toBe(false);
  });
});

describe('HowThisWorksLink', () => {
  it('is a button named "How this works" with a 44px tap height', () => {
    const html = renderToStaticMarkup(createElement(HowThisWorksLink, { onOpen: noop }));
    expect(html).toContain('data-testid="how-this-works-link"');
    expect(html).toContain(`>${OPENING_CONTRACT.reopenLink}<`);
    expect(html).toContain('min-h-[44px]');
  });
});
