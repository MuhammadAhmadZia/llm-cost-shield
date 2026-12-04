"""Budgets, caching, loop guards and exact cost accounting for LLM calls (Python port of the npm package)."""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import math
import re
import threading
import time
from collections import OrderedDict
from typing import Any, Awaitable, Callable, Dict, List, Optional


class BudgetExceededError(Exception):
    def __init__(self, scope: str, spent: float, limit: float):
        super().__init__(f"LLM budget exceeded for {scope}: spent ${spent:.4f} of ${limit:.2f}")
        self.scope, self.spent, self.limit = scope, spent, limit


class RateLimitError(Exception):
    def __init__(self, scope: str, count: int, limit: int, window_s: float):
        super().__init__(f"Too many LLM calls for {scope}: {count} in {round(window_s)}s (limit {limit})")
        self.scope, self.count, self.limit, self.window_s = scope, count, limit, window_s


class LoopDetectedError(Exception):
    def __init__(self, scope: str, count: int, window_s: float):
        super().__init__(f"The same LLM request was sent {count} times in {round(window_s)}s for {scope}. Probably a retry or agent loop.")
        self.scope, self.count, self.window_s = scope, count, window_s


def estimate_tokens(text: Any) -> int:
    """Rough estimate that errs high: about 4 characters per token for ASCII, 1 per character otherwise."""
    if not text:
        return 0
    s = text if isinstance(text, str) else json.dumps(_plain(text), ensure_ascii=False, default=str)
    ascii_n = sum(1 for c in s if ord(c) < 128)
    return math.ceil(ascii_n / 4 + (len(s) - ascii_n))


def _plain(obj: Any) -> Any:
    """Turn SDK response objects (pydantic, dataclasses) into plain dicts."""
    if obj is None or isinstance(obj, (str, int, float, bool)):
        return obj
    if isinstance(obj, dict):
        return obj
    for attr in ("model_dump", "to_dict", "dict"):
        f = getattr(obj, attr, None)
        if callable(f):
            try:
                return f()
            except TypeError:
                continue
    if hasattr(obj, "__dict__"):
        return {k: v for k, v in vars(obj).items() if not k.startswith("_")}
    return obj


def _num(*vals):
    for v in vals:
        if v is None or v == "":
            continue
        try:
            n = float(v)
        except (TypeError, ValueError):
            continue
        if not math.isnan(n):
            return int(n) if n.is_integer() else n
    return None


def _g(d: Any, *path):
    for p in path:
        if not isinstance(d, dict):
            return None
        d = d.get(p)
    return d


def _finish(**x) -> Dict[str, Any]:
    out = {"cacheWrite": 0, "cacheWrite1h": 0, "reportedCost": None, "tier": None}
    out.update(x)
    return out


