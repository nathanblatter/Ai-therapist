import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  configValueFingerprint,
  looksSensitive,
  maskConfigChangeForAudit,
  maskConfigValueForAudit,
} from './configAuditMask.js';

const FP = expect.stringMatching(/^[0-9a-f]{12}$/);

describe('looksSensitive', () => {
  it.each([
    ['+1 (801) 555-0142'],
    ['801-555-0142'],
    ['8015550142'],
    ['Call 801.555.0142 after hours'],
    ['Text HOME to 741741 or call 1-800-273-8255'],
    ['dr.a@example.edu'],
    ['Write to Study Team <study@example.edu> today'],
    ['postgres://admin:hunter2@db.internal:5432/app'],
    ['https://user:pw@hooks.example.com/x'],
    ['https://hooks.example.com/notify?token=abc'],
    ['https://api.example.com/v1?api_key=abc123'],
    ['sk-proj-abcdEFGH1234'],
    ['xai-AbCdEfGh12345678'],
    ['Bearer abcdefgh12345678'],
    ['AKIA_ABCDEFGH12345678'],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['0123456789abcdef0123456789abcdef'],
    ['dGhpcyBpcyBhIHNlY3JldCBrZXkgMTIzNDU2Nzg5MA=='],
  ])('masks %s', (text) => {
    expect(looksSensitive(text)).toBe(true);
  });

  it.each([
    ['sms'],
    ['gpt-realtime-mini-2025-10-06'],
    ['gpt-4o-mini-transcribe'],
    ['grok-4-1-fast-non-reasoning'],
    ['2026-10-22T00:00:00.000Z'],
    ['You are a supportive listener. Keep replies under 120 words.'],
    ['https://example.com/help'],
    ['semantic_vad'],
    ['1.25'],
    ['Call 988'],
    [''],
  ])('keeps %s', (text) => {
    expect(looksSensitive(text)).toBe(false);
  });
});

