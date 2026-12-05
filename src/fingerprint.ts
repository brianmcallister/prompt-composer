import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolveBlocks } from "./compose.js";
import { interpolate } from "./normalize.js";
import { TIER_OF, type Project, type PromptManifest } from "./types.js";

export interface Fingerprint {
  model: string;
  /** sha256 of everything up to breakpoint 1: model plus static blocks. */
  static: string;
  /** Block ids that make up the static prefix, for readable diffs in review. */
  staticBlocks: string[];
  /** Estimated tokens in the static prefix. */
  staticTokens: number;
}

export type Lock = Record<string, Fingerprint>;

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** Rough token estimate. `pcomp verify` gets the real count from the API. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export function staticPrefix(project: Project, manifest: PromptManifest): string {
  const constants = manifest.constants ?? {};
  return resolveBlocks(project, manifest)
    .filter((b) => TIER_OF[b.kind] === "static")
    .map((b) => interpolate(b.body, constants))
    .join("\n\n");
}

export function fingerprint(project: Project, manifest: PromptManifest): Fingerprint {
  const text = staticPrefix(project, manifest);
  return {
    model: manifest.model,
    // The model is part of the key: caches are model-scoped.
    static: sha(JSON.stringify([manifest.model, manifest.cache?.ttl ?? "5m", text])),
    staticBlocks: resolveBlocks(project, manifest)
      .filter((b) => TIER_OF[b.kind] === "static")
      .map((b) => b.id),
    staticTokens: estimateTokens(text),
  };
}

export function fingerprintAll(project: Project): Lock {
  const lock: Lock = {};
  for (const name of [...project.prompts.keys()].sort()) {
    lock[name] = fingerprint(project, project.prompts.get(name)!);
  }
  return lock;
}

export async function readLock(file: string): Promise<Lock | null> {
  return existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : null;
}

export async function writeLock(file: string, lock: Lock): Promise<void> {
  await writeFile(file, JSON.stringify(lock, null, 2) + "\n");
}

export interface LockDrift {
  prompt: string;
  kind: "changed" | "added" | "removed";
  before?: Fingerprint;
  after?: Fingerprint;
}

export function diffLock(before: Lock, after: Lock): LockDrift[] {
  const drift: LockDrift[] = [];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[name];
    const b = after[name];
    if (!a) drift.push({ prompt: name, kind: "added", after: b });
    else if (!b) drift.push({ prompt: name, kind: "removed", before: a });
    else if (a.static !== b.static) drift.push({ prompt: name, kind: "changed", before: a, after: b });
  }
  return drift.sort((x, y) => x.prompt.localeCompare(y.prompt));
}
