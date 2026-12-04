import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCostShield, BudgetExceededError, RateLimitError, LoopDetectedError, readUsage, costOf, priceFor, estimateTokens, pickModel, analyze, maxOutputOf } from '../src/index.js';

const prices = { big: { input: 10, output: 30, cachedInput: 1 }, small: { input: 1, output: 2 } };

test('reads usage from OpenAI, Anthropic and Gemini shapes', () => {
  const pick = (u) => ({ input: u.input, uncachedInput: u.uncachedInput, cachedInput: u.cachedInput, cacheWrite: u.cacheWrite, output: u.output });
  assert.deepEqual(pick(readUsage({ usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 40 } } })),
    { input: 100, uncachedInput: 60, cachedInput: 40, cacheWrite: 0, output: 50 });
  assert.deepEqual(pick(readUsage({ usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 } })),
    { input: 100, uncachedInput: 10, cachedInput: 90, cacheWrite: 0, output: 5 });
  assert.deepEqual(pick(readUsage({ usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } })),
    { input: 7, uncachedInput: 7, cachedInput: 0, cacheWrite: 0, output: 3 });
});

test('cost handles cached tokens for both conventions', () => {
  // OpenAI style: 100 input incl. 40 cached -> 60*10 + 40*1 + 50*30 = 2140 per 1M
  assert.equal(costOf('big', { input: 100, output: 50, cachedInput: 40 }, prices), 2140 / 1e6);
  // Anthropic style: 10 uncached + 90 cached reported separately
  assert.equal(costOf('big', { input: 10, output: 5, cachedInput: 90, separateCache: true }, prices), (100 + 90 + 150) / 1e6);
  // prefix match for dated model names
  assert.equal(costOf('big-2026-01-01', { input: 1e6, output: 0 }, prices), 10);
  assert.equal(costOf('unknown', { input: 1, output: 1 }, prices), null);
});

test('per-user budget blocks after the limit', async () => {
  const shield = createCostShield({ prices, budgets: { perUserDailyUSD: 0.05 } });
  const call = async () => ({ usage: { input_tokens: 1000, output_tokens: 1000 } }); // $0.04 on big
  await shield.run({ model: 'big', user: 'ali' }, call);
  await shield.run({ model: 'big', user: 'ali' }, call); // spent 0.04 before this call, allowed
  await assert.rejects(shield.run({ model: 'big', user: 'ali' }, call), BudgetExceededError);
  await shield.run({ model: 'big', user: 'sara' }, call); // other users unaffected
  assert.ok(Math.abs((await shield.spentToday({ user: 'ali' })) - 0.08) < 1e-9);
});

test('pre-call estimate stops a huge request before it is sent', async () => {
  const shield = createCostShield({ prices, budgets: { dailyUSD: 0.01 } });
  let called = false;
  await assert.rejects(shield.run({ model: 'big', request: 'x'.repeat(40000) }, async () => { called = true; return {}; }), BudgetExceededError);
  assert.equal(called, false);
});

test('cache serves identical requests for free', async () => {
  const events = [];
  const shield = createCostShield({ prices, cacheTtlMs: 60000, onCall: (e) => events.push(e) });
  let n = 0;
  const call = async () => { n++; return { text: 'ok', usage: { input_tokens: 100, output_tokens: 100 } }; };
  const req = { messages: [{ role: 'user', content: 'What is your   return policy?' }] };
  await shield.run({ model: 'big', request: req }, call);
  const again = await shield.run({ model: 'big', request: { messages: [{ role: 'user', content: 'What is your return policy?' }] } }, call);
  assert.equal(n, 1);
  assert.equal(again.text, 'ok');
  assert.equal(events[1].cached, true);
  const s = shield.stats();
  assert.equal(s.cachedCalls, 1);
  assert.ok(s.savedUSD > 0);
});

test('pickModel routes simple prompts to the cheap model', () => {
  assert.equal(pickModel('Do you ship to Dubai?', { cheap: 'small', strong: 'big' }), 'small');
  assert.equal(pickModel('Analyze these sales numbers and plan next month', { cheap: 'small', strong: 'big' }), 'big');
  assert.equal(pickModel('x'.repeat(5000), { cheap: 'small', strong: 'big' }), 'big');
});

test('analyze finds duplicates and routing savings', () => {
  const rows = [
    { model: 'big', input_tokens: 500, output_tokens: 100, prompt: 'Return policy?' },
    { model: 'big', input_tokens: 500, output_tokens: 100, prompt: 'Return policy?' },
    { model: 'big', input_tokens: 5000, output_tokens: 1000, prompt: 'long', feature: 'report' },
    { model: 'mystery', input_tokens: 1, output_tokens: 1 },
  ];
  const a = analyze(rows, prices, { cheapModel: 'small' });
  assert.equal(a.cache.duplicates, 1);
  assert.equal(a.routing.candidates, 2);
  assert.deepEqual(a.unknownModels, ['mystery']);
  assert.ok(Math.abs(a.totalUSD - (2 * 0.008 + 0.08)) < 1e-9);
});

