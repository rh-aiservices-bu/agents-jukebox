// #125 (M19-b) — the Responses → chat-completions request translation of the
// translating proxy. Codex 0.172 (the cxbox harness) speaks the OpenAI
// Responses wire API (`POST …/responses`, `stream: true`) while MaaS's
// reliable surface for a tool-call turn is `/v1/chat/completions` (#125: a
// plain prompt answers on `/v1/responses`, a tool-call turn never
// completes). This module turns one Responses request into ONE chat request
// against the fixed upstream; the SSE side lives in `responses-stream.ts`.
//
// Stateless by construction: message history is replayed by the client every
// turn, so there is no `previous_response_id` support (answered 400 locally)
// and no server-side response store. Pure — no I/O, no logging, no clock, no
// randomness: the caller decides what a throw means (the proxy answers 400
// locally, before any upstream call).
//
// Wire facts (codex `rust-v0.172.0`, read from source, not live-probed):
// - `ResponsesApiRequest` (`codex-api/src/common.rs:408`) has no
//   `instructions`; the base instructions are prepended to `input` as a
//   `message` with `role:"developer"` (`core/src/client.rs:1284-1304`).
// - `tools` is a BARE array of `{type:"function"|"custom"|…, name, …}`.
// - `stream` is always true for the HTTP client (`client.rs:1385`).
// A newer/older client that sends `instructions` is still accepted: a
// non-empty string becomes one `system` message ahead of the input.

export const RESPONSES_PATH = '/maas/v1/responses';

export class MalformedResponsesBodyError extends Error {
  constructor() {
    super('request body is not a translatable Responses body');
    this.name = 'MalformedResponsesBodyError';
  }
}

/** Counters for the one completion line. `dropped` lets an operator see
 *  which part of a turn the chat API cannot represent; none of it is text. */
export interface ResponsesTranslateStats {
  /** Input items examined (1 for the string form). */
  inputItems: number;
  /** Chat messages emitted (system included). */
  messages: number;
  /** Chat `tool_calls` entries emitted. */
  toolCalls: number;
  /** Tools forwarded to the chat upstream. */
  tools: number;
  /** Names the request advertised as `type:"custom"` (freeform) tools. */
  customTools: string[];
  dropped: {
    reasoning: number;
    images: number;
    audio: number;
    webSearch: number;
    namespace: number;
    otherItems: number;
    /** Selection options that could not be forwarded (`tool_choice`, `text.format`). */
    choices: number;
  };
}

export interface TranslatedChatRequest {
  /** The exact JSON string to send upstream (`stream:true` always). */
  body: string;
  stats: ResponsesTranslateStats;
}

type JsonRecord = Record<string, unknown>;

interface ChatFunctionToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** A non-null, non-array object — the shape every wire entry can have.
 *  Written locally, like `transform.ts`'s identical helper: the proxy process
 *  must not pull the console's modules in. */
function isPlainRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dropped(): ResponsesTranslateStats['dropped'] {
  return {
    reasoning: 0,
    images: 0,
    audio: 0,
    webSearch: 0,
    namespace: 0,
    otherItems: 0,
    choices: 0,
  };
}

/** A message content value: a plain string when no image rides with it,
 *  else chat's content-part array. */
function translateContent(content: unknown, stats: ResponsesTranslateStats): string | JsonRecord[] {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    stats.dropped.otherItems += 1;
    return '';
  }
  const texts: string[] = [];
  const parts: JsonRecord[] = [];
  let hasImage = false;
  for (const part of content) {
    if (!isPlainRecord(part)) {
      stats.dropped.otherItems += 1;
      continue;
    }
    if (part.type === 'input_text' || part.type === 'output_text') {
      if (typeof part.text === 'string') {
        texts.push(part.text);
        parts.push({ type: 'text', text: part.text });
      } else {
        stats.dropped.otherItems += 1;
      }
    } else if (part.type === 'input_image') {
      // Codex's wire form is flat: `{type:"input_image", image_url, detail?}`.
      // An uploaded file (`file_id`, no URL) has no chat equivalent here.
      if (typeof part.image_url === 'string') {
        const imageUrl: JsonRecord = { url: part.image_url };
        if (typeof part.detail === 'string') {
          imageUrl.detail = part.detail;
        }
        parts.push({ type: 'image_url', image_url: imageUrl });
        hasImage = true;
      } else {
        stats.dropped.images += 1;
      }
    } else if (part.type === 'input_audio') {
      stats.dropped.audio += 1;
    } else {
      stats.dropped.otherItems += 1;
    }
  }
  return hasImage ? parts : texts.join('');
}