describe('maskConfigChangeForAudit', () => {
  it('keeps booleans, numbers, null and plain strings whole', () => {
    const before = {
      enabled: false,
      speed: 1.2,
      model: 'gpt-realtime-mini-2025-10-06',
      vad: { mode: 'server', ms: 500 },
    };
    const after = { enabled: true, speed: 1.4, model: 'gpt-realtime', vad: { mode: 'semantic', ms: null } };
    expect(maskConfigChangeForAudit('grok_voice', before, after)).toEqual({ old: before, new: after });
  });

  it.each([
    'phone',
    'on_call_number',
    'Email',
    'contactName',
    'recipients',
    'api_token',
    'client_secret',
    'apiKey',
    'smtp_password',
  ])('masks every string and number under a key named %s, however plain it looks', (name) => {
    const { old, new: next } = maskConfigChangeForAudit(
      'x',
      { [name]: 'plain', nested: { [name]: { a: 5, b: ['q'], on: true } } },
      { [name]: 'other', nested: { [name]: { a: 5, b: ['r'], on: true } } },
    );
    expect(old).toEqual({
      [name]: { masked: 'changed', fp: FP },
      nested: { [name]: { a: { masked: 'unchanged', fp: FP }, b: [{ masked: 'changed', fp: FP }], on: true } },
    });
    expect(JSON.stringify([old, next])).not.toMatch(/plain|other|"q"|"r"/);
  });

  it('the config key itself counts: everything in crisis_contact is masked', () => {
    const value = { phone: '988', text: 'Text HOME to 741741', hotline: 'Suicide and Crisis Lifeline', shown: true };
    const { old, new: next } = maskConfigChangeForAudit('crisis_contact', value, { ...value, hotline: 'Lifeline' });
    expect(JSON.stringify([old, next])).not.toMatch(/988|741741|Lifeline/);
    expect(next).toEqual({
      phone: { masked: 'unchanged', fp: FP },
      text: { masked: 'unchanged', fp: FP },
      hotline: { masked: 'changed', fp: FP },
      shown: true,
    });
  });

  it('a sensitive-looking string is masked wherever it sits', () => {
    const { old, new: next } = maskConfigChangeForAudit(
      'safety',
      { note: 'page 801-555-0142', list: ['a@b.co', 'fine'], hook: 'https://u:p@h.example/x' },
      { note: 'page 801-555-0142', list: ['c@d.co', 'fine'], hook: 'https://h.example/x' },
    );
    expect(old).toEqual({
      note: { masked: 'unchanged', fp: FP },
      list: [{ masked: 'changed', fp: FP }, 'fine'],
      hook: { masked: 'changed', fp: FP },
    });
    // The new hook has no credentials, so it is an ordinary setting.
    expect(next).toMatchObject({ hook: 'https://h.example/x', list: [{ masked: 'changed', fp: FP }, 'fine'] });
  });

  it('a leaf added, removed or moved to another shape reads as changed', () => {
    const { old, new: next } = maskConfigChangeForAudit(
      'crisis_alert',
      { phone: null },
      { phone: '8015550142', phones: ['8015550142'] },
    );
    expect(old).toEqual({ phone: null });
    expect(next).toEqual({ phone: { masked: 'changed', fp: FP }, phones: [{ masked: 'changed', fp: FP }] });
    const shape = maskConfigChangeForAudit('crisis_alert', { phone: ['8015550142'] }, { phone: '8015550142' });
    expect(shape.old).toEqual({ phone: [{ masked: 'changed', fp: FP }] });
    expect(shape.new).toEqual({ phone: { masked: 'changed', fp: FP } });
  });

  it('equal values share a fingerprint, different values do not, and it is keyed', () => {
    const a = maskConfigChangeForAudit(
      'crisis_alert',
      { phone: '8015550142' },
      { phone: '8015550199' },
      'server-secret',
    );
    const b = maskConfigChangeForAudit(
      'crisis_alert',
      { phone: '8015550199' },
      { phone: '8015550142' },
      'server-secret',
    );
    const fp = (side: unknown) => (side as { phone: { fp: string } }).phone.fp;
    expect(fp(a.old)).toBe(fp(b.new));
    expect(fp(a.new)).toBe(fp(b.old));
    expect(fp(a.old)).not.toBe(fp(a.new));
    // With the secret, the fingerprint is not the bare hash anyone could
    // compute by trying every phone number.
    const bare = createHash('sha256').update('"8015550142"').digest('hex').slice(0, 12);
    expect(fp(a.old)).not.toBe(bare);
    expect(fp(maskConfigChangeForAudit('crisis_alert', { phone: '8015550142' }, {}, null).old)).toBe(bare);
    expect(fp(a.old)).not.toBe(
      fp(maskConfigChangeForAudit('crisis_alert', { phone: '8015550142' }, {}, 'another').old),
    );
  });

  it('handles a value that is not an object', () => {
    expect(maskConfigChangeForAudit('k_plain', 'on', 'off')).toEqual({ old: 'on', new: 'off' });
    expect(maskConfigChangeForAudit('flag', true, false)).toEqual({ old: true, new: false });
    expect(maskConfigChangeForAudit('flag', undefined, 3)).toEqual({ old: null, new: 3 });
    expect(maskConfigChangeForAudit('admin_email', 'a@b.co', 'a@b.co')).toEqual({
      old: { masked: 'unchanged', fp: FP },
      new: { masked: 'unchanged', fp: FP },
    });
  });
});

describe('cost', () => {
  it('a long value is checked in linear time', () => {
    const started = Date.now();
    for (const ch of ['x', '7', '@', 'a@', '://', 'x1-', ' ']) {
      looksSensitive(ch.repeat(Math.ceil(400_000 / ch.length)));
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('one side only', () => {
  it('masks the same leaves and calls each one changed', () => {
    expect(maskConfigValueForAudit('crisis_alert', { enabled: true, phone: '8015550142' })).toEqual({
      enabled: true,
      phone: { masked: 'changed', fp: FP },
    });
    expect(configValueFingerprint({ a: 1 })).toMatch(/^[0-9a-f]{12}$/);
    expect(configValueFingerprint({ b: 2, a: 1 }, 's')).toBe(configValueFingerprint({ a: 1, b: 2 }, 's'));
  });
});
