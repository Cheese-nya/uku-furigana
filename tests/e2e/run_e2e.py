#!/usr/bin/env python3
"""Unified CLI runner for the uku-furigana opaque-box E2E test suite."""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from pathlib import Path
import subprocess
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
E2E_DIR = Path(__file__).resolve().parent

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def _iter_tests(suite: unittest.TestSuite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _iter_tests(item)
        else:
            yield item


def _test_method(test_case: unittest.TestCase):
    return getattr(test_case, test_case._testMethodName)


def _discover(pattern: str = "test_*.py") -> unittest.TestSuite:
    loader = unittest.TestLoader()
    return loader.discover(start_dir=str(E2E_DIR), pattern=pattern, top_level_dir=str(REPO_ROOT))


# ---------------------------------------------------------------------------
# Recursive-Descent Boolean `-k` Expression Matcher
# ---------------------------------------------------------------------------

def _tokenize_filter(expr: str) -> list[tuple[str, str]]:
    tokens: list[tuple[str, str]] = []
    i = 0
    n = len(expr)
    while i < n:
        ch = expr[i]
        if ch.isspace():
            i += 1
            continue
        if ch == "(":
            tokens.append(("LPAREN", "("))
            i += 1
            continue
        if ch == ")":
            tokens.append(("RPAREN", ")"))
            i += 1
            continue
        if ch == ",":
            tokens.append(("OR", "or"))
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            i += 1
            start = i
            while i < n and expr[i] != quote:
                i += 1
            if i >= n:
                raise ValueError(f"Unterminated quote in -k expression: {expr!r}")
            term = expr[start:i]
            i += 1
            if not term:
                raise ValueError(f"Empty quoted term in -k expression: {expr!r}")
            tokens.append(("TERM", term))
            continue
        start = i
        while i < n and not expr[i].isspace() and expr[i] not in ("(", ")", ","):
            i += 1
        word = expr[start:i]
        low = word.lower()
        if low == "or":
            tokens.append(("OR", "or"))
        elif low == "and":
            tokens.append(("AND", "and"))
        elif low == "not":
            tokens.append(("NOT", "not"))
        else:
            tokens.append(("TERM", word))
    return tokens


class _FilterParser:
    def __init__(self, tokens: list[tuple[str, str]]) -> None:
        self.tokens = tokens
        self.pos = 0

    def peek(self) -> tuple[str, str] | None:
        return self.tokens[self.pos] if self.pos < len(self.tokens) else None

    def consume(self) -> tuple[str, str]:
        tok = self.tokens[self.pos]
        self.pos += 1
        return tok

    def parse(self):
        if not self.tokens:
            raise ValueError("Empty -k filter expression")
        node = self._parse_or()
        if self.peek() is not None:
            raise ValueError(f"Unexpected token {self.peek()!r} in -k expression")
        return node

    def _parse_or(self):
        left = self._parse_and()
        while True:
            tok = self.peek()
            if tok is not None and tok[0] == "OR":
                self.consume()
                right = self._parse_and()
                left = ("OR", left, right)
            elif tok is not None and tok[0] in ("TERM", "LPAREN", "NOT"):
                # Consecutive bare terms/groups without an explicit operator behave as OR
                right = self._parse_and()
                left = ("OR", left, right)
            else:
                break
        return left

    def _parse_and(self):
        left = self._parse_not()
        while (tok := self.peek()) is not None and tok[0] == "AND":
            self.consume()
            right = self._parse_not()
            left = ("AND", left, right)
        return left

    def _parse_not(self):
        tok = self.peek()
        if tok is not None and tok[0] == "NOT":
            self.consume()
            return ("NOT", self._parse_not())
        return self._parse_primary()

    def _parse_primary(self):
        tok = self.peek()
        if tok is None:
            raise ValueError("Unexpected end of -k expression")
        if tok[0] == "LPAREN":
            self.consume()
            inner = self._parse_or()
            closing = self.peek()
            if closing is None or closing[0] != "RPAREN":
                raise ValueError("Missing closing ')' in -k expression")
            self.consume()
            return inner
        if tok[0] == "TERM":
            self.consume()
            return ("TERM", tok[1].lower())
        raise ValueError(f"Unexpected token {tok!r} in -k expression")


def _eval_ast(node, target_lower: str) -> bool:
    kind = node[0]
    if kind == "TERM":
        return node[1] in target_lower
    if kind == "NOT":
        return not _eval_ast(node[1], target_lower)
    if kind == "AND":
        return _eval_ast(node[1], target_lower) and _eval_ast(node[2], target_lower)
    if kind == "OR":
        return _eval_ast(node[1], target_lower) or _eval_ast(node[2], target_lower)
    raise ValueError(f"Unknown AST node: {kind}")


def _compile_filter(expr: str | None):
    if not expr or not expr.strip():
        return None
    tokens = _tokenize_filter(expr)
    return _FilterParser(tokens).parse()


def _matches_filter(target: str, expr: str) -> bool:
    ast = _compile_filter(expr)
    if ast is None:
        return True
    return _eval_ast(ast, target.lower())


def _filter_suite(
    suite: unittest.TestSuite,
    *,
    baseline_only: bool = False,
    tiers: set[int] | None = None,
    infra_only: bool = False,
    substring: str | None = None,
) -> unittest.TestSuite:
    ast = _compile_filter(substring)
    filtered = unittest.TestSuite()
    for tc in _iter_tests(suite):
        fn = _test_method(tc)
        mod = tc.__class__.__module__
        is_infra = mod.endswith("test_infra_and_fixtures")
        tier = getattr(fn, "_e2e_tier", None)
        readiness = getattr(fn, "_e2e_readiness", "target")

        if infra_only and not is_infra:
            continue
        if tiers is not None and tier not in tiers:
            continue
        if baseline_only and readiness != "baseline":
            continue
        if not infra_only and tiers is None and not baseline_only:
            # --all runs Tier 1-4 (keep Tier 1-4 explicit)
            if is_infra:
                continue
        if ast is not None:
            case_id = getattr(fn, "_e2e_case_id", "")
            target = f"{tc.id()} {case_id}".lower()
            if not _eval_ast(ast, target):
                continue
        filtered.addTest(tc)
    return filtered


def _print_summary(suite: unittest.TestSuite) -> None:
    by_tier: Counter[str] = Counter()
    by_feature: dict[str, Counter[str]] = defaultdict(Counter)
    by_readiness: Counter[str] = Counter()
    by_milestone: Counter[str] = Counter()
    total_4tier = 0
    infra_count = 0

    for tc in _iter_tests(suite):
        fn = _test_method(tc)
        mod = tc.__class__.__module__
        if mod.endswith("test_infra_and_fixtures"):
            infra_count += 1
            continue
        total_4tier += 1
        tier = getattr(fn, "_e2e_tier", 0)
        feature = getattr(fn, "_e2e_feature", "UNKNOWN")
        readiness = getattr(fn, "_e2e_readiness", "target")
        milestones = getattr(fn, "_e2e_milestones", ())
        by_tier[f"Tier {tier}"] += 1
        by_feature[feature][f"T{tier}"] += 1
        by_readiness[readiness] += 1
        if not milestones:
            by_milestone["BASELINE-READY"] += 1
        else:
            for m in milestones:
                by_milestone[m] += 1

    print(f"4-Tier E2E Cases: {total_4tier} (+ {infra_count} infra/fixture tests)")
    print("\nBy Tier:")
    for k in sorted(by_tier):
        print(f"  {k}: {by_tier[k]}")
    print("\nBy Feature / Group:")
    for feat in sorted(by_feature):
        counts = ", ".join(f"{t}={c}" for t, c in sorted(by_feature[feat].items()))
        total = sum(by_feature[feat].values())
        print(f"  {feat:12s}: {total:2d} ({counts})")
    print("\nBy Readiness:")
    for k in sorted(by_readiness):
        print(f"  {k}: {by_readiness[k]}")
    print("\nBy Milestone Tag (non-exclusive for multi-milestone tests):")
    for k in sorted(by_milestone):
        print(f"  {k}: {by_milestone[k]}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Run uku-furigana opaque-box E2E tests.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--all", action="store_true", help="Run all Tier 1-4 E2E tests (124 cases).")
    mode.add_argument("--baseline", action="store_true", help="Run infra tests + all @baseline_ready tests.")
    mode.add_argument("--infra", action="store_true", help="Run test_infra_and_fixtures.py only.")
    mode.add_argument("--tier", type=int, choices=(1, 2, 3, 4), help="Run a single E2E tier (1..4).")
    mode.add_argument("--list", action="store_true", help="Print test counts by tier, feature, and readiness.")
    parser.add_argument("--build", action="store_true", help="Run `npm run build:web` before executing tests.")
    parser.add_argument("--clean-fixtures", action="store_true", help="Clean generated fixtures before running.")
    parser.add_argument("-k", "--filter", dest="substring", help="Filter tests using boolean expressions (or, and, not, (), comma, case-insensitive ID/case match).")
    parser.add_argument("-v", "--verbose", action="store_true", default=True, help="Verbose unittest output.")
    args = parser.parse_args()

    if args.clean_fixtures:
        from tests.e2e.fixtures_gen import clean_fixtures
        clean_fixtures()

    if args.build:
        subprocess.run(["npm", "run", "build:web"], cwd=str(REPO_ROOT), check=True)

    full_suite = _discover("test_*.py")
    if args.list:
        _print_summary(full_suite)
        return 0

    try:
        if args.infra:
            selected = _filter_suite(full_suite, infra_only=True, substring=args.substring)
        elif args.baseline:
            selected = _filter_suite(full_suite, baseline_only=True, substring=args.substring)
        elif args.tier is not None:
            selected = _filter_suite(full_suite, tiers={args.tier}, substring=args.substring)
        else:
            # Default (--all or no mode flag): run all Tier 1-4 tests
            selected = _filter_suite(full_suite, substring=args.substring)
    except ValueError as exc:
        print(f"ERROR: Invalid -k filter expression: {exc}", file=sys.stderr)
        return 2

    if selected.countTestCases() == 0:
        print(f"ERROR: 0 tests matched selection (filter={args.substring!r}).", file=sys.stderr)
        return 2

    runner = unittest.TextTestRunner(verbosity=2 if args.verbose else 1)
    result = runner.run(selected)
    return 0 if (result.testsRun > 0 and result.wasSuccessful()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
