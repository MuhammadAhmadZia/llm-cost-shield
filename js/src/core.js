// Budgets, caching, loop guards and exact cost accounting for LLM calls.

export class BudgetExceededError extends Error {
  constructor(scope, spent, limit) {
    super(`LLM budget exceeded for ${scope}: spent $${spent.toFixed(4)} of $${limit.toFixed(2)}`);
    this.name = 'BudgetExceededError';
    this.scope = scope;
    this.spent = spent;
    this.limit = limit;
  }
}

export class RateLimitError extends Error {
  constructor(scope, count, limit, windowMs) {
    super(`Too many LLM calls for ${scope}: ${count} in ${Math.round(windowMs / 1000)}s (limit ${limit})`);
    this.name = 'RateLimitError';
    Object.assign(this, { scope, count, limit, windowMs });
  }
}

export class LoopDetectedError extends Error {
  constructor(scope, count, windowMs) {
    super(`The same LLM request was sent ${count} times in ${Math.round(windowMs / 1000)}s for ${scope}. Probably a retry or agent loop.`);
    this.name = 'LoopDetectedError';
    Object.assign(this, { scope, count, windowMs });
  }
}

/**
 * Rough token estimate for budget checks: about 4 characters per token for English, and about
 * one token per character for other scripts (Urdu, Arabic, Hindi, Chinese), so it errs high.
 * Use real usage numbers whenever the API returns them.
 */
export function estimateTokens(text) {
  if (!text) return 0;
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  let ascii = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 4 + (s.length - ascii));
}

const num = (...v) => { for (const x of v) if (x !== undefined && x !== null && x !== '' && !Number.isNaN(Number(x))) return Number(x); return undefined; };

/**
 * Read token usage from a provider response (or a usage object) and normalise it.
 * Handles: OpenAI Chat Completions and Responses, Anthropic Messages, Google Gemini (REST and
 * Python snake_case), Amazon Bedrock Converse, OpenRouter (incl. its reported cost), Vercel AI SDK
 * v5 and v6, and flat log records ({input_tokens, output_tokens, cached_tokens, ...}).
 *
 * Returned fields (tokens):
 *   input          all input tokens, including cached reads and cache writes
 *   uncachedInput  input billed at the normal rate
 *   cachedInput    cache reads
 *   cacheWrite     cache writes at the 5-minute (default) rate
 *   cacheWrite1h   cache writes at the 1-hour rate (Anthropic)
 *   output         all output tokens, including reasoning/thinking
 *   reasoning      reasoning/thinking tokens (already inside output)
 *   reportedCost   cost the provider reported (OpenRouter), if any
 *   tier           service tier the provider reported, if any
 */
