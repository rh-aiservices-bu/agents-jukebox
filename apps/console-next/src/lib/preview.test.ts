import { describe, expect, it } from 'vitest';
import { parseCsv } from './csv';
import {
  isPreviewTooLarge,
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_COLUMNS,
  PREVIEW_MAX_ROWS,
  rendererFor,
  usesExternalContent,
} from './preview';

describe('rendererFor', () => {
  it('dispatches by extension', () => {
    expect(rendererFor('report.html')).toBe('html');
    expect(rendererFor('REPORT.HTM')).toBe('html');
    expect(rendererFor('table.csv')).toBe('csv');
    expect(rendererFor('summary.md')).toBe('markdown');
    expect(rendererFor('notes.markdown')).toBe('markdown');
    expect(rendererFor('chart.png')).toBe('image');
    expect(rendererFor('photo.JPEG')).toBe('image');
    expect(rendererFor('data.json')).toBe('text');
    expect(rendererFor('run.log')).toBe('text');
    expect(rendererFor('archive.zip')).toBe('none');
    expect(rendererFor('Makefile')).toBe('none');
    expect(rendererFor('trailing.')).toBe('none');
  });

  it('caps a preview at 5 MiB', () => {
    expect(PREVIEW_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(isPreviewTooLarge(PREVIEW_MAX_BYTES)).toBe(false);
    expect(isPreviewTooLarge(PREVIEW_MAX_BYTES + 1)).toBe(true);
  });
});

describe('parseCsv', () => {
  it('handles quoted fields, embedded commas, doubled quotes and CRLF', () => {
    const table = parseCsv('name,note\r\n"Doe, Jane","said ""hi"""\r\nplain,value\r\n');
    expect(table).toEqual({
      rows: [
        ['name', 'note'],
        ['Doe, Jane', 'said "hi"'],
        ['plain', 'value'],
      ],
      truncated: false,
    });
  });

  it('keeps embedded newlines inside a quoted field', () => {
    const table = parseCsv('a,b\n"line one\nline two",2\n');
    expect(table.rows[1]).toEqual(['line one\nline two', '2']);
    expect(table.rows).toHaveLength(2);
  });

  it('does not invent a row for a trailing newline', () => {
    expect(parseCsv('a,b\n1,2\n').rows).toHaveLength(2);
    expect(parseCsv('').rows).toHaveLength(0);
  });

  it('caps rows and columns and reports the truncation', () => {
    const wide = parseCsv(`a,b,c\n${'1,2,3\n'.repeat(PREVIEW_MAX_ROWS)}`);
    expect(wide.rows).toHaveLength(PREVIEW_MAX_ROWS);
    expect(wide.truncated).toBe(true);

    const columns = 50;
    const header = Array.from({ length: columns }, (_, index) => `c${index}`).join(',');
    const narrow = parseCsv(header);
    expect(narrow.rows[0]).toHaveLength(PREVIEW_MAX_COLUMNS);
    expect(narrow.truncated).toBe(true);
  });
});

describe('usesExternalContent', () => {
  it('flags an absolute http(s) reference and nothing else', () => {
    expect(usesExternalContent('<script src="https://cdn.example.com/a.js"></script>')).toBe(true);
    expect(usesExternalContent('<img src="HTTP://example.com/a.png">')).toBe(true);
    expect(usesExternalContent('<p>See https://example.com</p>')).toBe(true);
    expect(usesExternalContent('<img src="data:image/png;base64,AAAA">')).toBe(false);
    expect(usesExternalContent('<a href="/api/agents">local</a>')).toBe(false);
    expect(usesExternalContent('<p>plain</p>')).toBe(false);
  });
});
