#!/usr/bin/env node
// Reference client for the provisioning operation (#370, M33 item 25.7).
//
// Sends an offering document with a name and an idempotency key, prints the
// agent id, its offering identity and its setup state, and exits non-zero
// with the server's error code on failure. A second mode reads the setup
// status of an existing agent.
//
// Safety rules (invariant 3, the issue's spec):
// - The delegated bearer token is read from the environment or a file the
//   user names. It is never printed, written or echoed; only the
//   Authorization header carries it.
// - The offering document and the first task are never printed. Output is
//   ids, names, counts and the server's error code/message only.
// - The idempotency key is generated ONCE per creation (crypto.randomUUID)
//   and printed so a retry passes it again. It is never derived from the
//   offering: three identical creations are three keys and three names.
//
// No dependency beyond Node itself; the constants below mirror
// `packages/shared/src/index.ts` (`NAME_PATTERN`, `NAME_MAX_LENGTH`),
// `packages/shared/src/offerings.ts` (`OFFERING_IDEMPOTENCY_KEY_PATTERN`)
// and `apps/backend/src/offerings/types.ts`
// (`DEFAULT_OFFERING_MAX_DOCUMENT_BYTES`). This script lives outside the
// pnpm workspace, so it cannot import them.

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const NAME_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
export const NAME_MAX_LENGTH = 63;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._~-]{8,128}$/;
export const MAX_DOCUMENT_BYTES = 256 * 1024;
const FIRST_TASK_MAX_LENGTH = 4096;
const REQUEST_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 30_000;

const USAGE = `Usage:
  node scripts/offering-client/create.mjs --file <path|-> [options]
  node scripts/offering-client/create.mjs --status <agentId> [options]

Options:
  --file <path|->            offering document, YAML or JSON ('-' reads stdin)
  --name <name>              agent name (default: the file's base name)
  --first-task <text>        optional first task, delivered once setup completes
  --key <value>              idempotency key, 8-128 chars (default: a new UUID)
  --idempotency-key <value>  long form of --key
  --token-file <path>        read the delegated bearer token from a file
  --token-env <VAR>          read the delegated bearer token from an env var
  --base-url <url>           console origin (default: http://localhost:3000)
  --status <agentId>         print the setup status instead of creating
  --help                     show this help

The token is never printed. The idempotency key is printed before the
request: retry a failed creation with the same key.`;

export class UsageError extends Error {}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`${flag} needs a value`);
  }
  return value;
}

/** Parses the CLI flags into options; throws UsageError on bad input. */
export function parseArgs(argv) {
  const options = {
    file: undefined,
    name: undefined,
    firstTask: undefined,
    key: undefined,
    tokenFile: undefined,
    tokenEnv: undefined,
    baseUrl: 'http://localhost:3000',
    status: undefined,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case '--file':
        options.file = takeValue(argv, index, flag);
        index += 1;
        break;
      case '--name':
        options.name = takeValue(argv, index, flag);
        index += 1;
        break;
      case '--first-task':
        options.firstTask = takeValue(argv, index, flag);
        index += 1;
        break;
      case '--key':
      case '--idempotency-key': {
        const value = takeValue(argv, index, flag);
        if (options.key !== undefined && options.key !== value) {
          throw new UsageError('pass the idempotency key once, with --key or --idempotency-key');
        }
        options.key = value;
        index += 1;
        break;
      }
      case '--token-file':
        options.tokenFile = takeValue(argv, index, flag);
        index += 1;
        break;
      case '--token-env':
        options.tokenEnv = takeValue(argv, index, flag);
        index += 1;
        break;
      case '--base-url':
        options.baseUrl = takeValue(argv, index, flag);
        index += 1;
        break;
      case '--status':
        options.status = takeValue(argv, index, flag);
        index += 1;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new UsageError(`unknown argument ${flag}`);
    }
  }
  if (options.help) {
    return options;
  }
  if (options.tokenFile !== undefined && options.tokenEnv !== undefined) {
    throw new UsageError('--token-file and --token-env are mutually exclusive');
  }
  if (options.status !== undefined) {
    if (options.file !== undefined) {
      throw new UsageError('--status reads an agent; do not pass --file');
    }
  } else if (options.file === undefined) {
    throw new UsageError('pass --file <path|-> to create an agent, or --status <agentId>');
  }
  let base;
  try {
    base = new URL(options.baseUrl);
  } catch {
    throw new UsageError('--base-url is not a URL');
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new UsageError('--base-url must be http or https');
  }
  options.baseUrl = options.baseUrl.replace(/\/+$/, '');
  if (options.key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(options.key)) {
    throw new UsageError('the idempotency key must be 8-128 characters of [A-Za-z0-9._~-]');
  }
  if (options.firstTask !== undefined && options.firstTask.length > FIRST_TASK_MAX_LENGTH) {
    throw new UsageError(`--first-task is at most ${FIRST_TASK_MAX_LENGTH} characters`);
  }
  return options;
}

