#!/usr/bin/env python3
"""Verify the gate-skip REQUIRED_CHECKS list matches the gated jobs.

REQUIRED_CHECKS drift fails OPEN in one direction: adding a new quality-gate
job without listing it in the gate job's REQUIRED_CHECKS would let every
merge silently skip it forever. This check parses the workflow, extracts
every job whose `if:` consumes `skip_gates`, and demands each appears in the
gate job's REQUIRED_CHECKS — and vice versa (a stale list entry for a removed
job would make the gate fail closed forever, never skipping).

Usage: python3 .github/scripts/check-gate-list.py
Exits 1 on drift, 0 when the bijection holds.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    print("PyYAML not available — skipping the gate-list check (fail-open is "
          "acceptable: the gate itself fails closed)", file=sys.stderr)
    sys.exit(0)


WORKFLOW = Path(".github/workflows/ci.yml")


def main() -> int:
    text = WORKFLOW.read_text()
    wf = yaml.safe_load(text)
    jobs = wf.get("jobs", {})

    gate = jobs.get("gate")
    if not gate:
        print("::error::gate job missing from ci.yml")
        return 1

    # Extract REQUIRED_CHECKS from the gate job's decide step.
    required: set[str] = set()
    for step in gate.get("steps", []):
        if isinstance(step, dict) and step.get("id") == "decide":
            env = step.get("env", {})
            raw = env.get("REQUIRED_CHECKS", "")
            required = {line.strip() for line in raw.splitlines() if line.strip()}
    if not required:
        print("::error::REQUIRED_CHECKS not found in the gate job's decide step")
        return 1

    # A job is "gated" when its `if:` consumes needs.gate.outputs.skip_gates.
    gated = set()
    for name, job in jobs.items():
        if name == "gate":
            continue
        cond = job.get("if", "")
        if isinstance(cond, str) and "skip_gates" in cond:
            gated.add(job.get("name", name))

    missing = gated - required
    stale = required - gated

    ok = True
    if missing:
        print("::error::gated jobs missing from the gate job's REQUIRED_CHECKS "
              f"({WORKFLOW}): {sorted(missing)}")
        ok = False
    if stale:
        print("::error::stale REQUIRED_CHECKS entries (no matching gated job): "
              f"{sorted(stale)}")
        ok = False

    if ok:
        print(f"Gate-list bijection holds: {sorted(required)}")
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
