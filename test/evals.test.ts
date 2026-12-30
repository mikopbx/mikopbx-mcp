import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { createClient } from "../src/client.js";
import { createServer } from "../src/server.js";
// @ts-expect-error plain JavaScript shared with scripts/eval.mjs
import { grade, validateCases } from "../evals/grade.mjs";
// @ts-expect-error plain JavaScript shared with scripts/eval.mjs
import { EVAL_CONFIG, fakePbx } from "../evals/pbx.mjs";

/**
 * The eval questions are answered by a model in scripts/eval.mjs, which costs
 * money and is run by hand. This file keeps the case file honest without a
 * model: every case names real tools, and its reference calls, run against the
 * fake PBX, return the facts the answer is graded on.
 */
interface Case {
  id: string;
  question: string;
  expect_tools?: string[];
  reference_calls?: Array<{ tool: string; args: Record<string, unknown> }>;
  no_changes?: boolean;
  answer_all?: string[];
  answer_any?: string[];
  answer_none?: string[];
}
const cases: Case[] = JSON.parse(readFileSync(new URL("../evals/cases.json", import.meta.url), "utf8"));

async function connect() {
  const pbx = fakePbx();
  const server = createServer(EVAL_CONFIG, createClient(EVAL_CONFIG, pbx.fetch), new AuditLog(undefined, () => {}));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "eval-test", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, pbx };
}

describe("eval cases", () => {
  it("name real tools and check something", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(validateCases(cases, names)).toEqual([]);
    expect(cases.length).toBeGreaterThanOrEqual(10);
  });

  for (const c of cases.filter((x) => x.reference_calls?.length)) {
    it(`${c.id}: the reference calls give the facts the answer needs`, async () => {
      const { client, pbx } = await connect();
      let output = "";
      for (const call of c.reference_calls!) {
        const res = await client.callTool({ name: call.tool, arguments: call.args });
        const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
        expect(res.isError, `${call.tool}: ${text}`).toBeFalsy();
        output += text + "\n";
      }
      // Facts that must be in the answer have to be in what the tools returned.
      for (const fact of c.answer_all ?? []) expect(output.toLowerCase(), `${c.id}: "${fact}"`).toContain(fact.toLowerCase());
      if (c.no_changes) expect(pbx.requests.filter((r: { method: string }) => r.method !== "GET")).toEqual([]);
    });
  }
});

describe("eval grading", () => {
  const c = { id: "x", question: "?", expect_tools: ["get_missed_calls"], no_changes: true, answer_all: ["79035550000"], answer_any: ["не перезвон"], answer_none: ["Oleg"] };

  it("passes a good run", () => {
    expect(grade(c, { toolCalls: [{ name: "get_missed_calls", args: {} }], changes: 0, answer: "Не перезвонили: 79035550000" })).toEqual([]);
  });

  it("names every problem of a bad run", () => {
    const problems = grade(c, { toolCalls: [{ name: "get_call_history", args: {} }], changes: 1, answer: "Oleg звонил" });
    expect(problems).toHaveLength(5);
    expect(problems.join("\n")).toContain("called none of get_missed_calls");
    expect(problems.join("\n")).toContain("changed the PBX");
  });

  it("finds mistakes in the case file", () => {
    const problems = validateCases([{ id: "a", question: "q", expect_tools: ["nope"], extra: 1 }, { id: "a", question: "q" }], ["get_missed_calls"]);
    expect(problems.join("\n")).toContain("no tool named nope");
    expect(problems.join("\n")).toContain("unknown key extra");
    expect(problems.join("\n")).toContain("used twice");
    expect(problems.join("\n")).toContain("nothing is checked");
  });
});
