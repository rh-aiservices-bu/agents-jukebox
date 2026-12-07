// #368 (M33 25.5) — bounded offering-skill fetch.
//
// A fake transport stands in for node:https (the `offering-fetch.test.ts`
// pattern): no sockets. The tree host and the raw host answer from a route
// table; every assertion is on what the fetcher requested, never on a log.

import type { OfferingErrorCode, OfferingSkillRevision } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  OfferingClientRequest,
  OfferingFetchResponse,
  OfferingTransport,
} from '../offerings/fetch.js';
import { createSkillFetcher } from '../offerings/skills.js';
import {
  DEFAULT_OFFERINGS_CONFIG,
  OfferingError,
  type OfferingsConfig,
} from '../offerings/types.js';

const REPOSITORY = 'https://github.com/example-org/skills';
const REVISION = 'b60085d2d3c5455499b1a3462e0bac480f6479b6';
const TREE_URL = `https://api.github.com/repos/example-org/skills/git/trees/${REVISION}?recursive=1`;

interface Route {
  status: number;
  body: Buffer;
}

class FakeResponse implements OfferingFetchResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  readonly data: Array<(chunk: Buffer) => void> = [];
  readonly end: Array<() => void> = [];
  readonly errors: Array<(err: Error) => void> = [];

  constructor(statusCode: number) {
    this.statusCode = statusCode;
    this.headers = {};
  }

  on(event: 'data', listener: (chunk: Buffer) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(
    event: 'data' | 'end' | 'error',
    listener: ((chunk: Buffer) => void) | (() => void) | ((err: Error) => void),
  ): void {
    if (event === 'data') this.data.push(listener as (chunk: Buffer) => void);
    else if (event === 'end') this.end.push(listener as () => void);
    else this.errors.push(listener as (err: Error) => void);
  }

  destroy(): void {}
}

class FakeClient implements OfferingClientRequest {
  constructor(private readonly run: () => void) {}
  on(): void {}
  setTimeout(): void {}
  destroy(): void {}
  end(): void {
    setImmediate(this.run);
  }
}

function fakeTransport(routes: Map<string, Route>): {
  transport: OfferingTransport;
  calls: string[];
} {
  const calls: string[] = [];
  const transport: OfferingTransport = (url, _options, onResponse) => {
    calls.push(url);
    return new FakeClient(() => {
      const route = routes.get(url) ?? { status: 404, body: Buffer.from('{}') };
      const response = new FakeResponse(route.status);
      onResponse(response);
      if (route.status === 200) {
        for (const listener of response.data) listener(route.body);
      }
      for (const listener of response.end) listener();
    });
  };
  return { transport, calls };
}

function config(overrides: Partial<OfferingsConfig> = {}): OfferingsConfig {
  return {
    ...DEFAULT_OFFERINGS_CONFIG,
    sources: [{ repository: REPOSITORY }],
    ...overrides,
  };
}

function skill(overrides: Partial<OfferingSkillRevision> = {}): OfferingSkillRevision {
  return {
    id: 'demo',
    version: '1.0.0',
    repository: REPOSITORY,
    revision: REVISION,
    directory: 'skills/demo',
    ...overrides,
  };
}

function tree(
  entries: Array<{ path: string; mode?: string; type?: string; size?: number }>,
): Route {
  return {
    status: 200,
    body: Buffer.from(
      JSON.stringify({
        truncated: false,
        tree: entries.map((entry) => ({
          mode: entry.mode ?? '100644',
          type: entry.type ?? 'blob',
          size: entry.size ?? (entry.path.endsWith('.md') ? 5 : 1),
          path: entry.path,
        })),
      }),
    ),
  };
}

function blob(text: string): Route {
  return { status: 200, body: Buffer.from(text) };
}

function rawUrl(path: string): string {
  return `https://raw.githubusercontent.com/example-org/skills/${REVISION}/${path}`;
}

async function expectCode(promise: Promise<unknown>, code: OfferingErrorCode): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(OfferingError);
  expect((error as OfferingError).code).toBe(code);
}

