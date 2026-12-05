import type Anthropic from "@anthropic-ai/sdk";
import { interpolate, varsIn } from "./normalize.js";
import { TIER_OF, type Block, type Project, type PromptManifest, type Tier } from "./types.js";

export interface ComposeOptions {
  /** Values for the task block's variables, and for facts block variables. */
  vars?: Record<string, string>;
  /** Override max_tokens. Defaults to the manifest's request.max_tokens, then 16000. */
  maxTokens?: number;
  /**
   * Leave unfilled per-request variables as {{name}} instead of throwing.
   * For previews; never use it for real requests.
   */
  allowMissing?: boolean;
}

export interface Section {
  tier: Tier;
  blocks: Block[];
  text: string;
}

export interface Composition {
  manifest: PromptManifest;
  /** Rendered text grouped by tier, in render order. */
  sections: Section[];
  /** Request params ready for client.messages.create(). */
  request: Anthropic.MessageCreateParamsNonStreaming;
  /** Variables left unfilled (only with allowMissing). */
  missing: string[];
}

export class ComposeError extends Error {}

export function resolveBlocks(project: Project, manifest: PromptManifest): Block[] {
  return manifest.blocks.map((id) => {
    const block = project.blocks.get(id);
    if (!block) throw new ComposeError(`${manifest.name}: no block with id "${id}"`);
    return block;
  });
}

/**
 * Compose a prompt into a Messages API request.
 *
 * Layout:
 *   system[0..n]  static blocks (role, policy, format)   <- breakpoint 1
 *   system[n..m]  session blocks (facts)                 <- breakpoint 2
 *   messages[0]   the task block, with per-request data  (never cached)
 *
 * Breakpoints sit at the end of each stable tier, never on the volatile
 * tail, so requests that differ only in their task data share the cached
 * prefix instead of each writing a cache entry nobody reads.
 */
export function compose(project: Project, name: string, opts: ComposeOptions = {}): Composition {
  const manifest = project.prompts.get(name);
  if (!manifest) throw new ComposeError(`No prompt named "${name}"`);
  const blocks = resolveBlocks(project, manifest);
  const constants = manifest.constants ?? {};
  const vars = opts.vars ?? {};
  const missingVars = new Set<string>();

  const render = (b: Block): string => {
    const values = TIER_OF[b.kind] === "static" ? constants : { ...constants, ...vars };
    const text = interpolate(b.body, values);
    const missing = varsIn(text);
    if (missing.length && opts.allowMissing && TIER_OF[b.kind] !== "static") {
      missing.forEach((v) => missingVars.add(v));
    } else if (missing.length) {
      const where = TIER_OF[b.kind] === "static" ? " (static blocks may only use manifest constants)" : "";
      throw new ComposeError(`${b.id}: no value for ${missing.map((v) => `{{${v}}}`).join(", ")}${where}`);
    }
    return text;
  };

  const sections: Section[] = [];
  for (const tier of ["static", "session", "request"] as const) {
    const inTier = blocks.filter((b) => TIER_OF[b.kind] === tier);
    if (inTier.length) sections.push({ tier, blocks: inTier, text: inTier.map(render).join("\n\n") });
  }

  const cacheControl: Anthropic.CacheControlEphemeral =
    manifest.cache?.ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };

  const system: Anthropic.TextBlockParam[] = [];
  for (const s of sections.filter((s) => s.tier !== "request")) {
    // One text block per tier, with a breakpoint on each, so a change to
    // the facts tier leaves the static tier's cache entry intact.
    system.push({ type: "text", text: s.text, cache_control: cacheControl });
  }

  const task = sections.find((s) => s.tier === "request");
  if (!task) throw new ComposeError(`${manifest.name}: a prompt needs a task block`);

  const extra = { ...(manifest.request ?? {}) };
  const maxTokens = opts.maxTokens ?? (extra.max_tokens as number | undefined) ?? 16000;
  delete extra.max_tokens;

  const request = {
    ...extra,
    model: manifest.model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: "user", content: [{ type: "text", text: task.text }] }],
  } as Anthropic.MessageCreateParamsNonStreaming;

  return { manifest, sections, request, missing: [...missingVars] };
}
