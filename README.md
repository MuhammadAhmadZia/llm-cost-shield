# llm-cost-shield

<!-- badges -->
[![npm](https://img.shields.io/npm/v/llm-cost-shield?color=3a7a4e&label=npm)](https://www.npmjs.com/package/llm-cost-shield) [![PyPI](https://img.shields.io/pypi/v/llm-cost-shield?color=3a7a4e&label=PyPI)](https://pypi.org/project/llm-cost-shield/) [![CI](https://github.com/MuhammadAhmadZia/llm-cost-shield/actions/workflows/ci.yml/badge.svg)](https://github.com/MuhammadAhmadZia/llm-cost-shield/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-0d2018)](LICENSE) [![Agent skill](https://img.shields.io/badge/agent%20skill-llm--cost--review-c5dfc9)](skills/llm-cost-review/SKILL.md) [![Guide](https://img.shields.io/badge/guide-ahmadzia.com-3a7a4e)](https://www.ahmadzia.com/tools/llm-cost-shield)

**Stop surprise AI bills.** Add a spending limit per user and per day, stop retry and agent loops, cache repeated questions, and send simple requests to a cheaper model. Works with OpenAI, Anthropic, Google Gemini, Amazon Bedrock, OpenRouter, the Vercel AI SDK or any LLM API you call yourself. Zero dependencies, runs on Node, Bun, Deno and edge runtimes. Using Python? `pip install llm-cost-shield` gives the same features and costs.

```bash
npm install llm-cost-shield
```

It also ships a CLI that reads your usage logs and shows exactly where the money goes:

```bash
npx llm-cost-shield analyze usage.jsonl --prices prices.json --cheap your-cheap-model
```

```
LLM cost analysis: 400 calls, $6.16 total

By feature:
  analytics                              134 calls        $4.98
  product-copy                           123 calls      $0.7029
  support-bot                            143 calls      $0.4829

Where you can save:
  Output tokens are 58.2% of spend. Ask for shorter answers or set max_tokens.
  139 repeated identical requests cost $0.4715. A response cache would remove most of that.
  215 small requests could run on cheap-model-name: $0.8365 -> $0.0697 (save $0.7668).
```

(Output from the sample files in `examples/`.)

## Why

A vibe-coded app with an AI feature has no brakes. One user in a loop, one agent retrying the same failing call, one bot scraping your chat widget, or one leaked key, and the month's budget is gone in a night. Most apps also pay full price to answer "what is your return policy?" a thousand times a day. And many cost trackers get the bill wrong: they miss thinking tokens, price every cache write the same, or ignore long-context surcharges.

## Usage

```js
import OpenAI from 'openai';
import { createCostShield, BudgetExceededError, RateLimitError, LoopDetectedError, pickModel } from 'llm-cost-shield';

const openai = new OpenAI();

const shield = createCostShield({
  // USD per 1M tokens. Copy current numbers from your provider's pricing page.
  prices: {
    'your-strong-model': { input: 0, output: 0, cachedInput: 0 },
    'your-cheap-model': { input: 0, output: 0 },
  },
  budgets: {
    dailyUSD: 20,            // whole app
    perUserDailyUSD: 0.5,    // each customer
    perFeatureDailyUSD: { 'support-bot': 5 },
  },
  timeZone: 'Asia/Karachi',        // when the daily budget resets (default UTC)
  rateLimit: { perUserPerMinute: 20 },
  loopGuard: { maxRepeats: 8, windowMs: 60_000 }, // the default
  cacheTtlMs: 6 * 60 * 60 * 1000, // reuse identical answers for 6 hours
  onCall: (e) => console.log(e.feature, e.model, e.costUSD, e.cached),
});

export async function answer(userId, question) {
  const model = pickModel(question, { cheap: 'your-cheap-model', strong: 'your-strong-model' });
  const request = { model, messages: [{ role: 'user', content: question }], max_tokens: 400 };
  try {
    const res = await shield.run(
      { model, request, user: userId, feature: 'support-bot' },
      () => openai.chat.completions.create(request),
    );
    return res.choices[0].message.content;
  } catch (err) {
    if (err instanceof BudgetExceededError) return 'You have reached today\'s limit. Please try again tomorrow.';
    if (err instanceof RateLimitError || err instanceof LoopDetectedError) return 'Please wait a moment and try again.';
    throw err;
  }
}
```

### How each part works

| Feature | Details |
|---|---|
| **Budgets** | Before each call the shield *reserves* the worst case (request size plus the request's `max_tokens`, or 1,000 output tokens if none is set) on every budget at once, using an atomic increment. After the call it replaces the reservation with the real cost. So 20 calls fired at the same moment cannot overspend a budget that only has room for 5, and a failed call gives its reservation back. Throws `BudgetExceededError` with `scope`, `spent` and `limit`. |
| **Loop guard** | The same request from the same user more than 8 times in 60 seconds throws `LoopDetectedError`. This catches retry storms and agents stuck calling the model with the same input. Turn it off with `loopGuard: false`. |
| **Rate limits** | `rateLimit: { perUserPerMinute, perMinute }` throws `RateLimitError`. |
| **Cache** | Identical requests (same model and same request after trimming whitespace) return the stored response without calling the API. By default the cache is **per user**, so one customer never receives an answer generated for another. Use `cacheScope: 'global'` (for the whole shield or one call) for answers that are the same for everyone, like FAQ replies. Pass `cache: false` for time-sensitive questions. |
| **Routing** | `pickModel(text, { cheap, strong, maxCheapTokens, strongIf })` picks the strong model for long prompts or prompts with words like "analyze", "compare", "plan" and "debug", and the cheap model otherwise. Tune `strongIf` for your app. |
| **Usage parsing** | `readUsage` understands OpenAI Chat Completions and Responses, Anthropic Messages, Google Gemini (REST and Python), Amazon Bedrock Converse, OpenRouter and the Vercel AI SDK (v5 and v6), with cache reads, cache writes (5-minute and 1-hour), reasoning and thinking tokens and tool-use prompt tokens. When the provider reports the cost itself (OpenRouter), that number is used. |
| **Prices** | USD per 1M tokens per model, with optional `cachedInput`, `cacheWrite`, `cacheWrite1h`, `longContext` (a higher rate above a prompt size), `tiers` (batch, flex, priority) and dated entries for announced price changes. See `examples/prices.example.json`. |
| **Streaming** | Call `await shield.check({ model, request, user, feature })` before you start the stream, then `await shield.track({ model, user, feature }, finalUsage)` when it ends. With OpenAI Chat Completions, set `stream_options: { include_usage: true }` to get usage in the last chunk. |
| **Stores** | In-memory by default. For serverless or several servers, pass a `store` with `get`, an atomic `incr`, and optionally `getCache`/`setCache` and `hit(key, windowMs)` backed by Redis, Upstash, Vercel KV or Supabase. |

### Using a shared store (example with Upstash Redis)

```js
import { Redis } from '@upstash/redis';
const redis = Redis.fromEnv();

const store = {
  get: async (k) => Number(await redis.get(k)) || 0,
  incr: async (k, n) => { const v = await redis.incrbyfloat(k, n); await redis.expire(k, 172800); return v; },
  getCache: async (k) => (await redis.get(`c:${k}`)) ?? undefined,
  setCache: async (k, v, ttl) => redis.set(`c:${k}`, v, { px: ttl }),
  // Sliding-window counter for rate limits and the loop guard.
  hit: async (k, windowMs) => {
    const now = Date.now();
    const p = redis.pipeline();
    p.zremrangebyscore(`h:${k}`, 0, now - windowMs);
    p.zadd(`h:${k}`, { score: now, member: `${now}-${Math.random()}` });
    p.zcard(`h:${k}`);
    p.pexpire(`h:${k}`, windowMs);
    const res = await p.exec();
    return res[2];
  },
};

const shield = createCostShield({ prices, budgets, store, cacheTtlMs: 3_600_000 });
```

## The analyzer

Log one line per call (most apps already do), in JSONL, JSON or CSV:

```json
{"model":"your-strong-model","input_tokens":512,"output_tokens":180,"prompt":"What is your return policy?","user":"u42","feature":"support-bot"}
```

`prompt_tokens` and `completion_tokens` work too, and so do raw provider usage objects. Optional fields: `cached_tokens`, `cache_write_tokens`, `reasoning_tokens`, `cost` (what the provider charged), `ts` (needed for loop detection and dated prices). Add `prompt` (or a `prompt_hash` if you do not want to store text) to measure repeated requests.

Besides spend by model, feature and user, the report shows: the share of output spent on reasoning or thinking, whether prompt caching saves or loses money (cache writes cost more than normal input, so a prefix written often and read rarely costs extra), calls over a long-context price threshold, repeated requests within a minute (likely loops), and users spending over 20 times the median. Then:

```bash
npx llm-cost-shield analyze usage.jsonl --prices prices.json --cheap your-cheap-model
```

The `examples/` folder has a sample log and a prices template with placeholder numbers. Prices change often, so this package does not ship real prices: copy them from your provider's pricing page.

## Good to know (December 2026)

Checked against each provider's documentation:

- **Thinking tokens are output.** Gemini reports them in `thoughtsTokenCount`, separate from `candidatesTokenCount`, and bills them at the output price. A tracker that reads only `candidatesTokenCount` can miss most of the bill on thinking models. OpenAI counts reasoning inside `completion_tokens`/`output_tokens`.
- **Anthropic cache writes have two prices.** A 5-minute cache write costs 1.25 times the input price and a 1-hour write costs 2 times. Cache reads cost 0.1 times on most models, and less on some newer ones, so set `cachedInput` per model. `input_tokens` excludes cached tokens; total input is `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`. Bedrock Converse reports the same split.
- **Long prompts can cost more per token.** Some models charge a higher rate for the whole call once the prompt passes a size (for example 200K tokens). Use `longContext`.
- **Prices change on announced dates.** Google, for example, listed several Gemini prices with one rate through 31 December 2026 and another from 1 January 2027. Dated price entries keep old logs and new calls both correct.
- **OpenRouter returns the charged cost** in every response (`usage.cost`); the shield uses it directly.

## Related

- [shopbot-shield](https://www.npmjs.com/package/shopbot-shield): stop customers from talking your store bot into free orders.
- The **llm-cost-review** agent skill lets Claude, ChatGPT, Codex or Cursor audit an app's AI spend and add these controls:

```bash
npx skills add MuhammadAhmadZia/llm-cost-shield --skill llm-cost-review
```

## Sustainable Development Goals

This tool supports **SDG target 12.2** (sustainable management and efficient use of natural resources) and **target 7.3** (improving energy efficiency): every cached answer, avoided loop and request moved to a smaller model is inference compute, and so electricity, that is never used. It also supports **target 8.3** (growth of micro, small and medium enterprises): a runaway AI bill is a cash-flow shock that a small business may not survive, and spending limits make AI features safe to try for teams without a finance department.

## About

Built by [Ahmad Zia](https://www.ahmadzia.com), who helps e-commerce and SaaS teams cut AI and SaaS costs, and researches energy-efficient AI inference. MIT licensed.

<!-- ahmadzia-links -->
## Guide, help and author

- **Full guide with examples and FAQs:** [www.ahmadzia.com/tools/llm-cost-shield](https://www.ahmadzia.com/tools/llm-cost-shield)
- **Background reading:** [How to reduce LLM costs: 10 methods ranked by what they save](https://www.ahmadzia.com/blog/how-to-reduce-llm-costs)
- **All 30 free tools and agent skills:** [ahmadzia.com/tools](https://www.ahmadzia.com/tools) · [ahmadzia.com/skills](https://www.ahmadzia.com/skills)
- **Want it set up, fixed or tuned for your store?** [Book a free call](https://www.ahmadzia.com/contact)

Built by **[Ahmad Zia](https://www.ahmadzia.com)** (Muhammad Ahmad Zia), an AI consultant for ecommerce since 2020 and green AI researcher at the University of Lahore. [Research](https://www.ahmadzia.com/research) · [Google Scholar](https://scholar.google.com/citations?user=sqjdX2EAAAAJ&hl=en) · [ORCID](https://orcid.org/0000-0002-3208-6246) · [LinkedIn](https://www.linkedin.com/in/muhammad-ahmadzia/) · [GitHub](https://github.com/MuhammadAhmadZia)
<!-- /ahmadzia-links -->

## More AI cost control tools

- [right-size-model](https://github.com/MuhammadAhmadZia/right-size-model): Find the cheapest LLM that is good enough for each task, with a statistical test
- [green-batch-ai](https://github.com/MuhammadAhmadZia/green-batch-ai): Run bulk AI jobs at half price and on cleaner power
- [parallel-inference-tuner](https://github.com/MuhammadAhmadZia/parallel-inference-tuner): Find the fastest, most energy-efficient threads, workers and batching for model serving

All 30 tools and agent skills: [github.com/MuhammadAhmadZia](https://github.com/MuhammadAhmadZia) · [ahmadzia.com/tools](https://www.ahmadzia.com/tools)
