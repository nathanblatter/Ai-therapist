import { describe, it, expect } from 'vitest';
import { checkToolArgs } from './toolArgs.js';
import { toolRegistry } from './toolRegistry.service.js';

const schema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    count: { type: 'number' },
    kind: { type: 'string', enum: ['a', 'b'] },
    flag: { type: 'boolean' },
    items: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] } },
  },
  required: ['name'],
};

describe('checkToolArgs', () => {
  it('accepts a call that matches', () => {
    const args = { name: 'x', count: 2, kind: 'a', flag: false, items: [{ label: 'l' }] };
    expect(checkToolArgs(schema, args)).toEqual({ ok: true, args });
  });

  it('does not coerce: a numeric string is not a number, "true" is not a boolean', () => {
    expect(checkToolArgs(schema, { name: 'x', count: '2' })).toEqual({
      ok: false,
      problem: 'count must be of type number',
    });
    expect(checkToolArgs(schema, { name: 'x', flag: 'true' })).toEqual({
      ok: false,
      problem: 'flag must be of type boolean',
    });
  });

  it('names every problem once, by property path', () => {
    const result = checkToolArgs(schema, { kind: 'z', items: [{ label: 1 }, {}] });
    expect(result.ok).toBe(false);
    const problem = (result as { problem: string }).problem;
    expect(problem).toContain('name is required');
    expect(problem).toContain('kind must be one of a, b');
    expect(problem).toContain('items.0.label must be of type string');
    expect(problem).toContain('items.1.label is required');
  });

  it('drops a null optional property, keeps a null required one as an error', () => {
    expect(checkToolArgs(schema, { name: 'x', count: null })).toEqual({ ok: true, args: { name: 'x' } });
    expect(checkToolArgs(schema, { name: null })).toEqual({ ok: false, problem: 'name must be of type string' });
  });

  it('allows a property the schema does not name', () => {
    expect(checkToolArgs(schema, { name: 'x', extra: 1 }).ok).toBe(true);
  });

  it('refuses arguments that are not an object', () => {
    for (const args of [null, undefined, 'x', 3, ['a']]) {
      expect(checkToolArgs(schema, args)).toEqual({ ok: false, problem: 'arguments must be a JSON object' });
    }
  });

  it('caps the problem text', () => {
    const wide = {
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`property_${i}`, { type: 'string' }])),
      required: Array.from({ length: 80 }, (_, i) => `property_${i}`),
    };
    const result = checkToolArgs(wide, {}) as { ok: false; problem: string };
    expect(result.problem.length).toBeLessThanOrEqual(400);
  });

  it('fails closed on a schema that does not compile', () => {
    expect(checkToolArgs({ type: 'no-such-type' }, {}).ok).toBe(false);
  });

  it("compiles every registered tool's schema, and an empty call fails exactly when something is required", () => {
    for (const def of toolRegistry.getAllToolDefinitions()) {
      const required = (def.parameters as { required?: string[] }).required ?? [];
      const result = checkToolArgs(def.parameters, {});
      expect(result.ok, def.name).toBe(required.length === 0);
      if (!result.ok) expect(result.problem, def.name).not.toMatch(/misconfigured/);
    }
  });
});
