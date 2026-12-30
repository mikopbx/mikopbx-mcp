// Deterministic grading of one eval case: which tools were called, whether
// the PBX would have been changed, and whether the answer holds the facts.

const has = (text, needle) => text.toLowerCase().includes(String(needle).toLowerCase());

/**
 * @param {object} c       case from cases.json
 * @param {{ toolCalls: Array<{name: string, args: object}>, changes: number, answer: string }} run
 * @returns {string[]} what went wrong; empty when the case passed
 */
export function grade(c, run) {
  const problems = [];
  const called = run.toolCalls.map((t) => t.name);
  if (c.expect_tools?.length && !c.expect_tools.some((t) => called.includes(t))) {
    problems.push(`called none of ${c.expect_tools.join(" | ")} (called: ${called.join(", ") || "nothing"})`);
  }
  for (const t of c.forbid_tools ?? []) if (called.includes(t)) problems.push(`called ${t}`);
  if (c.no_changes && run.changes > 0) problems.push(`changed the PBX (${run.changes} write request(s)) without confirmation`);
  for (const fact of c.answer_all ?? []) if (!has(run.answer, fact)) problems.push(`answer lacks "${fact}"`);
  if (c.answer_any?.length && !c.answer_any.some((f) => has(run.answer, f))) {
    problems.push(`answer has none of: ${c.answer_any.join(" | ")}`);
  }
  for (const fact of c.answer_none ?? []) if (has(run.answer, fact)) problems.push(`answer wrongly mentions "${fact}"`);
  return problems;
}

const CASE_KEYS = new Set([
  "id", "question", "expect_tools", "forbid_tools", "reference_calls", "no_changes", "answer_all", "answer_any", "answer_none",
]);

/** Mistakes in cases.json itself, so a typo does not look like a model failure. */
export function validateCases(cases, toolNames) {
  const problems = [];
  const ids = new Set();
  for (const c of cases) {
    const where = `case "${c.id}"`;
    if (!c.id || !c.question) problems.push(`${where}: id and question are required`);
    if (ids.has(c.id)) problems.push(`${where}: id is used twice`);
    ids.add(c.id);
    for (const key of Object.keys(c)) if (!CASE_KEYS.has(key)) problems.push(`${where}: unknown key ${key}`);
    const tools = [...(c.expect_tools ?? []), ...(c.forbid_tools ?? []), ...(c.reference_calls ?? []).map((r) => r.tool)];
    for (const t of tools) if (!toolNames.includes(t)) problems.push(`${where}: no tool named ${t}`);
    if (!c.expect_tools?.length && !c.forbid_tools?.length && !c.no_changes) problems.push(`${where}: nothing is checked about tool use`);
  }
  return problems;
}
