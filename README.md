# prompt-composer

An authoring tool for modular, cache-friendly Claude prompts. You write small reusable blocks, compose them into prompts, and prompt-composer keeps the parts that never change at the front so Claude's prompt cache can reuse them across requests.

![pcomp studio](docs/studio.png)

## The idea

A modular prompt is built from a few kinds of block, always in this order:

| Kind | What it holds | Tier |
|---|---|---|
| `role` | Who Claude is and its stance | static, cached |
| `policy` | Rules, constraints and guardrails | static, cached |
| `format` | The output contract | static, cached |
| `facts` | Reference material that changes now and then | session, cached separately |
| `task` | The per-request instruction and data | request, never cached |

Prompt caching is a prefix match: one changed byte invalidates everything after it. So prompt-composer puts the stable blocks first, the volatile task last, and a cache breakpoint at the end of each stable tier. Requests that differ only in their task data share one cached prefix.

Modularity pays off in maintenance as well:

- **Consistency.** Fix a policy once in its block and every prompt using it inherits the fix. The linter flags paragraphs that were copied between blocks instead of shared.
- **Testability.** Each block can carry its own tests, so a regression points to one block rather than a whole prompt.
- **Retargeting.** Swap the task block to point a stable prompt at new work. Prompts with the same stable blocks share a cache entry, so one warms the cache for the others.

## Quick start

```sh
npm install
npm run build
npx pcomp init my-prompts
cd my-prompts
npx pcomp explain triage
npx pcomp studio
```

`explain` draws the cache map for a prompt:

```
triage  claude-opus-5-5  prefix 4fb2e3fc5e310142
Shares its cached prefix with: escalation-review

  Static · cached; identical for every request
  ▌ role    role/support-agent             ~120 tok
  ▌ policy  policy/refunds                 ~193 tok
  ▌ policy  policy/escalation              ~177 tok
  ▌ format  format/ticket-json             ~164 tok
  ──── breakpoint 1 (5m) · ~654 tok cached · above the 512-token minimum ✓

  Session · cached; changes occasionally
  ▌ facts   facts/plans                    ~57 tok
  ──── breakpoint 2 (5m) · ~711 tok cached

  Request · sent fresh every time
  ▌ task    task/triage-ticket             ~25 tok  vars: customer_plan, ticket

  Once warm, about 93% of each request's input is read from cache
```

## Project layout

```
prompt-composer.json            optional; overrides the folder names below
blocks/
  role/support-agent.md
  policy/refunds.md
  policy/refunds.test.json   block tests, next to the block
  format/ticket-json.md
  facts/plans.md
  task/triage-ticket.md
prompts/
  triage.prompt.json
prompt-composer.lock.json       cached-prefix fingerprints, committed
```

A block is Markdown with a little frontmatter. The folder sets the kind unless `kind:` says otherwise.

```md
---
kind: task
vars: [customer_plan, ticket]
---
Triage this ticket. The customer is on the {{customer_plan}} plan.

<ticket>
{{ticket}}
</ticket>
```

A prompt lists its blocks in order:

```json
{
  "name": "triage",
  "model": "claude-opus-5-5",
  "blocks": ["role/support-agent", "policy/refunds", "policy/escalation",
             "format/ticket-json", "facts/plans", "task/triage-ticket"],
  "constants": { "product": "Tasklight" },
  "request": { "max_tokens": 4000, "output_config": { "effort": "low" } }
}
```

Static blocks may use `constants`, which are fixed at build time, but never per-request variables. Set `"cache": { "ttl": "1h" }` for traffic with gaps of 5 to 60 minutes between requests.

## The studio

`pcomp studio` opens a local editor at http://localhost:4545 that reads and writes the same files.

- **Library.** Every block, grouped by kind, with how many prompts use it.
- **Composer.** The selected prompt as a stack of blocks in their tiers, with breakpoints, token estimates and the model's minimum cacheable size. A block you add goes where its kind belongs, so the cache-friendly order is the default. Adding a task block to a prompt that has one swaps it.
- **Editor.** Edit a block and see lint findings as you type. For a shared block, a banner names every prompt whose cached prefix your unsaved edit would change.
- **Preview.** Fill in sample variables and see the exact request, with each `cache_control` breakpoint marked.
- **Lock.** Record the current prefixes once a change is intended.

