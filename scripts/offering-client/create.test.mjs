// Tests for the reference offering client (#370). Run with:
//   node --test scripts/offering-client/create.test.mjs
// A local HTTP server stands in for the console; the CLI runs as a child
// process, so argument parsing, headers, exit codes and stdout are the real
// ones a user sees. No file outside a throwaway temp directory is touched.

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { deriveAgentName, MAX_DOCUMENT_BYTES, parseArgs } from './create.mjs';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('./create.mjs', import.meta.url));
const TOKEN = 'delegated-token-never-printed-9f3a';

// A compact offering document: the same JSON the integration guide shows.
const OFFERING = JSON.stringify(
  {
    apiVersion: 'record-store/v1alpha2',
    kind: 'AgentOffering',
    metadata: {
      id: 'paul',
      name: 'Paul',
      role: 'Coding Assistant',
      maintainerTeam: 'developer-productivity',
    },
    release: { version: '1.3.1' },
    selection: {
      capabilities: ['Understand and review code'],
      goodFitExamples: ['Review this patch for likely defects.'],
      notSuitableFor: ['Operate a production cluster.'],
      clarifyingQuestions: ['Which repository should I use?'],
    },
    runtime: {
      harness: 'ocbox',
      image:
        'quay.io/rh-aiservices-bu/agents-jukebox-images/ocbox:paul-1.2.0@sha256:829a1b32378aa16d10808e562f49316964db5ddf8ab00efca7e4ae76f084d88f',
      cpu: '2',
      memory: '4Gi',
      volumeSize: '10Gi',
      interface: { primary: 'chat', supported: ['chat', 'terminal'] },
    },
    openshell: {
      policy: {
        version: 1,
        filesystem: { readOnly: ['/bin'], readWrite: ['/sandbox', '/tmp'] },
        landlock: { compatibility: 'hard_requirement' },
        networkPolicies: {},
      },
    },
    build: { containerfile: 'Containerfile', softwareManifest: 'software.lock.yaml' },
    contents: { instructions: 'instructions.md', skills: [] },
    configuration: {
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      },
      connections: [
        {
          id: 'model',
          kind: 'model',
          source: 'organization',
          bindingRef: 'org-model-default',
          required: true,
          description: 'Organization-approved model connection.',
        },
      ],
      defaults: { allowedHosts: [] },
      allowAdditionalHostRequests: true,
    },
    behavior: { constraints: [] },
  },
  null,
  2,
);

const AGENT_RESPONSE = {
  agent: { id: 'agent-1', name: 'paul-copy', offering: { id: 'paul', version: '1.3.1' } },
  setup: {
    ready: false,
    missing: [
      { kind: 'connection', name: 'model', bindingRef: 'org-model-default' },
      { kind: 'network-opening', name: 'api.example.com', host: 'api.example.com' },
    ],
  },
};

let server;
let requests;
let respond;
let baseUrl;
let directory;
let documentPath;

before(async () => {
  requests = [];
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw === '' ? undefined : JSON.parse(raw),
      };
      requests.push(entry);
      const reply = respond(entry);
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  directory = await mkdtemp(join(tmpdir(), 'aj-offering-client-'));
  documentPath = join(directory, 'paul-copy.json');
  await writeFile(documentPath, OFFERING, 'utf8');
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

async function cli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    };
  }
}

function reset(handler) {
  requests.length = 0;
  respond = handler;
}

describe('argument parsing', () => {
  it('rejects two token sources, unknown flags and a bad key', () => {
    assert.throws(() => parseArgs(['--file', 'a.json', '--token-file', 't', '--token-env', 'T']));
    assert.throws(() => parseArgs(['--file', 'a.json', '--nope']), /unknown argument/);
    assert.throws(() => parseArgs(['--file', 'a.json', '--key', 'short']), /idempotency key/);
    assert.throws(() => parseArgs(['--status', 'a1', '--file', 'a.json']), /--status/);
  });

  it('derives the agent name from the file base name, or none from stdin', () => {
    assert.equal(deriveAgentName('/tmp/Paul 1.2.yaml'), 'paul-1.2');
    assert.equal(deriveAgentName('-'), '');
    assert.equal(deriveAgentName('/tmp/-.json'), '');
  });

  it('prints the usage with --help and exits zero', async () => {
    const result = await cli(['--help']);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Usage:/);
    assert.match(result.stdout, /--idempotency-key/);
  });
});

