"""llm-cost-shield analyze usage.jsonl --prices prices.json [--cheap model]"""

from __future__ import annotations

import argparse
import json
import sys

from .analyze import analyze, format_analysis, load_records


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="llm-cost-shield", description="Find where your AI bill leaks.")
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("analyze", help="analyze a usage log (JSONL, JSON or CSV)")
    a.add_argument("log")
    a.add_argument("--prices", required=True, help="prices.json: { model: { input, output, cachedInput? ... } } in USD per 1M tokens")
    a.add_argument("--cheap", help="estimate savings from routing small requests to this model")
    a.add_argument("--cheap-max-input", type=int, default=1000)
    a.add_argument("--cheap-max-output", type=int, default=300)
    a.add_argument("--json", action="store_true")
    args = p.parse_args(argv)
    try:
        records = load_records(args.log)
        with open(args.prices, encoding="utf-8") as f:
            prices = json.load(f)
        res = analyze(records, prices, cheap_model=args.cheap, cheap_max_input=args.cheap_max_input, cheap_max_output=args.cheap_max_output)
    except (OSError, ValueError) as e:
        print(f"Error: {e}", file=sys.stderr)
        return 2
    print(json.dumps(res, indent=2, default=str) if args.json else format_analysis(res))
    return 0


if __name__ == "__main__":
    sys.exit(main())
