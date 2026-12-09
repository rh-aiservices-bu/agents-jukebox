import { describe, expect, it, vi } from 'vitest';
import {
  loadExampleDocument,
  loadExamples,
  parseExampleIndex,
  validateExampleEntry,
} from './examples';

describe('examples index', () => {
  it('validates entries and rejects a file outside examples/', () => {
    expect(
      validateExampleEntry({
        id: 'data-analysis',
        name: 'Data Analysis',
        summary: 'Profile a CSV',
        file: 'examples/data-analysis/agent.yaml',
      }),
    ).toEqual({
      id: 'data-analysis',
      name: 'Data Analysis',
      summary: 'Profile a CSV',
      file: 'examples/data-analysis/agent.yaml',
    });
    expect(
      validateExampleEntry({ id: 'x', name: 'X', summary: '', file: '../agent.yaml' }),
    ).toBeUndefined();
    expect(
      validateExampleEntry({ id: 'x', name: 'X', summary: '', file: 'https://example.com/a.yaml' }),
    ).toBeUndefined();
    expect(
      validateExampleEntry({ id: 'Bad Id', name: 'X', summary: '', file: 'examples/x' }),
    ).toBeUndefined();
    expect(
      validateExampleEntry({ id: 'x', name: '', summary: '', file: 'examples/x' }),
    ).toBeUndefined();
  });

  it('skips invalid and duplicate entries', () => {
    const entries = parseExampleIndex({
      examples: [
        { id: 'a', name: 'A', summary: '', file: 'examples/a.yaml' },
        { id: 'a', name: 'A again', summary: '', file: 'examples/a.yaml' },
        { id: 'b', name: 'B', summary: '', file: '/etc/passwd' },
        { id: 'c', name: 'C', summary: '', file: 'examples/c.json' },
      ],
    });
    expect(entries.map((entry) => entry.id)).toEqual(['a', 'c']);
  });

  it('loads the bundled index and one document under /next/', async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        examples: [{ id: 'a', name: 'A', summary: 's', file: 'examples/a/agent.yaml' }],
      }),
      text: async () => 'kind: AgentOffering\n',
    }));
    const entries = await loadExamples(fetchFn as unknown as typeof fetch);
    expect(entries).toHaveLength(1);
    expect(fetchFn).toHaveBeenCalledWith('/next/examples/index.json', expect.anything());

    const entry = entries[0];
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    const text = await loadExampleDocument(entry, fetchFn as unknown as typeof fetch);
    expect(text).toContain('AgentOffering');
    expect(fetchFn).toHaveBeenCalledWith('/next/examples/a/agent.yaml', expect.anything());
  });
});