def read_usage(res: Any) -> Optional[Dict[str, Any]]:
    """Normalise usage from OpenAI, Anthropic, Gemini, Bedrock, OpenRouter, Vercel AI SDK or flat log records.

    Fields: input (all input incl. cache), uncachedInput, cachedInput, cacheWrite, cacheWrite1h,
    output (incl. reasoning/thinking), reasoning, reportedCost, tier.
    """
    res = _plain(res)
    if not isinstance(res, dict):
        return None
    u = _plain(res.get("usage") or res.get("usageMetadata") or res.get("usage_metadata") or res)
    if not isinstance(u, dict):
        return None
    tier = res.get("service_tier") or u.get("service_tier")
    reported = _num(u.get("cost"), res.get("cost"), u.get("total_cost"))

    g_prompt = _num(u.get("promptTokenCount"), u.get("prompt_token_count"))
    g_cand = _num(u.get("candidatesTokenCount"), u.get("candidates_token_count"))
    if g_prompt is not None or g_cand is not None:
        cached = _num(u.get("cachedContentTokenCount"), u.get("cached_content_token_count")) or 0
        tool = _num(u.get("toolUsePromptTokenCount"), u.get("tool_use_prompt_token_count")) or 0
        thoughts = _num(u.get("thoughtsTokenCount"), u.get("thoughts_token_count")) or 0
        inp = (g_prompt or 0) + tool
        return _finish(input=inp, uncachedInput=inp - cached, cachedInput=cached, output=(g_cand or 0) + thoughts, reasoning=thoughts, reportedCost=reported, tier=tier)

    if "cache_read_input_tokens" in u or "cache_creation_input_tokens" in u or u.get("cache_creation"):
        read = _num(u.get("cache_read_input_tokens")) or 0
        h1 = _num(_g(u, "cache_creation", "ephemeral_1h_input_tokens")) or 0
        write_all = _num(u.get("cache_creation_input_tokens"))
        if write_all is None:
            write_all = (_num(_g(u, "cache_creation", "ephemeral_5m_input_tokens")) or 0) + h1
        fresh = _num(u.get("input_tokens")) or 0
        return _finish(input=fresh + read + write_all, uncachedInput=fresh, cachedInput=read, cacheWrite=write_all - h1, cacheWrite1h=h1,
                       output=_num(u.get("output_tokens")) or 0, reasoning=0, reportedCost=reported, tier=tier)

    if "cacheReadInputTokens" in u or "cacheWriteInputTokens" in u:
        read = _num(u.get("cacheReadInputTokens")) or 0
        write = _num(u.get("cacheWriteInputTokens")) or 0
        fresh = _num(u.get("inputTokens")) or 0
        return _finish(input=fresh + read + write, uncachedInput=fresh, cachedInput=read, cacheWrite=write, output=_num(u.get("outputTokens")) or 0,
                       reasoning=0, reportedCost=reported, tier=tier)

    if u.get("inputTokenDetails") or u.get("outputTokenDetails"):
        d = u.get("inputTokenDetails") or {}
        read = _num(d.get("cacheReadTokens")) or 0
        write = _num(d.get("cacheWriteTokens")) or 0
        inp = _num(u.get("inputTokens"))
        if inp is None:
            inp = (_num(d.get("noCacheTokens")) or 0) + read + write
        nc = _num(d.get("noCacheTokens"))
        return _finish(input=inp, uncachedInput=nc if nc is not None else inp - read - write, cachedInput=read, cacheWrite=write,
                       output=_num(u.get("outputTokens")) or 0, reasoning=_num(_g(u, "outputTokenDetails", "reasoningTokens")) or 0, reportedCost=reported, tier=tier)

    inp = _num(u.get("input_tokens"), u.get("prompt_tokens"), u.get("inputTokens"), u.get("promptTokens"))
    out = _num(u.get("output_tokens"), u.get("completion_tokens"), u.get("outputTokens"), u.get("completionTokens"))
    if inp is None and out is None:
        return _finish(input=0, uncachedInput=0, cachedInput=0, output=0, reasoning=0, reportedCost=reported, tier=tier) if reported is not None else None
    details = u.get("prompt_tokens_details") or u.get("input_tokens_details") or {}
    read = _num(details.get("cached_tokens"), u.get("cachedInputTokens"), u.get("cached_tokens"), u.get("cache_read_tokens")) or 0
    write = _num(details.get("cache_write_tokens"), u.get("cache_write_tokens")) or 0
    reasoning = _num(_g(u, "completion_tokens_details", "reasoning_tokens"), _g(u, "output_tokens_details", "reasoning_tokens"), u.get("reasoningTokens"), u.get("reasoning_tokens")) or 0
    return _finish(input=inp or 0, uncachedInput=max(0, (inp or 0) - read - write), cachedInput=read, cacheWrite=write, output=out or 0,
                   reasoning=reasoning, reportedCost=reported, tier=tier)


def _date_str(date: Any) -> str:
    if date is None:
        d = _dt.datetime.now(_dt.timezone.utc)
    elif isinstance(date, (int, float)):
        d = _dt.datetime.fromtimestamp(date / 1000 if date > 1e12 else date, _dt.timezone.utc)
    elif isinstance(date, str):
        d = _dt.datetime.fromisoformat(date.replace("Z", "+00:00")) if "T" in date else _dt.datetime.fromisoformat(date)
    else:
        d = date
    return d.strftime("%Y-%m-%d")


def price_for(model: Optional[str], prices: Dict[str, Any], date: Any = None) -> Optional[Dict[str, Any]]:
    """Price entry for a model: exact name, then longest prefix; dated lists pick the entry valid on `date`."""
    prices = prices or {}
    entry = prices.get(model) if model else None
    if entry is None and model:
        keys = sorted((k for k in prices if model.startswith(k)), key=len, reverse=True)
        entry = prices[keys[0]] if keys else None
    if not isinstance(entry, list):
        return entry if isinstance(entry, dict) else None
    d = _date_str(date)
    return next((e for e in entry if (not e.get("from") or d >= e["from"]) and (not e.get("until") or d <= e["until"])), None)


