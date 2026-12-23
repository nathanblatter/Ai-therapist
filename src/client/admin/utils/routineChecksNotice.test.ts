import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { addRoutineChecks, dismissRoutineChecks, readRoutineChecks, routineChecksText } from './routineChecksNotice';
import { RoutineChecksNotices } from '../components/RoutineChecksNotices';
import type { RoutineChecksPayload } from '../../../shared/routineChecksNotice';

const at = (minute: number) => new Date(2026, 11, 22, 14, minute).toISOString();
const failing = (over: Partial<RoutineChecksPayload> = {}): RoutineChecksPayload => ({
  server: 'a',
  state: 'failing',
  sessions: 1,
  since: at(1),
  lastFailureAt: at(5),
  recoveredAt: null,
  ...over,
});
const recovered = (over: Partial<RoutineChecksPayload> = {}) =>
  failing({ state: 'recovered', sessions: 3, recoveredAt: at(20), ...over });

describe('the routine risk checks notice', () => {
  it('one entry however many sessions, updated in place, then marked recovered', () => {
    let list = addRoutineChecks([], failing());
    for (let i = 2; i <= 30; i++) list = addRoutineChecks(list, failing({ sessions: i }));
    expect(list).toEqual([failing({ sessions: 30 })]);
    list = addRoutineChecks(list, recovered());
    expect(list).toEqual([recovered()]);
    // The same server's next outage takes its place.
    expect(addRoutineChecks(list, failing({ since: at(40), lastFailureAt: at(44) }))).toHaveLength(1);
  });

  it("one server's recovery does not cover another's failure", () => {
    const list = addRoutineChecks(addRoutineChecks([], failing()), failing({ server: 'b' }));
    expect(addRoutineChecks(list, recovered()).map((n) => `${n.server}:${n.state}`)).toEqual([
      'b:failing',
      'a:recovered',
    ]);
  });

  it('recovery does not bring back a dismissed notice', () => {
    const list = dismissRoutineChecks(addRoutineChecks([], failing()), 'a');
    expect(list).toEqual([]);
    expect(addRoutineChecks(list, recovered())).toEqual([]);
  });

  it('says what happened in a stated period, never that it is happening now', () => {
    const text = routineChecksText(failing());
    expect(text).toContain('FAILED in 1 session.');
    expect(text).toMatch(/between .*14:01 and .*14:05/);
    const back = routineChecksText(recovered());
    expect(back).toMatch(/completed an assessment again at .*14:20/);
    expect(back).toContain('in 3 sessions');
    for (const t of [text, back]) expect(t).not.toMatch(/\bis failing|\bare failing|has been failing|minutes/i);
  });

  it('rejects a malformed notice', () => {
    expect(readRoutineChecks(failing())).toEqual(failing());
    expect(readRoutineChecks(undefined)).toBeNull();
    expect(readRoutineChecks({ ...failing(), sessions: 0 })).toBeNull();
    expect(readRoutineChecks({ ...failing(), since: 'x' })).toBeNull();
    expect(readRoutineChecks({ ...failing(), state: 'recovered' })).toBeNull();
  });

  it('draws the failure as an alert and the recovery as a status', () => {
    const html = (n: RoutineChecksPayload) =>
      renderToStaticMarkup(createElement(RoutineChecksNotices, { notices: [n], onDismiss: () => undefined }));
    expect(html(failing())).toContain('role="alert"');
    expect(html(recovered())).toContain('role="status"');
  });
});
