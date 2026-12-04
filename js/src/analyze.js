import { costOf, priceFor, readUsage, hashRequest } from './core.js';

const tsOf = (r) => {
  const v = r.ts ?? r.timestamp ?? r.created_at ?? r.createdAt ?? r.time ?? r.date;
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  const d = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

/**
 * Analyze usage records and estimate savings.
 * Each record is a flat log line or a raw provider response/usage object, for example
 * { model, input_tokens|prompt_tokens, output_tokens|completion_tokens, cached_tokens?, cache_write_tokens?,
 *   reasoning_tokens?, cost?, prompt? or prompt_hash?, user?, feature?, ts? }
 * Anthropic, Bedrock, Gemini and AI SDK usage fields are understood too (see readUsage).
 * @param {Array<Object>} records
 * @param {Object} prices  USD per 1M tokens per model
 * @param {{cheapModel?: string, cheapMaxInput?: number, cheapMaxOutput?: number, loopRepeats?: number, loopWindowMs?: number}} opts
 */
export function analyze(records, prices, { cheapModel, cheapMaxInput = 1000, cheapMaxOutput = 300, loopRepeats = 5, loopWindowMs = 60000 } = {}) {
  const byModel = new Map();
  const byFeature = new Map();
  const byUser = new Map();
  const seen = new Map();
  const recent = new Map();
  const loops = new Map();
  const unknown = new Set();
  const expensive = [];
  let total = 0;
  let duplicateCost = 0;
  let duplicates = 0;
  let routable = 0;
  let routableCost = 0;
  let routableCheapCost = 0;
  let outputCost = 0;
  let reasoningCost = 0;
  let reasoningTokens = 0;
  let outputTokens = 0;
  let cacheReads = 0;
  let cacheWrites = 0;
  let cacheReadSavings = 0;
  let cacheWriteExtra = 0;
  let longCalls = 0;
  let longCost = 0;
  let parsed = 0;

  const cheapPrice = cheapModel ? priceFor(cheapModel, prices) : null;
  if (cheapModel && !cheapPrice) throw new Error(`No price for cheap model "${cheapModel}" in the prices file`);

  for (const r of records) {
    const usage = readUsage(r);
    const model = r.model || r.modelId || r.model_id || r.modelVersion;
    if (!usage) continue;
    const date = tsOf(r);
    const cost = costOf(model, usage, prices, { date, tier: r.service_tier ?? r.tier ?? usage.tier, useReportedCost: true });
    if (cost === null) { unknown.add(model); continue; }
    parsed++;
    total += cost;
    const p = priceFor(model, prices, date);
    if (p) {
      const outRate = p.longContext && usage.input > p.longContext.above ? p.longContext.output : p.output;
      const inRate = p.longContext && usage.input > p.longContext.above ? p.longContext.input : p.input;
      outputCost += (usage.output * outRate) / 1e6;
      reasoningCost += (usage.reasoning * outRate) / 1e6;
      cacheReadSavings += (usage.cachedInput * (inRate - (p.cachedInput ?? inRate))) / 1e6;
      cacheWriteExtra += ((usage.cacheWrite * ((p.cacheWrite ?? inRate) - inRate)) + (usage.cacheWrite1h * ((p.cacheWrite1h ?? p.cacheWrite ?? inRate) - inRate))) / 1e6;
      if (p.longContext && usage.input > p.longContext.above) { longCalls++; longCost += cost; }
    }
    reasoningTokens += usage.reasoning;
    outputTokens += usage.output;
    cacheReads += usage.cachedInput;
    cacheWrites += usage.cacheWrite + usage.cacheWrite1h;

    const bump = (map, key) => {
      if (!key) return;
      const v = map.get(key) || { calls: 0, costUSD: 0, inputTokens: 0, outputTokens: 0 };
      v.calls++; v.costUSD += cost; v.inputTokens += usage.input; v.outputTokens += usage.output;
      map.set(key, v);
    };
    bump(byModel, model);
    bump(byFeature, r.feature || '(none)');
    bump(byUser, r.user);
    expensive.push({ costUSD: cost, model, user: r.user, feature: r.feature, input: usage.input, output: usage.output });
    if (expensive.length > 50) { expensive.sort((a, b) => b.costUSD - a.costUSD); expensive.length = 10; }

    const fingerprint = r.prompt_hash || (r.prompt ? hashRequest(model, String(r.prompt)) : null);
    if (fingerprint) {
      if (seen.has(fingerprint)) { duplicates++; duplicateCost += cost; }
      else seen.set(fingerprint, true);
      // Loops: the same user sending the same request many times within a short window.
      if (date) {
        const k = `${r.user || ''}|${fingerprint}`;
        const list = (recent.get(k) || []).filter((t) => t > date.getTime() - loopWindowMs);
        list.push(date.getTime());
        recent.set(k, list);
        if (list.length >= loopRepeats) {
          const l = loops.get(k) || { user: r.user, calls: 0, costUSD: 0, prompt: r.prompt ? String(r.prompt).slice(0, 60) : r.prompt_hash };
          l.calls = Math.max(l.calls, list.length);
          l.costUSD += cost;
          loops.set(k, l);
        }
      }
    }

    if (cheapPrice && model !== cheapModel && usage.input <= cheapMaxInput && usage.output <= cheapMaxOutput) {
      const cheapCost = costOf(cheapModel, { ...usage, reportedCost: undefined }, prices, { date });
      if (cheapCost !== null && cheapCost < cost) {
        routable++;
        routableCost += cost;
        routableCheapCost += cheapCost;
      }
    }
  }

  const sortMap = (m) => [...m.entries()].map(([k, v]) => ({ key: k, ...v })).sort((a, b) => b.costUSD - a.costUSD);
  const users = sortMap(byUser);
  const median = users.length ? users[Math.floor(users.length / 2)].costUSD : 0;
  return {
    records: records.length,
    parsed,
    totalUSD: total,
    outputShare: total ? outputCost / total : 0,
    reasoning: { tokens: reasoningTokens, shareOfOutput: outputTokens ? reasoningTokens / outputTokens : 0, costUSD: reasoningCost },
    promptCache: { readTokens: cacheReads, writeTokens: cacheWrites, savedUSD: cacheReadSavings, writeExtraUSD: cacheWriteExtra, netUSD: cacheReadSavings - cacheWriteExtra },
    longContext: { calls: longCalls, costUSD: longCost },
    byModel: sortMap(byModel),
    byFeature: sortMap(byFeature),
    topUsers: users.slice(0, 10),
    heavyUsers: median > 0 ? users.filter((u) => u.costUSD > 20 * median).slice(0, 10) : [],
    topCalls: expensive.sort((a, b) => b.costUSD - a.costUSD).slice(0, 5),
    loops: [...loops.values()].sort((a, b) => b.costUSD - a.costUSD).slice(0, 10),
    cache: { duplicates, savingsUSD: duplicateCost, hasPrompts: seen.size > 0 },
    routing: cheapModel ? { cheapModel, candidates: routable, currentUSD: routableCost, cheapUSD: routableCheapCost, savingsUSD: routableCost - routableCheapCost } : null,
    unknownModels: [...unknown],
  };
}

export function formatAnalysis(a) {
  const $ = (n) => `$${n.toFixed(Math.abs(n) < 1 ? 4 : 2)}`;
  const pct = (n) => `${(n * 100).toFixed(1)}%`;
  const lines = ['', `LLM cost analysis: ${a.parsed ?? a.records} calls, ${$(a.totalUSD)} total`, ''];
  lines.push('By model:');
  for (const m of a.byModel) lines.push(`  ${String(m.key).padEnd(34)} ${String(m.calls).padStart(7)} calls  ${$(m.costUSD).padStart(11)}  (${pct(m.costUSD / (a.totalUSD || 1))})`);
  if (a.byFeature.length > 1 || (a.byFeature[0] && a.byFeature[0].key !== '(none)')) {
    lines.push('', 'By feature:');
    for (const f of a.byFeature) lines.push(`  ${String(f.key).padEnd(34)} ${String(f.calls).padStart(7)} calls  ${$(f.costUSD).padStart(11)}`);
  }
  if (a.topUsers.length) {
    lines.push('', 'Top users:');
    for (const u of a.topUsers.slice(0, 5)) lines.push(`  ${String(u.key).padEnd(34)} ${String(u.calls).padStart(7)} calls  ${$(u.costUSD).padStart(11)}`);
  }
  lines.push('', 'Where you can save:');
  lines.push(`  Output tokens are ${pct(a.outputShare)} of spend.${a.outputShare > 0.5 ? ' Ask for shorter answers or set max_tokens.' : ''}`);
  if (a.reasoning?.tokens) lines.push(`  Reasoning/thinking tokens are ${pct(a.reasoning.shareOfOutput)} of output tokens (${$(a.reasoning.costUSD)}).${a.reasoning.shareOfOutput > 0.5 ? ' Lower the reasoning effort or thinking budget for simple tasks.' : ''}`);
  if (a.promptCache?.writeTokens || a.promptCache?.readTokens) {
    const c = a.promptCache;
    lines.push(`  Prompt caching: reads saved ${$(c.savedUSD)}, writes cost ${$(c.writeExtraUSD)} extra, net ${$(c.netUSD)}.${c.netUSD < 0 ? ' Cached prefixes are written more than they are read: cache only prompts reused within the cache lifetime.' : ''}`);
  }
  if (a.longContext?.calls) lines.push(`  ${a.longContext.calls} calls went over the long-context price threshold (${$(a.longContext.costUSD)}). Trim history or retrieved documents.`);
  if (a.cache.hasPrompts) lines.push(`  ${a.cache.duplicates} repeated identical requests cost ${$(a.cache.savingsUSD)}. A response cache would remove most of that.`);
  else lines.push('  Add a prompt or prompt_hash field to your logs to measure repeated requests.');
  if (a.routing) lines.push(`  ${a.routing.candidates} small requests could run on ${a.routing.cheapModel}: ${$(a.routing.currentUSD)} -> ${$(a.routing.cheapUSD)} (save ${$(a.routing.savingsUSD)}). Check quality on a sample first.`);
  if (a.loops?.length) {
    lines.push('', 'Possible loops (same request repeated in under a minute):');
    for (const l of a.loops.slice(0, 5)) lines.push(`  user ${l.user ?? '(none)'}: ${l.calls}x "${l.prompt}"  ${$(l.costUSD)}`);
  }
  if (a.heavyUsers?.length) {
    lines.push('', 'Users spending over 20x the median (check for abuse or a leaked key):');
    for (const u of a.heavyUsers.slice(0, 5)) lines.push(`  ${String(u.key).padEnd(34)} ${$(u.costUSD)}`);
  }
  if (a.unknownModels.length) lines.push('', `No price for: ${a.unknownModels.join(', ')}. Add them to your prices file.`);
  lines.push('', 'Want a full AI cost audit? https://www.ahmadzia.com/tools/llm-cost-shield');
  return lines.join('\n');
}
