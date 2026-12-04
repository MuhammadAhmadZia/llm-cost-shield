// Parity cases for the Python port of llm-cost-shield: usage shapes, costs and an analyzer run,
// computed by the JavaScript package (the source of truth). Run: node scripts/export-llm-cost-parity.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { readUsage, costOf, analyze } from '../js/src/index.js';

const prices = {
  m: { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  pro: { input: 2, output: 12, cachedInput: 0.2, longContext: { above: 200000, input: 4, output: 18 }, tiers: { batch: 0.5, flex: 0.5, priority: { input: 3.6, output: 21.6 } } },
  g: [{ until: '2026-12-31', input: 0.75, output: 3.75 }, { from: '2027-01-01', input: 1.5, output: 7.5 }],
};
const shapes = [
  { usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 20 } } },
  { usage: { input_tokens: 900, output_tokens: 300, input_tokens_details: { cached_tokens: 100 }, output_tokens_details: { reasoning_tokens: 120 } }, service_tier: 'flex' },
  { usage: { input_tokens: 2048, cache_read_input_tokens: 1800, cache_creation_input_tokens: 248, output_tokens: 503, cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 } } },
  { usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 400, toolUsePromptTokenCount: 200, candidatesTokenCount: 100, thoughtsTokenCount: 900 } },
  { usage_metadata: { prompt_token_count: 10, candidates_token_count: 2, thoughts_token_count: 5 } },
  { usage: { inputTokens: 3000, outputTokens: 1000, cacheReadInputTokens: 4000, cacheWriteInputTokens: 1000 } },
  { usage: { inputTokens: 500, inputTokenDetails: { noCacheTokens: 300, cacheReadTokens: 200, cacheWriteTokens: 0 }, outputTokens: 80, outputTokenDetails: { reasoningTokens: 50 } } },
  { usage: { inputTokens: 500, outputTokens: 80, cachedInputTokens: 200, reasoningTokens: 50 } },
  { usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0042, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 30 } } },
  { usage: { prompt_tokens: 300000, completion_tokens: 1000 } },
  { model: 'x', input_tokens: '120', output_tokens: '30', cached_tokens: '20' },
];
const cases = [];
for (const s of shapes) for (const model of ['m', 'pro']) for (const date of ['2026-12-04', '2027-02-01']) {
  const u = readUsage(s);
  cases.push({ shape: s, model, date, usage: u, cost: costOf(model, u, prices, { date }) });
  cases.push({ shape: s, model: 'g', date, usage: u, cost: costOf('g', u, prices, { date }) });
}
const log = readFileSync(new URL('../js/examples/usage.example.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const ex = JSON.parse(readFileSync(new URL('../js/examples/prices.example.json', import.meta.url), 'utf8'));
const a = analyze(log, ex, { cheapModel: 'cheap-model-name' });
writeFileSync(new URL('../python/tests/parity.json', import.meta.url), JSON.stringify({ prices, cases, analysis: {
  totalUSD: a.totalUSD, outputShare: a.outputShare, duplicates: a.cache.duplicates, dupUSD: a.cache.savingsUSD, routing: a.routing,
  byFeature: a.byFeature.map((f) => [f.key, f.calls, f.costUSD]) } }, null, 1));
console.log(`${cases.length} cost cases exported`);
