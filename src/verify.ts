import Anthropic from "@anthropic-ai/sdk";
import { compose } from "./compose.js";
import type { Project } from "./types.js";

export interface VerifyResult {
  /** Exact token count of the cached tiers, from the token counting endpoint. */
  prefixTokens: number;
  first: Anthropic.Usage;
  second: Anthropic.Usage;
  /** True when the second request read the prefix the first one wrote. */
  hit: boolean;
}

/**
 * Prove the prefix caches: send two requests that differ only in their task
 * data, with max_tokens 0 so the API only runs prefill and bills no output,
 * then check that the second one read from the cache.
 */
export async function verifyCaching(
  project: Project,
  name: string,
  varsA: Record<string, string>,
  varsB: Record<string, string>,
  client = new Anthropic(),
): Promise<VerifyResult> {
  const a = compose(project, name, { vars: varsA, maxTokens: 0 }).request;
  const b = compose(project, name, { vars: varsB, maxTokens: 0 }).request;
  // max_tokens 0 is rejected alongside structured outputs, and the format
  // contract is part of the system prompt anyway, so drop output_config.format.
  for (const r of [a, b]) {
    const oc = (r as { output_config?: Record<string, unknown> }).output_config;
    if (oc?.format) delete oc.format;
    delete (r as { stream?: unknown }).stream;
  }

  const counted = await client.messages.countTokens({
    model: a.model,
    system: a.system,
    messages: [{ role: "user", content: "." }],
  });

  const first = await client.messages.create(a);
  const second = await client.messages.create(b);
  return {
    prefixTokens: counted.input_tokens,
    first: first.usage,
    second: second.usage,
    hit: (second.usage.cache_read_input_tokens ?? 0) > 0,
  };
}