describe('create', () => {
  it('sends the document form with the delegated header and prints ids, not the token', async () => {
    reset(() => ({ status: 201, body: AGENT_RESPONSE }));
    const result = await cli(
      [
        '--file',
        documentPath,
        '--name',
        'paul-copy',
        '--first-task',
        'Review the repository.',
        '--base-url',
        baseUrl,
        '--token-env',
        'AJ_OFFERING_TOKEN',
      ],
      { AJ_OFFERING_TOKEN: TOKEN },
    );
    assert.equal(result.code, 0);
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/api/agents/from-offering');
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(request.body.name, 'paul-copy');
    assert.equal(request.body.offering.document, OFFERING);
    assert.equal(request.body.firstTask, 'Review the repository.');
    assert.match(request.body.idempotencyKey, /^[A-Za-z0-9._~-]{8,128}$/);
    assert.match(result.stdout, /agent: agent-1 \(paul-copy\)/);
    assert.match(result.stdout, /offering: paul@1\.3\.1/);
    assert.match(result.stdout, /setup: not ready/);
    assert.match(result.stdout, /- connection model \(bindingRef=org-model-default\)/);
    assert.match(result.stdout, /- network-opening api\.example\.com \(host=api\.example\.com\)/);
    // The key is printed for retry; the token and the document never are.
    assert.ok(result.stdout.includes(`idempotency key: ${request.body.idempotencyKey}`));
    assert.ok(!result.stdout.includes(TOKEN));
    assert.ok(!result.stderr.includes(TOKEN));
    assert.ok(!result.stdout.includes('record-store/v1alpha2'));
  });

  it('reads the token from a file and never prints it', async () => {
    const tokenPath = join(directory, 'token');
    await writeFile(tokenPath, `${TOKEN}\n`, 'utf8');
    reset(() => ({ status: 201, body: AGENT_RESPONSE }));
    const result = await cli([
      '--file',
      documentPath,
      '--base-url',
      baseUrl,
      '--token-file',
      tokenPath,
    ]);
    assert.equal(result.code, 0);
    assert.equal(requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
    // No --name: the file's base name is the agent name.
    assert.equal(requests[0]?.body.name, 'paul-copy');
    assert.ok(!`${result.stdout}${result.stderr}`.includes(TOKEN));
  });

  it('prints the server error code and the 422 rule names, exits non-zero', async () => {
    reset(() => ({
      status: 422,
      body: {
        error: { code: 'offering_unsupported', message: 'the offering cannot be served' },
        requirements: ['runtime.harness', 'runtime.image'],
      },
    }));
    const result = await cli([
      '--file',
      documentPath,
      '--name',
      'paul-copy',
      '--base-url',
      baseUrl,
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error 422 offering_unsupported/);
    assert.match(result.stderr, /rules: runtime\.harness, runtime\.image/);
  });

  it('reuses the key on a retry and gets the same agent', async () => {
    reset(() => ({ status: 201, body: AGENT_RESPONSE }));
    const args = [
      '--file',
      documentPath,
      '--name',
      'paul-copy',
      '--key',
      'retry-key-370',
      '--base-url',
      baseUrl,
    ];
    const first = await cli(args);
    const second = await cli(args);
    assert.equal(first.code, 0);
    assert.equal(second.code, 0);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.body.idempotencyKey, 'retry-key-370');
    assert.equal(requests[1]?.body.idempotencyKey, 'retry-key-370');
    assert.match(first.stdout, /agent: agent-1/);
    assert.match(second.stdout, /agent: agent-1/);
  });

  it('refuses an oversized document locally, before any request', async () => {
    reset(() => ({ status: 201, body: AGENT_RESPONSE }));
    const big = join(directory, 'big.json');
    await writeFile(big, 'x'.repeat(MAX_DOCUMENT_BYTES + 1), 'utf8');
    const result = await cli(['--file', big, '--name', 'too-big', '--base-url', baseUrl]);
    assert.notEqual(result.code, 0);
    assert.equal(requests.length, 0);
    assert.match(result.stderr, /larger than/);
  });

  it('reads the document from stdin when --file is -', async () => {
    reset(() => ({ status: 201, body: AGENT_RESPONSE }));
    const child = spawn(
      process.execPath,
      [CLI, '--file', '-', '--name', 'from-stdin', '--base-url', baseUrl],
      { env: process.env },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(OFFERING);
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, stderr);
    assert.equal(requests[0]?.body.name, 'from-stdin');
    assert.equal(requests[0]?.body.offering.document, OFFERING);
    assert.match(stdout, /agent: agent-1/);
  });
});

describe('status', () => {
  it('reads the setup status of an existing agent', async () => {
    reset(() => ({
      status: 200,
      body: {
        ready: false,
        missing: [{ kind: 'connection', name: 'github' }],
      },
    }));
    const result = await cli(
      ['--status', 'agent-1', '--base-url', baseUrl, '--token-env', 'AJ_STATUS_TOKEN'],
      { AJ_STATUS_TOKEN: TOKEN },
    );
    assert.equal(result.code, 0);
    assert.equal(requests[0]?.method, 'GET');
    assert.equal(requests[0]?.url, '/api/agents/agent-1/setup');
    assert.equal(requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
    assert.match(result.stdout, /agent: agent-1/);
    assert.match(result.stdout, /setup: not ready/);
    assert.match(result.stdout, /- connection github/);
  });

  it('reports a missing agent as the server code with a non-zero exit', async () => {
    reset(() => ({
      status: 404,
      body: { error: { code: 'agent_not_found', message: 'not found' } },
    }));
    const result = await cli(['--status', 'gone', '--base-url', baseUrl]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /error 404 agent_not_found/);
  });
});
