# Changelog

## 0.1.0 (unreleased)

- First release: Python port of llm-cost-shield 0.1.0 (npm). `CostShield` with `run`, `arun` (async), `check`, `track`, `spent_today` and `stats`; thread-safe `MemoryStore`; `read_usage` for OpenAI, Anthropic, Gemini, Bedrock, OpenRouter and Vercel AI SDK shapes and SDK objects; `cost_of` with cache, long-context, tier and dated prices; `pick_model`; the usage-log analyzer and CLI. A parity test checks 88 usage and cost cases and an analyzer run against the JavaScript package.
