// #125 (M19-b) — the chat-completions SSE → Responses SSE translation of the
// translating proxy. The upstream is one fixed chat endpoint
// (`/v1/chat/completions`, `stream:true`); codex 0.172 reads the Responses
// wire API and takes text and tool calls from `response.output_item.done`
// items (`codex-api/src/sse/responses.rs:409-416`), so the translator must
// emit a full, parseable item per call and always terminate the stream with
// `response.completed`/`response.incomplete`/`response.failed` — a stream
// that closes without one is codex's `stream closed before
// response.completed` error, which is exactly the #125 failure mode.
//
// Pure by design: no I/O, no logging. The only time source is `deps.now`
// (response `created_at`) and the only randomness `deps.idFactory`.
//
// Two invariants the server relies on:
// - **Terminal exactly-once.** `push()` that emits a `response.failed` frame
//   (a cap breach or an upstream `error` event) sets the terminal flag, and
//   `fail()` sets it; once set, `finish()`/`fail()` return no frames. A
//   client never sees two terminal events.
// - **No upstream text in an error.** Every failure message is a constant
//   (invariant 3): the translation never relays upstream error text.
//
// Event shapes follow the OpenAI Responses stream codex parses:
// `response.created`, `response.output_item.added`, `response.output_text.delta`,
// `response.function_call_arguments.delta` /
// `response.custom_tool_call_input.delta`, `response.output_item.done` and
// the terminal event. Every frame carries a monotonic `sequence_number` and
// the `event:` name matches its `type` (codex reads only the data JSON; the
// event line is for realism and generic SSE clients).

import { randomUUID } from 'node:crypto';

import { USAGE_MODEL_MAX_LENGTH, type UsageCounts } from '@agents-jukebox/shared';

export interface StreamLimits {
  /** Total assistant text bytes accumulated before the turn is failed. */
  maxTextBytes: number;
  /** Number of tool-call items a turn may carry. */
  maxToolCalls: number;
  /** Total tool-argument bytes accumulated across calls. */
  maxToolArgsBytes: number;
}

export const DEFAULT_STREAM_LIMITS: StreamLimits = {
  maxTextBytes: 4 * 1024 * 1024,
  maxToolCalls: 128,
  maxToolArgsBytes: 1024 * 1024,
};

export type ResponsesFailureCode =
  | 'upstream_error'
  | 'upstream_closed'
  | 'response_too_large'
  | 'upstream_timeout';

// Constant messages only: an upstream message would leak its text to the
// client (invariant 3 / CWE-209).
const FAILURE_MESSAGES: Record<ResponsesFailureCode, string> = {
  upstream_error: 'upstream request failed',
  upstream_closed: 'upstream closed the stream before the response completed',
  response_too_large: 'response exceeded the proxy stream limits',
  upstream_timeout: 'upstream stalled and the proxy gave up',
};

export interface TranslatorDeps {
  /** The `response.id` codex records; the handler generates one per turn. */
  responseId: string;
  /** Names the request advertised as `type:"custom"` (freeform) tools. */
  customTools: ReadonlySet<string>;
  limits?: Partial<StreamLimits>;
  /** Item-id source; default `randomUUID()` with dashes stripped. */
  idFactory?: () => string;
  /** Unix-ms clock for `created_at`; default `Date.now`. */
  now?: () => number;
  model?: string;
  /** #388 — counts-only metering callback, called ONCE per turn (the first
   *  usage frame wins; counts + a model id only). */
  onUsage?: (usage: UsageCounts) => void;
}

export interface PushResult {
  /** Frames produced by this chunk, in order. */
  frames: string[];
  /** True = a `response.failed` frame was emitted; stop reading upstream. */
  terminal: boolean;
}

