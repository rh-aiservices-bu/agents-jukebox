#!/usr/bin/env node
// images/ompbox/prebake-grammars.mjs — pre-bake omp's tree-sitter grammars
// (#117, M32). Runs at image build time against the natives addon that
// `omp config path` extracted; the Containerfile then deletes this file.
//
// omp derives its grammar directory as <PI_NATIVES_DIR>/grammars and
// downloads a grammar lazily on first use. The sandbox uid cannot write the
// root-owned natives tree, so the image must already carry what omp would
// fetch. The addon installed from the SHA256SUMS-verified release is the
// trust root: the manifest only locates the assets, and every decompressed
// file must match the addon's own {file,size,sha256} pin. GRAMMARS_RELEASE
// is a checked build input, never trusted on its own.
//
// Usage: node prebake-grammars.mjs <addon.node> <natives-dir> <release>

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const RELEASE_URL = 'https://github.com/stencil-hq/wasm-grammars/releases/download';
const LIST_PATH = '/etc/codebox/omp-grammars.txt';
const TIMEOUT_MS = 120_000;
const RELEASE_PATTERN = /^v[0-9][A-Za-z0-9._-]*$/;
const LANGUAGE_PATTERN = /^[a-z0-9][a-z0-9_+-]*$/;
const FILE_PATTERN = /^[a-z0-9][a-z0-9._-]*\.wasm$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const fail = (message) => {
  throw new Error(message);
};

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

const fetchChecked = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    fail(`${url}: HTTP ${response.status}`);
  }
  return response;
};

const writeAtomic = (path, data, mode) => {
  const temp = `${path}.tmp`;
  writeFileSync(temp, data);
  chmodSync(temp, mode);
  renameSync(temp, path);
};

const checkAddonSpec = (addon, release, grammar) => {
  const { language, file, size, sha256: expectedSha } = grammar;
  const spec = addon.wasmGrammarFor({ lang: language });
  if (!spec) {
    fail(`${language}: the addon reports no grammar spec (omp/manifest drift)`);
  }
  if (spec.release !== release) {
    fail(`${language}: addon release is ${JSON.stringify(spec.release)}, expected ${release}`);
  }
  for (const [key, expected] of [
    ['file', file],
    ['size', size],
    ['sha256', expectedSha],
  ]) {
    if (spec[key] !== expected) {
      fail(
        `${language}: addon ${key} is ${JSON.stringify(spec[key])}, manifest says ${JSON.stringify(expected)}`,
      );
    }
  }
};

const main = async () => {
  if (process.argv.length !== 5) {
    fail('usage: prebake-grammars.mjs <addon.node> <natives-dir> <release>');
  }
  const [addonPath, nativesDir, release] = process.argv.slice(2);
  if (!RELEASE_PATTERN.test(release)) {
    fail(`unsafe grammar release ${JSON.stringify(release)}`);
  }

  // The addon is the trust root: load the one omp will use at run time.
  const loadAddon = createRequire(import.meta.url);
  const addon = loadAddon(addonPath);
  for (const name of ['__ompSetGrammarDir', 'wasmGrammarFor']) {
    if (typeof addon[name] !== 'function') {
      fail(`natives addon does not export ${name}`);
    }
  }

  const grammarDir = join(nativesDir, 'grammars');
  mkdirSync(grammarDir, { recursive: true });
  addon.__ompSetGrammarDir(grammarDir);

  const releaseUrl = `${RELEASE_URL}/${encodeURIComponent(release)}`;
  const manifest = await (await fetchChecked(`${releaseUrl}/manifest.json`)).json();
  if (manifest.release !== release) {
    fail(`manifest release is ${JSON.stringify(manifest.release)}, expected ${release}`);
  }
  if (!Array.isArray(manifest.grammars) || manifest.grammars.length === 0) {
    fail('manifest has no grammars array');
  }

  const seenLanguages = new Set();
  const seenFiles = new Set();
  const entries = [];
  let totalBytes = 0;

  for (const grammar of manifest.grammars) {
    const { language, file, size, sha256: expectedSha } = grammar;
    if (typeof language !== 'string' || !LANGUAGE_PATTERN.test(language)) {
      fail(`unsafe grammar language ${JSON.stringify(language)}`);
    }
    if (typeof file !== 'string' || !FILE_PATTERN.test(file) || file.includes('..')) {
      fail(`unsafe grammar file ${JSON.stringify(file)}`);
    }
    if (!Number.isSafeInteger(size) || size <= 0) {
      fail(`${file}: invalid size ${JSON.stringify(size)}`);
    }
    if (typeof expectedSha !== 'string' || !SHA256_PATTERN.test(expectedSha)) {
      fail(`${file}: invalid sha256 ${JSON.stringify(expectedSha)}`);
    }
    if (seenLanguages.has(language) || seenFiles.has(file)) {
      fail(`${language}/${file}: duplicate manifest entry`);
    }
    seenLanguages.add(language);
    seenFiles.add(file);

    checkAddonSpec(addon, release, grammar);

    const response = await fetchChecked(`${releaseUrl}/${encodeURIComponent(file)}.zst`);
    const compressed = Buffer.from(await response.arrayBuffer());
    let wasm;
    try {
      wasm = zstdDecompressSync(compressed);
    } catch (error) {
      fail(`${file}: zstd decompression failed (${error.message})`);
    }
    // The manifest pins the decompressed .wasm, not the .zst asset.
    if (wasm.length !== size) {
      fail(`${file}: decompressed ${wasm.length} bytes, expected ${size}`);
    }
    const actualSha = sha256(wasm);
    if (actualSha !== expectedSha) {
      fail(`${file}: sha256 is ${actualSha}, expected ${expectedSha}`);
    }

    writeAtomic(join(grammarDir, file), wasm, 0o644);
    entries.push(`${language}|${file}|${size}|${expectedSha}|${release}`);
    totalBytes += size;
  }

  writeAtomic(LIST_PATH, `${entries.join('\n')}\n`, 0o644);
  process.stdout.write(`${release}: ${entries.length} grammars, ${totalBytes} bytes\n`);
};

main().catch((error) => {
  process.stderr.write(
    `prebake-grammars: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
