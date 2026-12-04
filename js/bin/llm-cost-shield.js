#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { analyze, formatAnalysis } from '../src/index.js';

const HELP = `llm-cost-shield - find where your AI bill leaks

Usage:
  npx llm-cost-shield analyze <usage.jsonl|usage.csv|usage.json> --prices <prices.json> [--cheap <model>]

Log format (one JSON object per line, or CSV with a header row):
  model, input_tokens, output_tokens, [cached_tokens], [prompt or prompt_hash], [user], [feature]
  (prompt_tokens / completion_tokens are accepted too)

prices.json: { "model-name": { "input": 0.0, "output": 0.0, "cachedInput": 0.0 } }  (USD per 1M tokens)
Copy prices from your provider's pricing page. See examples/prices.example.json.

Options:
  --cheap <model>          Estimate savings from routing small requests to this model
  --cheap-max-input <n>    Max input tokens for a "small" request (default 1000)
  --cheap-max-output <n>   Max output tokens for a "small" request (default 300)
  --json                   Print JSON`;

const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] !== 'analyze' || !args[1] || !val('--prices')) { console.log(HELP); process.exit(args.includes('-h') || args.includes('--help') ? 0 : 1); }

function parseCsv(text) {
  const [head, ...rows] = text.trim().split(/\r?\n/);
  const cols = head.split(',').map((c) => c.trim());
  return rows.map((r) => {
    const cells = r.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    return Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
  });
}

async function load(file) {
  const text = await readFile(file, 'utf8');
  if (file.endsWith('.csv')) return parseCsv(text);
  const t = text.trim();
  if (t.startsWith('[')) return JSON.parse(t);
  return t.split(/\r?\n/).filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch { throw new Error(`Line ${i + 1} is not valid JSON`); }
  });
}

try {
  const records = await load(args[1]);
  const prices = JSON.parse(await readFile(val('--prices'), 'utf8'));
  const result = analyze(records, prices, {
    cheapModel: val('--cheap'),
    cheapMaxInput: val('--cheap-max-input') ? Number(val('--cheap-max-input')) : undefined,
    cheapMaxOutput: val('--cheap-max-output') ? Number(val('--cheap-max-output')) : undefined,
  });
  console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : formatAnalysis(result));
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(2);
}
