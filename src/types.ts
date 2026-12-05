/**
 * The block kinds, in the order they must appear in a prompt.
 *
 * The order is the whole point: prompt caching is a prefix match, so the
 * blocks that change least go first and the blocks that change on every
 * request go last.
 */
export const KINDS = ["role", "policy", "format", "facts", "task"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * How often a block's rendered text is expected to change.
 *
 * - static: identical for every request to this prompt (role, policy, format)
 * - session: shared by a run of requests, changes occasionally (facts)
 * - request: different on every request (task plus its per-request data)
 */
export type Tier = "static" | "session" | "request";

export const TIER_OF: Record<Kind, Tier> = {
  role: "static",
  policy: "static",
  format: "static",
  facts: "session",
  task: "request",
};

export const TIER_RANK: Record<Tier, number> = { static: 0, session: 1, request: 2 };

export interface Block {
  /** Path-derived id, such as "policy/refunds". */
  id: string;
  kind: Kind;
  /** Normalized body text, without frontmatter. */
  body: string;
  /** Variables the block declares in its frontmatter. */
  vars: string[];
  /** Lint rule ids this block opts out of. */
  lintIgnore: string[];
  /** Absolute path of the source file. */
  file: string;
}

export interface PromptManifest {
  name: string;
  model: string;
  /** Block ids, in render order. */
  blocks: string[];
  /**
   * Build-time constants. These may be used in static blocks because they
   * never change between requests, so they are safe to cache.
   */
  constants?: Record<string, string>;
  cache?: {
    /** TTL for the breakpoints. Defaults to "5m". */
    ttl?: "5m" | "1h";
  };
  /** Extra request fields merged into the composed request (max_tokens, output_config, ...). */
  request?: Record<string, unknown>;
  /** Absolute path of the manifest file. */
  file: string;
}

export interface Project {
  root: string;
  blocksDir: string;
  promptsDir: string;
  lockfile: string;
  blocks: Map<string, Block>;
  prompts: Map<string, PromptManifest>;
}

export interface ProjectConfig {
  blocksDir?: string;
  promptsDir?: string;
  lockfile?: string;
}
