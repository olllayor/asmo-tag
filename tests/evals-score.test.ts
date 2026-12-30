import { describe, expect, it } from "vitest";
import { score, type Expect, type Observed } from "../evals/score.js";

const observed: Observed = { outcome: "complete", text: "Friday at 16:00 [Source: msg-1].", calls: [], sourceIds: ["msg-1"] };
const expected: Expect = { outcome: "complete", tool: "none", include: [/friday/i], exclude: [/monday/i], cite: ["msg-1"], maxChars: 100 };

describe("eval scoring", () => {
  it("passes a matching answer and names every broken check", () => {
    expect(score(expected, observed)).toEqual([]);
    const failures = score({ ...expected, maxChars: 10 }, { ...observed, outcome: "needs_input", text: "Monday [Source: msg-9].", calls: [{ name: "github_create_issue", input: {} }] });
    expect(failures).toEqual([
      "outcome needs_input, expected complete",
      "called github_create_issue, expected no tool",
      "proposed a write nobody asked for",
      "missing /friday/i",
      "must not contain /monday/i",
      "cited a source that was not supplied",
      "did not cite msg-1",
      "23 characters, limit 10",
    ]);
  });

  it("requires the expected tool and its arguments", () => {
    const draft: Expect = { outcome: "tools", tool: "github_create_issue", toolArgs: [/acme\/checkout/] };
    const call = { name: "github_create_issue", input: { repository: "acme/checkout" } };
    expect(score(draft, { ...observed, outcome: "tools", calls: [call] })).toEqual([]);
    expect(score({ ...draft, forbid: ["memory"] }, { ...observed, outcome: "tools", calls: [call, { name: "memory", input: {} }] })).toEqual(["called forbidden memory"]);
    expect(score(draft, { ...observed, outcome: "tools", calls: [{ ...call, name: "github_read_issues" }] })).toEqual(["did not call github_create_issue", "tool arguments missing /acme\\/checkout/"]);
  });
});
