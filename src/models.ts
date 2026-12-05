/**
 * Minimum cacheable prefix per model. A shorter prefix silently does not
 * cache: no error, just cache_creation_input_tokens of 0.
 */
const MINIMUMS: Array<[RegExp, number]> = [
  [/^claude-(opus-5|fable-5|mythos-5|sonnet-5-5|haiku-5-5)/, 512],
  [/^claude-(opus-4-8|sonnet-5$|sonnet-4-6|sonnet-4-5|opus-4-1|opus-4$|sonnet-4$)/, 1024],
  [/^claude-opus-4-7/, 2048],
  [/^claude-(opus-4-6|opus-4-5|haiku-4-5)/, 4096],
];

export function minCacheableTokens(model: string): number | null {
  for (const [re, n] of MINIMUMS) if (re.test(model)) return n;
  return null;
}