/** A tool result: a string as-is, or the text parts of the array form joined
 *  with one newline (images/audio have no chat tool-message equivalent and
 *  are dropped). `undefined` = unrepresentable, the item is dropped. */
function translateToolOutput(output: unknown, stats: ResponsesTranslateStats): string | undefined {
  if (typeof output === 'string') {
    return output;
  }
  if (!Array.isArray(output)) {
    return undefined;
  }
  const texts: string[] = [];
  for (const part of output) {
    if (!isPlainRecord(part)) {
      stats.dropped.otherItems += 1;
      continue;
    }
    if (part.type === 'input_text' || part.type === 'output_text') {
      if (typeof part.text === 'string') {
        texts.push(part.text);
      } else {
        stats.dropped.otherItems += 1;
      }
    } else if (part.type === 'input_image') {
      stats.dropped.images += 1;
    } else if (part.type === 'input_audio') {
      stats.dropped.audio += 1;
    } else {
      stats.dropped.otherItems += 1;
    }
  }
  return texts.join('\n');
}

/** `developer`/`system` → `system`; `user`/`assistant` unchanged; anything
 *  else is not a role the chat API has, so the entry is dropped, never
 *  relabelled. */
function chatRole(role: unknown): 'system' | 'user' | 'assistant' | undefined {
  switch (role) {
    case 'developer':
    case 'system':
      return 'system';
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    default:
      return undefined;
  }
}

/** Tools → chat's function array. `custom` becomes a function whose single
 *  `input` string parameter is the freeform grammar's flattened form; the
 *  grammar itself cannot ride a chat request. */
function translateTools(tools: unknown, stats: ResponsesTranslateStats): JsonRecord[] {
  if (tools === undefined || tools === null) {
    return [];
  }
  if (!Array.isArray(tools)) {
    stats.dropped.otherItems += 1;
    return [];
  }
  const forwarded: JsonRecord[] = [];
  for (const tool of tools) {
    if (!isPlainRecord(tool)) {
      stats.dropped.otherItems += 1;
      continue;
    }
    const type = tool.type;
    if (type === 'web_search') {
      stats.dropped.webSearch += 1;
      continue;
    }
    if (type === 'namespace') {
      stats.dropped.namespace += 1;
      continue;
    }
    if (type !== 'function' && type !== 'custom') {
      // `tool_search` and unknown tool types.
      stats.dropped.otherItems += 1;
      continue;
    }
    // One bad entry must not kill a turn: drop it, keep the rest.
    if (typeof tool.name !== 'string' || tool.name === '') {
      stats.dropped.otherItems += 1;
      continue;
    }
    const fn: JsonRecord = { name: tool.name };
    if (typeof tool.description === 'string') {
      fn.description = tool.description;
    }
    if (type === 'function') {
      if (isPlainRecord(tool.parameters)) {
        fn.parameters = tool.parameters;
      }
    } else {
      fn.parameters = {
        type: 'object',
        properties: { input: { type: 'string' } },
        required: ['input'],
        additionalProperties: false,
      };
      stats.customTools.push(tool.name);
    }
    forwarded.push({ type: 'function', function: fn });
    stats.tools += 1;
  }
  return forwarded;
}

