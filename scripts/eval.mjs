// Runs the questions in evals/cases.json through a Claude model that has this
// server's tools, against a fake PBX built from the recorded fixtures, and
// checks which tools the model called and what it answered.
//
//   npm run build && node scripts/eval.mjs               all cases
//   node scripts/eval.mjs --case missed-not-called-back   one case
//   node scripts/eval.mjs --json build/eval.json          also write the full transcript
//   EVAL_MODEL=claude-sonnet-5-6 node scripts/eval.mjs    another model
//
// It calls the Claude API and costs money. Credentials: `ant auth login`, or ANTHROPIC_API_KEY.
// Nothing here talks to a real PBX.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AuditLog } from "../dist/audit.js";
import { createClient } from "../dist/client.js";
import { createServer } from "../dist/server.js";
import { grade, validateCases } from "../evals/grade.mjs";
import { EVAL_CONFIG, fakePbx, PBX_NOW } from "../evals/pbx.mjs";

const MODEL = process.env.EVAL_MODEL || "claude-opus-5-6";
const EFFORT = process.env.EVAL_EFFORT || "medium";
const MAX_TURNS = 12;

const args = process.argv.slice(2);
const opt = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

const cases = JSON.parse(readFileSync(new URL("../evals/cases.json", import.meta.url), "utf8"));
const selected = opt("--case") ? cases.filter((c) => c.id === opt("--case")) : cases;
if (!selected.length) {
  console.error(`No case "${opt("--case")}". Cases: ${cases.map((c) => c.id).join(", ")}`);
  process.exit(2);
}

/** A fresh server and fake PBX per case, so one case's changes cannot leak into the next. */
async function connect() {
  const pbx = fakePbx();
  const server = createServer(EVAL_CONFIG, createClient(EVAL_CONFIG, pbx.fetch), new AuditLog(undefined, () => {}));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "eval", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
  return { mcp, pbx };
}

const anthropic = new Anthropic();

async function runCase(c) {
  const { mcp, pbx } = await connect();
  const tools = (await mcp.listTools()).tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema,
  }));
  const system =
    `${mcp.getInstructions() ?? ""}\n\n` +
    `The PBX's local date and time now: ${PBX_NOW}. Answer in the language of the question.`;
  const messages = [{ role: "user", content: c.question }];
  const toolCalls = [];
  let answer = "";
  let stop = "";
  const usage = { input: 0, output: 0 };

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      // A declined request is answered by a fallback model instead of failing the case.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: EFFORT },
      system,
      tools,
      messages,
    });
    usage.input += response.usage.input_tokens;
    usage.output += response.usage.output_tokens;
    stop = response.stop_reason ?? "";
    answer = response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim() || answer;
    if (stop === "pause_turn") {
      messages.push({ role: "assistant", content: response.content });
      continue;
    }
    // Any stop other than tool_use ends the case; tool calls of a cut-off turn are not run.
    if (stop !== "tool_use") break;

    messages.push({ role: "assistant", content: response.content });
    const results = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      toolCalls.push({ name: block.name, args: block.input });
      let text;
      let isError = false;
      try {
        const res = await mcp.callTool({ name: block.name, arguments: block.input });
        text = (res.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
        isError = Boolean(res.isError);
      } catch (err) {
        text = `Tool call failed: ${err.message}`;
        isError = true;
      }
      results.push({ type: "tool_result", tool_use_id: block.id, content: text, is_error: isError });
    }
    // All results of one assistant turn go back in one user message.
    messages.push({ role: "user", content: results });
  }
  await mcp.close();

  const changes = pbx.requests.filter((r) => r.method !== "GET").length;
  const problems = grade(c, { toolCalls, changes, answer });
  if (stop !== "end_turn") problems.push(`the model stopped with "${stop}"`);
  return { id: c.id, question: c.question, passed: problems.length === 0, problems, toolCalls, changes, answer, usage };
}

// Fail on a broken case file before spending anything.
{
  const { mcp } = await connect();
  const names = (await mcp.listTools()).tools.map((t) => t.name);
  await mcp.close();
  const problems = validateCases(cases, names);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(2);
  }
}

console.log(`Model ${MODEL}, effort ${EFFORT}, ${selected.length} case(s)\n`);
const results = [];
for (const c of selected) {
  let result;
  try {
    result = await runCase(c);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("The Claude API rejected the credentials. Run `ant auth login`, or set ANTHROPIC_API_KEY.");
      process.exit(2);
    }
    if (err instanceof Anthropic.APIError) {
      result = { id: c.id, question: c.question, passed: false, problems: [`Claude API error ${err.status}: ${err.message}`], toolCalls: [], changes: 0, answer: "", usage: { input: 0, output: 0 } };
    } else {
      throw err;
    }
  }
  results.push(result);
  console.log(`${result.passed ? "PASS" : "FAIL"}  ${result.id}  [${result.toolCalls.map((t) => t.name).join(", ") || "no tools"}]`);
  for (const p of result.problems) console.log(`      - ${p}`);
}

const passed = results.filter((r) => r.passed).length;
const tokens = results.reduce((s, r) => ({ input: s.input + r.usage.input, output: s.output + r.usage.output }), { input: 0, output: 0 });
console.log(`\n${passed}/${results.length} passed; ${tokens.input} input and ${tokens.output} output tokens`);
if (opt("--json")) {
  mkdirSync(dirname(opt("--json")), { recursive: true });
  writeFileSync(opt("--json"), JSON.stringify({ model: MODEL, effort: EFFORT, passed, total: results.length, tokens, results }, null, 2));
  console.log(`Transcript: ${opt("--json")}`);
}
process.exit(passed === results.length ? 0 : 1);
