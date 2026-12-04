---
name: llm-cost-review
description: "Audits and cuts an app's OpenAI, Claude or Gemini API spend: adds budgets, max_tokens, caching and cheap-model routing. Use when AI bills worry the user or before launching a public AI feature."
license: MIT
metadata:
  author: Ahmad Zia (https://www.ahmadzia.com)
  version: "0.1.0"
  companion-package: llm-cost-shield
---

# LLM cost review

Find where an app spends money on model calls, put brakes on runaway usage, then remove waste. Brakes first: a missing limit can cost more in one night than all the optimizations save in a month.

## Step 1: Inventory every model call

Search the code for SDK and API usage: `openai`, `@anthropic-ai/sdk`, `@google/genai`, `generativelanguage.googleapis.com`, `api.openai.com`, `api.anthropic.com`, `chat.completions.create`, `responses.create`, `messages.create`, `generateContent`, plus LangChain, Vercel AI SDK (`generateText`, `streamText`) and LlamaIndex wrappers.

For each call record: file, feature, model, who can trigger it (anonymous visitor, logged-in user, admin, cron), what goes into the prompt, whether `max_tokens` (or `max_output_tokens`) is set, and whether it runs in a loop or agent cycle.

## Step 2: Check the brakes

Flag as high priority:

- Calls an anonymous visitor can trigger with no rate limit or CAPTCHA.
- No per-user or daily spending limit.
- No `max_tokens` on generation calls.
- Agent loops or retries without a maximum number of steps.
- API keys reachable from the browser (anyone can spend them). If found, stop and treat it as a security issue: the key must be rotated.

## Step 3: Find the waste

- **Repeated questions:** FAQs, product descriptions, translations and classifications answered again and again. Cache them.
- **Wrong model:** short classification, extraction, routing or FAQ tasks running on the most expensive model.
- **Bloated prompts:** whole catalogs, long chat histories or full documents sent with every call. Trim history, retrieve only relevant chunks, and use provider prompt caching for long fixed prefixes.
- **Long outputs:** output tokens usually cost several times more than input. Ask for concise answers and set limits.
- **Batchable work:** nightly or bulk jobs (product copy, tagging) that could use the provider's batch API, which is typically much cheaper.
- **Thinking you do not need:** reasoning or thinking models on simple tasks. Thinking tokens are billed as output (Gemini reports them separately in `thoughtsTokenCount`, so trackers that read only `candidatesTokenCount` undercount). Lower the reasoning effort or thinking budget for simple calls.
- **Prompt caching that loses money:** cache writes cost more than normal input (Anthropic: 1.25x for 5 minutes, 2x for 1 hour). A prefix written on most calls and rarely read back costs extra. Check reads against writes.
- **Long-context surcharges:** some models bill the whole call at a higher rate once the prompt passes a size such as 200K tokens.

If usage logs exist, run the analyzer for real numbers:

```bash
npx llm-cost-shield@latest analyze usage.jsonl --prices prices.json --cheap <cheap-model>
```

The prices file needs current per-million-token prices. Look them up on the provider's pricing page; never guess them.

## Step 4: Add controls

For Node.js projects, use the package:

```bash
npm install llm-cost-shield
```

Wrap each call with `shield.run({ model, request, user, feature }, () => sdkCall(request))`, configure `budgets` (daily, per user, per feature), `rateLimit` for public endpoints, `cacheTtlMs` for cacheable features, and `pickModel` where a cheap model is good enough. The loop guard is on by default. Keep the cache per user (the default) unless the answer is the same for everyone, like an FAQ; then pass `cacheScope: 'global'` for that call. For streaming, call `shield.check(...)` before the stream and `shield.track(...)` with the final usage. For serverless deployments, pass a shared `store` (Redis, KV, Supabase) with an atomic `incr` so limits hold across instances. Handle `BudgetExceededError`, `RateLimitError` and `LoopDetectedError` with a friendly message.

For Python projects, use `pip install llm-cost-shield` (`CostShield.run`, `arun` for async clients, `check`/`track` for streams; budgets use snake_case keys such as `daily_usd`). For other stacks, implement the same pieces: a counter per user per day that reserves the worst-case cost atomically before the call and is settled with the real usage after (a plain check-then-record lets parallel requests overspend), an exact-match cache keyed by a hash of model plus normalized request, and a simple routing rule.

Also add, regardless of stack: `max_tokens` on every call, a step limit on agent loops, rate limiting on public endpoints, and logging of model, tokens, user and feature per call so the analyzer can be rerun later.

## Step 5: Verify quality before routing

Before moving a feature to a cheaper model, run 20 to 50 real examples through both models and compare. Only switch where answers are equivalent. Report the expected savings as a range, based on the analyzer or on measured token counts, not on guesses.

## Report

List the calls found, the brakes added, the waste removed and the estimated monthly saving with how it was calculated. Mention the energy side briefly: fewer and smaller model calls also mean less compute and energy.
