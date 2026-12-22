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
 * What is tolerated, on purpose:
 *  - a property the schema does not name (the schemas do not set
 *    additionalProperties:false, and no handler reads an unnamed key);
 *  - `null` for an OPTIONAL property, read as "not given" (handlers already
 *    default a missing optional value).
 * Nothing is coerced: "5" is not a number and "true" is not a boolean.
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

/**
 * Check `args` against a tool's parameters schema. On success the returned
 * args are a copy with null-valued optional properties removed.
 */
export function checkToolArgs(schema: Record<string, unknown>, args: unknown): ToolArgsCheck {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, problem: 'arguments must be a JSON object' };
  }
  const required = new Set(Array.isArray(schema['required']) ? (schema['required'] as unknown[]).map(String) : []);
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (value === null && !required.has(key)) continue;
    cleaned[key] = value;
  }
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
