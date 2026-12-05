---
kind: format
---
Output contract. Respond with exactly one JSON object and nothing else: no prose before or after it, no code fences.

The object has these fields:

- "category": one of "billing", "bug", "account", "legal", "how-to", "feedback".
- "priority": one of "urgent", "high", "normal", "low".
- "summary": one or two sentences a support engineer can read in five seconds.
- "policy_notes": an array of short strings, one per policy rule that applies. Use an empty array if none apply.
- "reply_draft": a short, friendly reply to the customer, or null if a human must write it.
- "confidence": a number from 0 to 1 for how sure you are of the category and priority.