function translateToolChoice(choice: unknown, stats: ResponsesTranslateStats): unknown {
  if (typeof choice === 'string') {
    return choice;
  }
  if (
    isPlainRecord(choice) &&
    choice.type === 'function' &&
    typeof choice.name === 'string' &&
    choice.name !== ''
  ) {
    return { type: 'function', function: { name: choice.name } };
  }
  if (choice !== undefined && choice !== null) {
    stats.dropped.choices += 1;
  }
  return undefined;
}

function translateTextFormat(text: unknown, stats: ResponsesTranslateStats): unknown {
  if (text === undefined || text === null) {
    return undefined;
  }
  if (!isPlainRecord(text)) {
    stats.dropped.choices += 1;
    return undefined;
  }
  const format = text.format;
  if (format === undefined || format === null) {
    // Only `text.verbosity` (or nothing): no response_format to send.
    return undefined;
  }
  if (
    isPlainRecord(format) &&
    format.type === 'json_schema' &&
    typeof format.name === 'string' &&
    format.name !== '' &&
    format.schema !== undefined
  ) {
    const jsonSchema: JsonRecord = { name: format.name, schema: format.schema };
    if (typeof format.strict === 'boolean') {
      jsonSchema.strict = format.strict;
    }
    return { type: 'json_schema', json_schema: jsonSchema };
  }
  stats.dropped.choices += 1;
  return undefined;
}

/** Appends one chat tool_call to the message it belongs to: the immediately
 *  preceding assistant message (a `message` item's, or the one a previous
 *  call opened), else a new `{role:'assistant', content:null}` message.
 *  Returns the assistant message now open for further calls. */
function appendToolCall(
  messages: JsonRecord[],
  open: JsonRecord | undefined,
  call: ChatFunctionToolCall,
): JsonRecord {
  const target = open ?? { role: 'assistant', content: null, tool_calls: [] };
  if (open === undefined) {
    messages.push(target);
  }
  const calls = target.tool_calls;
  if (Array.isArray(calls)) {
    calls.push(call);
  } else {
    target.tool_calls = [call];
  }
  return target;
}

/**
 * Translates one Responses request body into one chat-completions JSON body.
 * Throws `MalformedResponsesBodyError` for every body the translation cannot
 * honour (the handler answers 400 locally, no upstream call).
 */