/** The agent name derived from the file's base name, or '' when none can
 *  be derived (stdin, or a name with no usable characters). */
export function deriveAgentName(filePath) {
  if (filePath === undefined || filePath === '-') {
    return '';
  }
  const base = filePath.split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.(json|ya?ml)$/i, '').toLowerCase();
  const slug = stem
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, NAME_MAX_LENGTH)
    .replace(/[^a-z0-9]+$/, '');
  return NAME_PATTERN.test(slug) ? slug : '';
}

export function resolveAgentName(options) {
  const name = options.name ?? deriveAgentName(options.file);
  if (name === '') {
    throw new UsageError('cannot derive a name from the file; pass --name');
  }
  if (name.length > NAME_MAX_LENGTH || !NAME_PATTERN.test(name)) {
    throw new UsageError(
      'the name must be 1-63 chars of [a-z0-9._-], not starting or ending with punctuation',
    );
  }
  return name;
}

export function buildRequestPayload({ document, name, key, firstTask }) {
  return {
    offering: { document },
    name,
    ...(firstTask === undefined ? {} : { firstTask }),
    idempotencyKey: key,
  };
}

function printMissing(missing) {
  const lines = [];
  for (const item of missing) {
    const kind = typeof item?.kind === 'string' ? item.kind : 'unknown';
    const name = typeof item?.name === 'string' ? item.name : 'unknown';
    const details = [];
    if (typeof item.bindingRef === 'string') {
      details.push(`bindingRef=${item.bindingRef}`);
    }
    if (typeof item.sharedProvider === 'string') {
      details.push(`sharedProvider=${item.sharedProvider}`);
    }
    if (typeof item.host === 'string') {
      details.push(`host=${item.host}`);
    }
    if (typeof item.code === 'string') {
      details.push(`code=${item.code}`);
    }
    lines.push(`  - ${kind} ${name}${details.length === 0 ? '' : ` (${details.join(', ')})`}`);
  }
  return lines;
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_DOCUMENT_BYTES) {
      throw new UsageError(`the offering document is larger than ${MAX_DOCUMENT_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readDocument(filePath) {
  const text = filePath === '-' ? await readStdin() : await readFile(filePath, 'utf8');
  if (Buffer.byteLength(text, 'utf8') > MAX_DOCUMENT_BYTES) {
    throw new UsageError(`the offering document is larger than ${MAX_DOCUMENT_BYTES} bytes`);
  }
  return text;
}

async function readToken(options, env) {
  if (options.tokenFile !== undefined) {
    const token = (await readFile(options.tokenFile, 'utf8')).trim();
    if (token === '') {
      throw new UsageError('the token file is empty');
    }
    return token;
  }
  if (options.tokenEnv !== undefined) {
    const token = (env[options.tokenEnv] ?? '').trim();
    if (token === '') {
      throw new UsageError(`the environment variable ${options.tokenEnv} is empty or unset`);
    }
    return token;
  }
  return undefined;
}

function requestHeaders(token) {
  return {
    Accept: 'application/json',
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
  };
}

async function readResponseJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** One line per failure: the HTTP status, the server's error code and its
 *  message, plus the 422 rule names. Never the document or the token. */
function printError(io, status, body) {
  const code =
    typeof body?.error?.code === 'string'
      ? body.error.code
      : status === 0
        ? 'network_error'
        : `http_${status}`;
  const message = typeof body?.error?.message === 'string' ? body.error.message : 'request failed';
  io.stderr(`error ${status === 0 ? '' : `${status} `}${code}: ${message}`);
  if (Array.isArray(body?.requirements) && body.requirements.length > 0) {
    const rules = body.requirements.filter((rule) => typeof rule === 'string');
    if (rules.length > 0) {
      io.stderr(`rules: ${rules.join(', ')}`);
    }
  }
}

async function send(io, options, env) {
  const name = resolveAgentName(options);
  const token = await readToken(options, env);
  const document = await readDocument(options.file);
  const key = options.key ?? randomUUID();
  // Printed BEFORE the request, so a failed attempt's key is not lost.
  io.stdout(`idempotency key: ${key}`);
  if (options.key === undefined) {
    io.stdout('(retry a failed creation with --key <the key above>)');
  }
  let response;
  try {
    response = await fetch(`${options.baseUrl}/api/agents/from-offering`, {
      method: 'POST',
      headers: {
        ...requestHeaders(token),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(
        buildRequestPayload({ document, name, key, firstTask: options.firstTask }),
      ),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    io.stderr('error network_error: the console could not be reached');
    io.stderr(`retry this creation with the same key: --key ${key}`);
    return 1;
  }
  const body = await readResponseJson(response);
  if (!response.ok) {
    printError(io, response.status, body);
    io.stderr(`retry this creation with the same key: --key ${key}`);
    return 1;
  }
  const agent = body?.agent;
  if (typeof agent?.id !== 'string' || typeof agent?.name !== 'string') {
    io.stderr('error malformed_response: the console answered without an agent');
    return 1;
  }
  const offeringId = typeof agent.offering?.id === 'string' ? agent.offering.id : '';
  const offeringVersion = typeof agent.offering?.version === 'string' ? agent.offering.version : '';
  io.stdout(`agent: ${agent.id} (${agent.name})`);
  io.stdout(`offering: ${offeringId}@${offeringVersion}`);
  const setup = body?.setup;
  io.stdout(`setup: ${setup?.ready === true ? 'ready' : 'not ready'}`);
  const missing = Array.isArray(setup?.missing) ? setup.missing : [];
  if (missing.length > 0) {
    io.stdout('missing:');
    for (const line of printMissing(missing)) {
      io.stdout(line);
    }
  }
  return 0;
}

async function status(io, options, env) {
  const token = await readToken(options, env);
  let response;
  try {
    response = await fetch(
      `${options.baseUrl}/api/agents/${encodeURIComponent(options.status)}/setup`,
      {
        headers: requestHeaders(token),
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      },
    );
  } catch {
    io.stderr('error network_error: the console could not be reached');
    return 1;
  }
  const body = await readResponseJson(response);
  if (!response.ok) {
    printError(io, response.status, body);
    return 1;
  }
  io.stdout(`agent: ${options.status}`);
  io.stdout(`setup: ${body?.ready === true ? 'ready' : 'not ready'}`);
  const missing = Array.isArray(body?.missing) ? body.missing : [];
  if (missing.length > 0) {
    io.stdout('missing:');
    for (const line of printMissing(missing)) {
      io.stdout(line);
    }
  }
  return 0;
}

/** Runs the client with the given argv; returns the process exit code. */
export async function run(argv, io = defaultIo, env = process.env) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`error: ${error.message}`);
      io.stderr(USAGE);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    io.stdout(USAGE);
    return 0;
  }
  try {
    return options.status === undefined
      ? await send(io, options, env)
      : await status(io, options, env);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`error: ${error.message}`);
      return 2;
    }
    if (error instanceof Error && (error.code === 'ENOENT' || error.code === 'EACCES')) {
      io.stderr('error: a path named on the command line could not be read');
      return 2;
    }
    io.stderr(`error: ${error instanceof Error ? error.message : 'unexpected failure'}`);
    return 1;
  }
}

const defaultIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exitCode = await run(process.argv.slice(2));
}