const open = new Map<string, Route>();

afterEach(() => {
  open.clear();
  vi.restoreAllMocks();
});

describe('fetchSkillDirectory (#368)', () => {
  it('returns a nested directory whole, with relative paths and no executables', async () => {
    const routes = new Map(open);
    routes.set(
      TREE_URL,
      tree([
        { path: 'skills/demo', mode: '040000', type: 'tree' },
        { path: 'skills/demo/SKILL.md', size: 11 },
        { path: 'skills/demo/references', mode: '040000', type: 'tree' },
        { path: 'skills/demo/references/guide.md', size: 7 },
        { path: 'skills/demo/run.sh', size: 9, mode: '100755' },
        { path: 'skills/other/ignored.md', size: 3 },
      ]),
    );
    routes.set(rawUrl('skills/demo/SKILL.md'), blob('---\nname: x\n'));
    routes.set(rawUrl('skills/demo/references/guide.md'), blob('guide\n'));
    routes.set(rawUrl('skills/demo/run.sh'), blob('#!/bin/sh'));
    const { transport, calls } = fakeTransport(routes);

    const fetcher = createSkillFetcher(config(), { transport });
    const prepared = await fetcher.prepare([skill()]);

    expect(prepared).toHaveLength(1);
    expect(prepared[0]?.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'references/guide.md',
      'run.sh',
    ]);
    expect(prepared[0]?.files.every((file) => file.mode === 0o644)).toBe(true);
    expect(prepared[0]?.files[1]?.bytes.toString()).toBe('guide\n');
    expect(calls).not.toContain(rawUrl('skills/other/ignored.md'));
  });

  it('refuses a hostile path, an absolute path and a symlink', async () => {
    for (const entry of [
      { path: 'skills/demo/../escape.md' },
      { path: '/etc/passwd' },
      { path: 'skills/demo/link', mode: '120000' },
      { path: 'skills/demo/sub\\evil.md' },
    ]) {
      const routes = new Map(open);
      routes.set(TREE_URL, tree([{ path: 'skills/demo/SKILL.md' }, entry]));
      const { transport } = fakeTransport(routes);
      const fetcher = createSkillFetcher(config(), { transport });
      await expectCode(fetcher.prepare([skill()]), 'skill_path_invalid');
    }
  });

  it('refuses each bound instead of truncating', async () => {
    const twoFiles = new Map(open);
    twoFiles.set(
      TREE_URL,
      tree([
        { path: 'skills/demo/SKILL.md', size: 10 },
        { path: 'skills/demo/extra.md', size: 10 },
      ]),
    );
    await expectCode(
      createSkillFetcher(
        config({ skills: { ...DEFAULT_OFFERINGS_CONFIG.skills, maxFilesPerSkill: 1 } }),
        { transport: fakeTransport(twoFiles).transport },
      ).prepare([skill()]),
      'skill_too_many_files',
    );

    const big = new Map(open);
    big.set(TREE_URL, tree([{ path: 'skills/demo/SKILL.md', size: 10 }]));
    await expectCode(
      createSkillFetcher(
        config({ skills: { ...DEFAULT_OFFERINGS_CONFIG.skills, maxBytesPerSkill: 4 } }),
        { transport: fakeTransport(big).transport },
      ).prepare([skill()]),
      'skill_too_large',
    );

    const deep = new Map(open);
    deep.set(TREE_URL, tree([{ path: 'skills/demo/a/b.md', size: 1 }]));
    await expectCode(
      createSkillFetcher(
        config({ skills: { ...DEFAULT_OFFERINGS_CONFIG.skills, maxDepthPerSkill: 1 } }),
        { transport: fakeTransport(deep).transport },
      ).prepare([skill()]),
      'skill_path_too_deep',
    );

    await expectCode(
      createSkillFetcher(
        config({ skills: { ...DEFAULT_OFFERINGS_CONFIG.skills, maxSkillsPerOffering: 0 } }),
        { transport: fakeTransport(new Map()).transport },
      ).prepare([skill()]),
      'skill_limit_exceeded',
    );

    const total = new Map(open);
    total.set(TREE_URL, tree([{ path: 'skills/demo/SKILL.md', size: 10 }]));
    total.set(rawUrl('skills/demo/SKILL.md'), blob('0123456789'));
    await expectCode(
      createSkillFetcher(
        config({ skills: { ...DEFAULT_OFFERINGS_CONFIG.skills, maxBytesPerOffering: 4 } }),
        { transport: fakeTransport(total).transport },
      ).prepare([skill()]),
      'skill_too_large',
    );
  });

  it('makes no network call for an unapproved repository', async () => {
    const { transport, calls } = fakeTransport(new Map());
    const fetcher = createSkillFetcher(config(), { transport });
    await expectCode(
      fetcher.prepare([skill({ repository: 'https://github.com/evil/repo' })]),
      'source_not_approved',
    );
    expect(calls).toEqual([]);
  });

  it('caches by repository, revision and directory', async () => {
    const routes = new Map(open);
    routes.set(TREE_URL, tree([{ path: 'skills/demo/SKILL.md', size: 5 }]));
    routes.set(rawUrl('skills/demo/SKILL.md'), blob('hello'));
    const { transport, calls } = fakeTransport(routes);
    const fetcher = createSkillFetcher(config(), { transport });

    await fetcher.prepare([skill()]);
    const first = calls.length;
    await fetcher.prepare([skill()]);

    expect(first).toBe(2);
    expect(calls).toHaveLength(first);
  });

  it('queues past the concurrent-fetch bound instead of failing a skill', async () => {
    const routes = new Map(open);
    routes.set(
      TREE_URL,
      tree([
        { path: 'skills/demo/SKILL.md', size: 5 },
        { path: 'skills/demo-two/SKILL.md', size: 5 },
      ]),
    );
    routes.set(rawUrl('skills/demo/SKILL.md'), blob('hello'));
    routes.set(rawUrl('skills/demo-two/SKILL.md'), blob('world'));
    const fetcher = createSkillFetcher(config(), {
      transport: fakeTransport(routes).transport,
      maxConcurrentFetches: 1,
    });

    const [one, two] = await Promise.all([
      fetcher.prepare([skill()]),
      fetcher.prepare([skill({ id: 'demo-two', directory: 'skills/demo-two' })]),
    ]);

    expect(one[0]?.files[0]?.bytes.toString()).toBe('hello');
    expect(two[0]?.files[0]?.bytes.toString()).toBe('world');
  });

  it('answers skill_too_large when a lying tree under-reports a blob', async () => {
    const routes = new Map(open);
    routes.set(TREE_URL, tree([{ path: 'skills/demo/SKILL.md', size: 1 }]));
    routes.set(rawUrl('skills/demo/SKILL.md'), blob('0123456789'));
    const fetcher = createSkillFetcher(
      config({ skills: { ...DEFAULT_OFFERINGS_CONFIG.skills, maxBytesPerSkill: 4 } }),
      { transport: fakeTransport(routes).transport },
    );

    await expectCode(fetcher.prepare([skill()]), 'skill_too_large');
  });

  it('never logs skill content', async () => {
    const sentinel = 'content-sentinel-424242';
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
      return true;
    });
    const info = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      written.push(args.map(String).join(' '));
    });
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      written.push(args.map(String).join(' '));
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      written.push(args.map(String).join(' '));
    });
    const routes = new Map(open);
    routes.set(TREE_URL, tree([{ path: 'skills/demo/SKILL.md', size: sentinel.length }]));
    routes.set(rawUrl('skills/demo/SKILL.md'), blob(sentinel));
    const fetcher = createSkillFetcher(config(), {
      transport: fakeTransport(routes).transport,
    });

    const prepared = await fetcher.prepare([skill()]);

    expect(prepared[0]?.files[0]?.bytes.toString()).toBe(sentinel);
    expect(written.join('\n')).not.toContain(sentinel);
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
