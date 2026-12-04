# Changelog

## 0.1.0 (unreleased)

- First release: createCostShield with daily, per-user and per-feature budgets, pre-call estimate, response cache with pluggable store, usage parsing for OpenAI, Anthropic and Gemini (including cached tokens), pickModel router, and the `analyze` CLI for JSONL/JSON/CSV usage logs.
- Re-check (4 Dec 2026), usage fields verified against the Google, Anthropic, AWS, OpenRouter and Vercel AI SDK documentation:
  - Fixed: Gemini thinking tokens (`thoughtsTokenCount`) and tool-use prompt tokens were not counted; thinking is billed as output.
  - Fixed: Anthropic 1-hour cache writes (2x input) were priced like 5-minute writes (1.25x); new `cacheWrite1h` price and `cache_creation` breakdown.
  - Fixed: budgets could be overspent by concurrent calls (check-then-record race). Budgets are now reserved atomically before the call and settled after; failed calls release the reservation. The pre-call estimate uses the request's max tokens.
  - Fixed: the response cache could serve one user's answer to another; the cache is now per user by default (`cacheScope: 'global'` to share).
  - New usage shapes: Amazon Bedrock Converse, OpenRouter (uses its reported cost), Vercel AI SDK v5 and v6, Gemini Python snake_case, reasoning token counts.
  - New prices: `longContext` rates, `tiers` (batch, flex, priority; read from `service_tier`), dated price entries.
  - New guards: `loopGuard` (on by default) and `rateLimit`, with `LoopDetectedError` and `RateLimitError`; `timeZone` for the budget day; `check` and `track` for streaming.
  - Analyzer: reasoning share, prompt-cache net savings, long-context calls, loops, heavy users, top calls, dated prices and reported costs.
  - Token estimate errs high for non-Latin scripts. No Node-only imports in the library, so it runs on edge runtimes.