export interface StreamStats {
  textBytes: number;
  /** Tool-call items emitted (done items). */
  toolCalls: number;
  /** Tool entries the stream ended without a name/id for (never emitted). */
  droppedToolCalls: number;
  /** Skipped frames + dropped tool calls. */
  droppedItems: number;
  /** True when the upstream sent `data: [DONE]`. */
  upstreamDone: boolean;
}

export type FinishStatus = 'completed' | 'incomplete' | 'failed' | 'none';

type JsonRecord = Record<string, unknown>;

interface ToolEntry {
  callId: string | undefined;
  name: string | undefined;
  /** Every argument fragment seen, emitted or still buffered. */
  args: string;
  /** How many bytes of `args` an argument delta already carried. */
  emittedArgs: number;
  emitted: boolean;
  kind: 'function' | 'custom';
  itemId: string | undefined;
  outputIndex: number | undefined;
}

/** A non-null, non-array object — the shape every parsed frame can have. */
function isPlainRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Non-finite/missing token counts become 0: codex requires i64 fields when
 *  a usage object is present at all (#388 shares this with the metering
 *  callback — the same zero-fill, one implementation). */
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** One SSE frame: the `event:` name mirrors the data JSON's `type`, and the
 * data is JSON only (JSON is the escaping, so text containing `\n\ndata:`
 * cannot break framing). */
