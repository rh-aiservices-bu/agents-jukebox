import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * The console-next Service listens on 8080; the public origin is the
 * console Route on 443. nginx's default absolute redirect answers `/next`
 * with `https://<host>:8080/next/` (the listen port), which the browser
 * cannot reach — observed live on aj-dev, 2026-12-09. The config must keep
 * generated redirects relative so the browser resolves them against the
 * origin it used.
 *
 * Vitest runs with the package directory as cwd.
 */
const conf = readFileSync(resolve(process.cwd(), 'nginx.conf'), 'utf8');

describe('console-next nginx.conf', () => {
  it('keeps every generated redirect relative to the public origin', () => {
    expect(conf).toMatch(/^\s*absolute_redirect off;/m);
    expect(conf).toMatch(/^\s*port_in_redirect off;/m);
    // No `return 301 https://…` or host/port-bearing Location anywhere.
    expect(conf).not.toMatch(/return\s+30[1278]\s+https?:\/\//);
  });

  it('redirects /next to /next/ with a path-relative Location', () => {
    expect(conf).toMatch(/location = \/next \{ return 301 \/next\/; \}/);
  });
});
