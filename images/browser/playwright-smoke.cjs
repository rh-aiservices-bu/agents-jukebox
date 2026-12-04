#!/usr/bin/env node
// images/browser/playwright-smoke.cjs — the browser contract's smoke test
// (#415, M32).
//
// Installed as /usr/local/lib/jukebox-browser/smoke.cjs, beside
// node_modules: `require('playwright')` resolves the prefix's pinned driver
// without NODE_PATH, so an arbitrary sandbox uid needs no network.
//
// Usage: node smoke.cjs [out.png] [url]
//   out  screenshot path (default /tmp/jukebox-browser.png)
//   url  page to load (default a data:text/html page — no network)
//
// Chromium is the packaged /usr/bin/chromium-browser. Playwright must be
// told to use it with executablePath: PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
// is not a variable Playwright reads. The launch args are the sandbox's:
// an arbitrary non-root uid (--no-sandbox) and a small /dev/shm
// (--disable-dev-shm-usage).
'use strict';

const fs = require('node:fs');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const out = process.argv[2] || '/tmp/jukebox-browser.png';
const url = process.argv[3] || 'data:text/html,<h1>jukebox</h1>';
// The image's ENV, not a Turborepo task: this script runs inside a
// container, so the variable is not declared in turbo.json.
// biome-ignore lint/suspicious/noUndeclaredEnvVars: image ENV, not a turbo task
const executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium-browser';

const main = async () => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.screenshot({ path: out });
  } finally {
    await browser.close();
  }

  const png = fs.readFileSync(out);
  if (
    png.length <= PNG_SIGNATURE.length ||
    !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    throw new Error(`${out} is not a PNG`);
  }
  console.log(`browser contract OK: ${out} (${png.length} bytes)`);
};

main().catch((error) => {
  console.error(
    `browser contract FAILED: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
