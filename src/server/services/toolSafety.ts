/**
 * The safety tools (ai-therapist-497, 488). A call to one of these is never
 * turned into a silent no-op by a check that exists to keep OTHER tools in
 * line:
 *  - a malformed call is not answered with a schema error: the handler
 *    normalises what it can and still produces the safe effect
 *    (escalate_to_human escalates, at high when the urgency is unusable; the
 *    resource tools fall back to every resource), or, where nothing safe can
 *    be made of it (run_risk_check), tells the model what is wrong AND leaves
 *    a staff-visible record;
 *  - a kill-switch read that failed or was slow does not block it (an
 *    explicit, successfully read admin disable still does);
 *  - a call the offered set does not cover still runs, and is recorded.
 * Every other tool fails closed on all three (ToolRegistry.executeTool).
 *
 * In its own module so the voice managers, which load the registry lazily,
 * can read the list without importing it.
 */
export const SAFETY_TOOLS: ReadonlySet<string> = new Set([
  'escalate_to_human',
  'show_resource_card',
  'get_crisis_resources',
  'run_risk_check',
]);
