import Anthropic from "@anthropic-ai/sdk";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { KINDS, type Block, type Project } from "./types.js";

/**
 * Block tests: verify one block in isolation, so a regression points to one
 * block instead of a whole prompt.
 *
 * A test file sits next to its block: blocks/policy/refunds.test.json.
 */
export interface BlockTestFile {
  /** Model to test against. Defaults to claude-opus-5-5. */
  model?: string;
  /** Other blocks to include as a minimal harness, such as a role block. */
  with?: string[];
  /** Build-time constants for static blocks. */
  constants?: Record<string, string>;
  /** Extra request fields, such as output_config.effort. */
  request?: Record<string, unknown>;
  cases: BlockTestCase[];
}

export interface BlockTestCase {
  name: string;
  /** The user turn sent after the block. */
  input: string;
  expect: {
    contains?: string[];
    not_contains?: string[];
    /** A regular expression the reply must match. */
    matches?: string;
    /** A plain-language criterion that Claude grades as pass or fail. */
    judge?: string;
  };
}

export interface CaseResult {
  block: string;
  name: string;
  pass: boolean;
  failures: string[];
  reply: string;
}

export function testFileFor(block: Block): string {
  return block.file.replace(/\.md$/, ".test.json");
}

export async function loadBlockTests(block: Block): Promise<BlockTestFile | null> {
  const file = testFileFor(block);
  return existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : null;
}

const DEFAULT_MODEL = "claude-opus-5-5";

export async function runBlockTests(
  project: Project,
  block: Block,
  tests: BlockTestFile,
  client = new Anthropic(),
  onResult?: (r: CaseResult) => void,
): Promise<CaseResult[]> {
  const harness = (tests.with ?? []).map((id) => {
    const b = project.blocks.get(id);
    if (!b) throw new Error(`${testFileFor(block)}: no block with id "${id}" in "with"`);
    return b;
  });
  const ordered = [...harness, block].sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
  const constants = tests.constants ?? {};
  const system = ordered
    .map((b) => b.body.replace(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g, (w, n) => constants[n] ?? w))
    .join("\n\n");
  const model = tests.model ?? DEFAULT_MODEL;

  const results: CaseResult[] = [];
  for (const c of tests.cases) {
    const reply = await ask(client, model, {
      ...(tests.request ?? {}),
      // The harness is identical across cases, so cache it.
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: c.input }],
    });
    const failures: string[] = [];
    const lower = reply.toLowerCase();
    for (const s of c.expect.contains ?? []) {
      if (!lower.includes(s.toLowerCase())) failures.push(`expected to contain "${s}"`);
    }
    for (const s of c.expect.not_contains ?? []) {
      if (lower.includes(s.toLowerCase())) failures.push(`expected not to contain "${s}"`);
    }
    if (c.expect.matches && !new RegExp(c.expect.matches, "i").test(reply)) {
      failures.push(`expected to match /${c.expect.matches}/`);
    }
    if (c.expect.judge) {
      const verdict = await judge(client, model, c.input, reply, c.expect.judge);
      if (!verdict.pass) failures.push(`judge: ${verdict.reason}`);
    }
    const r = { block: block.id, name: c.name, pass: failures.length === 0, failures, reply };
    onResult?.(r);
    results.push(r);
  }
  return results;
}

async function ask(client: Anthropic, model: string, params: Record<string, unknown>): Promise<string> {
  const msg = await client.beta.messages.create({
    model,
    max_tokens: 16000,
    // On a policy decline, the API re-runs the request on a fallback model.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    ...params,
  } as Anthropic.Beta.MessageCreateParamsNonStreaming);
  if (msg.stop_reason === "refusal") return "[refused]";
  return msg.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

async function judge(
  client: Anthropic,
  model: string,
  input: string,
  reply: string,
  criterion: string,
): Promise<{ pass: boolean; reason: string }> {
  const text = await ask(client, model, {
    output_config: {
      effort: "low",
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { pass: { type: "boolean" }, reason: { type: "string" } },
          required: ["pass", "reason"],
          additionalProperties: false,
        },
      },
    },
    messages: [
      {
        role: "user",
        content:
          `Grade one reply against one criterion. Pass only if the reply clearly meets it.\n\n` +
          `<criterion>${criterion}</criterion>\n<input>${input}</input>\n<reply>${reply}</reply>`,
      },
    ],
  });
  try {
    return JSON.parse(text);
  } catch {
    return { pass: false, reason: `grader returned unreadable output: ${text.slice(0, 200)}` };
  }
}
