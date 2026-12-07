#!/usr/bin/env python3
"""Build a short self-contained HTML report with one matplotlib chart.

Reads an uploaded CSV/XLSX file, aggregates it for one chart, embeds the PNG
as a data URI and writes the HTML under outputs/. External URLs, scripts and
CDNs are never used: the report is a single offline file.
"""

from __future__ import annotations

import argparse
import base64
import html
import sys
from pathlib import Path
from typing import NoReturn

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt  # noqa: E402  (Agg must be selected first)
import pandas as pd

SUPPORTED_TEXT = {".csv", ".tsv", ".txt"}
SUPPORTED_EXCEL = {".xlsx", ".xlsm"}


def fail(message: str, code: int = 1) -> NoReturn:
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(code)


def read_table(path: Path, sheet: str | None) -> pd.DataFrame:
    suffix = path.suffix.lower()
    if suffix in SUPPORTED_TEXT:
        if sheet is not None:
            fail("--sheet is only for Excel files", 2)
        try:
            return pd.read_csv(path, sep=None, engine="python", encoding="utf-8")
        except UnicodeDecodeError:
            return pd.read_csv(path, sep=None, engine="python", encoding="latin-1")
    if suffix in SUPPORTED_EXCEL:
        return pd.read_excel(path, sheet_name=sheet if sheet is not None else 0)
    fail("unsupported file type: use CSV or XLSX", 2)


def render_summary(text: str) -> str:
    blocks: list[str] = []
    bullets: list[str] = []
    paragraphs: list[str] = []

    def flush_bullets() -> None:
        if bullets:
            blocks.append("<ul>" + "".join(f"<li>{item}</li>" for item in bullets) + "</ul>")
            bullets.clear()

    def flush_paragraph() -> None:
        if paragraphs:
            blocks.append("<p>" + "<br>".join(paragraphs) + "</p>")
            paragraphs.clear()

    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            flush_bullets()
            flush_paragraph()
        elif line.startswith("- "):
            flush_paragraph()
            bullets.append(html.escape(line[2:].strip()))
        else:
            flush_bullets()
            paragraphs.append(html.escape(line))
    flush_bullets()
    flush_paragraph()
    return "\n".join(blocks)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, help="uploaded CSV or XLSX file")
    parser.add_argument("--sheet", help="Excel sheet name (default: the first sheet)")
    parser.add_argument("--kind", required=True, choices=("bar", "line", "histogram"))
    parser.add_argument("--x", required=True, help="column for the x axis or categories")
    parser.add_argument("--y", help="numeric column to aggregate")
    parser.add_argument("--agg", default="sum", choices=("sum", "mean", "count"))
    parser.add_argument("--title", required=True, help="report and chart title")
    parser.add_argument(
        "--summary-file",
        required=True,
        help="Markdown findings rendered as the report summary",
    )
    parser.add_argument("--out", required=True, help="HTML output path (under outputs/)")
    parser.add_argument("--png", help="PNG output path (default: beside the report)")
    args = parser.parse_args()

    data_path = Path(args.data).expanduser()
    out_path = Path(args.out).expanduser()
    png_path = Path(args.png).expanduser() if args.png else out_path.with_suffix(".png")
    summary_path = Path(args.summary_file).expanduser()

    if not data_path.is_file():
        fail(f"data file not found: {data_path}", 2)
    if not summary_path.is_file():
        fail(f"summary file not found: {summary_path}", 2)
    if "uploads" in out_path.resolve().parts:
        fail("refusing to write the report under uploads/: use outputs/", 2)
    if "uploads" in png_path.resolve().parts:
        fail("refusing to write the chart under uploads/: use outputs/", 2)
    if out_path.resolve() == data_path.resolve() or png_path.resolve() == data_path.resolve():
        fail("refusing to overwrite the input file", 2)
    if out_path.resolve() == png_path.resolve():
        fail("the report and the chart need different paths", 2)
    if args.kind in {"bar", "line"} and args.y is None and args.agg != "count":
        fail("--y is required unless --agg count", 2)
    if args.kind == "histogram" and args.y is not None:
        fail("histogram uses --x only; do not pass --y", 2)

    try:
        frame = read_table(data_path, args.sheet)
    except (OSError, ValueError, pd.errors.ParserError, pd.errors.EmptyDataError) as error:
        fail(f"could not read {data_path.name}: {error}")
    if args.x not in frame.columns:
        fail(f"column not found: {args.x}", 2)
    if args.y is not None and args.y not in frame.columns:
        fail(f"column not found: {args.y}", 2)

    if args.kind == "histogram":
        values = pd.to_numeric(frame[args.x], errors="coerce").dropna()
        if values.empty:
            fail(f"no numeric values in column: {args.x}")
        chart_rows = int(len(values))
        fig, ax = plt.subplots(figsize=(8, 4.5), dpi=144)
        ax.hist(values, bins=20)
        ax.set_xlabel(args.x)
        ax.set_ylabel("count")
    else:
        work = frame.dropna(subset=[args.x])
        if args.y is not None and args.agg != "count" and not pd.api.types.is_numeric_dtype(
            work[args.y]
        ):
            fail(f"column is not numeric: {args.y}", 2)
        if args.y is None:
            series = work.groupby(args.x, dropna=True).size()
        elif args.agg == "count":
            series = work.groupby(args.x, dropna=True)[args.y].count()
        else:
            series = work.groupby(args.x, dropna=True)[args.y].agg(args.agg)
        series = series.dropna()
        if series.empty:
            fail("no rows to chart after removing missing values")
        if args.kind == "bar":
            series = series.sort_values(ascending=False)
        else:
            series = series.sort_index()
        chart_rows = int(len(series))
        labels = [str(value) for value in series.index]
        values = [float(value) for value in series.values]
        fig, ax = plt.subplots(figsize=(8, 4.5), dpi=144)
        if args.kind == "bar":
            ax.bar(labels, values)
        else:
            ax.plot(labels, values, marker="o")
        if len(labels) > 8:
            plt.setp(ax.get_xticklabels(), rotation=45, ha="right")
        ax.set_xlabel(args.x)
        ax.set_ylabel(args.y if args.y is not None else "rows")

    ax.set_title(args.title)
    fig.tight_layout()
    png_path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(png_path)
    plt.close(fig)

    try:
        summary = summary_path.read_text(encoding="utf-8").strip()
    except OSError as error:
        fail(f"could not read the summary file: {error}")
    if not summary:
        fail("summary file is empty", 2)

    chart_data = base64.b64encode(png_path.read_bytes()).decode("ascii")
    title = html.escape(args.title)
    document = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title>
<style>
body {{ font-family: system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 52rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.55; }}
h1 {{ font-size: 1.6rem; }}
img {{ max-width: 100%; height: auto; }}
footer {{ margin-top: 2rem; font-size: 0.85rem; }}
</style>
</head>
<body>
<h1>{title}</h1>
{render_summary(summary)}
<img src="data:image/png;base64,{chart_data}" alt="{title} chart">
<footer>Generated by the agents-jukebox data-analysis offering.</footer>
</body>
</html>
"""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(document, encoding="utf-8")
    print(f"wrote {out_path.resolve()} ({chart_rows} chart rows)")


if __name__ == "__main__":
    main()
