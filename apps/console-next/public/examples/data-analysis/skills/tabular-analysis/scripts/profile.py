#!/usr/bin/env python3
"""Profile a CSV or Excel file with pandas and print aggregate JSON.

The output has one entry per sheet: shape, column types, missing counts,
duplicate rows, numeric summaries and the most common values of
low-cardinality columns. It never prints raw rows or a sample head.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, NoReturn

import numpy as np
import pandas as pd

SUPPORTED_TEXT = {".csv", ".tsv", ".txt"}
SUPPORTED_EXCEL = {".xlsx", ".xlsm"}


def fail(message: str, code: int = 1) -> NoReturn:
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(code)


def read_text_table(path: Path) -> pd.DataFrame:
    try:
        return pd.read_csv(path, sep=None, engine="python", encoding="utf-8")
    except UnicodeDecodeError:
        return pd.read_csv(path, sep=None, engine="python", encoding="latin-1")


def read_sheets(path: Path, sheet: str | None) -> list[tuple[str, pd.DataFrame]]:
    suffix = path.suffix.lower()
    if suffix in SUPPORTED_TEXT:
        if sheet is not None:
            fail("--sheet is only for Excel files", 2)
        return [(path.name, read_text_table(path))]
    if suffix in SUPPORTED_EXCEL:
        sheets = pd.read_excel(path, sheet_name=None)
        if sheet is not None:
            if sheet not in sheets:
                fail(f"sheet not found: {sheet}")
            return [(sheet, sheets[sheet])]
        return [(str(name), frame) for name, frame in sheets.items()]
    fail("unsupported file type: use CSV or XLSX", 2)


def jsonable(value: Any) -> Any:
    """Convert pandas/numpy scalars to JSON-safe values."""
    if value is None or value is pd.NA or value is pd.NaT:
        return None
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, (np.floating, float)):
        number = float(value)
        return number if np.isfinite(number) else None
    if isinstance(value, np.bool_):
        return bool(value)
    return value


def numeric_summary(frame: pd.DataFrame) -> dict[str, dict[str, Any]]:
    numeric = frame.select_dtypes(include="number")
    if numeric.shape[1] == 0:
        return {}
    described = numeric.describe()
    return {
        str(column): {
            str(statistic): jsonable(described.loc[statistic, column])
            for statistic in described.index
        }
        for column in described.columns
    }


def top_values(frame: pd.DataFrame) -> dict[str, dict[str, int]]:
    result: dict[str, dict[str, int]] = {}
    for column in frame.columns:
        series = frame[column]
        if pd.api.types.is_numeric_dtype(series):
            continue
        if series.nunique(dropna=True) > 50:
            continue
        counts = series.value_counts(dropna=False).head(5)
        result[str(column)] = {
            "<missing>" if pd.isna(value) else str(value): int(count)
            for value, count in counts.items()
        }
    return result


def profile_sheet(name: str, frame: pd.DataFrame) -> dict[str, Any]:
    missing = {
        str(column): int(count)
        for column, count in frame.isna().sum().items()
        if int(count) > 0
    }
    return {
        "sheet": name,
        "rows": int(len(frame)),
        "columns": [
            {"name": str(column), "dtype": str(dtype)}
            for column, dtype in frame.dtypes.items()
        ],
        "missing": missing,
        "duplicateRows": int(frame.duplicated().sum()),
        "numeric": numeric_summary(frame),
        "topValues": top_values(frame),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", help="CSV, TSV or XLSX/XLSM file to profile")
    parser.add_argument("--sheet", help="Excel sheet name (default: every sheet)")
    parser.add_argument(
        "--json",
        action="store_true",
        help="emit JSON (the default; accepted for explicitness)",
    )
    args = parser.parse_args()

    path = Path(args.path).expanduser()
    if not path.is_file():
        fail(f"file not found: {path}", 2)
    try:
        sheets = read_sheets(path, args.sheet)
    except (OSError, ValueError, pd.errors.ParserError, pd.errors.EmptyDataError) as error:
        fail(f"could not read {path.name}: {error}")

    payload = {
        "file": str(path),
        "sheets": [profile_sheet(name, frame) for name, frame in sheets],
    }
    json.dump(payload, sys.stdout, indent=2, ensure_ascii=False)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
