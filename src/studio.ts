import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProject } from "./load.js";
import { compose } from "./compose.js";
import { lintProject, lintBlock, RULES } from "./lint.js";
import { fingerprint, fingerprintAll, readLock, writeLock, estimateTokens } from "./fingerprint.js";
import { minCacheableTokens } from "./models.js";
import { normalize, varsIn } from "./normalize.js";
import { usedBy, sharedPrefixGroups } from "./analysis.js";
import { KINDS, TIER_OF, type Block, type Kind, type Project } from "./types.js";

const STATIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../studio");
const ID = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)+$/i;
const NAME = /^[a-z0-9][a-z0-9_-]*$/i;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

interface Overrides {
  [blockId: string]: { body: string; vars?: string[] };
}

/** A copy of the project with unsaved editor changes applied, for live preview. */
function withOverrides(project: Project, overrides: Overrides = {}): Project {
  const blocks = new Map(project.blocks);
  for (const [id, o] of Object.entries(overrides)) {
    const b = blocks.get(id);
    if (b) blocks.set(id, { ...b, body: normalize(o.body), vars: o.vars ?? b.vars });
  }
  return { ...project, blocks };
}

async function snapshot(root: string) {
  const project = await loadProject(root);
  const uses = usedBy(project);
  const lock = (await readLock(project.lockfile)) ?? {};
  const groups = sharedPrefixGroups(project);
  return {
    root: project.root,
    kinds: KINDS,
    tiers: TIER_OF,
    rules: RULES,
    blocks: [...project.blocks.values()]
      .sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.id.localeCompare(b.id))
      .map((b) => ({
        id: b.id,
        kind: b.kind,
        tier: TIER_OF[b.kind],
        body: b.body,
        vars: b.vars,
        lintIgnore: b.lintIgnore,
        tokens: estimateTokens(b.body),
        usedBy: uses.get(b.id) ?? [],
        hasTests: existsSync(b.file.replace(/\.md$/, ".test.json")),
      })),
    prompts: [...project.prompts.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((m) => {
        let fp = null;
        try {
          fp = fingerprint(project, m);
        } catch {}
        return {
          name: m.name,
          model: m.model,
          blocks: m.blocks,
          constants: m.constants ?? {},
          ttl: m.cache?.ttl ?? "5m",
          minTokens: minCacheableTokens(m.model),
          fingerprint: fp?.static ?? null,
          locked: lock[m.name]?.static ?? null,
          sharesWith: groups.find((g) => g.includes(m.name))?.filter((n) => n !== m.name) ?? [],
        };
      }),
    findings: lintProject(project),
  };
}

async function preview(root: string, body: { prompt?: string; vars?: Record<string, string>; overrides?: Overrides; block?: string }) {
  const saved = await loadProject(root);
  const project = withOverrides(saved, body.overrides);
  const out: Record<string, unknown> = {};

  // Impact: which prompts' cached prefixes these unsaved edits would change.
  const before = fingerprintAll(saved);
  const after = fingerprintAll(project);
  out.impact = Object.keys(after)
    .filter((n) => before[n]?.static !== after[n]?.static)
    .sort();

  if (body.block) {
    const b = project.blocks.get(body.block);
    if (b) {
      const m = body.prompt ? project.prompts.get(body.prompt) : undefined;
      out.blockFindings = lintBlock(b, m?.constants);
      out.blockTokens = estimateTokens(b.body);
      out.blockVarsUsed = varsIn(b.body);
    }
  }
  if (body.prompt) {
    try {
      const comp = compose(project, body.prompt, { vars: body.vars ?? {}, allowMissing: true });
      out.request = comp.request;
      out.missing = comp.missing;
      out.systemTiers = comp.sections.filter((s) => s.tier !== "request").map((s) => s.tier);
    } catch (e) {
      out.composeError = (e as Error).message;
    }
    out.findings = lintProject(project, body.prompt);
  }
  return out;
}

