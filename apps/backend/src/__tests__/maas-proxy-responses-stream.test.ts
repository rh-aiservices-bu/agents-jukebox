// #125 (M19-b) — the chat-completions SSE → Responses SSE translator. The
// tests drive real byte streams (chunk boundaries, CRLF, split UTF-8) and
// assert parsed frames: codex reads the data JSON only, but the event name
// and every field it parses must be exact.

import type { UsageCounts } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import {
  ChatToResponsesTranslator,
  type StreamStats,
  type TranslatorDeps,
} from '../maas-proxy/responses-stream.js';

interface ParsedFrame {
  event: string;
  data: Record<string, unknown>;
}

function parseFrame(frame: string): ParsedFrame {
  const lines = frame.split('\n');
  return {
    event: (lines[0] ?? '').replace(/^event: /, ''),
    data: JSON.parse((lines[1] ?? '').replace(/^data: /, '')) as Record<string, unknown>,
  };
}

function parseFrames(frames: string[]): ParsedFrame[] {
  return frames.map(parseFrame);
}

function chatChunk(payload: unknown): Buffer {
  return Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, 'utf8');
}

function textChunk(text: string): Buffer {
  return chatChunk({ choices: [{ index: 0, delta: { content: text } }] });
}

let idCounter = 0;

function makeTranslator(overrides: Partial<TranslatorDeps> = {}): ChatToResponsesTranslator {
  idCounter = 0;
  return new ChatToResponsesTranslator({
    responseId: 'resp_test',
    customTools: new Set<string>(),
    idFactory: () => `id${idCounter++}`,
    now: () => 1_700_000_000_000,
    model: 'gemma',
    ...overrides,
  });
}

function stats(finished: { stats: StreamStats }): StreamStats {
  return finished.stats;
}

