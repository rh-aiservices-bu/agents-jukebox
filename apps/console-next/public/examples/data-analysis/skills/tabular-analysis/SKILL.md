---
name: tabular-analysis
description: Profile an uploaded CSV or Excel file with pandas and answer questions about it with computed numbers — shape, column types, missing values, duplicates, summaries. Use when the user uploads or mentions a data file in uploads/.
version: 1.0.0
platforms: [linux]
metadata:
  hermes:
    tags: [data-analysis, csv, excel, pandas]
---

# Tabular analysis

Use this skill for every question about an uploaded table. You work for a
non-developer: explain the result in plain language and show the numbers.

## When to Use

- The user uploads a `.csv`, `.tsv`, `.xlsx` or `.xlsm` file and asks what it
  contains.
- The user asks for a count, total, average, growth rate, missing-value check,
  duplicate check, or a comparison between groups.
- The user asks a question whose answer must come from the whole data file,
  not from a preview.

Do not use it for `.xls` (legacy Excel) or for files outside
`"$HOME/uploads/"`.

## Procedure

1. The upload notification names the file as `uploads/<name>` relative to
   `$HOME`. Use that path. If you do not have the notification, take the
   newest file: `ls -t "$HOME/uploads" | head -1`.
2. Profile the file:

   ```bash
   data-python "$HOME/.hermes/skills/tabular-analysis/scripts/profile.py" "$HOME/uploads/<name>"
   ```

   For an Excel workbook with several sheets, add `--sheet "<name>"`. Read the
   JSON: `rows`, `columns` (name and dtype), `missing`, `duplicateRows`,
   `numeric` and `topValues`. The profile contains aggregates only, never raw
   rows.
3. Answer the question with a reproducible script, not by guessing:
   - Create `"$HOME/outputs"` if it does not exist.
   - Write the analysis to `"$HOME/outputs/analysis.py"`.
   - Read the file with pandas, compute the number, and print it.
   - Run `data-python "$HOME/outputs/analysis.py"`.
   - Report the printed number, the columns used, and the filter or grouping.
4. Put derived tables in `"$HOME/outputs/"` only. Never write to
   `"$HOME/uploads/"`.
5. For Excel use the openpyxl-backed `.xlsx`/`.xlsm` formats; ask the user for
   a CSV or XLSX when the file is `.xls`.
6. If the file is not where you expect, list `"$HOME/uploads"` and ask which
   file to use. Never invent a filename.

## Pitfalls

- Never modify, rename or delete an uploaded file.
- Column names are data: quote unusual names in code
  (`frame["Total revenue"]`).
- Read the file once per script; do not load a large file twice.
- There is no network. Never fetch a URL, install a package or call a cloud
  service.
- A correlation is not a cause. Say "the data shows …", not "X caused Y".
- Do not estimate from a preview; compute the answer from the whole file.

## Verification

- The profile JSON has `rows` and `columns`.
- Every number you report appears in a script's printed output.
- `"$HOME/outputs/analysis.py"` exists and can be run again.
- The original upload still exists unchanged at `"$HOME/uploads/<name>"`.
