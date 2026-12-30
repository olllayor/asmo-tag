import { describe, expect, it } from "vitest";
import { correlationMarker } from "../src/connectors/boundary.js";
import { createGitHubConnector } from "../src/connectors/github.js";
import type { Effect, ToolCall } from "../src/core.js";

const signal = () => new AbortController().signal;
const api = "https://api.github.com/repos/acme/checkout";
const effect = (call: ToolCall): Effect => ({ id: "effect", workspaceId: "workspace", taskId: "task", scopeId: "scope", call, state: "dispatching", taskRevision: 1, policyRevision: 1, grantRevision: 1, hash: "hash", result: null, providerId: null, url: null, reason: null });
const search = (query: string) => effect({ id: "call", name: "github_search_issues", input: { repository: "acme/checkout", query } });
const get = (number: number) => effect({ id: "call", name: "github_get_issue", input: { repository: "acme/checkout", number } });
const issue = (number: number, extra: object = {}) => ({ id: number, number, title: `Issue ${number}`, state: "closed", updated_at: "2026-12-01T00:00:00Z", body: "Body", labels: [{ name: "bug" }], html_url: `https://github.com/acme/checkout/issues/${number}`, repository_url: api, user: { login: "author" }, comments: 0, ...extra });
const found = (items: object[]) => ({ total_count: items.length, incomplete_results: false, items });

function github(reply: (url: URL) => unknown) {
  const urls: URL[] = [];
  const connector = createGitHubConnector({ token: "fixture", allowedRepositories: ["acme/checkout"], fetch: async url => {
    urls.push(new URL(String(url)));
    const value = reply(new URL(String(url)));
    return value instanceof Response ? value : new Response(JSON.stringify(value));
  } });
  return { urls, connector };
}

describe("GitHub issue search and lookup", () => {
  it("sends only plain words beside its own repository restriction", async () => {
    const { urls, connector } = github(() => found([issue(3)]));
    const result = await connector.invoke(search('coupon repo:other/x OR org:evil -repo:acme/checkout NOT (user:root) "is:pr"'), signal());
    expect(urls[0]?.pathname).toBe("/search/issues");
    expect(urls[0]?.searchParams.get("q")).toBe("repo:acme/checkout is:issue coupon repo other x org evil repo acme checkout user root is pr");
    expect(JSON.parse(result.content).issues).toEqual([{ number: 3, title: "Issue 3", state: "closed", labels: ["bug"], updated: "2026-12-01T00:00:00Z", url: "https://github.com/acme/checkout/issues/3", excerpt: "Body" }]);
  });

  it("drops results from another repository", async () => {
    const other = { title: "PRIVATE", body: "PRIVATE", repository_url: "https://api.github.com/repos/other/x", html_url: "https://github.com/other/x/issues/9" };
    const { connector } = github(() => found([issue(3), issue(9, other), issue(8, { title: "PRIVATE", html_url: other.html_url }), issue(7, { title: "PRIVATE", repository_url: other.repository_url })]));
    const result = await connector.invoke(search("coupon"), signal());
    expect(result.content).not.toContain("PRIVATE");
    expect(result.content).not.toContain("other/x");
    expect(JSON.parse(result.content)).toMatchObject({ issues: [{ number: 3 }], coverage: expect.stringContaining("3 results outside") });
  });

  it("returns a full issue with comments and discloses what it shortened", async () => {
    const comments = Array.from({ length: 30 }, () => ({ user: { login: "reviewer" }, body: "c".repeat(3_000), created_at: "2026-12-02T00:00:00Z" }));
    const { connector } = github(url => url.pathname.endsWith("/comments") ? comments : issue(5, { body: "b".repeat(40_000), comments: 45 }));
    const result = await connector.invoke(get(5), signal());
    const parsed = JSON.parse(result.content);
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(25_000);
    expect(parsed.issue).toMatchObject({ number: 5, state: "closed", author: "author", url: "https://github.com/acme/checkout/issues/5" });
    expect(parsed.issue.comments[0]).toMatchObject({ author: "reviewer" });
    expect(parsed.truncation).toEqual(["The issue body is shortened.", "Long comments are shortened.", `Only the first ${parsed.issue.comments.length} of 45 comments are included.`]);
  });

  it("answers a pull request number or a missing issue without failing the read", async () => {
    const pull = github(() => issue(6, { title: "PR title", pull_request: {}, html_url: "https://github.com/acme/checkout/pull/6" }));
    const rejected = await pull.connector.invoke(get(6), signal());
    expect(JSON.parse(rejected.content).error).toContain("#6 is a pull request");
    expect(rejected.content).not.toContain("PR title");
    expect(pull.urls).toHaveLength(1);

    const missing = github(() => new Response("{}", { status: 404 }));
    expect(JSON.parse((await missing.connector.invoke(get(404), signal())).content).error).toContain("#404 was not found");

    // A transient failure still throws, and reconcile allows the read to run again.
    const down = github(() => new Response("{}", { status: 503 }));
    await expect(down.connector.invoke(get(5), signal())).rejects.toThrow("503");
    expect((await down.connector.reconcile(get(5), signal())).kind).toBe("absent");
    expect(down.urls).toHaveLength(1);
  });

  it("still reconciles a marker at the end of a long body", async () => {
    const write = effect({ id: "call", name: "github_create_issue", input: { repository: "acme/checkout", title: "t", body: "b", labels: [] } });
    const { connector } = github(() => [issue(2, { body: `${"x".repeat(20_000)}\n\n${correlationMarker(write)}` })]);
    expect((await connector.reconcile(write, signal())).kind).toBe("found");
  });
});