export function sseFrame(type: string, payload: Record<string, unknown>, seq: number): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq, ...payload })}\n\n`;
}

/** A custom (freeform) call's done item carries the raw `input` string, not
 *  the JSON shim the chat request used; parse it back when it is shaped
 *  `{input: string}`, else keep the raw argument string. */
function customToolInput(args: string): string {
  try {
    const parsed: unknown = JSON.parse(args);
    if (isPlainRecord(parsed) && typeof parsed.input === 'string') {
      return parsed.input;
    }
  } catch {
    // Not JSON: the raw string is the best representation there is.
  }
  return args;
}

export class ChatToResponsesTranslator {
  private readonly responseId: string;
  private readonly customTools: ReadonlySet<string>;
  private readonly limits: StreamLimits;
  private readonly idFactory: () => string;
  private readonly now: () => number;
  private readonly model: string;
  private readonly onUsage: ((usage: UsageCounts) => void) | undefined;
  private readonly decoder = new TextDecoder();

  private seq = 0;
  private createdAt: number | undefined;
  private createdEmitted = false;
  /** A terminal event (completed/incomplete/failed) has been emitted. */
  private terminalEmitted = false;
  /** `finish()` has run; a second call returns nothing. */
  private finished = false;
  /** #388 — the metering callback fired once per turn. */
  private usageReported = false;

  private lineBuffer = '';
  private dataLines: string[] = [];
  private upstreamDone = false;
  private skippedFrames = 0;
  private finishReason: string | undefined;
  private usage: JsonRecord | undefined;

  private text = '';
  private textBytes = 0;
  private textItemId: string | undefined;
  private textOutputIndex: number | undefined;

  /** Emission-order counter: the message item first, then each tool item. */
  private nextOutputIndex = 0;
  private toolCallsEmitted = 0;
  private totalArgsBytes = 0;
  private droppedToolCalls = 0;
  private readonly toolEntries = new Map<number, ToolEntry>();

  constructor(deps: TranslatorDeps) {
    this.responseId = deps.responseId;
    this.customTools = deps.customTools;
    this.limits = { ...DEFAULT_STREAM_LIMITS, ...deps.limits };
    this.idFactory = deps.idFactory ?? (() => randomUUID().replaceAll('-', ''));
    this.now = deps.now ?? (() => Date.now());
    this.model = deps.model ?? '';
    this.onUsage = deps.onUsage;
  }

  /** The `response.created` frame — once, right after the upstream headers. */
  created(): string {
    if (this.createdEmitted || this.terminalEmitted) {
      return '';
    }
    this.createdEmitted = true;
    return this.frame('response.created', {
      response: {
        id: this.responseId,
        object: 'response',
        created_at: this.createdAtSeconds(),
        status: 'in_progress',
        model: this.model,
        output: [],
      },
    });
  }

  /** Feeds one upstream chunk; returns the frames it produced. */
  push(chunk: Buffer): PushResult {
    if (this.terminalEmitted || this.finished) {
      return { frames: [], terminal: this.terminalEmitted };
    }
    const frames: string[] = [];
    this.ingest(this.decoder.decode(chunk, { stream: true }), frames);
    return { frames, terminal: this.terminalEmitted };
  }

  isTerminal(): boolean {
    return this.terminalEmitted;
  }

  /**
   * Ends the turn. Emits the done item(s) and exactly one terminal event
   * (completed/incomplete/failed), unless a terminal was already emitted
   * (`[]`, status `none` — the exactly-once rule).
   */
  finish(): { frames: string[]; status: FinishStatus; stats: StreamStats } {
    if (this.terminalEmitted || this.finished) {
      return { frames: [], status: 'none', stats: this.stats() };
    }
    const frames: string[] = [];
    // A frame whose terminating blank line never arrived is still a frame.
    this.flushPending(frames);
    this.finished = true;
    if (this.terminalEmitted) {
      return { frames, status: 'failed', stats: this.stats() };
    }

    const hasText = this.text !== '';
    const hasTools = this.toolCallsEmitted > 0;
    // An explicit upstream terminator (`[DONE]` or a finish_reason) makes an
    // empty turn a valid empty assistant message; without one, a closed
    // stream with nothing in it is not a turn (#125 review r1 adjudication).
    const terminated = this.upstreamDone || this.finishReason !== undefined;
    if (!hasText && !hasTools && !terminated) {
      this.writeFail('upstream_closed', frames);
      return { frames, status: 'failed', stats: this.stats() };
    }

    const output: JsonRecord[] = [];
    if (hasText || !hasTools) {
      const item = {
        type: 'message',
        id: this.textItemId ?? this.newId('msg_'),
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: this.text, annotations: [] }],
        output_index: this.textOutputIndex ?? 0,
      };
      output.push(item);
      frames.push(
        this.frame('response.output_item.done', {
          item,
          output_index: item.output_index,
        }),
      );
    }

    // Done items in chat index order, never in fragment-arrival order.
    const indices = [...this.toolEntries.keys()].sort((a, b) => a - b);
    for (const index of indices) {
      const entry = this.toolEntries.get(index);
      if (entry === undefined) {
        continue;
      }
      if (!entry.emitted) {
        // A stream that ended without a name (or id) never produced a
        // parseable item — codex would silently discard it, losing the call.
        this.droppedToolCalls += 1;
        continue;
      }
      const item =
        entry.kind === 'custom'
          ? {
              type: 'custom_tool_call',
              id: entry.itemId,
              call_id: entry.callId,
              name: entry.name,
              input: customToolInput(entry.args),
              status: 'completed',
              output_index: entry.outputIndex,
            }
          : {
              type: 'function_call',
              id: entry.itemId,
              call_id: entry.callId,
              name: entry.name,
              arguments: entry.args,
              status: 'completed',
              output_index: entry.outputIndex,
            };
      output.push(item);
      frames.push(
        this.frame('response.output_item.done', { item, output_index: entry.outputIndex }),
      );
    }

    let status: 'completed' | 'incomplete' = 'completed';
    let reason: 'max_output_tokens' | 'content_filter' | undefined;
    if (this.finishReason === 'length') {
      status = 'incomplete';
      reason = 'max_output_tokens';
    } else if (this.finishReason === 'content_filter') {
      status = 'incomplete';
      reason = 'content_filter';
    }
    // No finish_reason and no `[DONE]` still completes when content was seen:
    // the terminal event is the #125 fix, not an upstream courtesy.

    const response: JsonRecord = {
      id: this.responseId,
      object: 'response',
      created_at: this.createdAtSeconds(),
      status,
      model: this.model,
      output,
    };
    if (reason !== undefined) {
      response.incomplete_details = { reason };
    }
    const usage = this.usageObject();
    if (usage !== undefined) {
      response.usage = usage;
    }
    frames.push(
      this.frame(status === 'incomplete' ? 'response.incomplete' : 'response.completed', {
        response,
      }),
    );
    // The turn is over: a later `fail()`/`finish()` must not add a second
    // terminal event.
    this.terminalEmitted = true;
    return { frames, status, stats: this.stats() };
  }

  /**
   * Emits the `response.failed` frame (idempotent). The code is a constant
   * selector only; the optional argument keeps `fail()` callable with no
   * argument from a handler that has nothing more specific to say.
   */
  fail(code: ResponsesFailureCode = 'upstream_error'): string[] {
    if (this.terminalEmitted) {
      return [];
    }
    this.terminalEmitted = true;
    return [this.failedFrame(code)];
  }

  // --- parsing -------------------------------------------------------------

  private ingest(chunk: string, frames: string[]): void {
    this.lineBuffer += chunk;
    let start = 0;
    for (;;) {
      const newline = this.lineBuffer.indexOf('\n', start);
      if (newline === -1) {
        break;
      }
      let line = this.lineBuffer.slice(start, newline);
      start = newline + 1;
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      this.line(line, frames);
    }
    this.lineBuffer = this.lineBuffer.slice(start);
  }

  /** One SSE line: blank ends a frame; `data:` accumulates; everything else
   *  (`event:`, `id:`, `retry:`, `:comment`) is ignored. */
  private line(line: string, frames: string[]): void {
    if (this.terminalEmitted) {
      return;
    }
    if (line === '') {
      this.dispatch(frames);
      return;
    }
    if (!line.startsWith('data:')) {
      return;
    }
    let value = line.slice(5);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    this.dataLines.push(value);
  }

  private dispatch(frames: string[]): void {
    if (this.dataLines.length === 0) {
      return;
    }
    const data = this.dataLines.join('\n');
    this.dataLines.length = 0;
    if (data === '[DONE]') {
      this.upstreamDone = true;
      return;
    }
    if (this.upstreamDone) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      this.skippedFrames += 1;
      return;
    }
    if (!isPlainRecord(parsed)) {
      this.skippedFrames += 1;
      return;
    }
    if (parsed.error !== undefined && parsed.error !== null) {
      // An upstream error event: fail with the constant proxy envelope,
      // never with its text.
      this.writeFail('upstream_error', frames);
      return;
    }
    if (isPlainRecord(parsed.usage)) {
      this.usage = parsed.usage;
      // #388 — one metering callback per turn (the first usage frame wins).
      this.reportUsage(parsed);
    }
    const choices = parsed.choices;
    if (!Array.isArray(choices)) {
      this.skippedFrames += 1;
      return;
    }
    for (const choice of choices) {
      if (!isPlainRecord(choice)) {
        this.skippedFrames += 1;
        continue;
      }
      // The chat request never asks for n>1; a stray extra choice is not
      // merged into the one response item stream.
      if (typeof choice.index === 'number' && choice.index !== 0) {
        this.skippedFrames += 1;
        continue;
      }
      const delta = choice.delta;
      if (isPlainRecord(delta)) {
        this.delta(delta, frames);
      }
      if (this.terminalEmitted) {
        return;
      }
      if (typeof choice.finish_reason === 'string') {
        this.finishReason = choice.finish_reason;
      }
    }
  }

  private delta(delta: JsonRecord, frames: string[]): void {
    const content = delta.content;
    if (typeof content === 'string' && content !== '') {
      this.appendText(content, frames);
      if (this.terminalEmitted) {
        return;
      }
    }
    const toolCalls = delta.tool_calls;
    if (Array.isArray(toolCalls)) {
      for (const fragment of toolCalls) {
        this.appendToolFragment(fragment, frames);
        if (this.terminalEmitted) {
          return;
        }
      }
    }
  }

  private appendText(delta: string, frames: string[]): void {
    if (this.textItemId === undefined) {
      const itemId = this.newId('msg_');
      this.textItemId = itemId;
      this.textOutputIndex = this.nextOutputIndex;
      this.nextOutputIndex += 1;
      frames.push(
        this.frame('response.output_item.added', {
          item: {
            type: 'message',
            id: itemId,
            role: 'assistant',
            status: 'in_progress',
            content: [],
          },
          output_index: this.textOutputIndex,
        }),
      );
    }
    this.text += delta;
    this.textBytes += Buffer.byteLength(delta, 'utf8');
    frames.push(
      this.frame('response.output_text.delta', {
        item_id: this.textItemId,
        output_index: this.textOutputIndex,
        content_index: 0,
        delta,
      }),
    );
    if (this.textBytes > this.limits.maxTextBytes) {
      this.writeFail('response_too_large', frames);
    }
  }

  /** One chat `tool_calls` fragment. The item is emitted on the first
   *  fragment that carries both `id` and `name` (a server may send the name
   *  only in the first fragment); argument fragments before that are
   *  buffered and flushed with the item. */
  private appendToolFragment(fragment: unknown, frames: string[]): void {
    if (!isPlainRecord(fragment)) {
      this.skippedFrames += 1;
      return;
    }
    // OpenAI always sends `index`; a single-call stream that omits it is
    // treated as call 0 rather than losing the call.
    const rawIndex = fragment.index;
    const index =
      typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
    let entry = this.toolEntries.get(index);
    if (entry === undefined) {
      entry = {
        callId: undefined,
        name: undefined,
        args: '',
        emittedArgs: 0,
        emitted: false,
        kind: 'function',
        itemId: undefined,
        outputIndex: undefined,
      };
      this.toolEntries.set(index, entry);
    }
    if (typeof fragment.id === 'string' && fragment.id !== '') {
      entry.callId = fragment.id;
    }
    let appendedBytes = 0;
    const fn = fragment.function;
    if (isPlainRecord(fn)) {
      if (typeof fn.name === 'string' && fn.name !== '') {
        entry.name = fn.name;
      }
      if (typeof fn.arguments === 'string' && fn.arguments !== '') {
        entry.args += fn.arguments;
        appendedBytes = Buffer.byteLength(fn.arguments, 'utf8');
      }
    }
    this.totalArgsBytes += appendedBytes;

    if (!entry.emitted && entry.callId !== undefined && entry.name !== undefined) {
      if (this.toolCallsEmitted >= this.limits.maxToolCalls) {
        this.writeFail('response_too_large', frames);
        return;
      }
      const kind = this.customTools.has(entry.name) ? 'custom' : 'function';
      const itemId = this.newId(kind === 'custom' ? 'ctc_' : 'fc_');
      const outputIndex = this.nextOutputIndex;
      this.nextOutputIndex += 1;
      entry.emitted = true;
      entry.kind = kind;
      entry.itemId = itemId;
      entry.outputIndex = outputIndex;
      this.toolCallsEmitted += 1;
      const item =
        kind === 'custom'
          ? {
              type: 'custom_tool_call',
              id: itemId,
              call_id: entry.callId,
              name: entry.name,
              input: '',
              status: 'in_progress',
              output_index: outputIndex,
            }
          : {
              type: 'function_call',
              id: itemId,
              call_id: entry.callId,
              name: entry.name,
              arguments: '',
              status: 'in_progress',
              output_index: outputIndex,
            };
      frames.push(this.frame('response.output_item.added', { item, output_index: outputIndex }));
      if (entry.args.length > 0) {
        frames.push(this.argsFrame(entry, entry.args));
        entry.emittedArgs = entry.args.length;
      }
    } else if (entry.emitted && appendedBytes > 0) {
      frames.push(this.argsFrame(entry, entry.args.slice(entry.emittedArgs)));
      entry.emittedArgs = entry.args.length;
    }
    if (this.totalArgsBytes > this.limits.maxToolArgsBytes) {
      this.writeFail('response_too_large', frames);
    }
  }

  private argsFrame(entry: ToolEntry, delta: string): string {
    return this.frame(
      entry.kind === 'custom'
        ? 'response.custom_tool_call_input.delta'
        : 'response.function_call_arguments.delta',
      {
        item_id: entry.itemId ?? '',
        output_index: entry.outputIndex ?? 0,
        call_id: entry.callId ?? '',
        delta,
      },
    );
  }

  private flushPending(frames: string[]): void {
    if (this.lineBuffer.length > 0) {
      let line = this.lineBuffer;
      this.lineBuffer = '';
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      this.line(line, frames);
    }
    if (this.dataLines.length > 0) {
      this.dispatch(frames);
    }
  }

  private writeFail(code: ResponsesFailureCode, frames: string[]): void {
    if (this.terminalEmitted) {
      return;
    }
    this.terminalEmitted = true;
    frames.push(this.failedFrame(code));
  }

  private failedFrame(code: ResponsesFailureCode): string {
    return this.frame('response.failed', {
      response: {
        id: this.responseId,
        object: 'response',
        created_at: this.createdAtSeconds(),
        status: 'failed',
        model: this.model,
        output: [],
        error: { code, message: FAILURE_MESSAGES[code] },
      },
    });
  }

  // --- helpers -------------------------------------------------------------

  private frame(type: string, payload: JsonRecord): string {
    const seq = this.seq;
    this.seq += 1;
    return sseFrame(type, payload, seq);
  }

  private newId(prefix: string): string {
    return `${prefix}${this.idFactory()}`;
  }

  private createdAtSeconds(): number {
    this.createdAt ??= Math.floor(this.now() / 1000);
    return this.createdAt;
  }

  private usageObject(): JsonRecord | undefined {
    const usage = this.usage;
    if (usage === undefined) {
      return undefined;
    }
    // Non-finite/missing counts become 0: codex requires i64 fields when a
    // usage object is present at all.
    const promptTokens = tokenCount(usage.prompt_tokens);
    const completionTokens = tokenCount(usage.completion_tokens);
    const details = isPlainRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
    return {
      input_tokens: promptTokens,
      input_tokens_details: { cached_tokens: tokenCount(details.cached_tokens) },
      output_tokens: completionTokens,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens:
        typeof usage.total_tokens === 'number'
          ? tokenCount(usage.total_tokens)
          : promptTokens + completionTokens,
    };
  }

  private stats(): StreamStats {
    return {
      textBytes: this.textBytes,
      toolCalls: this.toolCallsEmitted,
      droppedToolCalls: this.droppedToolCalls,
      droppedItems: this.skippedFrames + this.droppedToolCalls,
      upstreamDone: this.upstreamDone,
    };
  }

  /** #388 — the turn's counts, reported ONCE (first usage frame wins; chat
   *  `stream_options.include_usage` sends exactly one). Counts and a model id
   *  only (invariant 9); the `response.completed` usage object is unchanged. */
  private reportUsage(parsed: JsonRecord): void {
    if (this.usageReported || this.onUsage === undefined || !isPlainRecord(this.usage)) {
      return;
    }
    this.usageReported = true;
    const input = tokenCount(this.usage.prompt_tokens);
    const output = tokenCount(this.usage.completion_tokens);
    const totalTokens =
      typeof this.usage.total_tokens === 'number'
        ? tokenCount(this.usage.total_tokens)
        : input + output;
    const model =
      typeof parsed.model === 'string' && parsed.model !== '' ? parsed.model : 'unknown';
    this.onUsage({
      model: model.slice(0, USAGE_MODEL_MAX_LENGTH),
      inputTokens: input,
      outputTokens: output,
      totalTokens,
    });
  }
}
