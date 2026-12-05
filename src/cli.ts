#!/usr/bin/env node
import { readFile, writeFile, mkdir, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProject } from "./load.js";
import { compose, ComposeError } from "./compose.js";
import { lintProject, lintPrompt, RULES, type Finding } from "./lint.js";
import { fingerprint, fingerprintAll, readLock, writeLock, diffLock, estimateTokens } from "./fingerprint.js";
import { minCacheableTokens } from "./models.js";
import { usedBy, sharedPrefixGroups } from "./analysis.js";
import { loadBlockTests, runBlockTests } from "./testing.js";
import { verifyCaching } from "./verify.js";
import { KINDS, TIER_OF, type Kind, type Project } from "./types.js";
import { c, pad } from "./ui.js";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const HELP = `${c.bold("pcomp")}: author modular, cache-friendly Claude prompts

${c.bold("Author")}
  pcomp init [dir]                       Start a project from the example
  pcomp new block <kind>/<name>          Create a block (kinds: ${KINDS.join(", ")})
  pcomp new prompt <name> [--from <prompt>] [--task <block>]
                                           Create a prompt; --from reuses another
                                           prompt's stable blocks with a new task
  pcomp studio [--port 4545]             Open the visual editor
  pcomp ls                               List prompts and blocks

${c.bold("Inspect")}
  pcomp explain <prompt> [--vars file]   Show the cache map for a prompt
  pcomp lint [prompt] [--json]           Check order, volatility and block hygiene
  pcomp render <prompt> --vars file      Print the Messages API request as JSON

${c.bold("Guard and verify")}
  pcomp lock                             Record each prompt's cached-prefix fingerprint
  pcomp check                            Lint, and fail if a cached prefix changed
                                           without a re-lock (for CI)
  pcomp test [block...]                  Run block tests against Claude
  pcomp verify <prompt> --vars a.json --vars b.json
                                           Prove the prefix caches with two live requests

Options: -C <dir> runs in another project directory.`;

interface Args {
  _: string[];
  flags: Record<string, string[]>;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-C") (out.flags.C ??= []).push(argv[++i]);
    else if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) (out.flags[key] ??= []).push("true");
      else (out.flags[key] ??= []).push(argv[++i]);
    } else out._.push(a);
  }
  return out;
}

const flag = (a: Args, k: string) => a.flags[k]?.[0];

async function readVars(file: string | undefined): Promise<Record<string, string>> {
  if (!file) return {};
  const raw = JSON.parse(await readFile(file, "utf8"));
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
}

function printFindings(findings: Finding[]) {
  if (!findings.length) {
    console.log(c.green("✓ No problems found."));
    return;
  }
  let lastHeader = "";
  for (const f of findings) {
    const header = f.prompt ? `prompt ${f.prompt}` : "project";
    if (header !== lastHeader) {
      console.log(`\n${c.bold(header)}`);
      lastHeader = header;
    }
    const sev = f.severity === "error" ? c.red("error  ") : c.yellow("warning");
    const where = f.block ? c.dim(` ${f.block}${f.line ? `:${f.line}` : ""}`) : "";
    console.log(`  ${sev} ${f.message}${where}`);
    console.log(`          ${c.dim(`↳ ${f.fix}  [${f.rule}]`)}`);
  }
  const errors = findings.filter((f) => f.severity === "error").length;
  console.log(`\n${errors ? c.red(`${errors} error(s)`) : c.green("0 errors")}, ${findings.length - errors} warning(s)`);
}