def _rates(p: Dict[str, Any], usage: Dict[str, Any], tier: Optional[str]) -> Dict[str, Any]:
    r = dict(p)
    lc = p.get("longContext")
    if lc and usage.get("input", 0) > lc["above"]:
        r.update(lc)
    t = (p.get("tiers") or {}).get(tier) if tier else None
    if isinstance(t, (int, float)):
        r = {k: (v * t if isinstance(v, (int, float)) and not isinstance(v, bool) else v) for k, v in r.items()}
    elif isinstance(t, dict):
        r.update(t)
    return r


def cost_of(model: Optional[str], usage: Optional[Dict[str, Any]], prices: Dict[str, Any], *, date: Any = None, tier: Optional[str] = None,
            use_reported_cost: bool = True) -> Optional[float]:
    """Cost in USD for one call, or None when the model has no price and no cost was reported."""
    if not usage:
        return None
    tier = tier if tier is not None else usage.get("tier")
    if use_reported_cost and isinstance(usage.get("reportedCost"), (int, float)):
        return float(usage["reportedCost"])
    p = price_for(model, prices, date)
    if not p:
        return None
    r = _rates(p, usage, None if tier in ("default", "auto") else tier)
    cached = usage.get("cachedInput") or 0
    uncached = usage.get("uncachedInput")
    if uncached is None:
        uncached = usage.get("input", 0) if usage.get("separateCache") else max(0, usage.get("input", 0) - cached)
    cw = r.get("cacheWrite", r["input"])
    return (uncached * r["input"] + cached * r.get("cachedInput", r["input"]) + (usage.get("cacheWrite") or 0) * cw
            + (usage.get("cacheWrite1h") or 0) * r.get("cacheWrite1h", cw) + (usage.get("output") or 0) * r["output"]) / 1e6


def max_output_of(request: Any) -> Optional[int]:
    """Largest output a request allows, from the common parameter names."""
    if not isinstance(request, dict):
        return None
    return _num(request.get("max_tokens"), request.get("max_completion_tokens"), request.get("max_output_tokens"), request.get("maxOutputTokens"),
                request.get("maxTokens"), _g(request, "generationConfig", "maxOutputTokens"), _g(request, "config", "max_output_tokens"),
                _g(request, "config", "maxOutputTokens"), _g(request, "inferenceConfig", "maxTokens"))


class MemoryStore:
    """In-process store. For several workers or servers, implement get, incr (atomic), and optionally
    get_cache/set_cache and hit(key, window_s) on Redis or a database."""

    def __init__(self, max_cache_entries: int = 1000):
        self._lock = threading.Lock()
        self._counters: Dict[str, float] = {}
        self._cache: "OrderedDict[str, tuple]" = OrderedDict()
        self._hits: Dict[str, List[float]] = {}
        self.max_cache_entries = max_cache_entries

    def get(self, key: str) -> float:
        return self._counters.get(key, 0.0)

    def incr(self, key: str, amount: float) -> float:
        with self._lock:
            v = self._counters.get(key, 0.0) + amount
            self._counters[key] = v
            return v

    def get_cache(self, key: str):
        with self._lock:
            hit = self._cache.get(key)
            if not hit:
                return None
            if hit[1] < time.time():
                del self._cache[key]
                return None
            self._cache.move_to_end(key)
            return hit[0]

    def set_cache(self, key: str, value: Any, ttl_s: float) -> None:
        with self._lock:
            self._cache[key] = (value, time.time() + ttl_s)
            while len(self._cache) > self.max_cache_entries:
                self._cache.popitem(last=False)

    def hit(self, key: str, window_s: float) -> int:
        with self._lock:
            now = time.time()
            lst = [t for t in self._hits.get(key, []) if t > now - window_s]
            lst.append(now)
            self._hits[key] = lst
            return len(lst)


def hash_request(model: str, request: Any, scope: str = "") -> str:
    def norm(o):
        if isinstance(o, str):
            return re.sub(r"\s+", " ", o.strip())
        if isinstance(o, dict):
            return {k: norm(v) for k, v in o.items()}
        if isinstance(o, (list, tuple)):
            return [norm(v) for v in o]
        return o
    s = f"{scope}\n{model}\n{json.dumps(norm(_plain(request)), sort_keys=True, ensure_ascii=False, default=str)}"
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def _day(tz: Optional[str]) -> str:
    if not tz:
        return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%d")
    from zoneinfo import ZoneInfo
    return _dt.datetime.now(ZoneInfo(tz)).strftime("%Y-%m-%d")


STRONG_IF = re.compile(r"\b(analy[sz]e|compare|reason|step[- ]by[- ]step|prove|debug|refactor|legal|contract|medical|calculate|plan|strategy|write (a|an) (report|essay|article))\b", re.I)


