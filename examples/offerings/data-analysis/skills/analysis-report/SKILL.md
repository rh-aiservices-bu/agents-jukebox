---
name: analysis-report
description: Turn analysis findings into a short self-contained HTML report with at least one chart, written under outputs/. Use when the user asks for a report, a summary document or a chart of an uploaded dataset.
version: 1.0.0
platforms: [linux]
metadata:
  hermes:
    tags: [data-analysis, report, chart, matplotlib]
---

# Analysis report

Build one short, offline HTML report from an uploaded table and the findings
you already computed. The report must contain at least one chart and must open
on the user's computer with no network.

## When to Use

- The user asks for "a report", "a summary I can download", "a chart", or
  "something I can show my team".
- You have already profiled the file with the `tabular-analysis` skill and
  have computed the findings.

Do not build a report from a table you have not read.

## Procedure

1. Compute the findings first. Put what you will state in the report in
   `"$HOME/outputs/findings.md"` as short bullets with numbers, for example:

   ```markdown
   - North revenue grew from 1,000 in 2025-01 to 2,600 in 2025-12.
   - South revenue fell from 1,620 to 1,350 over the same period.
   ```

   Mention the columns and the aggregation used.

2. Choose the chart by the shape of the question:
   - Compare categories: `--kind bar --x region --y revenue --agg sum`
   - Show a time order: `--kind line --x month --y revenue --agg sum`
   - Show a distribution: `--kind histogram --x revenue`

   Use `--agg count` when the question is "how many rows per group" and omit
   `--y`.

3. Run:

   ```bash
   data-python "$HOME/.hermes/skills/analysis-report/scripts/build_report.py" \
     --data "$HOME/uploads/<name>" \
     --kind bar --x region --y revenue --agg sum \
     --title "Revenue by region" \
     --summary-file "$HOME/outputs/findings.md" \
     --out "$HOME/outputs/report.html"
   ```

   Add `--sheet "<name>"` for an Excel sheet. The chart is written next to the
   report as `report.png` by default.

4. Verify before answering:
   - The command printed `wrote .../outputs/report.html`.
   - `report.html` contains `data:image/png;base64,`.
   - `report.png` exists in `"$HOME/outputs/"`.

5. Tell the user to open the chat's Files panel → `outputs/` and download
   `report.html` (and optionally `report.png`). The report is self-contained;
   the chart is embedded.

6. If the user asks for a change, edit `"$HOME/outputs/findings.md"` and run
   the same command again. It overwrites the report, never the upload.

## Pitfalls

- Never reference an external URL, CDN, font or image: the sandbox has no
  network and the report must open offline.
- Escape user text in the summary: write plain text or dash-prefixed bullets;
  the script escapes HTML.
- Aggregate before charting; a bar chart of 10,000 raw rows is unreadable.
- `--out` and `--png` must stay under `"$HOME/outputs/"`; the script refuses
  `uploads/`.
- Do not overwrite the uploaded file or write any derived file into
  `uploads/`.
- `.xls` is unsupported; ask for CSV or XLSX.
- Do not put a table of raw rows in the report; report aggregates and the
  columns used.

## Verification

- `"$HOME/outputs/report.html"` exists and contains
  `data:image/png;base64,`.
- `"$HOME/outputs/report.png"` exists.
- The findings file and the report state the same numbers.
- The user was told exactly where to download the report.