function explain(project: Project, name: string, vars: Record<string, string>) {
  const m = project.prompts.get(name);
  if (!m) throw new ComposeError(`No prompt named "${name}"`);
  const fp = fingerprint(project, m);
  const shared = sharedPrefixGroups(project).find((g) => g.includes(name))?.filter((n) => n !== name) ?? [];
  const min = minCacheableTokens(m.model);
  const ttl = m.cache?.ttl ?? "5m";

  console.log(`\n${c.bold(name)}  ${c.dim(m.model)}  ${c.dim(`prefix ${fp.static}`)}`);
  if (shared.length) console.log(c.green(`Shares its cached prefix with: ${shared.join(", ")}`));

  const tiers = [
    { tier: "static", label: "Static", note: "cached; identical for every request" },
    { tier: "session", label: "Session", note: "cached; changes occasionally" },
    { tier: "request", label: "Request", note: "sent fresh every time" },
  ] as const;
  let cached = 0;
  let fresh = 0;
  let bp = 0;
  for (const t of tiers) {
    const blocks = m.blocks.map((id) => project.blocks.get(id)!).filter((b) => b && TIER_OF[b.kind] === t.tier);
    if (!blocks.length) continue;
    console.log(`\n  ${c.bold(t.label)} ${c.dim(`· ${t.note}`)}`);
    let tierTokens = 0;
    for (const b of blocks) {
      const tok = estimateTokens(b.body);
      tierTokens += tok;
      const color = c.kind[b.kind];
      const extra = b.vars.length ? c.dim(`  vars: ${b.vars.join(", ")}`) : "";
      console.log(`  ${color("▌")} ${color(pad(b.kind, 7))} ${pad(b.id, 30)} ${c.dim(`~${tok} tok`)}${extra}`);
    }
    if (t.tier === "request") {
      fresh += tierTokens + Object.values(vars).reduce((n, v) => n + estimateTokens(v), 0);
    } else {
      cached += tierTokens;
      bp++;
      const minNote =
        t.tier === "static" && min
          ? cached >= min
            ? c.green(` · above the ${min}-token minimum ✓`)
            : c.yellow(` · below the ${min}-token minimum, will not cache`)
          : "";
      console.log(`  ${c.cyan(`──── breakpoint ${bp} (${ttl}) · ~${cached} tok cached`)}${minNote}`);
    }
  }
  const total = cached + fresh;
  if (total) {
    console.log(
      `\n  Once warm, about ${c.bold(`${Math.round((cached / total) * 100)}%`)} of each request's input is read from cache ` +
        c.dim(`(~${cached} cached, ~${fresh} fresh${Object.keys(vars).length ? "" : "; pass --vars for a better estimate"})`),
    );
  }
  const findings = lintPrompt(project, m);
  const errors = findings.filter((f) => f.severity === "error").length;
  console.log(
    `  Lint: ${errors ? c.red(`${errors} error(s)`) : c.green("0 errors")}, ${findings.length - errors} warning(s)` +
      (findings.length ? c.dim(`  (pcomp lint ${name})`) : ""),
  );
  console.log();
}

const BLOCK_TEMPLATES: Record<Kind, (name: string) => string> = {
  role: () => "TODO: Say who Claude is for this product and the stance it takes.\n",
  policy: () => "Rules:\n\n- TODO: A rule that holds for every request.\n",
  format: () => "Output contract. TODO: Describe the exact shape of the response.\n",
  facts: () => "TODO: Reference facts Claude needs, such as catalogs, definitions or documentation.\n",
  task: () => "TODO: Say what to do with this input.\n\n<input>\n{{input}}\n</input>\n",
};

const BLOCK_TIPS: Record<Kind, string> = {
  role: "Keep it free of anything that changes per request: it sits at the very front of the cached prefix.",
  policy: "Write rules that hold for every request. Fix a rule here once and every prompt using this block inherits it.",
  format: "Pin the output shape once, here, instead of restating it in each task.",
  facts: "Facts get their own breakpoint, so updating them leaves the role, policy and format cache intact.",
  task: "Only per-request material goes here. Declare each {{var}} in the frontmatter's vars list.",
};

async function newBlock(project: Project, spec: string) {
  const [kind, ...rest] = spec.split("/");
  if (!/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)+$/.test(spec) || !KINDS.includes(kind as Kind)) {
    throw new Error(
      `Use the form <kind>/<name> in lowercase letters, digits, - and _, where kind is one of ${KINDS.join(", ")}. Example: policy/refunds`,
    );
  }
  const file = path.join(project.blocksDir, `${spec}.md`);
  if (existsSync(file)) throw new Error(`${spec} already exists at ${file}`);
  await mkdir(path.dirname(file), { recursive: true });
  const vars = kind === "task" ? "vars: [input]\n" : "";
  await writeFile(file, `---\nkind: ${kind}\n${vars}---\n${BLOCK_TEMPLATES[kind as Kind](rest.join("/"))}`);
  console.log(`${c.green("Created")} ${path.relative(process.cwd(), file)}`);
  console.log(c.dim(BLOCK_TIPS[kind as Kind]));
}