def pick_model(text: str, *, cheap: str, strong: str, max_cheap_tokens: int = 800, strong_if: re.Pattern = STRONG_IF) -> str:
    """Strong model for long prompts or prompts that ask for analysis; cheap model otherwise."""
    if not cheap or not strong:
        raise ValueError("pick_model needs both cheap and strong model names")
    return strong if estimate_tokens(text) > max_cheap_tokens or strong_if.search(text or "") else cheap


class CostShield:
    """Budgets reserved atomically before each call, settled with the real cost after, plus loop guard, rate limits and a per-user cache."""

    def __init__(self, *, prices: Dict[str, Any], budgets: Optional[Dict[str, Any]] = None, time_zone: Optional[str] = None, cache_ttl_s: float = 0,
                 cache_scope: str = "user", rate_limit: Optional[Dict[str, int]] = None, loop_guard: Any = None, store: Any = None,
                 on_call: Optional[Callable[[Dict[str, Any]], None]] = None, estimate_output_tokens: int = 1000):
        self.prices = prices or {}
        self.budgets = budgets or {}
        self.time_zone = time_zone
        self.cache_ttl_s = cache_ttl_s
        self.cache_scope = cache_scope
        self.rate_limit = rate_limit or {}
        self.loop_guard = {"max_repeats": 8, "window_s": 60} if loop_guard is None else loop_guard
        self.store = store or MemoryStore()
        self._local = MemoryStore()
        self.on_call = on_call or (lambda e: None)
        self.estimate_output_tokens = estimate_output_tokens
        self.totals = {"calls": 0, "cachedCalls": 0, "costUSD": 0.0, "savedUSD": 0.0, "reasoningTokens": 0, "unknownModels": set(),
                       "blocked": {"budget": 0, "rate": 0, "loop": 0}}

    # -- internals
    def _hit(self, key: str, window_s: float) -> int:
        f = getattr(self.store, "hit", None)
        return f(key, window_s) if callable(f) else self._local.hit(key, window_s)

    def _scopes(self, user: Optional[str], feature: Optional[str]) -> List[Dict[str, Any]]:
        d = _day(self.time_zone)
        b = self.budgets
        out = [{"key": f"cost:{d}:all", "limit": b.get("daily_usd", math.inf), "name": "daily total"}]
        if user:
            out.append({"key": f"cost:{d}:user:{user}", "limit": b.get("per_user_daily_usd", math.inf), "name": f"user {user}"})
        if feature:
            lim = (b.get("per_feature_daily_usd") or {}).get(feature)
            out.append({"key": f"cost:{d}:feature:{feature}", "limit": lim if lim is not None else math.inf, "name": f"feature {feature}"})
        return out

    def _reserve(self, scopes, amount: float) -> None:
        done = []
        for s in scopes:
            v = self.store.incr(s["key"], amount)
            done.append(s)
            if v > s["limit"] + 1e-12:
                for r in done:
                    self.store.incr(r["key"], -amount)
                self.totals["blocked"]["budget"] += 1
                raise BudgetExceededError(s["name"], v - amount, s["limit"])

    def _adjust(self, scopes, amount: float) -> None:
        if amount:
            for s in scopes:
                self.store.incr(s["key"], amount)

    def _guards(self, model, request, user, feature) -> None:
        who = f"user {user}" if user else "all users"
        if self.rate_limit.get("per_minute"):
            n = self._hit("rate:all", 60)
            if n > self.rate_limit["per_minute"]:
                self.totals["blocked"]["rate"] += 1
                raise RateLimitError("all users", n, self.rate_limit["per_minute"], 60)
        if user and self.rate_limit.get("per_user_per_minute"):
            n = self._hit(f"rate:user:{user}", 60)
            if n > self.rate_limit["per_user_per_minute"]:
                self.totals["blocked"]["rate"] += 1
                raise RateLimitError(who, n, self.rate_limit["per_user_per_minute"], 60)
        if self.loop_guard and request is not None:
            mr, w = self.loop_guard.get("max_repeats", 8), self.loop_guard.get("window_s", 60)
            n = self._hit("loop:" + hash_request(model, request, f"{user or ''}|{feature or ''}"), w)
            if n > mr:
                self.totals["blocked"]["loop"] += 1
                raise LoopDetectedError(who, n, w)

    def _account(self, model, usage, cached: bool, tier=None) -> float:
        cost = cost_of(model, usage, self.prices, tier=tier) if usage else None
        if cost is None:
            self.totals["unknownModels"].add(model)
            cost = 0.0
        self.totals["calls"] += 1
        if not cached:
            self.totals["costUSD"] += cost
            self.totals["reasoningTokens"] += (usage or {}).get("reasoning", 0) or 0
        return cost

    def _before(self, model, request, user, feature, cache, cache_scope):
        scope = "global" if (cache_scope or self.cache_scope) == "global" else f"user:{user or ''}"
        use_cache = self.cache_ttl_s > 0 and cache is not False and request is not None and callable(getattr(self.store, "get_cache", None))
        key = hash_request(model, request, scope) if use_cache else None
        if use_cache:
            hit = self.store.get_cache(key)
            if hit is not None:
                self.totals["cachedCalls"] += 1
                usage = read_usage(hit)
                saved = self._account(model, usage, True)
                self.totals["savedUSD"] += saved
                self.on_call({"model": model, "user": user, "feature": feature, "usage": usage, "costUSD": 0, "savedUSD": saved, "cached": True})
                return True, hit, None, None, None
        self._guards(model, request, user, feature)
        out_tokens = max_output_of(_plain(request)) or self.estimate_output_tokens
        estimate = 0.0
        if request is not None and price_for(model, self.prices):
            estimate = cost_of(model, {"input": estimate_tokens(request), "output": out_tokens, "cachedInput": 0}, self.prices) or 0.0
        scopes = self._scopes(user, feature)
        self._reserve(scopes, estimate)
        return False, None, scopes, estimate, key

    def _after(self, model, user, feature, res, scopes, estimate, key, tier):
        usage = read_usage(res)
        cost = self._account(model, usage, False, tier)
        self._adjust(scopes, cost - estimate)
        if key:
            self.store.set_cache(key, res, self.cache_ttl_s)
        self.on_call({"model": model, "user": user, "feature": feature, "usage": usage, "costUSD": cost, "cached": False})
        return res

    # -- public API
    def run(self, call: Callable[[], Any], *, model: str, request: Any = None, user: Optional[str] = None, feature: Optional[str] = None,
            cache: Optional[bool] = None, cache_scope: Optional[str] = None, tier: Optional[str] = None) -> Any:
        """Run a synchronous LLM call through the shield. `call` returns the provider response (with usage)."""
        cached, hit, scopes, estimate, key = self._before(model, request, user, feature, cache, cache_scope)
        if cached:
            return hit
        try:
            res = call()
        except BaseException:
            self._adjust(scopes, -estimate)
            raise
        return self._after(model, user, feature, res, scopes, estimate, key, tier)

    async def arun(self, call: Callable[[], Awaitable[Any]], *, model: str, request: Any = None, user: Optional[str] = None,
                   feature: Optional[str] = None, cache: Optional[bool] = None, cache_scope: Optional[str] = None, tier: Optional[str] = None) -> Any:
        """Async version of run, for AsyncOpenAI, AsyncAnthropic and similar clients."""
        cached, hit, scopes, estimate, key = self._before(model, request, user, feature, cache, cache_scope)
        if cached:
            return hit
        try:
            res = await call()
        except BaseException:
            self._adjust(scopes, -estimate)
            raise
        return self._after(model, user, feature, res, scopes, estimate, key, tier)

    def check(self, *, model: Optional[str] = None, request: Any = None, user: Optional[str] = None, feature: Optional[str] = None) -> None:
        """Guards and budget check without spending (call before a streaming request)."""
        self._guards(model, request, user, feature)
        for s in self._scopes(user, feature):
            spent = self.store.get(s["key"])
            if spent > s["limit"]:
                self.totals["blocked"]["budget"] += 1
                raise BudgetExceededError(s["name"], spent, s["limit"])

    def track(self, response_or_usage: Any, *, model: str, user: Optional[str] = None, feature: Optional[str] = None, tier: Optional[str] = None) -> float:
        """Record a call you made yourself, for example a stream after its final usage chunk."""
        usage = read_usage(response_or_usage)
        cost = self._account(model, usage, False, tier)
        self._adjust(self._scopes(user, feature), cost)
        self.on_call({"model": model, "user": user, "feature": feature, "usage": usage, "costUSD": cost, "cached": False})
        return cost

    def spent_today(self, *, user: Optional[str] = None, feature: Optional[str] = None) -> float:
        d = _day(self.time_zone)
        if user:
            return self.store.get(f"cost:{d}:user:{user}")
        if feature:
            return self.store.get(f"cost:{d}:feature:{feature}")
        return self.store.get(f"cost:{d}:all")

    def stats(self) -> Dict[str, Any]:
        t = dict(self.totals)
        t["unknownModels"] = sorted(m for m in self.totals["unknownModels"] if m)
        t["blocked"] = dict(self.totals["blocked"])
        return t
