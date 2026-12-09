/**
 * The bundled examples gallery (#522). The index and the offering documents
 * ship in the image under `public/examples/`; every entry is validated before
 * a fetch (a bad entry is skipped, never fetched), and the file path must stay
 * inside `examples/`. The document is posted verbatim, so the tracked
 * offering is the source of truth.
 */
import { themeAssetUrl } from '../app/paths';

export interface ExampleEntry {
  id: string;
  name: string;
  summary: string;
  file: string;
}

const EXAMPLE_ID = /^[a-z0-9-]{1,32}$/;

export function validateExampleEntry(value: unknown): ExampleEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const source = value as Record<string, unknown>;
  const { id, name, summary, file } = source;
  if (typeof id !== 'string' || !EXAMPLE_ID.test(id)) return undefined;
  if (typeof name !== 'string' || name === '') return undefined;
  if (typeof summary !== 'string') return undefined;
  if (typeof file !== 'string' || !file.startsWith('examples/')) return undefined;
  if (file.includes('..') || file.includes('://')) return undefined;
  return { id, name, summary, file };
}

export function parseExampleIndex(body: unknown): ExampleEntry[] {
  const raw =
    typeof body === 'object' && body !== null && 'examples' in body ? body.examples : undefined;
  const list: unknown[] = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const entries: ExampleEntry[] = [];
  for (const value of list) {
    const entry = validateExampleEntry(value);
    if (entry === undefined || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

export async function loadExamples(fetchFn: typeof fetch = fetch): Promise<ExampleEntry[]> {
  const response = await fetchFn(themeAssetUrl('examples/index.json'), {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!response.ok) {
    throw new Error(`examples: HTTP ${response.status}`);
  }
  return parseExampleIndex(await response.json());
}

export async function loadExampleDocument(
  entry: ExampleEntry,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchFn(themeAssetUrl(entry.file), {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!response.ok) {
    throw new Error(`example: HTTP ${response.status}`);
  }
  return response.text();
}