async function newPrompt(project: Project, name: string, args: Args) {
  const file = path.join(project.promptsDir, `${name}.prompt.json`);
  if (existsSync(file)) throw new Error(`A prompt named ${name} already exists at ${file}`);
  const from = flag(args, "from");
  let task = flag(args, "task");
  let manifest: Record<string, unknown>;
  if (from) {
    const base = project.prompts.get(from);
    if (!base) throw new Error(`No prompt named "${from}" to copy from`);
    if (!task) {
      task = `task/${name}`;
      await newBlock(project, task);
    }
    const { file: _f, name: _n, ...rest } = base;
    manifest = { name, ...rest, blocks: [...base.blocks.filter((id) => project.blocks.get(id)?.kind !== "task"), task] };
  } else {
    if (!task) {
      task = `task/${name}`;
      await newBlock(project, task);
    }
    manifest = { name, model: flag(args, "model") ?? "claude-opus-5-5", blocks: [task] };
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`${c.green("Created")} ${path.relative(process.cwd(), file)}`);
  if (from) console.log(c.dim(`Same stable blocks as ${from}, so both prompts share one cached prefix.`));
  else console.log(c.dim("Add role, policy and format blocks to give it a cached prefix (pcomp lint will remind you)."));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = args._;
  const root = path.resolve(flag(args, "C") ?? ".");

  if (!cmd || cmd === "help" || args.flags.help) {
    console.log(HELP);
    return;
  }

  if (cmd === "init") {
    const dir = path.resolve(root, rest[0] ?? ".");
    if (existsSync(path.join(dir, "prompt-composer.json"))) throw new Error(`${dir} already has a prompt-composer.json`);
    await cp(path.join(PKG_ROOT, "examples/support"), dir, { recursive: true });
    console.log(`${c.green("Created")} a prompt project in ${path.relative(process.cwd(), dir) || "."}`);
    console.log(`Next: ${c.bold("pcomp explain triage")} to see the cache map, or ${c.bold("pcomp studio")} to edit visually.`);
    return;
  }

  const project = await loadProject(root);

  switch (cmd) {
    case "new": {
      const [what, name] = rest;
      if (what === "block" && name) return newBlock(project, name);
      if (what === "prompt" && name) return newPrompt(project, name, args);
      throw new Error("Usage: pcomp new block <kind>/<name>  |  pcomp new prompt <name> [--from <prompt>]");
    }
    case "ls": {
      const uses = usedBy(project);
      console.log(c.bold("Prompts"));
      for (const m of [...project.prompts.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        console.log(`  ${pad(m.name, 24)} ${c.dim(m.model)}  ${c.dim(`${m.blocks.length} blocks`)}`);
      }
      console.log(`\n${c.bold("Blocks")}`);
      for (const kind of KINDS) {
        for (const b of [...project.blocks.values()].filter((b) => b.kind === kind).sort((a, b) => a.id.localeCompare(b.id))) {
          const n = uses.get(b.id)!.length;
          console.log(`  ${c.kind[kind]("▌")} ${pad(b.id, 30)} ${n ? c.dim(`used by ${n}`) : c.yellow("unused")}`);
        }
      }
      return;
    }
    case "explain": {
      if (!rest[0]) throw new Error("Usage: pcomp explain <prompt>");
      return explain(project, rest[0], await readVars(flag(args, "vars")));
    }
    case "lint": {
      const findings = lintProject(project, rest[0]);
      if (flag(args, "json")) console.log(JSON.stringify(findings, null, 2));
      else printFindings(findings);
      if (findings.some((f) => f.severity === "error")) process.exitCode = 1;
      return;
    }
    case "render": {
      if (!rest[0]) throw new Error("Usage: pcomp render <prompt> --vars file.json");
      const { request } = compose(project, rest[0], { vars: await readVars(flag(args, "vars")) });
      console.log(JSON.stringify(request, null, 2));
      return;
    }
    case "lock": {
      const before = (await readLock(project.lockfile)) ?? {};
      const after = fingerprintAll(project);
      await writeLock(project.lockfile, after);
      const drift = diffLock(before, after);
      console.log(`${c.green("Locked")} ${Object.keys(after).length} prompt(s) in ${path.relative(process.cwd(), project.lockfile)}`);
      for (const d of drift) console.log(c.dim(`  ${d.kind}: ${d.prompt}`));
      return;
    }
    case "check": {
      const findings = lintProject(project);
      const errors = findings.filter((f) => f.severity === "error");
      if (errors.length) printFindings(errors);
      const lock = await readLock(project.lockfile);
      if (!lock) {
        console.log(c.red(`No lockfile at ${path.relative(process.cwd(), project.lockfile)}. Run pcomp lock and commit it.`));
        process.exitCode = 1;
        return;
      }
      const drift = diffLock(lock, fingerprintAll(project));
      for (const d of drift) {
        if (d.kind === "changed") {
          console.log(
            `${c.red("changed")} ${d.prompt}: its cached prefix changed (${d.before!.static} → ${d.after!.static}). ` +
              `Deploying this invalidates every cache entry for it.`,
          );
        } else console.log(`${c.red(d.kind)} ${d.prompt}`);
      }
      if (drift.length) console.log(c.dim("If the change is intended, run pcomp lock and commit the lockfile with it."));
      if (errors.length || drift.length) process.exitCode = 1;
      else console.log(c.green(`✓ ${Object.keys(lock).length} prompt(s) lint clean and match the lockfile.`));
      return;
    }
    case "test": {
      const ids = rest.length ? rest : [...project.blocks.keys()].sort();
      let pass = 0;
      let fail = 0;
      let ran = 0;
      for (const id of ids) {
        const block = project.blocks.get(id);
        if (!block) throw new Error(`No block with id "${id}"`);
        const tests = await loadBlockTests(block);
        if (!tests) {
          if (rest.length) console.log(c.yellow(`${id} has no tests (expected ${id}.test.json)`));
          continue;
        }
        ran++;
        console.log(c.bold(id));
        await runBlockTests(project, block, tests, undefined, (r) => {
          r.pass ? pass++ : fail++;
          console.log(`  ${r.pass ? c.green("✓") : c.red("✗")} ${r.name}`);
          for (const f of r.failures) console.log(c.dim(`      ${f}`));
        });
      }
      if (!ran) console.log(c.dim("No block tests found. Add one next to a block, such as blocks/policy/refunds.test.json."));
      else console.log(`\n${fail ? c.red(`${fail} failed`) : c.green("all passed")}, ${pass} passed`);
      if (fail) process.exitCode = 1;
      return;
    }
    case "verify": {
      const name = rest[0];
      const files = args.flags.vars ?? [];
      if (!name || files.length !== 2) {
        throw new Error("Usage: pcomp verify <prompt> --vars a.json --vars b.json (two different requests)");
      }
      console.log(c.dim("Sending two max_tokens: 0 requests (prefill only, no output billed)..."));
      const r = await verifyCaching(project, name, await readVars(files[0]), await readVars(files[1]));
      console.log(`Cached tiers: ${r.prefixTokens} tokens (exact)`);
      console.log(`Request 1: wrote ${r.first.cache_creation_input_tokens ?? 0}, read ${r.first.cache_read_input_tokens ?? 0}, uncached ${r.first.input_tokens}`);
      console.log(`Request 2: wrote ${r.second.cache_creation_input_tokens ?? 0}, read ${r.second.cache_read_input_tokens ?? 0}, uncached ${r.second.input_tokens}`);
      if (r.hit) console.log(c.green("✓ The second request read the prefix from cache."));
      else {
        console.log(c.red("✗ No cache read. Check pcomp lint, the model's minimum prefix size, and that both requests used the same workspace."));
        process.exitCode = 1;
      }
      return;
    }
    case "studio": {
      const { startStudio } = await import("./studio.js");
      await startStudio(project.root, Number(flag(args, "port") ?? 4545));
      return;
    }
    case "rules": {
      for (const [id, desc] of Object.entries(RULES)) console.log(`${pad(id, 26)} ${c.dim(desc)}`);
      return;
    }
    default:
      throw new Error(`Unknown command "${cmd}". Run pcomp help.`);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (/Could not resolve authentication method/.test(msg)) {
    console.error(c.red("No Anthropic credentials found."));
    console.error("Run `ant auth login` (or set ANTHROPIC_API_KEY), then try again.");
  } else console.error(c.red(msg));
  process.exitCode = 1;
});
