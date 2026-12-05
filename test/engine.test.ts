import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "../src/frontmatter.js";
import { normalize } from "../src/normalize.js";
import {
  loadProject,
  compose,
  lintProject,
  fingerprint,
  fingerprintAll,
  diffLock,
  sharedPrefixGroups,
  copiedParagraphs,
  usedBy,
  minCacheableTokens,
} from "../src/index.js";
import { createStudio } from "../src/studio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLE = path.join(ROOT, "examples/support");
const BAD = path.join(ROOT, "test/fixtures/bad");

async function scratchCopy(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "pcomp-"));
  await cp(EXAMPLE, dir, { recursive: true });
  return dir;
}

test("frontmatter parses scalars and lists", () => {
  const { data, body } = parseFrontmatter("---\nkind: task\nvars: [a, b]\n---\nHello\n");
  assert.equal(data.kind, "task");
  assert.deepEqual(data.vars, ["a", "b"]);
  assert.equal(body, "Hello\n");
});

test("normalize removes editor noise that would change the bytes", () => {
  assert.equal(normalize("\r\n\nline one  \r\nline two\t\n\n"), "line one\nline two");
});

test("compose puts stable tiers in system with breakpoints and the task last", async () => {
  const project = await loadProject(EXAMPLE);
  const { request } = compose(project, "triage", { vars: { customer_plan: "Team", ticket: "Help" } });
  const system = request.system as Array<{ text: string; cache_control?: unknown }>;
  assert.equal(system.length, 2, "one system block per cached tier");
  assert.ok(system.every((s) => s.cache_control), "every cached tier ends in a breakpoint");
  assert.match(system[0].text, /^You are the first-line support agent for Tasklight/);
  assert.match(system[1].text, /^Plans as of the current catalog/);
  const user = request.messages[0].content as Array<{ text: string; cache_control?: unknown }>;
  assert.match(user[0].text, /customer is on the Team plan/);
  assert.equal(user[0].cache_control, undefined, "the volatile tail is never marked");
  assert.equal(request.max_tokens, 4000);
});

test("requests with different task data share identical cached bytes", async () => {
  const project = await loadProject(EXAMPLE);
  const a = compose(project, "triage", { vars: { customer_plan: "Team", ticket: "one" } }).request;
  const b = compose(project, "triage", { vars: { customer_plan: "Business", ticket: "two" } }).request;
  assert.deepEqual(a.system, b.system);
  assert.notDeepEqual(a.messages, b.messages);
});

test("compose refuses missing task variables unless previewing", async () => {
  const project = await loadProject(EXAMPLE);
  assert.throws(() => compose(project, "triage", { vars: { ticket: "x" } }), /customer_plan/);
  const preview = compose(project, "triage", { vars: { ticket: "x" }, allowMissing: true });
  assert.deepEqual(preview.missing, ["customer_plan"]);
});

test("the example lints clean", async () => {
  assert.deepEqual(lintProject(await loadProject(EXAMPLE)), []);
});

test("lint catches the cache-hostile patterns in the bad fixture", async () => {
  const rules = new Set(lintProject(await loadProject(BAD)).map((f) => f.rule));
  for (const r of [
    "unknown-block",
    "order",
    "missing-kind",
    "volatile-var-in-stable",
    "volatile-text-in-stable",
    "undeclared-var",
    "unused-var",
    "role-in-task",
    "rules-in-task",
    "format-in-task",
    "prefix-below-minimum",
  ]) {
    assert.ok(rules.has(r), `expected rule ${r}`);
  }
});

test("prompts with the same stable blocks share a cached prefix", async () => {
  const project = await loadProject(EXAMPLE);
  assert.deepEqual(sharedPrefixGroups(project), [["escalation-review", "triage"]]);
  assert.deepEqual(usedBy(project).get("policy/refunds"), ["escalation-review", "triage"]);
});

test("fingerprints ignore task edits and catch policy edits", async () => {
  const dir = await scratchCopy();
  const before = fingerprintAll(await loadProject(dir));

  const task = path.join(dir, "blocks/task/triage-ticket.md");
  await writeFile(task, (await readFile(task, "utf8")) + "\nBe brief.\n");
  assert.deepEqual(diffLock(before, fingerprintAll(await loadProject(dir))), []);

  const policy = path.join(dir, "blocks/policy/refunds.md");
  await writeFile(policy, (await readFile(policy, "utf8")) + "\n- New rule.\n");
  const drift = diffLock(before, fingerprintAll(await loadProject(dir)));
  assert.deepEqual(drift.map((d) => d.prompt), ["escalation-review", "triage"]);
});

test("fingerprints are stable across whitespace-only edits", async () => {
  const dir = await scratchCopy();
  const p1 = await loadProject(dir);
  const fp1 = fingerprint(p1, p1.prompts.get("triage")!).static;
  const role = path.join(dir, "blocks/role/support-agent.md");
  await writeFile(role, (await readFile(role, "utf8")).replace(/\n/g, "  \r\n") + "\n\n");
  const p2 = await loadProject(dir);
  assert.equal(fingerprint(p2, p2.prompts.get("triage")!).static, fp1);
});

test("copied paragraphs are found across blocks", () => {
  const para = "This is a long shared paragraph that someone pasted into two different blocks instead of sharing one block between them.";
  const mk = (id: string, body: string) => ({ id, kind: "policy" as const, body, vars: [], lintIgnore: [], file: id });
  const found = copiedParagraphs([mk("policy/a", para), mk("policy/b", `Intro.\n\n${para}`)]);
  assert.deepEqual(found.map((f) => f.blocks), [["policy/a", "policy/b"]]);
});

test("model minimums", () => {
  assert.equal(minCacheableTokens("claude-opus-5-5"), 512);
  assert.equal(minCacheableTokens("claude-haiku-4-5"), 4096);
  assert.equal(minCacheableTokens("something-else"), null);
});

test("studio API previews impact and saves blocks", async () => {
  const dir = await scratchCopy();
  const server = createStudio(dir);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const project = await (await fetch(`${base}/api/project`)).json();
    assert.equal(project.prompts.length, 2);

    const preview = await (
      await fetch(`${base}/api/preview`, {
        method: "POST",
        body: JSON.stringify({
          prompt: "triage",
          block: "policy/refunds",
          overrides: { "policy/refunds": { body: "Refunds: none. Today is 2026-12-05." } },
        }),
      })
    ).json();
    assert.deepEqual(preview.impact, ["escalation-review", "triage"]);
    assert.ok(preview.blockFindings.some((f: { rule: string }) => f.rule === "volatile-text-in-stable"));

    const saved = await fetch(`${base}/api/blocks/${encodeURIComponent("task/triage-ticket")}`, {
      method: "PUT",
      body: JSON.stringify({ body: "Triage: {{ticket}}", vars: ["ticket"] }),
    });
    assert.equal(saved.status, 200);
    assert.equal(
      await readFile(path.join(dir, "blocks/task/triage-ticket.md"), "utf8"),
      "---\nkind: task\nvars: [ticket]\n---\nTriage: {{ticket}}\n",
    );

    const created = await fetch(`${base}/api/prompts`, {
      method: "POST",
      body: JSON.stringify({ name: "refund-check", from: "triage" }),
    });
    const after = await created.json();
    assert.deepEqual(
      after.prompts.find((p: { name: string }) => p.name === "refund-check").sharesWith,
      ["escalation-review", "triage"],
    );

    const escape = await fetch(`${base}/..%2f..%2fetc%2fpasswd`);
    assert.equal(escape.status, 404);
  } finally {
    server.close();
  }
});
