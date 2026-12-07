// #368 (M33 25.5) — bounded offering-skill fetch from ONE pinned tarball.
//
// A fake transport stands in for node:https (the `offering-fetch.test.ts`
// pattern): no sockets. The tarballer below writes real ustar headers, so the
// production parser is what every assertion exercises.

import { gzipSync } from 'node:zlib';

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
const TARBALL_URL = `https://codeload.github.com/example-org/skills/tar.gz/${REVISION}`;
const ROOT = 'example-org-skills-b60085d';

interface Route {
  status: number;
  body: Buffer;
}

class FakeResponse implements OfferingFetchResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  readonly data: Array<(chunk: Buffer) => void> = [];
  readonly end: Array<() => void> = [];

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
      const route = routes.get(url) ?? { status: 404, body: Buffer.from('') };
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

interface TarEntry {
  path: string;
  data?: string;
  type?: string;
  mode?: string;
}

function tarHeader(entry: TarEntry): Buffer {
  const header = Buffer.alloc(512);
  const size = Buffer.byteLength(entry.data ?? '', 'utf8');
  header.write(entry.path, 0, 100, 'utf8');
  header.write(`${entry.mode ?? '000644'}\0`, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write(entry.type ?? '0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function tarEntry(entry: TarEntry): Buffer {
  const data = Buffer.from(entry.data ?? '', 'utf8');
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([tarHeader(entry), data, padding]);
}

function tarball(entries: TarEntry[]): Buffer {
  return gzipSync(Buffer.concat([...entries.map(tarEntry), Buffer.alloc(1024)]));
}

/** One pax extended-header record ('<len> key=value\n', len counts itself). */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${length}${body}`.length !== length) {
    length += 1;
  }
  return `${length}${body}`;
}

function archive(entries: TarEntry[]): Route {
  // The archive's own top-level directory is stripped by the extractor.
  return {
    status: 200,
    body: tarball(entries.map((entry) => ({ ...entry, path: `${ROOT}/${entry.path}` }))),
  };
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

describe('fetchSkillDirectory (#368, pinned tarball)', () => {
  it('extracts a nested directory whole from one pinned tarball request', async () => {
    const routes = new Map(open);
    routes.set(
      TARBALL_URL,
      archive([
        { path: 'skills/demo/', type: '5', mode: '000755' },
        { path: 'skills/demo/SKILL.md', data: '---\nname: x\n' },
        { path: 'skills/demo/references/guide.md', data: 'guide\n' },
        { path: 'skills/demo/run.sh', data: '#!/bin/sh', mode: '000755' },
        { path: 'skills/other/ignored.md', data: 'ignored' },
      ]),
    );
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
    // Q4: exactly ONE request per skill directory.
    expect(calls).toEqual([TARBALL_URL]);
  });

  it('honours a pax extended-header path (long Git names)', async () => {
    const longName = `${'x'.repeat(120)}.md`;
    const pax = paxRecord('path', `${ROOT}/skills/demo/references/${longName}`);
    const routes = new Map(open);
    routes.set(TARBALL_URL, {
      status: 200,
      body: tarball([
        { path: `${ROOT}/skills/demo/SKILL.md`, data: '---\nname: demo\n' },
        { path: `${ROOT}/skills/demo/PaxHeader`, type: 'x', data: pax },
        { path: `${ROOT}/skills/demo/placeholder.md`, data: 'pax content' },
      ]),
    });
    const fetcher = createSkillFetcher(config(), {
      transport: fakeTransport(routes).transport,
    });

    const prepared = await fetcher.prepare([skill()]);

    expect(prepared[0]?.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      `references/${longName}`,
    ]);
    expect(prepared[0]?.files[1]?.bytes.toString()).toBe('pax content');
  });

  it('requires SKILL.md at the skill directory root', async () => {
    const routes = new Map(open);
    routes.set(TARBALL_URL, archive([{ path: 'skills/demo/api.md', data: 'api' }]));
    const fetcher = createSkillFetcher(config(), {
      transport: fakeTransport(routes).transport,
    });

    await expectCode(fetcher.prepare([skill()]), 'skill_path_invalid');
  });

  it('refuses traversal, absolute, backslash, link and unknown entry types', async () => {
    for (const entry of [
      { path: 'skills/demo/../escape.md', data: 'x' },
      { path: '/etc/passwd', data: 'x' },
      { path: 'skills/demo/sub\\evil.md', data: 'x' },
      { path: 'skills/demo/link', type: '2' },
      { path: 'skills/demo/hard', type: '1' },
      { path: 'skills/demo/odd', type: '7' },
    ]) {
      const routes = new Map(open);
      routes.set(TARBALL_URL, archive([{ path: 'skills/demo/SKILL.md' }, entry]));
      const fetcher = createSkillFetcher(config(), {
        transport: fakeTransport(routes).transport,
      });
      await expectCode(fetcher.prepare([skill()]), 'skill_path_invalid');
    }
  });

  it('refuses each bound instead of truncating', async () => {
    const twoFiles = new Map(open);
    twoFiles.set(
      TARBALL_URL,
      archive([
        { path: 'skills/demo/SKILL.md', data: '0123456789' },
        { path: 'skills/demo/extra.md', data: '0123456789' },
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
    big.set(TARBALL_URL, archive([{ path: 'skills/demo/SKILL.md', data: '0123456789' }]));
    await expectCode(
      createSkillFetcher(
        config({ skills: { ...DEFAULT_OFFERINGS_CONFIG.skills, maxBytesPerSkill: 4 } }),
        { transport: fakeTransport(big).transport },
      ).prepare([skill()]),
      'skill_too_large',
    );

    const deep = new Map(open);
    deep.set(TARBALL_URL, archive([{ path: 'skills/demo/a/b.md', data: 'x' }]));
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
    total.set(TARBALL_URL, archive([{ path: 'skills/demo/SKILL.md', data: '0123456789' }]));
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
    routes.set(TARBALL_URL, archive([{ path: 'skills/demo/SKILL.md', data: 'hello' }]));
    const { transport, calls } = fakeTransport(routes);
    const fetcher = createSkillFetcher(config(), { transport });

    await fetcher.prepare([skill()]);
    await fetcher.prepare([skill()]);

    expect(calls).toEqual([TARBALL_URL]);
  });

  it('queues past the concurrent-fetch bound instead of failing a skill', async () => {
    const routes = new Map(open);
    routes.set(
      TARBALL_URL,
      archive([
        { path: 'skills/demo/SKILL.md', data: 'hello' },
        { path: 'skills/demo-two/SKILL.md', data: 'world' },
      ]),
    );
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

  it('never logs skill content', async () => {
    const sentinel = 'content-sentinel-424242';
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
      return true;
    });
    vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      written.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      written.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      written.push(args.map(String).join(' '));
    });
    const routes = new Map(open);
    routes.set(TARBALL_URL, archive([{ path: 'skills/demo/SKILL.md', data: sentinel }]));
    const fetcher = createSkillFetcher(config(), {
      transport: fakeTransport(routes).transport,
    });

    const prepared = await fetcher.prepare([skill()]);

    expect(prepared[0]?.files[0]?.bytes.toString()).toBe(sentinel);
    expect(written.join('\n')).not.toContain(sentinel);
  });
});
