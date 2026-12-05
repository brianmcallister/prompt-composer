import { varsIn } from "./normalize.js";
import { copiedParagraphs } from "./analysis.js";
import { estimateTokens, staticPrefix } from "./fingerprint.js";
import { minCacheableTokens } from "./models.js";
import { KINDS, TIER_OF, TIER_RANK, type Block, type Project, type PromptManifest } from "./types.js";

export type Severity = "error" | "warning";

export interface Finding {
  rule: string;
  severity: Severity;
  prompt?: string;
  block?: string;
  /** 1-based line in the block body, when the finding points at text. */
  line?: number;
  message: string;
  /** What to do about it, in one sentence. */
  fix: string;
}

export const RULES: Record<string, string> = {
  "unknown-block": "The manifest names a block that does not exist.",
  "duplicate-block": "The same block appears twice in one prompt.",
  "order": "Blocks must go from most stable to most volatile: role, policy, format, facts, task.",
  "task-count": "A prompt has exactly one task block, and it comes last.",
  "missing-kind": "The prompt has no role, policy or format block.",
  "volatile-var-in-stable": "A static block uses a variable that is not a build-time constant.",
  "volatile-text-in-stable": "A static or session block contains text that looks like it changes per request.",
  "undeclared-var": "A block uses a variable its frontmatter does not declare.",
  "unused-var": "A block declares a variable it never uses.",
  "rules-in-task": "The task block carries rules that belong in a policy block.",
  "format-in-task": "The task block specifies output shape that belongs in a format contract.",
  "role-in-task": "The task block sets Claude's role, which belongs in a role block.",
  "prefix-below-minimum": "The cached prefix is shorter than the model's minimum, so it will not cache.",
  "todo": "A block still contains TODO placeholder text.",
  "copied-text": "The same paragraph appears in more than one block, so the copies will drift apart.",
};

interface Pattern {
  re: RegExp;
  what: string;
}

const VOLATILE: Pattern[] = [
  { re: /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?/, what: "a date" },
  { re: /\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm|AM|PM|UTC|Z)?\b/, what: "a clock time" },
  { re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, what: "a UUID" },
  { re: /\b(?:today is|current (?:date|time)|as of now|right now)\b/i, what: "a reference to the current moment" },
  { re: /\b(?:session|request|trace|user)[ _-]?id\s*[:=]\s*\S+/i, what: "a request or session id" },
];

