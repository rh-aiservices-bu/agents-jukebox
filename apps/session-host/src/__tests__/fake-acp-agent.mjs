#!/usr/bin/env node
// Fake ACP harness for the session-host tests (#352). Plain ESM, no
// dependencies: newline-delimited JSON-RPC 2.0 on stdio, one scenario per
// invocation. It emits notifications and server→client requests so the real
// AcpClient and adapter are exercised end to end.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// #506 — one line per harness process, so a test can count real starts (the
// AcpClient's cwd is the agent home, like prompts.log below).
appendFileSync(join(process.cwd(), 'acp-init.log'), `${process.pid}\n`);

const scenario = process.argv[2] ?? 'full';
let requestId = 1000;
let sessionCounter = 0;
let initCounter = 0;
let promptCount = 0;
let pendingPrompt = null;
const pendingReplies = new Map();

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const respond = (id, result) => send({ jsonrpc: '2.0', id, result });
const respondError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const request = (method, params) => {
  requestId += 1;
  const id = requestId;
  send({ jsonrpc: '2.0', id, method, params });
  return new Promise((resolve) => pendingReplies.set(id, resolve));
};

const update = (sessionId, body) => notify('session/update', { sessionId, update: body });

// #384 — the exact handshake order the host sent, one line per message, in
// the agent home (the host's cwd) so a test can assert initialize ->
// authenticate -> session/new (and the absence of authenticate).
const handshake = (method, detail) => {
  const line = detail === undefined ? `${method}\n` : `${method} ${detail}\n`;
  appendFileSync(join(process.cwd(), 'acp-handshake.log'), line);
};