export function readUsage(res) {
  if (!res || typeof res !== 'object') return null;
  const u = res.usage || res.usageMetadata || res.usage_metadata || res;
  if (!u || typeof u !== 'object') return null;
  const tier = res.service_tier || u.service_tier || undefined;
  const reportedCost = num(u.cost, res.cost, u.total_cost);

  // Gemini: prompt includes cached content; tool-use prompt and thoughts are separate counts.
  const gPrompt = num(u.promptTokenCount, u.prompt_token_count);
  if (gPrompt !== undefined || num(u.candidatesTokenCount, u.candidates_token_count) !== undefined) {
    const cached = num(u.cachedContentTokenCount, u.cached_content_token_count) || 0;
    const tool = num(u.toolUsePromptTokenCount, u.tool_use_prompt_token_count) || 0;
    const thoughts = num(u.thoughtsTokenCount, u.thoughts_token_count) || 0;
    const input = (gPrompt || 0) + tool;
    return finish({ input, uncachedInput: input - cached, cachedInput: cached, output: (num(u.candidatesTokenCount, u.candidates_token_count) || 0) + thoughts, reasoning: thoughts, reportedCost, tier });
  }

  // Anthropic Messages: input_tokens excludes cache reads and writes.
  if (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined || u.cache_creation) {
    const read = num(u.cache_read_input_tokens) || 0;
    const h1 = num(u.cache_creation?.ephemeral_1h_input_tokens) || 0;
    const writeAll = num(u.cache_creation_input_tokens) ?? ((num(u.cache_creation?.ephemeral_5m_input_tokens) || 0) + h1);
    const fresh = num(u.input_tokens) || 0;
    return finish({ input: fresh + read + writeAll, uncachedInput: fresh, cachedInput: read, cacheWrite: writeAll - h1, cacheWrite1h: h1, output: num(u.output_tokens) || 0, reasoning: 0, reportedCost, tier });
  }

  // Amazon Bedrock Converse: inputTokens excludes cache reads and writes.
  if (u.cacheReadInputTokens !== undefined || u.cacheWriteInputTokens !== undefined) {
    const read = num(u.cacheReadInputTokens) || 0;
    const write = num(u.cacheWriteInputTokens) || 0;
    const fresh = num(u.inputTokens) || 0;
    return finish({ input: fresh + read + write, uncachedInput: fresh, cachedInput: read, cacheWrite: write, output: num(u.outputTokens) || 0, reasoning: 0, reportedCost, tier });
  }

  // Vercel AI SDK v6: totals plus details.
  if (u.inputTokenDetails || u.outputTokenDetails) {
    const d = u.inputTokenDetails || {};
    const read = num(d.cacheReadTokens) || 0;
    const write = num(d.cacheWriteTokens) || 0;
    const input = num(u.inputTokens) ?? ((num(d.noCacheTokens) || 0) + read + write);
    return finish({ input, uncachedInput: num(d.noCacheTokens) ?? input - read - write, cachedInput: read, cacheWrite: write, output: num(u.outputTokens) || 0, reasoning: num(u.outputTokenDetails?.reasoningTokens) || 0, reportedCost, tier });
  }

  // OpenAI (Chat Completions and Responses), OpenRouter, AI SDK v5, flat logs: input includes cached tokens.
  const input = num(u.input_tokens, u.prompt_tokens, u.inputTokens, u.promptTokens);
  const output = num(u.output_tokens, u.completion_tokens, u.outputTokens, u.completionTokens);
  if (input === undefined && output === undefined) return reportedCost !== undefined ? finish({ input: 0, uncachedInput: 0, cachedInput: 0, output: 0, reasoning: 0, reportedCost, tier }) : null;
  const details = u.prompt_tokens_details || u.input_tokens_details || {};
  const read = num(details.cached_tokens, u.cachedInputTokens, u.cached_tokens, u.cache_read_tokens) || 0;
  const write = num(details.cache_write_tokens, u.cache_write_tokens) || 0;
  const reasoning = num(u.completion_tokens_details?.reasoning_tokens, u.output_tokens_details?.reasoning_tokens, u.reasoningTokens, u.reasoning_tokens) || 0;
  return finish({ input: input || 0, uncachedInput: Math.max(0, (input || 0) - read - write), cachedInput: read, cacheWrite: write, output: output || 0, reasoning, reportedCost, tier });
}

function finish(x) {
  return { cacheWrite: 0, cacheWrite1h: 0, ...x, reportedCost: x.reportedCost, tier: x.tier };
}

/**
 * Find the price entry for a model. `prices` maps model name to USD per 1M tokens:
 *   { input, output, cachedInput?, cacheWrite?, cacheWrite1h?,
 *     longContext?: { above, input, output, cachedInput?, cacheWrite?, cacheWrite1h? },
 *     tiers?: { batch?: {...} | number, flex?: {...} | number, priority?: {...} | number } }
 * or an array of such entries with `from` / `until` dates (YYYY-MM-DD, inclusive) for price changes.
 * Model names match exactly first, then by longest prefix ("gpt-x" matches "gpt-x-2026-01-01").
 */
export function priceFor(model, prices = {}, date) {
  let entry = prices[model];
  if (!entry && model) {
    const key = Object.keys(prices).filter((k) => model.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    entry = key ? prices[key] : null;
  }
  if (!Array.isArray(entry)) return entry || null;
  const d = (date ? new Date(date) : new Date()).toISOString().slice(0, 10);
  return entry.find((e) => (!e.from || d >= e.from) && (!e.until || d <= e.until)) || null;
}

function rates(p, usage, tier) {
  let r = p;
  if (p.longContext && usage.input > p.longContext.above) r = { ...p, ...p.longContext };
  const t = tier && p.tiers?.[tier];
  if (typeof t === 'number') r = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? v * t : v]));
  else if (t && typeof t === 'object') r = { ...r, ...t };
  return r;
}