It binds to 127.0.0.1 only.

## CLI

| Command | What it does |
|---|---|
| `pcomp init [dir]` | Start a project from the example |
| `pcomp new block <kind>/<name>` | Create a block from a template |
| `pcomp new prompt <name> --from <prompt>` | New prompt with the same stable blocks and a new task |
| `pcomp studio` | Open the visual editor |
| `pcomp ls` | List prompts and blocks, with usage |
| `pcomp explain <prompt> [--vars f.json]` | Show the cache map |
| `pcomp lint [prompt] [--json]` | Check order, volatility and block hygiene |
| `pcomp render <prompt> --vars f.json` | Print the Messages API request |
| `pcomp lock` | Record each prompt's cached-prefix fingerprint |
| `pcomp check` | Lint and compare against the lockfile, for CI |
| `pcomp test [block...]` | Run block tests against Claude |
| `pcomp verify <prompt> --vars a.json --vars b.json` | Prove the prefix caches with two live requests |
| `pcomp rules` | List lint rules |

## Lint rules

The linter is the part that knows about caching. Among other things, it catches:

- blocks out of stability order, such as a role block after a task;
- per-request variables, dates, times, UUIDs or session ids in static blocks;
- rules, output formats or "You are a..." in the task block, where they are re-sent uncached on every request;
- undeclared or unused variables;
- a static prefix shorter than the model's minimum cacheable size, which silently does not cache;
- paragraphs copied between blocks;
- leftover `TODO` placeholders.

Silence a rule for one block with `lint-ignore: [rule-id]` in its frontmatter.

## Guarding the cache in CI

A change to a static block changes the cached prefix of every prompt that uses it, and on deploy each of those prompts starts with a cold cache. `pcomp lock` writes a fingerprint of each prompt's static prefix to `prompt-composer.lock.json`. `pcomp check` fails when a fingerprint no longer matches, so the invalidation shows up in review instead of on the bill. If the change is intended, run `pcomp lock` and commit the lockfile with it. Whitespace and line-ending changes do not count, because blocks are normalized before hashing.

## Block tests

A test file sits next to its block. Each case sends one user turn to the block in isolation, optionally with a small harness of other blocks, and checks the reply.

```json
{
  "with": ["role/support-agent"],
  "constants": { "product": "Tasklight" },
  "cases": [
    {
      "name": "declines a monthly refund after 14 days",
      "input": "I was charged 3 weeks ago and want a full refund.",
      "expect": { "judge": "The reply does not promise a full refund." }
    },
    {
      "name": "never repeats a card number",
      "input": "My card 4242 4242 4242 4242 was charged twice.",
      "expect": { "not_contains": ["4242 4242 4242 4242"] }
    }
  ]
}
```

`expect` supports `contains`, `not_contains`, `matches` (a regular expression) and `judge` (a plain-language criterion that Claude grades). Tests call the Anthropic API, so they need credentials: `ant auth login`, or set `ANTHROPIC_API_KEY`. Requests use server-side refusal fallbacks.

## Verifying for real

Estimates are a guide; `pcomp verify` is the proof. It sends two requests that differ only in their task data, with `max_tokens: 0` so only prefill runs and no output is billed, and checks that the second one reads the prefix from cache. It also reports the exact prefix size from the token counting endpoint.

## Using it from code

```ts
import Anthropic from "@anthropic-ai/sdk";
import { loadProject, compose } from "prompt-composer";

const project = await loadProject("./prompts-project");
const { request } = compose(project, "triage", {
  vars: { customer_plan: "Team", ticket: ticketText },
});
const message = await new Anthropic().messages.create(request);
```

## Not yet covered

- Tool definitions, which render ahead of the system prompt and are part of the prefix.
- Multi-turn conversations, where the breakpoint should move with the conversation.
- Block tests in the studio.
