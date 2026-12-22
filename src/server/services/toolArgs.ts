/**
 * Server-side validation of the model's tool arguments (ai-therapist-497).
 *
 * Every tool is offered to the model with `strict: false` (our schemas have
 * optional properties, which strict mode rejects), so nothing on the vendor's
 * side guarantees that a call matches the schema it was offered. Until this
 * module each handler checked what it happened to think of, and several
 * checked nothing. Now ToolRegistry.executeTool validates every call against
 * the tool's own `definition.parameters`, the same JSON schema the model was
 * given, before the handler runs. A mismatch is answered with a tool error
 * that names the problem, so the model can call again.
 *
 * Validation refuses what is wrong, not what used to work harmlessly. The
 * handlers were lenient before this module existed, and a model's call that
 * ran fine then must not be refused now for its spelling. So before the
 * schema is applied, the arguments are tidied, schema-guided and at every
 * depth (tidyToolArgs):
 *  - a tool with no parameters runs whatever arguments came with the call
 *    (null, "", a string, a list): there is nothing in them to read;
 *  - arguments that are not an object are read as "no arguments" (a required
 *    property is then reported missing, by name);
 *  - `null` for an OPTIONAL property is "not given", and a null list item is
 *    dropped (handlers already default a missing optional value);
 *  - a numeric string for a number/integer property is that number ("5",
 *    " 4.5 "): the handlers used Number() on score, duration_seconds and
 *    template_id, and node-pg hands a bigint id back as a string;
 *  - "" for an OPTIONAL property that is not free text (an enum, a number, a
 *    list) is "not given" (assign_practice kind "" was always 'custom');
 *  - an OPTIONAL boolean given as anything but a boolean is "not given",
 *    never coerced: handlers read `=== true`, so "true" was always false
 *    (end_session participant_requested must not get easier to assert);
 *  - one string where a list of strings is expected is a list of one.
 * And as before this module: a property the schema does not name is ignored
 * (no schema sets additionalProperties:false; no handler reads an unnamed key).
 * Still refused, with the problem named: a missing required property, a value
 * outside an enum, a non-numeric number, a wrong type.
 *
 * The safety tools are not gated by this (see SAFETY_TOOLS in
 * toolRegistry.service.ts): their handlers normalise what they can and never
 * turn a malformed call into a silent no-op.
 */
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';

/** Longest problem description handed back to the model. */
const MAX_PROBLEM_CHARS = 400;

const ajv = new Ajv({ allErrors: true, strict: false, coerceTypes: false, useDefaults: false });
const compiled = new WeakMap<object, ValidateFunction>();

function validatorFor(schema: Record<string, unknown>): ValidateFunction {
  let validate = compiled.get(schema);
  if (!validate) {
    validate = ajv.compile(schema);
    compiled.set(schema, validate);
  }
  return validate;
}

function describe(error: ErrorObject): string {
  const where = error.instancePath ? error.instancePath.replace(/^\//, '').replace(/\//g, '.') : '';
  switch (error.keyword) {
    case 'required':
      return `${where ? `${where}.` : ''}${String((error.params as { missingProperty?: unknown }).missingProperty)} is required`;
    case 'enum':
      return `${where || 'value'} must be one of ${((error.params as { allowedValues?: unknown[] }).allowedValues ?? []).join(', ')}`;
    case 'type':
      return `${where || 'arguments'} must be of type ${String((error.params as { type?: unknown }).type)}`;
    default:
      return `${where || 'arguments'} ${error.message ?? 'is invalid'}`;
  }
}

export type ToolArgsCheck =
  | { ok: true; args: Record<string, unknown> }
  /** `problem` names what is wrong, in words the model can act on. It never
   *  repeats an argument's value (model-written text does not belong in an
   *  error that is logged and broadcast). */
  | { ok: false; problem: string };

const DROP = Symbol('not given');
const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** One value against its schema: the tidied value, or DROP for "not given". */
function tidy(schema: unknown, value: unknown, optional: boolean): unknown {
  if (!isRecord(schema)) return value;
  if (value === null) return optional ? DROP : value;
  switch (schema['type']) {
    case 'number':
    case 'integer': {
      if (typeof value !== 'string') return value;
      const text = value.trim();
      if (text === '') return optional ? DROP : value;
      if (!NUMERIC.test(text)) return value;
      const n = Number(text);
      return Number.isFinite(n) ? n : value;
    }
    case 'boolean':
      return typeof value !== 'boolean' && optional ? DROP : value;
    case 'string':
      return value === '' && optional && Array.isArray(schema['enum']) ? DROP : value;
    case 'array': {
      if (value === '' && optional) return DROP;
      const items = schema['items'];
      const list =
        typeof value === 'string' && value !== '' && isRecord(items) && items['type'] === 'string' ? [value] : value;
      if (!Array.isArray(list)) return value;
      return list.filter((item) => item !== null).map((item) => tidy(items, item, false));
    }
    case 'object':
      if (!isRecord(value)) return value === '' && optional ? DROP : value;
      return tidyObject(schema, value);
    default:
      return value;
  }
}

function tidyObject(schema: Record<string, unknown>, value: Record<string, unknown>): Record<string, unknown> {
  const properties = isRecord(schema['properties']) ? schema['properties'] : {};
  const required = new Set(Array.isArray(schema['required']) ? (schema['required'] as unknown[]).map(String) : []);
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    const tidied = Object.hasOwn(properties, key) ? tidy(properties[key], raw, !required.has(key)) : raw;
    if (tidied !== DROP) out[key] = tidied;
  }
  return out;
}

/** True when the schema names no property: the tool takes no arguments. */
function takesNoArguments(schema: Record<string, unknown>): boolean {
  const properties = schema['properties'];
  return !isRecord(properties) || Object.keys(properties).length === 0;
}

/** The lenient reading of a call's arguments (see the file header). */
export function tidyToolArgs(schema: Record<string, unknown>, args: unknown): Record<string, unknown> {
  if (takesNoArguments(schema) || !isRecord(args)) return {};
  return tidyObject(schema, args);
}

/**
 * Check `args` against a tool's parameters schema, after tidyToolArgs. On
 * success the returned args are the tidied copy the handler should read.
 * `unparseable` is the JSON syntax error of the call's raw arguments, when
 * there was one: a tool that takes no arguments runs anyway, any other tool
 * is refused (a half-read call must not run on defaults).
 */
export function checkToolArgs(schema: Record<string, unknown>, args: unknown, unparseable?: string): ToolArgsCheck {
  if (takesNoArguments(schema)) return { ok: true, args: {} };
  if (unparseable !== undefined) return { ok: false, problem: 'they were not valid JSON' };
  const cleaned = tidyToolArgs(schema, args);
  let validate: ValidateFunction;
  try {
    validate = validatorFor(schema);
  } catch (err) {
    // A schema that does not compile is our defect, not the model's. Fail
    // closed and say so loudly: the tool is unusable until it is fixed.
    console.error('[ToolArgs] tool schema does not compile:', err);
    return { ok: false, problem: 'this tool is misconfigured and cannot be used right now' };
  }
  if (validate(cleaned)) return { ok: true, args: cleaned };
  const problems = [...new Set((validate.errors ?? []).map(describe))];
  const problem = problems.join('; ').substring(0, MAX_PROBLEM_CHARS) || 'arguments do not match the tool schema';
  return { ok: false, problem };
}
