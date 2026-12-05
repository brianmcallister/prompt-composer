import { fingerprint } from "./fingerprint.js";
import type { Block, Project } from "./types.js";

/** Which prompts use each block. Answers "if I fix this, who inherits it?" */
export function usedBy(project: Project): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const id of project.blocks.keys()) out.set(id, []);
  for (const m of [...project.prompts.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    for (const id of m.blocks) out.get(id)?.push(m.name);
  }
  return out;
}

/**
 * Groups of prompts whose static prefix is byte-identical on the same model.
 * They read and write the same cache entry, so a request to one warms the
 * cache for all of them. This is cache alignment paying off.
 */
export function sharedPrefixGroups(project: Project): string[][] {
  const byHash = new Map<string, string[]>();
  for (const m of project.prompts.values()) {
    try {
      const h = fingerprint(project, m).static;
      byHash.set(h, [...(byHash.get(h) ?? []), m.name]);
    } catch {
      // Prompts that reference missing blocks are reported by lint instead.
    }
  }
  return [...byHash.values()].filter((g) => g.length > 1).map((g) => g.sort());
}

export interface CopiedText {
  text: string;
  blocks: string[];
}

/**
 * Paragraphs that appear word for word in more than one block. Copies drift
 * apart over time; one shared block cannot.
 */
export function copiedParagraphs(blocks: Iterable<Block>, minLength = 120): CopiedText[] {
  const where = new Map<string, Set<string>>();
  for (const b of blocks) {
    for (const para of b.body.split(/\n{2,}/)) {
      const key = para.replace(/\s+/g, " ").trim();
      if (key.length < minLength) continue;
      if (!where.has(key)) where.set(key, new Set());
      where.get(key)!.add(b.id);
    }
  }
  return [...where.entries()]
    .filter(([, ids]) => ids.size > 1)
    .map(([text, ids]) => ({ text, blocks: [...ids].sort() }));
}