/**
 * Cost in USD for one call.
 * @param {string} model
 * @param {Object} usage  from readUsage (or the older {input, output, cachedInput, separateCache} shape)
 * @param {Object} prices
 * @param {{date?: string|Date, tier?: string, useReportedCost?: boolean}} [opts]
 * @returns {number|null} null when the model has no price and the provider reported no cost
 */
export function costOf(model, usage, prices, opts = {}) {
  if (!usage) return null;
  const { date, tier = usage.tier, useReportedCost = true } = opts;
  if (useReportedCost && typeof usage.reportedCost === 'number') return usage.reportedCost;
  const p = priceFor(model, prices, date);
  if (!p) return null;
  const r = rates(p, usage, tier === 'default' || tier === 'auto' ? undefined : tier);
  const cached = usage.cachedInput || 0;
  const uncached = usage.uncachedInput ?? (usage.separateCache ? usage.input : Math.max(0, (usage.input || 0) - cached));
  return (uncached * r.input
    + cached * (r.cachedInput ?? r.input)
    + (usage.cacheWrite || 0) * (r.cacheWrite ?? r.input)
    + (usage.cacheWrite1h || 0) * (r.cacheWrite1h ?? r.cacheWrite ?? r.input)
    + (usage.output || 0) * r.output) / 1e6;
}

/** Largest output the request allows, read from the common parameter names. */
export function maxOutputOf(request) {
  if (!request || typeof request !== 'object') return undefined;
  return num(request.max_tokens, request.max_completion_tokens, request.max_output_tokens, request.maxOutputTokens, request.maxTokens, request.generationConfig?.maxOutputTokens, request.config?.maxOutputTokens, request.inferenceConfig?.maxTokens);
}

/**
 * In-memory store. For several servers or serverless, implement the same methods on Redis,
 * Upstash, Vercel KV or Supabase: get(key), incr(key, amount) -> new value (must be atomic),
 * and optionally getCache/setCache (response cache) and hit(key, windowMs) -> count (rate and loop guards).
 */
export function memoryStore({ maxCacheEntries = 1000, maxCounters = 100000 } = {}) {
  const counters = new Map();
  const cache = new Map();
  const hits = new Map();
  return {
    async get(key) { return counters.get(key) || 0; },
    async incr(key, amount) {
      const v = (counters.get(key) || 0) + amount;
      counters.set(key, v);
      if (counters.size > maxCounters) counters.delete(counters.keys().next().value);
      return v;
    },
    async getCache(key) {
      const hit = cache.get(key);
      if (!hit) return undefined;
      if (hit.expires < Date.now()) { cache.delete(key); return undefined; }
      cache.delete(key); cache.set(key, hit); // LRU bump
      return hit.value;
    },
    async setCache(key, value, ttlMs) {
      cache.set(key, { value, expires: Date.now() + ttlMs });
      while (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value);
    },
    async hit(key, windowMs) {
      const now = Date.now();
      const list = (hits.get(key) || []).filter((t) => t > now - windowMs);
      list.push(now);
      hits.set(key, list);
      if (hits.size > maxCounters) hits.delete(hits.keys().next().value);
      return list.length;
    },
  };
}

