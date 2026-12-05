import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.js";
import { normalize } from "./normalize.js";
import { KINDS, type Block, type Kind, type Project, type ProjectConfig, type PromptManifest } from "./types.js";

export const CONFIG_FILE = "prompt-composer.json";

/** Load every block and prompt manifest under a project root. */
export async function loadProject(root: string): Promise<Project> {
  root = path.resolve(root);
  const configPath = path.join(root, CONFIG_FILE);
  const config: ProjectConfig = existsSync(configPath)
    ? JSON.parse(await readFile(configPath, "utf8"))
    : {};
  const blocksDir = path.join(root, config.blocksDir ?? "blocks");
  const promptsDir = path.join(root, config.promptsDir ?? "prompts");
  const lockfile = path.join(root, config.lockfile ?? "prompt-composer.lock.json");

  const blocks = new Map<string, Block>();
  for (const file of await walk(blocksDir, ".md")) {
    const block = await loadBlock(blocksDir, file);
    if (blocks.has(block.id)) throw new Error(`Duplicate block id ${block.id}`);
    blocks.set(block.id, block);
  }

  const prompts = new Map<string, PromptManifest>();
  for (const file of await walk(promptsDir, ".prompt.json")) {
    const manifest = await loadManifest(file);
    if (prompts.has(manifest.name)) throw new Error(`Duplicate prompt name ${manifest.name}`);
    prompts.set(manifest.name, manifest);
  }

  return { root, blocksDir, promptsDir, lockfile, blocks, prompts };
}

async function loadBlock(blocksDir: string, file: string): Promise<Block> {
  const { data, body } = parseFrontmatter(await readFile(file, "utf8"));
  const id = path.relative(blocksDir, file).replace(/\\/g, "/").replace(/\.md$/, "");
  const kind = (typeof data.kind === "string" ? data.kind : id.split("/")[0]) as Kind;
  if (!KINDS.includes(kind)) {
    throw new Error(
      `${file}: unknown block kind "${kind}". Set kind: to one of ${KINDS.join(", ")}, or put the file in a folder named after its kind.`,
    );
  }
  return {
    id,
    kind,
    body: normalize(body),
    vars: asList(data.vars),
    lintIgnore: asList(data["lint-ignore"]),
    file,
  };
}

async function loadManifest(file: string): Promise<PromptManifest> {
  const raw = JSON.parse(await readFile(file, "utf8"));
  const name = raw.name ?? path.basename(file, ".prompt.json");
  if (typeof raw.model !== "string") throw new Error(`${file}: "model" is required`);
  if (!Array.isArray(raw.blocks)) throw new Error(`${file}: "blocks" must be an array of block ids`);
  return { ...raw, name, file };
}

function asList(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

async function walk(dir: string, suffix: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, suffix)));
    else if (entry.name.endsWith(suffix)) out.push(full);
  }
  // Sorted so that loading order, and anything derived from it, is deterministic.
  return out.sort();
}
