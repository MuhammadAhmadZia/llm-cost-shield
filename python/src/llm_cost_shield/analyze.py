"""Usage-log analyzer: where the money goes and where it leaks (same report as the npm CLI)."""

from __future__ import annotations

import csv
import datetime as _dt
import io
import json
from typing import Any, Dict, Iterable, List, Optional

from .core import cost_of, hash_request, price_for, read_usage


def _ts(r: Dict[str, Any]) -> Optional[_dt.datetime]:
    v = next((r.get(k) for k in ("ts", "timestamp", "created_at", "createdAt", "time", "date") if r.get(k) not in (None, "")), None)
    if v is None:
        return None
    try:
        n = float(v)
        return _dt.datetime.fromtimestamp(n if n < 1e12 else n / 1000, _dt.timezone.utc)
    except (TypeError, ValueError):
        try:
            d = _dt.datetime.fromisoformat(str(v).replace("Z", "+00:00"))
            return d if d.tzinfo else d.replace(tzinfo=_dt.timezone.utc)
        except ValueError:
            return None


def analyze(records: Iterable[Dict[str, Any]], prices: Dict[str, Any], *, cheap_model: Optional[str] = None, cheap_max_input: int = 1000,
            cheap_max_output: int = 300, loop_repeats: int = 5, loop_window_s: float = 60) -> Dict[str, Any]:
    records = list(records)
    by: Dict[str, Dict[str, Dict[str, Any]]] = {"model": {}, "feature": {}, "user": {}}
    seen, recent, loops, unknown, expensive = set(), {}, {}, set(), []
    t = dict(total=0.0, dup_cost=0.0, dups=0, routable=0, routable_cost=0.0, routable_cheap=0.0, out_cost=0.0, reason_cost=0.0, reason_tok=0,
             out_tok=0, cache_reads=0, cache_writes=0, read_save=0.0, write_extra=0.0, long_calls=0, long_cost=0.0, parsed=0)
    if cheap_model and not price_for(cheap_model, prices):
        raise ValueError(f'No price for cheap model "{cheap_model}" in the prices file')

    for r in records:
        usage = read_usage(r)
        model = r.get("model") or r.get("modelId") or r.get("model_id") or r.get("modelVersion")
        if not usage:
            continue
        date = _ts(r)
        cost = cost_of(model, usage, prices, date=date, tier=r.get("service_tier") or r.get("tier") or usage.get("tier"))
        if cost is None:
            unknown.add(model)
            continue
        t["parsed"] += 1
        t["total"] += cost
        p = price_for(model, prices, date)
        if p:
            lc = p.get("longContext")
            long = bool(lc and usage["input"] > lc["above"])
            out_rate = lc["output"] if long else p["output"]
            in_rate = lc["input"] if long else p["input"]
            t["out_cost"] += usage["output"] * out_rate / 1e6
            t["reason_cost"] += usage["reasoning"] * out_rate / 1e6
            t["read_save"] += usage["cachedInput"] * (in_rate - p.get("cachedInput", in_rate)) / 1e6
            t["write_extra"] += (usage["cacheWrite"] * (p.get("cacheWrite", in_rate) - in_rate) + usage["cacheWrite1h"] * (p.get("cacheWrite1h", p.get("cacheWrite", in_rate)) - in_rate)) / 1e6
            if long:
                t["long_calls"] += 1
                t["long_cost"] += cost
        t["reason_tok"] += usage["reasoning"]
        t["out_tok"] += usage["output"]
        t["cache_reads"] += usage["cachedInput"]
        t["cache_writes"] += usage["cacheWrite"] + usage["cacheWrite1h"]
        for kind, key in (("model", model), ("feature", r.get("feature") or "(none)"), ("user", r.get("user"))):
            if not key:
                continue
            v = by[kind].setdefault(key, {"calls": 0, "costUSD": 0.0, "inputTokens": 0, "outputTokens": 0})
            v["calls"] += 1
            v["costUSD"] += cost
            v["inputTokens"] += usage["input"]
            v["outputTokens"] += usage["output"]
        expensive.append({"costUSD": cost, "model": model, "user": r.get("user"), "feature": r.get("feature"), "input": usage["input"], "output": usage["output"]})

        fp = r.get("prompt_hash") or (hash_request(model, str(r["prompt"])) if r.get("prompt") else None)
        if fp:
            if fp in seen:
                t["dups"] += 1
                t["dup_cost"] += cost
            else:
                seen.add(fp)
            if date:
                k = f"{r.get('user') or ''}|{fp}"
                now = date.timestamp()
                lst = [x for x in recent.get(k, []) if x > now - loop_window_s] + [now]
                recent[k] = lst
                if len(lst) >= loop_repeats:
                    l = loops.setdefault(k, {"user": r.get("user"), "calls": 0, "costUSD": 0.0, "prompt": str(r["prompt"])[:60] if r.get("prompt") else r.get("prompt_hash")})
                    l["calls"] = max(l["calls"], len(lst))
                    l["costUSD"] += cost
        if cheap_model and model != cheap_model and usage["input"] <= cheap_max_input and usage["output"] <= cheap_max_output:
            cc = cost_of(cheap_model, {**usage, "reportedCost": None}, prices, date=date)
            if cc is not None and cc < cost:
                t["routable"] += 1
                t["routable_cost"] += cost
                t["routable_cheap"] += cc

    srt = lambda m: sorted(({"key": k, **v} for k, v in m.items()), key=lambda x: -x["costUSD"])  # noqa: E731
    users = srt(by["user"])
    median = users[len(users) // 2]["costUSD"] if users else 0
    return {
        "records": len(records), "parsed": t["parsed"], "totalUSD": t["total"],
        "outputShare": t["out_cost"] / t["total"] if t["total"] else 0,
        "reasoning": {"tokens": t["reason_tok"], "shareOfOutput": t["reason_tok"] / t["out_tok"] if t["out_tok"] else 0, "costUSD": t["reason_cost"]},
        "promptCache": {"readTokens": t["cache_reads"], "writeTokens": t["cache_writes"], "savedUSD": t["read_save"], "writeExtraUSD": t["write_extra"], "netUSD": t["read_save"] - t["write_extra"]},
        "longContext": {"calls": t["long_calls"], "costUSD": t["long_cost"]},
        "byModel": srt(by["model"]), "byFeature": srt(by["feature"]), "topUsers": users[:10],
        "heavyUsers": [u for u in users if u["costUSD"] > 20 * median][:10] if median > 0 else [],
        "topCalls": sorted(expensive, key=lambda x: -x["costUSD"])[:5],
        "loops": sorted(loops.values(), key=lambda x: -x["costUSD"])[:10],
        "cache": {"duplicates": t["dups"], "savingsUSD": t["dup_cost"], "hasPrompts": bool(seen)},
        "routing": {"cheapModel": cheap_model, "candidates": t["routable"], "currentUSD": t["routable_cost"], "cheapUSD": t["routable_cheap"],
                    "savingsUSD": t["routable_cost"] - t["routable_cheap"]} if cheap_model else None,
        "unknownModels": sorted(m for m in unknown if m),
    }


def format_analysis(a: Dict[str, Any]) -> str:
    def money(n: float) -> str:
        return f"${n:.4f}" if abs(n) < 1 else f"${n:.2f}"

    def pct(n: float) -> str:
        return f"{n * 100:.1f}%"

    L = ["", f"LLM cost analysis: {a['parsed']} calls, {money(a['totalUSD'])} total", "", "By model:"]
    for m in a["byModel"]:
        L.append(f"  {str(m['key']):<34} {m['calls']:>7} calls  {money(m['costUSD']):>11}  ({pct(m['costUSD'] / (a['totalUSD'] or 1))})")
    if len(a["byFeature"]) > 1 or (a["byFeature"] and a["byFeature"][0]["key"] != "(none)"):
        L += ["", "By feature:"] + [f"  {str(f['key']):<34} {f['calls']:>7} calls  {money(f['costUSD']):>11}" for f in a["byFeature"]]
    if a["topUsers"]:
        L += ["", "Top users:"] + [f"  {str(u['key']):<34} {u['calls']:>7} calls  {money(u['costUSD']):>11}" for u in a["topUsers"][:5]]
    L += ["", "Where you can save:", f"  Output tokens are {pct(a['outputShare'])} of spend." + (" Ask for shorter answers or set max_tokens." if a["outputShare"] > 0.5 else "")]
    r = a["reasoning"]
    if r["tokens"]:
        L.append(f"  Reasoning/thinking tokens are {pct(r['shareOfOutput'])} of output tokens ({money(r['costUSD'])})." + (" Lower the reasoning effort or thinking budget for simple tasks." if r["shareOfOutput"] > 0.5 else ""))
    c = a["promptCache"]
    if c["writeTokens"] or c["readTokens"]:
        L.append(f"  Prompt caching: reads saved {money(c['savedUSD'])}, writes cost {money(c['writeExtraUSD'])} extra, net {money(c['netUSD'])}." + (" Cached prefixes are written more than they are read: cache only prompts reused within the cache lifetime." if c["netUSD"] < 0 else ""))
    if a["longContext"]["calls"]:
        L.append(f"  {a['longContext']['calls']} calls went over the long-context price threshold ({money(a['longContext']['costUSD'])}). Trim history or retrieved documents.")
    if a["cache"]["hasPrompts"]:
        L.append(f"  {a['cache']['duplicates']} repeated identical requests cost {money(a['cache']['savingsUSD'])}. A response cache would remove most of that.")
    else:
        L.append("  Add a prompt or prompt_hash field to your logs to measure repeated requests.")
    if a["routing"]:
        g = a["routing"]
        L.append(f"  {g['candidates']} small requests could run on {g['cheapModel']}: {money(g['currentUSD'])} -> {money(g['cheapUSD'])} (save {money(g['savingsUSD'])}). Check quality on a sample first.")
    if a["loops"]:
        L += ["", "Possible loops (same request repeated in under a minute):"] + [f"  user {l['user'] or '(none)'}: {l['calls']}x \"{l['prompt']}\"  {money(l['costUSD'])}" for l in a["loops"][:5]]
    if a["heavyUsers"]:
        L += ["", "Users spending over 20x the median (check for abuse or a leaked key):"] + [f"  {str(u['key']):<34} {money(u['costUSD'])}" for u in a["heavyUsers"][:5]]
    if a["unknownModels"]:
        L += ["", f"No price for: {', '.join(a['unknownModels'])}. Add them to your prices file."]
    L += ["", "Want a full AI cost audit? https://www.ahmadzia.com/tools/llm-cost-shield"]
    return "\n".join(L)


def load_records(path: str) -> List[Dict[str, Any]]:
    """Read a JSONL, JSON array or CSV usage log."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    if path.lower().endswith(".csv"):
        return list(csv.DictReader(io.StringIO(text)))
    t = text.strip()
    if t.startswith("["):
        return json.loads(t)
    out = []
    for i, line in enumerate(t.splitlines(), 1):
        if line.strip():
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError as e:
                raise ValueError(f"Line {i} is not valid JSON") from e
    return out