const chunk = (sessionId, role, messageId, text) =>
  update(sessionId, {
    sessionUpdate: role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
    messageId,
    content: { type: 'text', text },
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STREAM_TEXT = 'Streaming chat text arrives in several events.';

const PERMISSION_OPTIONS = [
  { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];

const permissionRequest = (sessionId, options = PERMISSION_OPTIONS) =>
  request('session/request_permission', {
    sessionId,
    toolCall: {
      toolCallId: 'call-1',
      title: 'edit a file',
      kind: 'edit',
      status: 'pending',
      locations: [{ path: 'a.txt' }],
      rawInput: { content: 'secret-input' },
    },
    options,
  });

/** A cancelled reply (the synthesized-deny path) has no optionId. */
const stopReasonFrom = (reply) =>
  reply.result?.outcome?.outcome === 'cancelled'
    ? 'cancelled'
    : `selected:${reply.result.outcome.optionId}`;

async function onPrompt(message) {
  const sessionId = message.params.sessionId;
  switch (scenario) {
    case 'full': {
      chunk(sessionId, 'agent', 'm1', 'Hel');
      chunk(sessionId, 'agent', 'm1', 'lo');
      chunk(sessionId, 'agent', 'm1', '!');
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: 'read a file',
        kind: 'read',
        status: 'pending',
      });
      update(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
        rawOutput: { output: 'tool-output' },
      });
      return respond(message.id, {
        stopReason: 'end_turn',
        usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      });
    }
    case 'stream': {
      pendingPrompt = message;
      for (const text of STREAM_TEXT.slice(0, 20).match(/.{1,5}/g) ?? []) {
        chunk(sessionId, 'agent', 'stream-1', text);
      }
      await sleep(300);
      if (pendingPrompt === null) {
        return undefined;
      }
      for (const text of STREAM_TEXT.slice(20).match(/.{1,8}/g) ?? []) {
        chunk(sessionId, 'agent', 'stream-1', text);
      }
      await sleep(700);
      return undefined;
    }
    case 'revoke-queue': {
      // #362 — one marker per prompt that actually reached the harness. The
      // first hangs until the console revokes; a prompt queued behind it
      // must never produce a second line.
      promptCount += 1;
      appendFileSync(join(process.cwd(), 'prompts.log'), `${promptCount}\n`);
      pendingPrompt = message;
      return undefined;
    }
    case 'crash': {
      // Stream one chunk and wait for the host's cancel to kill the process
      // mid-turn, so the test controls when the exit happens (#438 fix round).
      pendingPrompt = message;
      chunk(sessionId, 'agent', 'crash-1', 'text before crash');
      return undefined;
    }
    case 'echo': {
      // #374 fix r9 — the answer repeats the prompt text, so a replay test can
      // prove which command produced which turn and in what order.
      const text = message.params.prompt?.[0]?.text ?? '';
      chunk(sessionId, 'agent', 'echo-1', text);
      return respond(message.id, { stopReason: 'end_turn' });
    }
    case 'fail': {
      promptCount += 1;
      if (promptCount === 1) {
        // Answer fails while the cadence timer is still armed: the buffered
        // text must be finalized before the error status (#438 fix round).
        chunk(sessionId, 'agent', 'fail-1', 'partial answer');
        await sleep(50);
        return respondError(message.id, -32000, 'prompt failed');
      }
      chunk(sessionId, 'agent', 'recovered', 'second answer');
      return respond(message.id, { stopReason: 'end_turn' });
    }
    case 'late-chunk': {
      // A trailing chunk after the prompt response must not reopen the run;
      // the sleep lets the host dispatch the turn end first (a chunk in the
      // same stdout batch as the response is not late and folds into the
      // final slice). The tool marker proves the host ingested the late chunk
      // before we assert.
      chunk(sessionId, 'agent', 'late-1', 'answer');
      respond(message.id, { stopReason: 'end_turn' });
      await sleep(20);
      chunk(sessionId, 'agent', 'late-1', ' late');
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'late-marker',
        title: 'late marker',
        kind: 'read',
        status: 'pending',
      });
      return undefined;
    }
    case 'permission': {
      const reply = await permissionRequest(sessionId);
      return respond(message.id, {
        stopReason: stopReasonFrom(reply),
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
    }
    case 'permission-session': {
      const first = await permissionRequest(sessionId);
      const second = await permissionRequest(sessionId);
      return respond(message.id, {
        stopReason: `selected:${first.result.outcome.optionId},${second.result.outcome.optionId}`,
      });
    }
    case 'permission-abandon': {
      // The harness asks, then ends its turn without waiting (hermes does
      // after its own timeout). The request stays open in the host; a later
      // console decision must not claim a running turn.
      void permissionRequest(sessionId);
      await sleep(50);
      return respond(message.id, { stopReason: 'end_turn' });
    }
    case 'permission-hang': {
      const reply = await permissionRequest(sessionId);
      return respond(message.id, { stopReason: stopReasonFrom(reply) });
    }
    case 'permission-no-reject': {
      // No reject option: the adapter synthesizes `deny` and implements it
      // by cancelling the tool call (S19: cancel works).
      const reply = await permissionRequest(sessionId, [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
      ]);
      return respond(message.id, { stopReason: stopReasonFrom(reply) });
    }
    case 'fs': {
      const path = join(process.cwd(), 'written.txt');
      const reply = await request('fs/write_text_file', {
        sessionId,
        path,
        content: 'written-content',
      });
      return respond(message.id, { stopReason: `write:${JSON.stringify(reply.result)}` });
    }
    case 'cancel': {
      pendingPrompt = message;
      return undefined;
    }
    case 'history': {
      chunk(sessionId, 'agent', 'after-load', 'after-load');
      return respond(message.id, {
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
    }
    case 'slow-new': {
      chunk(sessionId, 'agent', 'm1', 'ok');
      return respond(message.id, { stopReason: 'end_turn' });
    }
    case 'big': {
      chunk(sessionId, 'agent', 'big', 'é'.repeat(150_000));
      return respond(message.id, { stopReason: 'end_turn' });
    }
    case 'flood': {
      for (let index = 0; index < 50; index += 1) {
        update(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: `call-${index}`,
          title: `tool-${index}`,
          status: 'completed',
        });
      }
      return respond(message.id, { stopReason: 'end_turn' });
    }
    default:
      return respond(message.id, { stopReason: 'end_turn' });
  }
}

async function handle(message) {
  if (message.method === 'initialize') {
    handshake('initialize');
    initCounter += 1;
    // #506 — the warm-up's initialize fails once. The retry is a new harness
    // process, so the one-shot fact lives in the cwd (the host home), not in
    // this process's memory.
    if (
      scenario === 'init-fail-once' &&
      initCounter === 1 &&
      !existsSync(join(process.cwd(), 'acp-init-failed.once'))
    ) {
      writeFileSync(join(process.cwd(), 'acp-init-failed.once'), '1');
      return respondError(message.id, -32000, 'initialize failed');
    }
    return respond(message.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: {} },
      agentInfo: { name: 'fake-acp', version: '0.0.1' },
    });
  }
  if (message.method === 'authenticate') {
    // #384 — codex-acp accepts `{methodId}` with an empty result; the
    // always-fail scenario proves a refusal fails the open like initialize.
    handshake('authenticate', message.params?.methodId ?? '');
    if (scenario === 'auth-fail') {
      return respondError(message.id, -32000, 'authenticate failed');
    }
    return respond(message.id, {});
  }
  if (message.method === 'session/set_mode') {
    // #386 — the host selects a harness-declared ACP mode after session/new
    // (or load); record it so a test can assert both the call and its modeId.
    handshake('session/set_mode', message.params?.modeId ?? '');
    return respond(message.id, {});
  }
  if (message.method === 'session/new') {
    handshake('session/new');
    sessionCounter += 1;
    const sessionId = `ses_fake_${sessionCounter}`;
    // #506 — warm-up bounds: one failed session/new, an exit after the reply,
    // and an update for the (still unbound) warm id.
    if (scenario === 'new-fail-once' && sessionCounter === 1) {
      return respondError(message.id, -32000, 'session/new failed');
    }
    if (scenario === 'exit-after-new') {
      respond(message.id, { sessionId });
      setTimeout(() => process.exit(0), 50);
      return undefined;
    }
    if (scenario === 'warm-update') {
      respond(message.id, { sessionId });
      setTimeout(() => chunk(sessionId, 'agent', 'warm-1', 'warm'), 10);
      return undefined;
    }
    // #450 — a slow harness: the first prompt must wait for this reply.
    if (scenario === 'slow-new') {
      await sleep(250);
      return respond(message.id, { sessionId });
    }
    return respond(message.id, { sessionId });
  }
  if (message.method === 'session/load') {
    if (scenario === 'load-fail') {
      return respondError(message.id, -32000, 'unknown session');
    }
    if (scenario === 'history') {
      const sessionId = message.params.sessionId;
      chunk(sessionId, 'user', 'old-1', 'old question');
      chunk(sessionId, 'agent', 'old-2', 'old answer');
      chunk(sessionId, 'agent', 'old-3', 'old answer 2');
      update(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'old-tool',
        title: 'old tool',
        kind: 'read',
        status: 'completed',
      });
    }
    return respond(message.id, {});
  }
  if (message.method === 'session/prompt') {
    return onPrompt(message);
  }
  if (message.method === 'session/cancel') {
    if (pendingPrompt !== null) {
      if (scenario === 'crash') {
        pendingPrompt = null;
        process.exit(1);
      }
      respond(pendingPrompt.id, {
        stopReason: 'cancelled',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      });
      pendingPrompt = null;
    }
    return undefined;
  }
  if (message.id !== undefined && pendingReplies.has(message.id)) {
    const resolve = pendingReplies.get(message.id);
    pendingReplies.delete(message.id);
    resolve(message);
  }
  return undefined;
}

process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (input) => {
  buffer += input;
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline === -1) {
      break;
    }
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length > 0) {
      void handle(JSON.parse(line));
    }
  }
});
