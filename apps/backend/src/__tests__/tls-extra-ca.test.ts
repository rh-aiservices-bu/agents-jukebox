// ---------------------------------------------------------------------------
// #107 — NODE_EXTRA_CA_CERTS extends Node's *default* trust store for the
// whole process; this is the path `pg` takes for `sslmode=verify-full`
// without `sslrootcert` (pg-connection-string leaves `ssl` empty). The
// fixtures under ./fixtures/tls/ are throwaway test-only material:
// ca.crt/other-ca.crt are self-signed test CAs and localhost.crt is a leaf
// signed by ca.crt (SAN DNS:localhost, IP:127.0.0.1, ~100-year validity).
// The CA private keys are NOT committed — they were only needed to sign
// the leaf once; regenerate the set with `openssl req`/`x509 -req` or
// python-cryptography if the fixtures ever need replacing.
// ---------------------------------------------------------------------------
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const FIXTURES = fileURLToPath(new URL('./fixtures/tls/', import.meta.url));
const CA = join(FIXTURES, 'ca.crt');
const OTHER_CA = join(FIXTURES, 'other-ca.crt');
const LEAF_CERT = join(FIXTURES, 'localhost.crt');
const LEAF_KEY = join(FIXTURES, 'localhost.key');

// A standalone probe, not a `.cjs` fixture: it starts a TLS server with the
// fixture leaf and connects with Node's default trust store (no `ca`
// option) and `servername: 'localhost'`, then prints one JSON line.
const PROBE_SOURCE = `'use strict';
const fs = require('node:fs');
const tls = require('node:tls');

const [certPath, keyPath] = process.argv.slice(2);
const server = tls.createServer(
  { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
  (socket) => socket.end(),
);
server.on('tlsClientError', () => {});
let client;
let finished = false;
let timer;
const done = (result) => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  process.stdout.write(JSON.stringify(result));
  if (client) client.destroy();
  server.close();
};
timer = setTimeout(() => done({ authorized: false, code: 'PROBE_TIMEOUT' }), 5000);
server.listen(0, '127.0.0.1', () => {
  client = tls.connect(
    {
      host: '127.0.0.1',
      port: server.address().port,
      servername: 'localhost',
      rejectUnauthorized: true,
    },
    () => done({ authorized: client.authorized, code: null }),
  );
  client.on('error', (err) => done({ authorized: false, code: err.code, message: err.message }));
});
`;

interface ProbeResult {
  authorized: boolean;
  code: string | null;
  message?: string;
}

interface ProbeRun {
  result: ProbeResult;
  stderr: string;
}

let probeDir: string;
let probePath: string;

beforeAll(async () => {
  probeDir = await mkdtemp(join(tmpdir(), 'aj107-tls-'));
  probePath = join(probeDir, 'probe.cjs');
  await writeFile(probePath, PROBE_SOURCE);
});

afterAll(async () => {
  await rm(probeDir, { recursive: true, force: true });
});

function runProbe(extraCa: string | undefined): ProbeRun {
  const env: Record<string, string | undefined> = { ...process.env };
  if (extraCa === undefined) {
    delete env.NODE_EXTRA_CA_CERTS;
  } else {
    env.NODE_EXTRA_CA_CERTS = extraCa;
  }
  const child = spawnSync(process.execPath, [probePath, LEAF_CERT, LEAF_KEY], {
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(child.status, `probe failed: ${child.stderr}`).toBe(0);
  return { result: JSON.parse(child.stdout) as ProbeResult, stderr: child.stderr };
}

describe('NODE_EXTRA_CA_CERTS (#107)', () => {
  it('trusts the CA named by the env', () => {
    const { result } = runProbe(CA);
    expect(result).toEqual({ authorized: true, code: null });
  });

  it('rejects a certificate signed by another CA', () => {
    const { result } = runProbe(OTHER_CA);
    expect(result.authorized).toBe(false);
    expect(result.code).toBe('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  });

  it('rejects with no NODE_EXTRA_CA_CERTS (the default store)', () => {
    const { result } = runProbe(undefined);
    expect(result.authorized).toBe(false);
    expect(result.code).toBe('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  });

  it('warns on a missing CA file and still rejects', () => {
    const { result, stderr } = runProbe(join(probeDir, 'missing-ca.crt'));
    expect(stderr).toContain('Ignoring extra certs from');
    expect(result.authorized).toBe(false);
    expect(result.code).toBe('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  });

  it('verify-full leaves ssl.ca unset while sslrootcert sets it', () => {
    // Intentional dependency-contract assertion: a pg-connection-string
    // upgrade that changes these semantics must fail this test loudly.
    // Resolve the parser through `pg` — it is pg's transitive dependency
    // and not a direct one under pnpm's isolated node_modules.
    const requireFromTest = createRequire(import.meta.url);
    const requireFromPg = createRequire(requireFromTest.resolve('pg'));
    const { parse } = requireFromPg('pg-connection-string') as {
      parse: (url: string) => { ssl?: { ca?: string } };
    };

    expect(parse('postgresql://u@h:5432/db?sslmode=verify-full').ssl).toEqual({});
    const withRoot = parse(
      `postgresql://u@h:5432/db?sslmode=verify-full&sslrootcert=${encodeURIComponent(CA)}`,
    );
    expect(withRoot.ssl?.ca).toBe(readFileSync(CA, 'utf8'));
  });
});
