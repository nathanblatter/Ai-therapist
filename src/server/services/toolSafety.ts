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

/**
 * The crisis-support tools: what a participant in distress is being helped
 * WITH (their safety plan, grounding, breathing, coping strategies). They are
 * not safety tools (they fail closed on a malformed call, an unoffered call
 * and a kill list that was never read, like any other tool), but they are the
 * tools an outage must not take away mid-session.
 *
 * Their one rule: when the tool kill list is merely OLD (read once, then not
 * confirmed for TOOL_KILL_LIST_MAX_AGE_MS; utils/safetySwitches.ts), every
 * other non-safety tool is refused, and these keep running unless the last
 * known list names them. ToolRegistry.executeTool; a test checks that every
 * name here is a registered tool.
 */
export const CRISIS_SUPPORT_TOOLS: ReadonlySet<string> = new Set([
  'create_safety_plan',
  'retrieve_safety_plan',
  'start_grounding_exercise',
  'start_breathing_exercise',
  'get_coping_strategies',
]);

/**
 * end_session is never refused because the kill list is old: it goes on to
 * its own guard (refuseCrisisEnd), which fails closed by itself. Refusing it
 * here would leave a participant who asked to stop with a goodbye and a call
 * that stays open.
 */
export const END_SESSION_TOOL = 'end_session';