function serializeBlock(kind: Kind, body: string, vars: string[], lintIgnore: string[]): string {
  let fm = `---\nkind: ${kind}\n`;
  if (vars.length) fm += `vars: [${vars.join(", ")}]\n`;
  if (lintIgnore.length) fm += `lint-ignore: [${lintIgnore.join(", ")}]\n`;
  return `${fm}---\n${normalize(body)}\n`;
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const ch of req) chunks.push(ch as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

export function createStudio(root: string) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const p = url.pathname;

      if (req.method === "GET" && !p.startsWith("/api/")) {
        const file = path.join(STATIC_DIR, p === "/" ? "index.html" : path.normalize(p).replace(/^([/\\])+/, ""));
        if (!file.startsWith(STATIC_DIR) || !existsSync(file)) return send(res, 404, { error: "Not found" });
        res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
        return res.end(await readFile(file));
      }

      if (req.method === "GET" && p === "/api/project") return send(res, 200, await snapshot(root));

      if (req.method === "POST" && p === "/api/preview") return send(res, 200, await preview(root, await readBody(req)));

      if (req.method === "PUT" && p.startsWith("/api/blocks/")) {
        const id = decodeURIComponent(p.slice("/api/blocks/".length));
        const project = await loadProject(root);
        const block = project.blocks.get(id);
        if (!block) return send(res, 404, { error: `No block ${id}` });
        const { body, vars } = await readBody(req);
        await writeFile(block.file, serializeBlock(block.kind, body, vars ?? block.vars, block.lintIgnore));
        return send(res, 200, await snapshot(root));
      }

      if (req.method === "POST" && p === "/api/blocks") {
        const { id } = await readBody(req);
        if (!ID.test(id ?? "")) return send(res, 400, { error: "Use an id like policy/refunds: lowercase letters, digits, - and _." });
        const kind = id.split("/")[0] as Kind;
        if (!KINDS.includes(kind)) return send(res, 400, { error: `The first part must be a kind: ${KINDS.join(", ")}` });
        const project = await loadProject(root);
        if (project.blocks.has(id)) return send(res, 409, { error: `${id} already exists` });
        const file = path.join(project.blocksDir, `${id}.md`);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(
          file,
          serializeBlock(kind, kind === "task" ? "TODO: Say what to do with this input.\n\n{{input}}" : "TODO: Write this block.", kind === "task" ? ["input"] : [], []),
        );
        return send(res, 200, await snapshot(root));
      }

      if (req.method === "PUT" && p.startsWith("/api/prompts/")) {
        const name = decodeURIComponent(p.slice("/api/prompts/".length));
        const project = await loadProject(root);
        const m = project.prompts.get(name);
        if (!m) return send(res, 404, { error: `No prompt ${name}` });
        const patch = await readBody(req);
        const raw = JSON.parse(await readFile(m.file, "utf8"));
        for (const k of ["blocks", "model", "constants"]) if (k in patch) raw[k] = patch[k];
        await writeFile(m.file, JSON.stringify(raw, null, 2) + "\n");
        return send(res, 200, await snapshot(root));
      }

      if (req.method === "POST" && p === "/api/prompts") {
        const { name, from, task } = await readBody(req);
        if (!NAME.test(name ?? "")) return send(res, 400, { error: "Use a name of letters, digits, - and _." });
        const project = await loadProject(root);
        if (project.prompts.has(name)) return send(res, 409, { error: `${name} already exists` });
        const taskId = task || `task/${name}`;
        if (!project.blocks.has(taskId)) {
          const file = path.join(project.blocksDir, `${taskId}.md`);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, serializeBlock("task", "{{input}}", ["input"], []));
        }
        const base = from ? project.prompts.get(from) : undefined;
        const manifest = base
          ? {
              name,
              model: base.model,
              blocks: [...base.blocks.filter((id) => project.blocks.get(id)?.kind !== "task"), taskId],
              ...(base.constants ? { constants: base.constants } : {}),
              ...(base.cache ? { cache: base.cache } : {}),
              ...(base.request ? { request: base.request } : {}),
            }
          : { name, model: "claude-opus-5-5", blocks: [taskId] };
        const file = path.join(project.promptsDir, `${name}.prompt.json`);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify(manifest, null, 2) + "\n");
        return send(res, 200, await snapshot(root));
      }

      if (req.method === "POST" && p === "/api/lock") {
        const project = await loadProject(root);
        await writeLock(project.lockfile, fingerprintAll(project));
        return send(res, 200, await snapshot(root));
      }

      send(res, 404, { error: "Not found" });
    } catch (e) {
      send(res, 500, { error: (e as Error).message });
    }
  });
}

export async function startStudio(root: string, port: number): Promise<void> {
  const server = createStudio(root);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`pcomp studio is running at http://localhost:${port}  (Ctrl+C to stop)`);
  console.log(`Editing ${root}`);
}