describe('ChatToResponsesTranslator', () => {
  it('emits the text frame sequence with monotonic sequence numbers', () => {
    const translator = makeTranslator();
    const created = translator.created();
    expect(created).toContain('event: response.created\n');
    expect(parseFrame(created)).toStrictEqual({
      event: 'response.created',
      data: {
        type: 'response.created',
        sequence_number: 0,
        response: {
          id: 'resp_test',
          object: 'response',
          created_at: 1_700_000_000,
          status: 'in_progress',
          model: 'gemma',
          output: [],
        },
      },
    });

    const first = translator.push(textChunk('Hel'));
    expect(parseFrames(first.frames)).toStrictEqual([
      {
        event: 'response.output_item.added',
        data: {
          type: 'response.output_item.added',
          sequence_number: 1,
          item: {
            type: 'message',
            id: 'msg_id0',
            role: 'assistant',
            status: 'in_progress',
            content: [],
          },
          output_index: 0,
        },
      },
      {
        event: 'response.output_text.delta',
        data: {
          type: 'response.output_text.delta',
          sequence_number: 2,
          item_id: 'msg_id0',
          output_index: 0,
          content_index: 0,
          delta: 'Hel',
        },
      },
    ]);

    const second = translator.push(
      chatChunk({ choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: 'stop' }] }),
    );
    expect(parseFrames(second.frames).map((frame) => frame.data.sequence_number)).toStrictEqual([
      3,
    ]);

    const finished = translator.finish();
    const frames = parseFrames(finished.frames);
    expect(frames.map((frame) => frame.event)).toStrictEqual([
      'response.output_item.done',
      'response.completed',
    ]);
    expect(frames.map((frame) => frame.data.sequence_number)).toStrictEqual([4, 5]);
    const doneItem = {
      type: 'message',
      id: 'msg_id0',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Hello', annotations: [] }],
      output_index: 0,
    };
    expect(frames[0]?.data).toStrictEqual({
      type: 'response.output_item.done',
      sequence_number: 4,
      item: doneItem,
      output_index: 0,
    });
    expect(frames[1]?.data).toStrictEqual({
      type: 'response.completed',
      sequence_number: 5,
      response: {
        id: 'resp_test',
        object: 'response',
        created_at: 1_700_000_000,
        status: 'completed',
        model: 'gemma',
        output: [doneItem],
      },
    });
    expect(finished.status).toBe('completed');
    expect(stats(finished).textBytes).toBe(5);
    // Every event: name matches its data type.
    for (const frame of [...parseFrames([created]), ...parseFrames(first.frames), ...frames]) {
      expect(frame.data.type).toBe(frame.event);
    }
    // created() is once.
    expect(translator.created()).toBe('');
  });

  it('buffers a tool fragment until id and name are both known', () => {
    const translator = makeTranslator();
    translator.created();

    const early = translator.push(
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: 'call_1', function: { arguments: '{"cm' } }],
            },
          },
        ],
      }),
    );
    expect(early.frames).toStrictEqual([]);
    expect(early.terminal).toBe(false);

    const named = translator.push(
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { name: 'exec', arguments: 'd":"ls"}' } }],
            },
          },
        ],
      }),
    );
    const frames = parseFrames(named.frames);
    expect(frames.map((frame) => frame.event)).toStrictEqual([
      'response.output_item.added',
      'response.function_call_arguments.delta',
    ]);
    expect(frames[0]?.data).toStrictEqual({
      type: 'response.output_item.added',
      sequence_number: 1,
      item: {
        type: 'function_call',
        id: 'fc_id0',
        call_id: 'call_1',
        name: 'exec',
        arguments: '',
        status: 'in_progress',
        output_index: 0,
      },
      output_index: 0,
    });
    // The buffered argument fragment is flushed as one delta with the item.
    expect(frames[1]?.data).toStrictEqual({
      type: 'response.function_call_arguments.delta',
      sequence_number: 2,
      item_id: 'fc_id0',
      output_index: 0,
      call_id: 'call_1',
      delta: '{"cmd":"ls"}',
    });

    const finished = translator.finish();
    const done = parseFrames(finished.frames);
    expect(done[0]?.data).toStrictEqual({
      type: 'response.output_item.done',
      sequence_number: 3,
      item: {
        type: 'function_call',
        id: 'fc_id0',
        call_id: 'call_1',
        name: 'exec',
        arguments: '{"cmd":"ls"}',
        status: 'completed',
        output_index: 0,
      },
      output_index: 0,
    });
    expect(finished.status).toBe('completed');
    expect(stats(finished).toolCalls).toBe(1);
  });

  it('emits done items in chat index order while output_index follows emission order', () => {
    const translator = makeTranslator();
    translator.created();
    const order: Array<[number, string]> = [
      [1, 'one'],
      [0, 'zero'],
      [2, 'two'],
    ];
    for (const [index, name] of order) {
      translator.push(
        chatChunk({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index, id: `call_${name}`, function: { name, arguments: '{}' } }],
              },
            },
          ],
        }),
      );
    }
    const finished = translator.finish();
    const doneData = parseFrames(finished.frames)
      .filter((frame) => frame.event === 'response.output_item.done')
      .map((frame) => frame.data);
    expect(doneData).toMatchObject([
      { item: { name: 'zero' }, output_index: 1 },
      { item: { name: 'one' }, output_index: 0 },
      { item: { name: 'two' }, output_index: 2 },
    ]);
    expect(stats(finished).toolCalls).toBe(3);
  });

  it('emits a message item first and tool items after it', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(textChunk('checking'));
    translator.push(
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: 'call_1', function: { name: 'exec', arguments: '{}' } }],
            },
          },
        ],
      }),
    );
    const finished = translator.finish();
    const terminal = parseFrames(finished.frames).find(
      (frame) => frame.event === 'response.completed',
    );
    expect(terminal?.data).toMatchObject({
      response: {
        output: [
          { type: 'message', output_index: 0 },
          { type: 'function_call', output_index: 1 },
        ],
      },
    });
  });

  it('translates a custom call item with the parsed input, and raw arguments as fallback', () => {
    const translator = makeTranslator({ customTools: new Set(['apply_patch']) });
    translator.created();
    const pushed = translator.push(
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_a',
                  function: { name: 'apply_patch', arguments: '{"input":"*** Begin"}' },
                },
                { index: 1, id: 'call_b', function: { name: 'apply_patch', arguments: 'raw' } },
              ],
            },
          },
        ],
      }),
    );
    // The argument delta event is the custom one, not
    // `response.function_call_arguments.delta`.
    expect(pushed.frames).toContainEqual(
      expect.stringContaining('event: response.custom_tool_call_input.delta'),
    );
    const finished = translator.finish();
    const customData = parseFrames(finished.frames)
      .filter((frame) => frame.event === 'response.output_item.done')
      .map((frame) => frame.data);
    expect(customData).toMatchObject([
      { item: { type: 'custom_tool_call', input: '*** Begin' } },
      { item: { type: 'custom_tool_call', input: 'raw' } },
    ]);
  });

  it('drops and counts a tool entry whose stream never carried a name', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(
      chatChunk({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'call_x', function: { arguments: '{}' } }] },
          },
        ],
      }),
    );
    translator.push(
      chatChunk({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }),
    );
    const finished = translator.finish();
    expect(stats(finished).toolCalls).toBe(0);
    expect(stats(finished).droppedToolCalls).toBe(1);
    expect(stats(finished).droppedItems).toBe(1);
    const frames = parseFrames(finished.frames);
    expect(frames.map((frame) => frame.event)).toStrictEqual([
      'response.output_item.done',
      'response.completed',
    ]);
    expect(frames[0]?.data.item).toMatchObject({ type: 'message' });
  });

  it.each([
    ['tool_calls', 'completed', 'response.completed'],
    ['stop', 'completed', 'response.completed'],
  ])('finish_reason %s ends completed', (reason, status, event) => {
    const translator = makeTranslator();
    translator.created();
    translator.push(
      chatChunk({ choices: [{ index: 0, delta: { content: 'x' }, finish_reason: reason }] }),
    );
    const finished = translator.finish();
    expect(finished.status).toBe(status);
    expect(parseFrames(finished.frames).at(-1)?.event).toBe(event);
  });

  it('finish_reason length ends incomplete with max_output_tokens', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(
      chatChunk({ choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'length' }] }),
    );
    const finished = translator.finish();
    expect(finished.status).toBe('incomplete');
    const terminal = parseFrames(finished.frames).at(-1);
    expect(terminal?.event).toBe('response.incomplete');
    expect(terminal?.data).toMatchObject({
      response: { incomplete_details: { reason: 'max_output_tokens' } },
    });
  });

  it('finish_reason content_filter ends incomplete with content_filter', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(
      chatChunk({
        choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'content_filter' }],
      }),
    );
    const finished = translator.finish();
    expect(finished.status).toBe('incomplete');
    const terminal = parseFrames(finished.frames).at(-1);
    expect(terminal?.data).toMatchObject({
      response: { incomplete_details: { reason: 'content_filter' } },
    });
  });

  it('completes a stream that ends with no finish_reason and no [DONE] (#125)', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(textChunk('partial'));
    const finished = translator.finish();
    const frames = parseFrames(finished.frames);
    expect(frames.map((frame) => frame.event)).toStrictEqual([
      'response.output_item.done',
      'response.completed',
    ]);
    expect(frames[1]?.data).toMatchObject({ response: { status: 'completed' } });
    expect(stats(finished).upstreamDone).toBe(false);
  });

  it('flushes a last frame whose blank line never arrived', () => {
    const translator = makeTranslator();
    translator.created();
    const frame = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'tail' } }] })}`;
    translator.push(Buffer.from(frame, 'utf8'));
    const finished = translator.finish();
    expect(stats(finished).textBytes).toBe(4);
    expect(parseFrames(finished.frames).at(-1)?.event).toBe('response.completed');
  });

  it('maps usage and records [DONE] when the usage chunk has empty choices', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(textChunk('x'));
    const usage = translator.push(
      chatChunk({
        choices: [],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          prompt_tokens_details: { cached_tokens: 3 },
        },
      }),
    );
    expect(usage.frames).toStrictEqual([]);
    translator.push(Buffer.from('data: [DONE]\n\n', 'utf8'));
    const finished = translator.finish();
    expect(stats(finished).upstreamDone).toBe(true);
    expect(parseFrames(finished.frames).at(-1)?.data).toMatchObject({
      response: {
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 3 },
          output_tokens: 5,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 15,
        },
      },
    });
  });

  it('omits usage when the upstream sent none', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(textChunk('x'));
    expect(parseFrames(translator.finish().frames).at(-1)?.data).not.toHaveProperty(
      'response.usage',
    );
  });

  it('reports usage exactly once per turn through onUsage (first frame wins)', () => {
    const reported: UsageCounts[] = [];
    const translator = makeTranslator({ onUsage: (usage) => reported.push(usage) });
    translator.created();
    translator.push(textChunk('x'));
    translator.push(
      chatChunk({
        model: 'gemma',
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
    translator.push(
      chatChunk({
        model: 'gemma',
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 },
      }),
    );
    const finished = translator.finish();
    expect(reported).toEqual([
      { model: 'gemma', inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    ]);
    // The emitted response keeps today's last-seen usage object.
    expect(parseFrames(finished.frames).at(-1)?.data).toMatchObject({
      response: { usage: { input_tokens: 10, output_tokens: 7, total_tokens: 17 } },
    });
  });

  it('bounds onUsage counts to safe integers the ingest route accepts', () => {
    const reported: UsageCounts[] = [];
    const translator = makeTranslator({ onUsage: (usage) => reported.push(usage) });
    translator.created();
    translator.push(textChunk('x'));
    translator.push(
      chatChunk({
        model: 'gemma',
        choices: [],
        usage: { prompt_tokens: 1e21, completion_tokens: 1e21 },
      }),
    );
    translator.finish();
    expect(reported).toEqual([
      {
        model: 'gemma',
        inputTokens: Number.MAX_SAFE_INTEGER,
        outputTokens: Number.MAX_SAFE_INTEGER,
        totalTokens: Number.MAX_SAFE_INTEGER,
      },
    ]);
  });

  it('parses CRLF frames', () => {
    const translator = makeTranslator();
    translator.created();
    const line = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'crlf' } }] })}\r\n\r\n`;
    translator.push(Buffer.from(line, 'utf8'));
    const finished = translator.finish();
    expect(stats(finished).textBytes).toBe(4);
  });

  it('reassembles a JSON line split across two chunks', () => {
    const translator = makeTranslator();
    translator.created();
    const payload = JSON.stringify({ choices: [{ index: 0, delta: { content: 'split' } }] });
    const whole = `data: ${payload}\n\n`;
    const cut = whole.indexOf(payload) + 10;
    translator.push(Buffer.from(whole.slice(0, cut), 'utf8'));
    translator.push(Buffer.from(whole.slice(cut), 'utf8'));
    expect(stats(translator.finish()).textBytes).toBe(5);
  });

  it('reassembles a UTF-8 character split across two chunks', () => {
    const translator = makeTranslator();
    translator.created();
    const whole = Buffer.from(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'é' } }] })}\n\n`,
      'utf8',
    );
    const bytes = [...whole];
    const cut = bytes.indexOf(0xc3) + 1;
    translator.push(Buffer.from(bytes.slice(0, cut)));
    const rest = translator.push(Buffer.from(bytes.slice(cut)));
    const deltas = parseFrames(rest.frames).filter(
      (frame) => frame.event === 'response.output_text.delta',
    );
    expect(deltas.map((frame) => frame.data.delta)).toStrictEqual(['é']);
    expect(stats(translator.finish()).textBytes).toBe(2);
  });

  it('ignores an unknown event name and counts a missing choices array', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(Buffer.from('event: response.foo\ndata: {}\n\n', 'utf8'));
    translator.push(textChunk('x'));
    const finished = translator.finish();
    expect(stats(finished).droppedItems).toBe(1);
    expect(parseFrames(finished.frames).at(-1)?.event).toBe('response.completed');
  });

  it('counts malformed JSON without throwing', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(Buffer.from('data: {not json\n\n', 'utf8'));
    translator.push(textChunk('x'));
    const finished = translator.finish();
    expect(stats(finished).droppedItems).toBe(1);
  });

  it('fails with response_too_large when the text cap is exceeded — once', () => {
    const translator = makeTranslator({ limits: { maxTextBytes: 4 } });
    translator.created();
    const pushed = translator.push(textChunk('hello'));
    expect(pushed.terminal).toBe(true);
    const frames = parseFrames(pushed.frames);
    expect(frames.map((frame) => frame.event)).toStrictEqual([
      'response.output_item.added',
      'response.output_text.delta',
      'response.failed',
    ]);
    expect(frames[2]?.data).toMatchObject({
      response: {
        error: {
          code: 'response_too_large',
          message: 'response exceeded the proxy stream limits',
        },
      },
    });
    // Exactly one terminal: finish has nothing left to say.
    const finished = translator.finish();
    expect(finished.frames).toStrictEqual([]);
    expect(finished.status).toBe('none');
    // A later push does not resurrect the stream.
    expect(translator.push(textChunk('more'))).toStrictEqual({ frames: [], terminal: true });
  });

  it('fails with response_too_large above the tool-call cap', () => {
    const translator = makeTranslator({ limits: { maxToolCalls: 1 } });
    translator.created();
    translator.push(
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: 'c1', function: { name: 'a', arguments: '{}' } }],
            },
          },
        ],
      }),
    );
    const second = translator.push(
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 1, id: 'c2', function: { name: 'b', arguments: '{}' } }],
            },
          },
        ],
      }),
    );
    expect(second.terminal).toBe(true);
    expect(parseFrames(second.frames).at(-1)?.event).toBe('response.failed');
    expect(translator.finish().frames).toStrictEqual([]);
  });

  it('fails with response_too_large above the tool-argument cap', () => {
    const translator = makeTranslator({ limits: { maxToolArgsBytes: 4 } });
    translator.created();
    const pushed = translator.push(
      chatChunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: 'c1', function: { name: 'a', arguments: '12345' } }],
            },
          },
        ],
      }),
    );
    expect(pushed.terminal).toBe(true);
    expect(parseFrames(pushed.frames).at(-1)?.event).toBe('response.failed');
    expect(translator.finish().frames).toStrictEqual([]);
  });

  it('a completed turn is terminal too: no later fail() or finish() frame', () => {
    const translator = makeTranslator();
    translator.created();
    translator.push(textChunk('hi'));
    const finished = translator.finish();
    expect(finished.status).toBe('completed');
    expect(translator.isTerminal()).toBe(true);
    expect(translator.fail()).toStrictEqual([]);
    const again = translator.finish();
    expect(again.frames).toStrictEqual([]);
    expect(again.status).toBe('none');
  });

  it('fail() is idempotent and finish() never emits a second terminal', () => {
    const translator = makeTranslator();
    translator.created();
    const first = translator.fail('upstream_error');
    expect(first).toHaveLength(1);
    const failed = parseFrame(first[0] ?? '');
    expect(failed.data.sequence_number).toBe(1);
    expect(failed.data).toMatchObject({
      response: {
        status: 'failed',
        error: { code: 'upstream_error', message: 'upstream request failed' },
      },
    });
    expect(translator.isTerminal()).toBe(true);
    expect(translator.fail()).toStrictEqual([]);
    expect(translator.fail('response_too_large')).toStrictEqual([]);
    const finished = translator.finish();
    expect(finished.frames).toStrictEqual([]);
    expect(finished.status).toBe('none');
  });

  it('fails a stream that closed with no content at all', () => {
    const translator = makeTranslator();
    translator.created();
    const finished = translator.finish();
    const frames = parseFrames(finished.frames);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.event).toBe('response.failed');
    expect(frames[0]?.data).toMatchObject({
      response: {
        error: {
          code: 'upstream_closed',
          message: 'upstream closed the stream before the response completed',
        },
      },
    });
    expect(finished.status).toBe('failed');
  });

  it('completes an empty turn the upstream explicitly terminated (#125 adjudication)', () => {
    // An explicit terminator makes an empty assistant turn valid: completed,
    // with one empty message item — the no-terminator case above still fails.
    const terminators = [
      'data: [DONE]\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    ];
    for (const terminator of terminators) {
      const translator = makeTranslator();
      translator.created();
      translator.push(Buffer.from(terminator, 'utf8'));
      const finished = translator.finish();
      const frames = parseFrames(finished.frames);
      expect(frames.map((frame) => frame.event)).toStrictEqual([
        'response.output_item.done',
        'response.completed',
      ]);
      expect(frames[0]?.data).toMatchObject({
        item: {
          type: 'message',
          id: 'msg_id0',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: '', annotations: [] }],
          output_index: 0,
        },
      });
      expect(frames[1]?.data).toMatchObject({
        response: {
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: '', annotations: [] }],
              output_index: 0,
            },
          ],
        },
      });
      expect(finished.status).toBe('completed');
    }
  });

  it('never relays upstream error text', () => {
    const translator = makeTranslator();
    translator.created();
    const pushed = translator.push(
      chatChunk({ error: { code: 'secret_code', message: 'SECRET-MARKER' } }),
    );
    expect(pushed.terminal).toBe(true);
    const text = JSON.stringify(pushed.frames);
    expect(text).not.toContain('SECRET-MARKER');
    expect(text).not.toContain('secret_code');
    expect(parseFrames(pushed.frames)[0]?.event).toBe('response.failed');
    expect(translator.finish().frames).toStrictEqual([]);
  });
});
