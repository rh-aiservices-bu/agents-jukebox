/**
 * The CSV preview parser (#522): RFC 4180 quoting (doubled quotes, embedded
 * commas, CRLF and embedded newlines), capped at 500 rows × 40 columns. A cap
 * sets `truncated` — it never silently presents a partial table as complete.
 * Pure, tested.
 */
import { PREVIEW_MAX_COLUMNS, PREVIEW_MAX_ROWS } from './preview';

export interface CsvTable {
  rows: string[][];
  truncated: boolean;
}

export interface CsvOptions {
  maxRows?: number;
  maxColumns?: number;
}

export function parseCsv(text: string, options: CsvOptions = {}): CsvTable {
  const maxRows = options.maxRows ?? PREVIEW_MAX_ROWS;
  const maxColumns = options.maxColumns ?? PREVIEW_MAX_COLUMNS;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let truncated = false;
  let index = 0;

  const pushField = (): void => {
    row.push(field);
    field = '';
  };

  const pushRow = (): void => {
    pushField();
    if (row.length > maxColumns) {
      row = row.slice(0, maxColumns);
      truncated = true;
    }
    rows.push(row);
    row = [];
  };

  while (index < source.length) {
    const character = source[index];
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        quoted = false;
        index += 1;
        continue;
      }
      field += character;
      index += 1;
      continue;
    }
    if (character === '"') {
      quoted = true;
      index += 1;
      continue;
    }
    if (character === ',') {
      pushField();
      index += 1;
      continue;
    }
    if (character === '\r' || character === '\n') {
      pushRow();
      index += character === '\r' && source[index + 1] === '\n' ? 2 : 1;
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
      continue;
    }
    field += character;
    index += 1;
  }

  // The last line has no trailing newline. A file ending in a newline leaves
  // an empty pending row, which is not a row.
  if (index >= source.length && (field !== '' || row.length > 0)) {
    pushRow();
    while (rows.length > maxRows) {
      rows.pop();
      truncated = true;
    }
  }

  return { rows, truncated };
}