// ---- Re-check (Dec 2026): provider shapes verified against the docs ----

test('Gemini thinking tokens are billed as output and tool-use prompts as input', () => {
  // ai.google.dev UsageMetadata: total = prompt + toolUsePrompt + thoughts + candidates; output price includes thinking.
  const u = readUsage({ usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 400, toolUsePromptTokenCount: 200, candidatesTokenCount: 100, thoughtsTokenCount: 900, totalTokenCount: 2200 } });
  assert.equal(u.input, 1200);
  assert.equal(u.cachedInput, 400);
  assert.equal(u.uncachedInput, 800);
  assert.equal(u.output, 1000);
  assert.equal(u.reasoning, 900);
  assert.equal(u.input + u.output, 2200, 'matches totalTokenCount');
  const py = readUsage({ usage_metadata: { prompt_token_count: 10, candidates_token_count: 2, thoughts_token_count: 5 } });
  assert.equal(py.output, 7);
});

test('Anthropic 5-minute and 1-hour cache writes are priced separately', () => {
  const u = readUsage({ usage: { input_tokens: 2048, cache_read_input_tokens: 1800, cache_creation_input_tokens: 248, output_tokens: 503, cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 } } });
  assert.deepEqual([u.uncachedInput, u.cachedInput, u.cacheWrite, u.cacheWrite1h, u.input], [2048, 1800, 148, 100, 4096]);
  const p = { m: { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 } };
  const expected = (2048 * 3 + 1800 * 0.3 + 148 * 3.75 + 100 * 6 + 503 * 15) / 1e6;
  assert.ok(Math.abs(costOf('m', u, p) - expected) < 1e-12);
});

test('Bedrock Converse, AI SDK v5/v6 and OpenRouter shapes', () => {
  const b = readUsage({ usage: { inputTokens: 3000, outputTokens: 1000, cacheReadInputTokens: 4000, cacheWriteInputTokens: 1000 } });
  assert.deepEqual([b.input, b.uncachedInput, b.cachedInput, b.cacheWrite], [8000, 3000, 4000, 1000]);
  const v6 = readUsage({ usage: { inputTokens: 500, inputTokenDetails: { noCacheTokens: 300, cacheReadTokens: 200, cacheWriteTokens: 0 }, outputTokens: 80, outputTokenDetails: { textTokens: 30, reasoningTokens: 50 } } });
  assert.deepEqual([v6.input, v6.uncachedInput, v6.cachedInput, v6.output, v6.reasoning], [500, 300, 200, 80, 50]);
  const v5 = readUsage({ usage: { inputTokens: 500, outputTokens: 80, cachedInputTokens: 200, reasoningTokens: 50 } });
  assert.deepEqual([v5.uncachedInput, v5.cachedInput, v5.reasoning], [300, 200, 50]);
  const or = readUsage({ usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0042, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 5 } } });
  assert.equal(or.uncachedInput, 60);
  assert.equal(costOf('anything-unpriced', or, {}), 0.0042, 'provider-reported cost wins');
  assert.equal(costOf('anything-unpriced', or, {}, { useReportedCost: false }), null);
});

test('dated prices, long-context tiers and service tiers', () => {
  const p = {
    g: [{ until: '2026-12-31', input: 0.75, output: 3.75 }, { from: '2027-01-01', input: 1.5, output: 7.5 }],
    pro: { input: 2, output: 12, longContext: { above: 200000, input: 4, output: 18 }, tiers: { batch: 0.5, priority: { input: 3.6, output: 21.6 } } },
  };
  assert.equal(priceFor('g', p, '2026-12-04').input, 0.75);
  assert.equal(priceFor('g', p, '2027-01-02').input, 1.5);
  assert.equal(costOf('pro', { input: 100000, output: 0 }, p), 0.2);
  assert.equal(costOf('pro', { input: 300000, output: 0 }, p), 1.2, 'whole prompt billed at the long-context rate');
  assert.equal(costOf('pro', { input: 100000, output: 0 }, p, { tier: 'batch' }), 0.1);
  assert.ok(Math.abs(costOf('pro', { input: 100000, output: 0, tier: 'priority' }, p) - 0.36) < 1e-12, 'tier read from the response');
  assert.equal(costOf('pro', { input: 100000, output: 0, tier: 'default' }, p), 0.2);
});

test('concurrent calls cannot overspend: the budget is reserved before each call', async () => {
  const p = { m: { input: 0, output: 20 } }; // 1000 output tokens = $0.02
  const shield = createCostShield({ prices: p, budgets: { dailyUSD: 0.1 }, loopGuard: false });
  const request = { messages: [], max_tokens: 1000 };
  let sent = 0;
  const call = async () => { sent++; await new Promise((r) => setTimeout(r, 5)); return { usage: { input_tokens: 0, output_tokens: 1000 } }; };
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => shield.run({ model: 'm', request }, call)));
  assert.equal(sent, 5);
  assert.equal(results.filter((r) => r.status === 'rejected' && r.reason instanceof BudgetExceededError).length, 15);
  assert.ok((await shield.spentToday()) <= 0.1 + 1e-12);
});