export function translateResponsesRequest(input: Buffer): TranslatedChatRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.toString('utf8'));
  } catch {
    throw new MalformedResponsesBodyError();
  }
  if (!isPlainRecord(parsed)) {
    throw new MalformedResponsesBodyError();
  }

  const model = parsed.model;
  if (typeof model !== 'string' || model === '') {
    throw new MalformedResponsesBodyError();
  }
  // Codex always streams; a non-stream response is a second contract nobody
  // uses (and the SSE translator is the only response path we implement).
  if (parsed.stream !== true) {
    throw new MalformedResponsesBodyError();
  }
  // Stateful continuation cannot be honoured: there is no response store.
  if (parsed.previous_response_id !== undefined && parsed.previous_response_id !== null) {
    throw new MalformedResponsesBodyError();
  }
  const rawInput = parsed.input;
  if (typeof rawInput !== 'string' && !Array.isArray(rawInput)) {
    throw new MalformedResponsesBodyError();
  }

  const stats: ResponsesTranslateStats = {
    inputItems: 1,
    messages: 0,
    toolCalls: 0,
    tools: 0,
    customTools: [],
    dropped: dropped(),
  };

  // Tools first: a `custom_tool_call` input item is only known to be a
  // custom (freeform) call if the request advertised that name as custom.
  const tools = translateTools(parsed.tools, stats);
  const customTools = new Set(stats.customTools);

  const messages: JsonRecord[] = [];
  // The assistant message a following call item may join; `undefined` when
  // the last emitted message is not an assistant message.
  let openAssistant: JsonRecord | undefined;

  const items =
    typeof rawInput === 'string'
      ? [{ type: 'message', role: 'user', content: rawInput }]
      : rawInput;
  stats.inputItems = items.length;
  for (const item of items) {
    if (!isPlainRecord(item)) {
      stats.dropped.otherItems += 1;
      continue;
    }
    const type = item.type;
    if (type === 'message') {
      const role = chatRole(item.role);
      if (role === undefined) {
        stats.dropped.otherItems += 1;
        continue;
      }
      const message: JsonRecord = { role, content: translateContent(item.content, stats) };
      messages.push(message);
      openAssistant = role === 'assistant' ? message : undefined;
      continue;
    }
    if (type === 'function_call' || type === 'custom_tool_call') {
      const callId = item.call_id;
      const name = item.name;
      if (typeof callId !== 'string' || callId === '' || typeof name !== 'string' || name === '') {
        // No id → the tool result could never be matched; no name → not a
        // call the model could have made. Drop it.
        stats.dropped.otherItems += 1;
        continue;
      }
      const call: ChatFunctionToolCall = {
        id: callId,
        type: 'function',
        function: {
          name,
          arguments:
            type === 'function_call'
              ? typeof item.arguments === 'string'
                ? item.arguments
                : ''
              : JSON.stringify({ input: typeof item.input === 'string' ? item.input : '' }),
        },
      };
      openAssistant = appendToolCall(messages, openAssistant, call);
      stats.toolCalls += 1;
      if (
        type === 'custom_tool_call' &&
        customTools.has(name) &&
        !stats.customTools.includes(name)
      ) {
        // A freeform call in the client's history: keep it in the advertised
        // set so the response side emits `custom_tool_call` items for a call
        // the model repeats (it normally is already there from `tools`).
        stats.customTools.push(name);
      }
      continue;
    }
    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      const callId = item.call_id;
      const content = translateToolOutput(item.output, stats);
      if (typeof callId !== 'string' || callId === '' || content === undefined) {
        stats.dropped.otherItems += 1;
        continue;
      }
      messages.push({ role: 'tool', tool_call_id: callId, content });
      openAssistant = undefined;
      continue;
    }
    if (type === 'reasoning') {
      stats.dropped.reasoning += 1;
      continue;
    }
    // `local_shell_call`, `additional_tools`, `agent_message`,
    // `tool_search_call` and anything unknown: no chat representation.
    stats.dropped.otherItems += 1;
  }

  // Tolerated for older clients: one system message ahead of the input.
  if (typeof parsed.instructions === 'string' && parsed.instructions !== '') {
    messages.unshift({ role: 'system', content: parsed.instructions });
  }

  const chat: JsonRecord = {
    model,
    messages,
    stream: true,
    // Usage is what codex records; vLLM supports it and an absent usage
    // chunk is tolerated by the translator.
    stream_options: { include_usage: true },
  };
  if (tools.length > 0) {
    chat.tools = tools;
  }
  const toolChoice = translateToolChoice(parsed.tool_choice, stats);
  if (toolChoice !== undefined) {
    chat.tool_choice = toolChoice;
  }
  if (typeof parsed.parallel_tool_calls === 'boolean') {
    chat.parallel_tool_calls = parsed.parallel_tool_calls;
  }
  if (
    typeof parsed.max_output_tokens === 'number' &&
    Number.isFinite(parsed.max_output_tokens) &&
    parsed.max_output_tokens > 0
  ) {
    chat.max_tokens = parsed.max_output_tokens;
  }
  if (typeof parsed.temperature === 'number' && Number.isFinite(parsed.temperature)) {
    chat.temperature = parsed.temperature;
  }
  if (typeof parsed.top_p === 'number' && Number.isFinite(parsed.top_p)) {
    chat.top_p = parsed.top_p;
  }
  const responseFormat = translateTextFormat(parsed.text, stats);
  if (responseFormat !== undefined) {
    chat.response_format = responseFormat;
  }

  stats.messages = messages.length;
  return { body: JSON.stringify(chat), stats };
}
