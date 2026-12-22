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

  it('reads a numeric string as the number, where the schema says number (the handlers used Number())', () => {
    expect(checkToolArgs(schema, { name: 'x', count: '2' })).toEqual({ ok: true, args: { name: 'x', count: 2 } });
    expect(checkToolArgs(schema, { name: 'x', count: ' 4.5 ' })).toEqual({ ok: true, args: { name: 'x', count: 4.5 } });
    expect(checkToolArgs(schema, { name: 'x', count: '-3' })).toEqual({ ok: true, args: { name: 'x', count: -3 } });
    // a string property keeps its digits as text
    expect(checkToolArgs(schema, { name: '42' })).toEqual({ ok: true, args: { name: '42' } });
  });

  it.each(['two', '2 minutes', '0x10', '1e3', 'NaN', 'Infinity'])(
    'still refuses %j for a number: it is not one',
    (count) => {
      expect(checkToolArgs(schema, { name: 'x', count })).toEqual({
        ok: false,
        problem: 'count must be of type number',
      });
    },
  );

  it('reads an optional boolean that is not a boolean as not given, and never as true', () => {
    for (const flag of ['true', 'false', 1, 'yes']) {
      expect(checkToolArgs(schema, { name: 'x', flag })).toEqual({ ok: true, args: { name: 'x' } });
    }
    expect(checkToolArgs(schema, { name: 'x', flag: true })).toEqual({ ok: true, args: { name: 'x', flag: true } });
  });

  it('reads "" for an optional enum, number or list as not given; a free-text "" stays', () => {
    expect(checkToolArgs(schema, { name: 'x', kind: '', count: '', items: '' })).toEqual({
      ok: true,
      args: { name: 'x' },
    });
    expect(checkToolArgs(schema, { name: '' })).toEqual({ ok: true, args: { name: '' } });
    // any other value outside the enum is still wrong
    expect(checkToolArgs(schema, { name: 'x', kind: 'z' })).toEqual({ ok: false, problem: 'kind must be one of a, b' });
  });

  it('strips null at every depth: an optional property of a list item, and a null list item', () => {
    const nested = {
      type: 'object',
      properties: {
        sections: {
          type: 'array',
          items: {
            type: 'object',
            properties: { label: { type: 'string' }, placeholder: { type: 'string' } },
            required: ['label'],
          },
        },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['sections'],
    };
    expect(checkToolArgs(nested, { sections: [{ label: 'a', placeholder: null }, null], tags: ['x', null] })).toEqual({
      ok: true,
      args: { sections: [{ label: 'a' }], tags: ['x'] },
    });
    // a required property of a list item is still required
    expect(checkToolArgs(nested, { sections: [{ label: null }] })).toEqual({
      ok: false,
      problem: 'sections.0.label must be of type string',
    });
  });

  it('reads one string as a list of one, where the schema says a list of strings', () => {
    const tagged = { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' } } }, required: [] };
    expect(checkToolArgs(tagged, { tags: 'tired' })).toEqual({ ok: true, args: { tags: ['tired'] } });
    // not for a list of objects
    expect(checkToolArgs(schema, { name: 'x', items: 'label' }).ok).toBe(false);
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

  it('reads arguments that are not an object as no arguments: what is required is then missing, by name', () => {
    for (const args of [null, undefined, 'x', '', 3, ['a']]) {
      expect(checkToolArgs(schema, args)).toEqual({ ok: false, problem: 'name is required' });
    }
    const allOptional = { type: 'object', properties: { count: { type: 'number' } }, required: [] };
    for (const args of [null, undefined, '', 3, ['a']]) {
      expect(checkToolArgs(allOptional, args)).toEqual({ ok: true, args: {} });
    }
  });

  it('a tool that takes no arguments runs whatever came with the call, even unparseable text', () => {
    const none = { type: 'object', properties: {}, required: [] };
    for (const args of [null, undefined, '', 'x', 3, ['a'], { stray: 1 }]) {
      expect(checkToolArgs(none, args)).toEqual({ ok: true, args: {} });
    }
    expect(checkToolArgs(none, {}, 'Unexpected end of JSON input')).toEqual({ ok: true, args: {} });
    expect(checkToolArgs({ type: 'object' }, null)).toEqual({ ok: true, args: {} });
  });

  it('refuses unparseable arguments for a tool that does take arguments', () => {
    expect(checkToolArgs(schema, {}, 'Unexpected end of JSON input')).toEqual({
      ok: false,
      problem: 'they were not valid JSON',
    });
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
    expect(checkToolArgs({ type: 'object', properties: { a: { type: 'no-such-type' } } }, {}).ok).toBe(false);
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
