import asyncio
import json
import os
import threading
import time

import pytest

from llm_cost_shield import (BudgetExceededError, CostShield, LoopDetectedError, RateLimitError, analyze, cost_of, estimate_tokens, format_analysis,
                             load_records, max_output_of, pick_model, read_usage)
from llm_cost_shield.cli import main

HERE = os.path.dirname(__file__)
PARITY = json.load(open(os.path.join(HERE, "parity.json")))
EX = os.path.join(HERE, "..", "examples")


@pytest.mark.parametrize("case", PARITY["cases"], ids=lambda c: f"{c['model']}-{c['date']}-{list(c['shape'])[0]}")
def test_usage_and_cost_match_javascript(case):
    u = read_usage(case["shape"])
    for k in ("input", "uncachedInput", "cachedInput", "cacheWrite", "cacheWrite1h", "output", "reasoning"):
        assert u[k] == case["usage"][k], k
    c = cost_of(case["model"], u, PARITY["prices"], date=case["date"])
    if case["cost"] is None:
        assert c is None
    else:
        assert c == pytest.approx(case["cost"], rel=1e-12, abs=1e-15)


def test_analyzer_matches_javascript():
    a = analyze(load_records(os.path.join(EX, "usage.example.jsonl")), json.load(open(os.path.join(EX, "prices.example.json"))), cheap_model="cheap-model-name")
    p = PARITY["analysis"]
    assert a["totalUSD"] == pytest.approx(p["totalUSD"])
    assert a["outputShare"] == pytest.approx(p["outputShare"])
    assert a["cache"]["duplicates"] == p["duplicates"]
    assert a["cache"]["savingsUSD"] == pytest.approx(p["dupUSD"])
    assert a["routing"]["candidates"] == p["routing"]["candidates"]
    assert a["routing"]["savingsUSD"] == pytest.approx(p["routing"]["savingsUSD"])
    assert [[f["key"], f["calls"]] for f in a["byFeature"]] == [[k, n] for k, n, _ in p["byFeature"]]
    assert "Where you can save" in format_analysis(a)


class _Obj:
    """Stands in for an SDK response object with model_dump()."""
    def __init__(self, d):
        self._d = d

    def model_dump(self):
        return self._d


def test_reads_sdk_objects():
    u = read_usage(_Obj({"usage": {"prompt_tokens": 10, "completion_tokens": 5}}))
    assert u["input"] == 10 and u["output"] == 5


PRICES = {"m": {"input": 0, "output": 20}, "small": {"input": 1, "output": 2}}


def test_concurrent_threads_cannot_overspend():
    s = CostShield(prices=PRICES, budgets={"daily_usd": 0.1}, loop_guard=False)
    sent, errors = [], []
    lock = threading.Lock()

    def call():
        with lock:
            sent.append(1)
        time.sleep(0.01)
        return {"usage": {"input_tokens": 0, "output_tokens": 1000}}

    def worker():
        try:
            s.run(call, model="m", request={"messages": [], "max_tokens": 1000})
        except BudgetExceededError as e:
            errors.append(e)

    ts = [threading.Thread(target=worker) for _ in range(20)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len(sent) == 5 and len(errors) == 15
    assert s.spent_today() <= 0.1 + 1e-12


def test_async_run_and_failed_call_releases_reservation():
    s = CostShield(prices=PRICES, budgets={"daily_usd": 1})

    async def ok():
        return {"usage": {"input_tokens": 0, "output_tokens": 1000}}

    async def boom():
        raise RuntimeError("503")

    assert asyncio.run(s.arun(ok, model="m", request={"max_tokens": 1000}))["usage"]["output_tokens"] == 1000
    with pytest.raises(RuntimeError):
        asyncio.run(s.arun(boom, model="m", request={"max_tokens": 1000, "x": 1}))
    assert s.spent_today() == pytest.approx(0.02)


def test_loop_guard_rate_limit_and_cache_scope():
    call = lambda: {"usage": {"input_tokens": 1, "output_tokens": 1}}  # noqa: E731
    s = CostShield(prices=PRICES, loop_guard={"max_repeats": 3, "window_s": 60})
    for _ in range(3):
        s.run(call, model="small", request="same", user="u")
    with pytest.raises(LoopDetectedError):
        s.run(call, model="small", request="same", user="u")
    r = CostShield(prices=PRICES, rate_limit={"per_user_per_minute": 2}, loop_guard=False)
    r.run(call, model="small", request="a", user="u")
    r.run(call, model="small", request="b", user="u")
    with pytest.raises(RateLimitError):
        r.run(call, model="small", request="c", user="u")
    n = {"i": 0}

    def answer():
        n["i"] += 1
        return {"answer": n["i"], "usage": {"input_tokens": 1, "output_tokens": 1}}

    c = CostShield(prices=PRICES, cache_ttl_s=60)
    a1 = c.run(answer, model="small", request="my order?", user="a")
    b1 = c.run(answer, model="small", request="my order?", user="b")
    a2 = c.run(answer, model="small", request="my order?", user="a")
    assert [a1["answer"], b1["answer"], a2["answer"]] == [1, 2, 1]
    g = CostShield(prices=PRICES, cache_ttl_s=60, cache_scope="global")
    assert g.run(answer, model="small", request="faq", user="a")["answer"] == g.run(answer, model="small", request="faq", user="b")["answer"]


def test_track_check_time_zone_and_helpers():
    s = CostShield(prices=PRICES, budgets={"per_user_daily_usd": 0.001}, time_zone="Asia/Karachi")
    s.check(user="u")
    assert s.track({"usage": {"prompt_tokens": 1000, "completion_tokens": 1000}}, model="small", user="u") == pytest.approx(0.003)
    with pytest.raises(BudgetExceededError):
        s.check(user="u")
    assert max_output_of({"generationConfig": {"maxOutputTokens": 9}}) == 9
    assert estimate_tokens("abcd" * 10) == 10
    assert estimate_tokens("میرا آرڈر کب پہنچے گا") >= 15
    assert pick_model("compare these two plans", cheap="c", strong="s") == "s"
    assert pick_model("hi", cheap="c", strong="s") == "c"


def test_cli(capsys):
    assert main(["analyze", os.path.join(EX, "usage.example.jsonl"), "--prices", os.path.join(EX, "prices.example.json"), "--cheap", "cheap-model-name"]) == 0
    assert "small requests could run on cheap-model-name" in capsys.readouterr().out
    assert main(["analyze", "missing.jsonl", "--prices", os.path.join(EX, "prices.example.json")]) == 2