// FNV-1a 64-bit, then a second pass for 128 bits: fast, dependency-free, runs on edge runtimes.
// Used only as a cache key, not for security.
function fnv(str, seed) {
  let h = seed;
  for (let i = 0; i < str.length; i++) {
    h ^= BigInt(str.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

export function hashRequest(model, request, scope = '') {
  const normalized = JSON.stringify(request, (k, v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : v));
  const s = `${scope}\n${model}\n${normalized}`;
  return fnv(s, 0xcbf29ce484222325n) + fnv(s, 0x84222325cbf29ce4n);
}

function dayKey(timeZone) {
  if (!timeZone) return new Date().toISOString().slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/**
 * Pick a cheaper model for simple requests.
 * @param {string} text  the user prompt (or the full request text)
 * @param {{cheap:string, strong:string, maxCheapTokens?:number, strongIf?:RegExp}} opts
 */
export function pickModel(text, { cheap, strong, maxCheapTokens = 800, strongIf = /\b(analy[sz]e|compare|reason|step[- ]by[- ]step|prove|debug|refactor|legal|contract|medical|calculate|plan|strategy|write (a|an) (report|essay|article))\b/i } = {}) {
  if (!cheap || !strong) throw new Error('pickModel needs both cheap and strong model names');
  const tokens = estimateTokens(text);
  if (tokens > maxCheapTokens || strongIf.test(text)) return strong;
  return cheap;
}

/**
 * Create a cost shield.
 * @param {Object} opts
 * @param {Object} opts.prices             USD per 1M tokens per model (see priceFor)
 * @param {Object} [opts.budgets]          { dailyUSD?, perUserDailyUSD?, perFeatureDailyUSD?: {[feature]: number} }
 * @param {string} [opts.timeZone]         IANA zone for when the budget day resets (default UTC), e.g. 'Asia/Karachi'
 * @param {number} [opts.cacheTtlMs]       Cache identical requests for this long (0 = off). Default 0.
 * @param {'user'|'global'} [opts.cacheScope]  'user' (default) never serves one user's cached answer to another
 * @param {{perUserPerMinute?: number, perMinute?: number}} [opts.rateLimit]
 * @param {{maxRepeats?: number, windowMs?: number}|false} [opts.loopGuard]  Stop identical requests repeated in a short window (default 8 in 60 s)
 * @param {Object} [opts.store]            Counter, cache and hit store. Default in-memory.
 * @param {(event:Object)=>void} [opts.onCall]  Called after every call
 * @param {number} [opts.estimateOutputTokens]  Output size assumed for the pre-call reservation when the request sets no max tokens. Default 1000.
 */
export function createCostShield(opts = {}) {
  const {
    prices = {}, budgets = {}, timeZone, cacheTtlMs = 0, cacheScope = 'user', rateLimit = {},
    loopGuard = { maxRepeats: 8, windowMs: 60000 }, store = memoryStore(), onCall = () => {}, estimateOutputTokens = 1000,
  } = opts;
  const local = memoryStore();
  const hit = (k, w) => (store.hit ? store.hit(k, w) : local.hit(k, w));
  const totals = { calls: 0, cachedCalls: 0, costUSD: 0, savedUSD: 0, reasoningTokens: 0, unknownModels: new Set(), blocked: { budget: 0, rate: 0, loop: 0 } };

  function scopes(user, feature) {
    const d = dayKey(timeZone);
    const out = [];
    if (budgets.dailyUSD !== undefined) out.push({ key: `cost:${d}:all`, limit: budgets.dailyUSD, name: 'daily total' });
    if (user && budgets.perUserDailyUSD !== undefined) out.push({ key: `cost:${d}:user:${user}`, limit: budgets.perUserDailyUSD, name: `user ${user}` });
    const f = feature && budgets.perFeatureDailyUSD?.[feature];
    if (f !== undefined && f !== null && f !== false) out.push({ key: `cost:${d}:feature:${feature}`, limit: f, name: `feature ${feature}` });
    // Always count spend, even without a limit, so spentToday works.
    if (!out.some((s) => s.key.endsWith(':all'))) out.push({ key: `cost:${d}:all`, limit: Infinity, name: 'daily total' });
    if (user && !out.some((s) => s.key.includes(':user:'))) out.push({ key: `cost:${d}:user:${user}`, limit: Infinity, name: `user ${user}` });
    if (feature && !out.some((s) => s.key.includes(':feature:'))) out.push({ key: `cost:${d}:feature:${feature}`, limit: Infinity, name: `feature ${feature}` });
    return out;
  }

  /** Atomically reserve an amount on every scope; roll back and throw if any limit is crossed. */
  async function reserve(list, amount) {
    const done = [];
    for (const s of list) {
      const v = await store.incr(s.key, amount);
      done.push(s);
      if (v > s.limit + 1e-12) {
        for (const r of done) await store.incr(r.key, -amount);
        totals.blocked.budget++;
        throw new BudgetExceededError(s.name, v - amount, s.limit);
      }
    }
  }
  const adjust = async (list, amount) => { if (amount) for (const s of list) await store.incr(s.key, amount); };

  async function guards(model, request, user, feature) {
    const who = user ? `user ${user}` : 'all users';
    if (rateLimit.perMinute) {
      const n = await hit('rate:all', 60000);
      if (n > rateLimit.perMinute) { totals.blocked.rate++; throw new RateLimitError('all users', n, rateLimit.perMinute, 60000); }
    }
    if (user && rateLimit.perUserPerMinute) {
      const n = await hit(`rate:user:${user}`, 60000);
      if (n > rateLimit.perUserPerMinute) { totals.blocked.rate++; throw new RateLimitError(who, n, rateLimit.perUserPerMinute, 60000); }
    }
    if (loopGuard && request !== undefined) {
      const { maxRepeats = 8, windowMs = 60000 } = loopGuard;
      const n = await hit(`loop:${hashRequest(model, request, `${user || ''}|${feature || ''}`)}`, windowMs);
      if (n > maxRepeats) { totals.blocked.loop++; throw new LoopDetectedError(who, n, windowMs); }
    }
  }

  function account(model, usage, user, feature, cached, meta) {
    let cost = usage ? costOf(model, usage, prices, { tier: meta.tier ?? usage.tier }) : null;
    if (cost === null) { totals.unknownModels.add(model); cost = 0; }
    totals.calls++;
    if (!cached) { totals.costUSD += cost; totals.reasoningTokens += usage?.reasoning || 0; }
    return cost;
  }

  /**
   * Run an LLM call through the shield.
   * @param {{model:string, request?:any, user?:string, feature?:string, cache?:boolean, cacheScope?:'user'|'global', tier?:string}} meta
   * @param {() => Promise<any>} call  your API call; must return the provider response (with usage)
   */
  async function run(meta, call) {
    const { model, request, user, feature } = meta;
    const scope = (meta.cacheScope || cacheScope) === 'global' ? 'global' : `user:${user || ''}`;
    const useCache = cacheTtlMs > 0 && meta.cache !== false && request !== undefined && store.getCache;
    const key = useCache ? hashRequest(model, request, scope) : null;
    if (useCache) {
      const cachedRes = await store.getCache(key);
      if (cachedRes !== undefined) {
        totals.cachedCalls++;
        const usage = readUsage(cachedRes);
        const saved = account(model, usage, user, feature, true, meta);
        totals.savedUSD += saved;
        onCall({ model, user, feature, usage, costUSD: 0, savedUSD: saved, cached: true });
        return cachedRes;
      }
    }
    await guards(model, request, user, feature);

    const p = priceFor(model, prices);
    const outTokens = maxOutputOf(request) ?? estimateOutputTokens;
    const estimate = p && request !== undefined ? costOf(model, { input: estimateTokens(request), output: outTokens, cachedInput: 0 }, prices) : 0;
    const list = scopes(user, feature);
    await reserve(list, estimate);

    let res;
    try {
      res = await call();
    } catch (err) {
      await adjust(list, -estimate);
      throw err;
    }
    const usage = readUsage(res);
    const cost = account(model, usage, user, feature, false, meta);
    await adjust(list, cost - estimate);
    if (useCache) await store.setCache(key, res, cacheTtlMs);
    onCall({ model, user, feature, usage, costUSD: cost, cached: false });
    return res;
  }

  /**
   * Record a call you made yourself (for example a stream, after the final chunk with usage).
   * Checks no budget; call `check` before starting the stream.
   */
  async function track(meta, responseOrUsage) {
    const usage = readUsage(responseOrUsage);
    const cost = account(meta.model, usage, meta.user, meta.feature, false, meta);
    await adjust(scopes(meta.user, meta.feature), cost);
    onCall({ model: meta.model, user: meta.user, feature: meta.feature, usage, costUSD: cost, cached: false });
    return cost;
  }

  /** Run the guards and budget check without spending (use before a streaming call). */
  async function check(meta = {}) {
    await guards(meta.model, meta.request, meta.user, meta.feature);
    for (const s of scopes(meta.user, meta.feature)) {
      const spent = await store.get(s.key);
      if (spent > s.limit) { totals.blocked.budget++; throw new BudgetExceededError(s.name, spent, s.limit); }
    }
  }

  return {
    run,
    track,
    check,
    checkBudgets: (user, feature) => check({ user, feature }),
    async spentToday({ user, feature } = {}) {
      const d = dayKey(timeZone);
      if (user) return store.get(`cost:${d}:user:${user}`);
      if (feature) return store.get(`cost:${d}:feature:${feature}`);
      return store.get(`cost:${d}:all`);
    },
    stats() {
      return { ...totals, blocked: { ...totals.blocked }, unknownModels: [...totals.unknownModels] };
    },
  };
}