const RULE_LANGUAGE: Pattern[] = [
  { re: /\b(?:always|never)\b/i, what: '"always" or "never"' },
  { re: /\byou (?:must|should not|shouldn't|may not)\b/i, what: '"you must" style rules' },
  { re: /\bdo not\b|\bdon't\b/i, what: '"do not" style rules' },
];

const FORMAT_LANGUAGE: Pattern[] = [
  { re: /\b(?:respond|reply|answer|output)\b[^.\n]{0,40}\b(?:json|yaml|xml|markdown|table|bullet)/i, what: "an output format" },
  { re: /\b(?:output|response) (?:format|schema|shape)\b/i, what: "an output format" },
];

const ROLE_LANGUAGE: Pattern[] = [{ re: /^\s*you are (?:a|an|the)\b/im, what: '"You are a ..."' }];

function firstMatch(body: string, patterns: Pattern[]): { line: number; what: string; text: string } | null {
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    // Ignore variable placeholders, so {{date}} in a task is not flagged as text.
    const line = lines[i].replace(/\{\{[^}]*\}\}/g, "");
    for (const p of patterns) {
      const m = p.re.exec(line);
      if (m) return { line: i + 1, what: p.what, text: m[0].trim() };
    }
  }
  return null;
}

/** Lint findings that depend only on one block. */
export function lintBlock(block: Block, constants: Record<string, string> = {}): Finding[] {
  const out: Finding[] = [];
  const ignored = (rule: string) => block.lintIgnore.includes(rule);
  const push = (f: Omit<Finding, "block">) => {
    if (!ignored(f.rule)) out.push({ ...f, block: block.id });
  };
  const tier = TIER_OF[block.kind];
  const used = varsIn(block.body);

  if (tier === "static") {
    for (const v of used.filter((v) => !(v in constants))) {
      push({
        rule: "volatile-var-in-stable",
        severity: "error",
        line: lineOf(block.body, `{{${v}`),
        message: `{{${v}}} is in a ${block.kind} block. Anything filled in per request breaks the cached prefix for every request.`,
        fix: `Move {{${v}}} into the task block, or define it under "constants" in the prompt manifest if it never changes.`,
      });
    }
  } else {
    for (const v of used.filter((v) => !block.vars.includes(v) && !(v in constants))) {
      push({
        rule: "undeclared-var",
        severity: "error",
        line: lineOf(block.body, `{{${v}`),
        message: `{{${v}}} is used but not declared.`,
        fix: `Add it to the frontmatter: vars: [${[...block.vars, v].join(", ")}]`,
      });
    }
    for (const v of block.vars.filter((v) => !used.includes(v))) {
      push({
        rule: "unused-var",
        severity: "warning",
        message: `${v} is declared but never used.`,
        fix: `Use {{${v}}} in the body or remove it from vars.`,
      });
    }
  }

  const todo = firstMatch(block.body, [{ re: /\bTODO\b/, what: "TODO" }]);
  if (todo) {
    push({
      rule: "todo",
      severity: "warning",
      line: todo.line,
      message: `Line ${todo.line} still has placeholder text.`,
      fix: "Replace the TODO with the real content before shipping this block.",
    });
  }

  if (tier !== "request") {
    const hit = firstMatch(block.body, VOLATILE);
    if (hit) {
      push({
        rule: "volatile-text-in-stable",
        severity: "warning",
        line: hit.line,
        message: `Line ${hit.line} contains ${hit.what} ("${hit.text}"). If it changes between requests, nothing after it can be cached.`,
        fix: `Move it to the task block. If it is fixed text, silence this with lint-ignore: [volatile-text-in-stable].`,
      });
    }
  }

  if (block.kind === "task") {
    const checks: Array<[string, Pattern[], string, string]> = [
      ["role-in-task", ROLE_LANGUAGE, "sets Claude's role", "Move it to a role block, where it is cached once for every request."],
      ["rules-in-task", RULE_LANGUAGE, "states a standing rule", "If the rule applies to every request, move it to a policy block so it is cached."],
      ["format-in-task", FORMAT_LANGUAGE, "pins the output shape", "Move it to a format contract so every request shares it."],
    ];
    for (const [rule, patterns, what, fix] of checks) {
      const hit = firstMatch(block.body, patterns);
      if (hit) {
        push({
          rule,
          severity: "warning",
          line: hit.line,
          message: `Line ${hit.line} ${what} (${hit.what}). Text in the task block is re-sent uncached on every request.`,
          fix,
        });
      }
    }
  }
  return out;
}

/** Lint one prompt: its block order and shape, plus each of its blocks. */
export function lintPrompt(project: Project, manifest: PromptManifest): Finding[] {
  const out: Finding[] = [];
  const p = manifest.name;
  const blocks: Block[] = [];
  const seen = new Set<string>();

  for (const id of manifest.blocks) {
    const b = project.blocks.get(id);
    if (!b) {
      out.push({
        rule: "unknown-block",
        severity: "error",
        prompt: p,
        message: `No block with id "${id}".`,
        fix: `Create blocks/${id}.md, or fix the id in ${shortPath(project, manifest.file)}.`,
      });
      continue;
    }
    if (seen.has(id)) {
      out.push({ rule: "duplicate-block", severity: "error", prompt: p, block: id, message: `${id} appears twice.`, fix: "Remove the second one." });
      continue;
    }
    seen.add(id);
    blocks.push(b);
  }

  for (let i = 1; i < blocks.length; i++) {
    const prev = blocks[i - 1];
    const cur = blocks[i];
    if (KINDS.indexOf(cur.kind) < KINDS.indexOf(prev.kind)) {
      const tierBreak = TIER_RANK[TIER_OF[cur.kind]] < TIER_RANK[TIER_OF[prev.kind]];
      out.push({
        rule: "order",
        severity: tierBreak ? "error" : "warning",
        prompt: p,
        block: cur.id,
        message: tierBreak
          ? `${cur.id} (${cur.kind}) comes after ${prev.id} (${prev.kind}). A more stable block after a volatile one cannot share the cached prefix.`
          : `${cur.id} (${cur.kind}) comes after ${prev.id} (${prev.kind}). Keep the conventional order role, policy, format so blocks line up across prompts.`,
        fix: `Reorder to: ${[...blocks].sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)).map((b) => b.id).join(", ")}`,
      });
      break;
    }
  }

  const tasks = blocks.filter((b) => b.kind === "task");
  if (tasks.length !== 1) {
    out.push({
      rule: "task-count",
      severity: "error",
      prompt: p,
      message: tasks.length === 0 ? "There is no task block." : `There are ${tasks.length} task blocks.`,
      fix: tasks.length === 0 ? "Add one task block at the end." : "Merge them into one task block.",
    });
  }

  for (const kind of ["role", "policy", "format"] as const) {
    if (!blocks.some((b) => b.kind === kind)) {
      out.push({
        rule: "missing-kind",
        severity: "warning",
        prompt: p,
        message: `There is no ${kind} block.`,
        fix:
          kind === "format"
            ? "Add a format contract so output shape is pinned once, in the cached prefix."
            : `Add a ${kind} block so it is cached with the rest of the stable prefix.`,
      });
    }
  }

  for (const b of blocks) {
    for (const f of lintBlock(b, manifest.constants)) out.push({ ...f, prompt: p });
  }

  const min = minCacheableTokens(manifest.model);
  if (min && blocks.every((b) => project.blocks.has(b.id))) {
    const tokens = estimateTokens(staticPrefix(project, { ...manifest, blocks: blocks.map((b) => b.id) }));
    if (tokens < min) {
      out.push({
        rule: "prefix-below-minimum",
        severity: "warning",
        prompt: p,
        message: `The static prefix is about ${tokens} tokens; ${manifest.model} only caches prefixes of ${min} tokens or more.`,
        fix: "Either accept no caching for this prompt or move shared material (examples, reference docs) into the stable blocks. Run pcomp verify for the exact count.",
      });
    }
  }
  return out;
}

export function lintProject(project: Project, only?: string): Finding[] {
  const names = only ? [only] : [...project.prompts.keys()].sort();
  const out: Finding[] = [];
  for (const name of names) {
    const m = project.prompts.get(name);
    if (!m) throw new Error(`No prompt named "${name}"`);
    out.push(...lintPrompt(project, m));
  }
  if (!only) {
    const used = new Set([...project.prompts.values()].flatMap((m) => m.blocks));
    for (const b of [...project.blocks.values()].sort((a, z) => a.id.localeCompare(z.id))) {
      if (!used.has(b.id)) out.push(...lintBlock(b));
    }
    for (const c of copiedParagraphs(project.blocks.values())) {
      out.push({
        rule: "copied-text",
        severity: "warning",
        block: c.blocks[0],
        message: `This paragraph is copied in ${c.blocks.join(", ")}: "${c.text.slice(0, 80)}..."`,
        fix: "Move it into one shared block and reference that block from each prompt.",
      });
    }
  }
  return out;
}

function lineOf(body: string, needle: string): number | undefined {
  const i = body.split("\n").findIndex((l) => l.includes(needle));
  return i === -1 ? undefined : i + 1;
}

function shortPath(project: Project, file: string): string {
  return file.startsWith(project.root) ? file.slice(project.root.length + 1) : file;
}