test('a failed call releases its reservation', async () => {
  const shield = createCostShield({ prices: { m: { input: 0, output: 20 } }, budgets: { dailyUSD: 1 } });
  await assert.rejects(shield.run({ model: 'm', request: { max_tokens: 1000 } }, async () => { throw new Error('503'); }), /503/);
  assert.equal(await shield.spentToday(), 0);
});

test('reads max tokens from each provider', () => {
  assert.equal(maxOutputOf({ max_completion_tokens: 7 }), 7);
  assert.equal(maxOutputOf({ max_output_tokens: 8 }), 8);
  assert.equal(maxOutputOf({ generationConfig: { maxOutputTokens: 9 } }), 9);
  assert.equal(maxOutputOf({ inferenceConfig: { maxTokens: 10 } }), 10);
});

test('loop guard and rate limits', async () => {
  const call = async () => ({ usage: { input_tokens: 1, output_tokens: 1 } });
  const s1 = createCostShield({ prices, loopGuard: { maxRepeats: 3, windowMs: 60000 } });
  for (let i = 0; i < 3; i++) await s1.run({ model: 'small', request: 'same', user: 'u' }, call);
  await assert.rejects(s1.run({ model: 'small', request: 'same', user: 'u' }, call), LoopDetectedError);
  await s1.run({ model: 'small', request: 'same', user: 'other' }, call);
  assert.equal(s1.stats().blocked.loop, 1);
  const s2 = createCostShield({ prices, rateLimit: { perUserPerMinute: 2 }, loopGuard: false });
  await s2.run({ model: 'small', request: 'a', user: 'u' }, call);
  await s2.run({ model: 'small', request: 'b', user: 'u' }, call);
  await assert.rejects(s2.run({ model: 'small', request: 'c', user: 'u' }, call), RateLimitError);
});

test('cache never serves one user\'s answer to another unless asked', async () => {
  let n = 0;
  const call = async () => ({ answer: ++n, usage: { input_tokens: 1, output_tokens: 1 } });
  const s = createCostShield({ prices, cacheTtlMs: 60000 });
  const a = await s.run({ model: 'small', request: 'my order?', user: 'a' }, call);
  const b = await s.run({ model: 'small', request: 'my order?', user: 'b' }, call);
  const a2 = await s.run({ model: 'small', request: 'my order?', user: 'a' }, call);
  assert.deepEqual([a.answer, b.answer, a2.answer], [1, 2, 1]);
  const g = createCostShield({ prices, cacheTtlMs: 60000, cacheScope: 'global' });
  const x = await g.run({ model: 'small', request: 'return policy?', user: 'a' }, call);
  const y = await g.run({ model: 'small', request: 'return policy?', user: 'b' }, call);
  assert.equal(x.answer, y.answer);
});

test('track records streamed calls; check blocks when over budget', async () => {
  const s = createCostShield({ prices, budgets: { perUserDailyUSD: 0.001 } });
  await s.check({ user: 'u' });
  const cost = await s.track({ model: 'small', user: 'u' }, { usage: { prompt_tokens: 1000, completion_tokens: 1000 } });
  assert.equal(cost, 0.003);
  await assert.rejects(s.check({ user: 'u' }), BudgetExceededError);
});

test('budget day follows the configured time zone', async () => {
  const s = createCostShield({ prices, timeZone: 'Asia/Karachi' });
  await s.track({ model: 'small' }, { usage: { input_tokens: 1e6, output_tokens: 0 } });
  assert.equal(await s.spentToday(), 1);
});

test('token estimate errs high for non-Latin scripts', () => {
  assert.equal(estimateTokens('abcd'.repeat(10)), 10);
  assert.ok(estimateTokens('میرا آرڈر کب پہنچے گا') >= 15);
});

test('analyzer: reasoning share, prompt-cache net, long context and loops', () => {
  const p = { m: { input: 1, output: 10, cachedInput: 0.1, cacheWrite: 1.25, longContext: { above: 6000, input: 2, output: 15 } } };
  const t0 = Date.parse('2026-12-01T10:00:00Z');
  const recs = [
    { model: 'm', prompt_tokens: 100, completion_tokens: 100, reasoning_tokens: 80, prompt: 'hi', user: 'bot', ts: t0 },
    ...Array.from({ length: 5 }, (_, i) => ({ model: 'm', prompt_tokens: 10, completion_tokens: 10, prompt: 'retry me', user: 'u1', ts: t0 + i * 1000 })),
    { model: 'm', input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 5000, user: 'u2' },
    { model: 'm', input_tokens: 8000, output_tokens: 10, user: 'u3' },
  ];
  const a = analyze(recs, p);
  assert.ok(a.reasoning.tokens === 80);
  assert.ok(a.promptCache.netUSD < 0, 'writes without reads cost money');
  assert.equal(a.longContext.calls, 1);
  assert.equal(a.loops.length, 1);
  assert.equal(a.loops[0].calls, 5);
});
