// #125 (M19-b) — the Responses → chat-completions request translation.
// Every row of the wire contract is asserted on the parsed chat body (never
// on string shapes): the proxy's job is the JSON it sends upstream.

import { describe, expect, it } from 'vitest';

import type { ResponsesTranslateStats } from '../maas-proxy/responses-request.js';
import {
  MalformedResponsesBodyError,
  translateResponsesRequest,
} from '../maas-proxy/responses-request.js';

interface Translated {
  chat: Record<string, unknown>;
  stats: ResponsesTranslateStats;
}

function translate(body: unknown): Translated {
  const result = translateResponsesRequest(Buffer.from(JSON.stringify(body), 'utf8'));
  return { chat: JSON.parse(result.body) as Record<string, unknown>, stats: result.stats };
}

/** The minimal valid Responses request codex 0.172 sends. */
function request(input: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: 'gemma', stream: true, input, ...extra };
}

describe('translateResponsesRequest', () => {
  it('maps a developer message to a system message and joins text parts', () => {
    const translated = translate(
      request([
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'be brief' }] },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'hi' },
            { type: 'input_text', text: ' there' },
          ],
        },
      ]),
    );
    expect(translated.chat.messages).toStrictEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi there' },
    ]);
    expect(translated.stats.messages).toBe(2);
    expect(translated.stats.inputItems).toBe(2);
  });

  it('keeps assistant output_text as a plain string when no image rides with it', () => {
    const translated = translate(
      request([
        { type: 'message', role: 'user', content: 'q' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
      ]),
    );
    expect(translated.chat.messages).toStrictEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'done' },
    ]);
  });

  it('coalesces consecutive call items into the immediately preceding assistant message', () => {
    const translated = translate(
      request([
        { type: 'message', role: 'user', content: 'go' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'checking' }],
        },
        { type: 'function_call', name: 'exec', arguments: '{"cmd":"ls"}', call_id: 'call_1' },
        { type: 'function_call', name: 'exec', arguments: '{"cmd":"pwd"}', call_id: 'call_2' },
      ]),
    );
    expect(translated.chat.messages).toStrictEqual([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: 'checking',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'exec', arguments: '{"cmd":"ls"}' } },
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'exec', arguments: '{"cmd":"pwd"}' },
          },
        ],
      },
    ]);
    expect(translated.stats.toolCalls).toBe(2);
  });

  it('opens a new assistant message for a call with no preceding assistant message', () => {
    const translated = translate(
      request([{ type: 'function_call', name: 'exec', arguments: '{}', call_id: 'call_1' }]),
    );
    expect(translated.chat.messages).toStrictEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'exec', arguments: '{}' } },
        ],
      },
    ]);
  });

  it('maps a string tool output to a tool message', () => {
    const translated = translate(
      request([
        { type: 'function_call', name: 'exec', arguments: '{}', call_id: 'call_1' },
        { type: 'function_call_output', call_id: 'call_1', output: 'file.txt' },
      ]),
    );
    expect(translated.chat.messages).toStrictEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'exec', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'file.txt' },
    ]);
  });

  it('joins text parts of a content-item tool output with newlines and drops images', () => {
    const translated = translate(
      request([
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: [
            { type: 'input_text', text: 'a' },
            { type: 'input_image', image_url: 'data:image/png;base64,x' },
            { type: 'input_text', text: 'b' },
          ],
        },
      ]),
    );
    expect(translated.chat.messages).toStrictEqual([
      { role: 'tool', tool_call_id: 'call_1', content: 'a\nb' },
    ]);
    expect(translated.stats.dropped.images).toBe(1);
  });

  it('translates a custom (freeform) call and its output', () => {
    const translated = translate(
      request(
        [
          { type: 'custom_tool_call', call_id: 'call_1', name: 'apply_patch', input: '*** Begin' },
          { type: 'custom_tool_call_output', call_id: 'call_1', output: 'applied' },
        ],
        {
          tools: [
            {
              type: 'custom',
              name: 'apply_patch',
              description: 'patch',
              format: { type: 'grammar' },
            },
          ],
        },
      ),
    );
    expect(translated.chat.messages).toStrictEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'apply_patch', arguments: '{"input":"*** Begin"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'applied' },
    ]);
    expect(translated.stats.customTools).toStrictEqual(['apply_patch']);
  });

  it('drops reasoning items and counts them', () => {
    const translated = translate(
      request([
        { type: 'message', role: 'user', content: 'q' },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] },
      ]),
    );
    expect(translated.chat.messages).toHaveLength(1);
    expect(translated.stats.dropped.reasoning).toBe(1);
  });

  it('sends a representable input_image as a chat content-part array', () => {
    const translated = translate(
      request([
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'look' },
            { type: 'input_image', image_url: 'data:image/png;base64,x', detail: 'high' },
          ],
        },
      ]),
    );
    expect(translated.chat.messages).toStrictEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,x', detail: 'high' } },
        ],
      },
    ]);
    expect(translated.stats.dropped.images).toBe(0);
  });

  it('drops an input_image that carries only a file_id', () => {
    const translated = translate(
      request([
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'look' },
            { type: 'input_image', file_id: 'file-1' },
          ],
        },
      ]),
    );
    expect(translated.chat.messages).toStrictEqual([{ role: 'user', content: 'look' }]);
    expect(translated.stats.dropped.images).toBe(1);
  });

  it('drops an unknown role instead of relabelling it', () => {
    const translated = translate(
      request([
        { type: 'message', role: 'tool', content: 'nope' },
        { type: 'message', role: 'user', content: 'yes' },
      ]),
    );
    expect(translated.chat.messages).toStrictEqual([{ role: 'user', content: 'yes' }]);
    expect(translated.stats.dropped.otherItems).toBe(1);
  });

  it('accepts the string input form', () => {
    const translated = translate(request('hello'));
    expect(translated.chat.messages).toStrictEqual([{ role: 'user', content: 'hello' }]);
    expect(translated.stats.inputItems).toBe(1);
  });

  it('prepends a tolerated instructions string as one system message', () => {
    const translated = translate({
      model: 'm',
      stream: true,
      input: 'q',
      instructions: 'be terse',
    });
    expect(translated.chat.messages).toStrictEqual([
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'q' },
    ]);
    expect(translated.stats.messages).toBe(2);
  });

  it('forwards an empty instructions string nowhere', () => {
    const translated = translate({ model: 'm', stream: true, input: 'q', instructions: '' });
    expect(translated.chat.messages).toStrictEqual([{ role: 'user', content: 'q' }]);
  });

  // --- tools ---------------------------------------------------------------

  it('passes a function tool through without strict', () => {
    const translated = translate(
      request('q', {
        tools: [
          {
            type: 'function',
            name: 'exec',
            description: 'run a command',
            parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
            strict: false,
          },
        ],
      }),
    );
    expect(translated.chat.tools).toStrictEqual([
      {
        type: 'function',
        function: {
          name: 'exec',
          description: 'run a command',
          parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
        },
      },
    ]);
    expect(translated.stats.tools).toBe(1);
    expect(translated.stats.customTools).toStrictEqual([]);
  });

  it('turns a custom tool into a function with one input string parameter', () => {
    const translated = translate(
      request('q', {
        tools: [
          {
            type: 'custom',
            name: 'apply_patch',
            description: 'patch',
            format: { type: 'grammar' },
          },
        ],
      }),
    );
    expect(translated.chat.tools).toStrictEqual([
      {
        type: 'function',
        function: {
          name: 'apply_patch',
          description: 'patch',
          parameters: {
            type: 'object',
            properties: { input: { type: 'string' } },
            required: ['input'],
            additionalProperties: false,
          },
        },
      },
    ]);
    expect(translated.stats.customTools).toStrictEqual(['apply_patch']);
  });

  it('drops web_search, namespace and malformed tools while keeping the good ones', () => {
    const translated = translate(
      request('q', {
        tools: [
          { type: 'web_search' },
          { type: 'namespace', name: 'mcp' },
          'not-a-tool',
          { type: 'function' },
          { type: 'function', name: 'ok', parameters: { type: 'object' } },
        ],
      }),
    );
    expect(translated.chat.tools).toStrictEqual([
      { type: 'function', function: { name: 'ok', parameters: { type: 'object' } } },
    ]);
    expect(translated.stats.tools).toBe(1);
    expect(translated.stats.dropped.webSearch).toBe(1);
    expect(translated.stats.dropped.namespace).toBe(1);
    expect(translated.stats.dropped.otherItems).toBe(2);
  });

  // --- selections ----------------------------------------------------------

  it('copies a string tool_choice and converts the function form', () => {
    expect(translate(request('q', { tool_choice: 'auto' })).chat.tool_choice).toBe('auto');
    expect(
      translate(request('q', { tool_choice: { type: 'function', name: 'exec' } })).chat.tool_choice,
    ).toStrictEqual({ type: 'function', function: { name: 'exec' } });
  });

  it('omits an unsupported tool_choice and counts it', () => {
    const translated = translate(request('q', { tool_choice: { type: 'required' } }));
    expect('tool_choice' in translated.chat).toBe(false);
    expect(translated.stats.dropped.choices).toBe(1);
  });

  it('copies parallel_tool_calls, max_output_tokens, temperature and top_p', () => {
    const translated = translate(
      request('q', {
        parallel_tool_calls: true,
        max_output_tokens: 256,
        temperature: 0.2,
        top_p: 0.9,
      }),
    );
    expect(translated.chat.parallel_tool_calls).toBe(true);
    expect(translated.chat.max_tokens).toBe(256);
    expect(translated.chat.temperature).toBe(0.2);
    expect(translated.chat.top_p).toBe(0.9);
  });

  it('omits a non-positive max_output_tokens', () => {
    const translated = translate(request('q', { max_output_tokens: 0 }));
    expect('max_tokens' in translated.chat).toBe(false);
  });

  it('maps text.format json_schema to response_format', () => {
    const translated = translate(
      request('q', {
        text: {
          format: { type: 'json_schema', name: 'out', schema: { type: 'object' }, strict: true },
        },
      }),
    );
    expect(translated.chat.response_format).toStrictEqual({
      type: 'json_schema',
      json_schema: { name: 'out', schema: { type: 'object' }, strict: true },
    });
  });

  it('omits an unsupported text.format and counts the choice', () => {
    const translated = translate(request('q', { text: { format: { type: 'text' } } }));
    expect('response_format' in translated.chat).toBe(false);
    expect(translated.stats.dropped.choices).toBe(1);
  });

  // --- the fixed envelope --------------------------------------------------

  it('always streams with usage and forwards nothing else', () => {
    const translated = translate({
      model: 'm',
      stream: true,
      input: 'q',
      store: true,
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'high' },
      prompt_cache_key: 'k',
      prompt_cache_options: { ttl: '1h' },
      client_metadata: { a: 'b' },
      service_tier: 'auto',
      stream_options: { include_usage: false },
      access_programs: [],
      request_country: 'US',
      unknown_key: 1,
      tool_choice: 'auto',
      tools: [{ type: 'function', name: 'exec', parameters: { type: 'object' } }],
    });
    expect(Object.keys(translated.chat).sort()).toStrictEqual([
      'messages',
      'model',
      'stream',
      'stream_options',
      'tool_choice',
      'tools',
    ]);
    expect(translated.chat.stream).toBe(true);
    expect(translated.chat.stream_options).toStrictEqual({ include_usage: true });
    expect(translated.chat.model).toBe('m');
  });

  // --- local 400s ----------------------------------------------------------

  it.each([
    ['malformed JSON', Buffer.from('{"model":', 'utf8')],
    ['a non-object body', Buffer.from('[]', 'utf8')],
    ['a body with no model', Buffer.from(JSON.stringify({ stream: true, input: 'q' }), 'utf8')],
    [
      'a non-string model',
      Buffer.from(JSON.stringify({ model: 7, stream: true, input: 'q' }), 'utf8'),
    ],
    [
      'stream:false',
      Buffer.from(JSON.stringify({ model: 'm', stream: false, input: 'q' }), 'utf8'),
    ],
    ['no stream flag', Buffer.from(JSON.stringify({ model: 'm', input: 'q' }), 'utf8')],
    ['no input', Buffer.from(JSON.stringify({ model: 'm', stream: true }), 'utf8')],
    [
      'a numeric input',
      Buffer.from(JSON.stringify({ model: 'm', stream: true, input: 3 }), 'utf8'),
    ],
    [
      'previous_response_id',
      Buffer.from(
        JSON.stringify({ model: 'm', stream: true, input: 'q', previous_response_id: 'resp_1' }),
        'utf8',
      ),
    ],
  ])('throws MalformedResponsesBodyError for %s', (_label, payload) => {
    expect(() => translateResponsesRequest(payload)).toThrow(MalformedResponsesBodyError);
  });

  it('accepts an explicit null previous_response_id as the stateless form', () => {
    const translated = translate(request('q', { previous_response_id: null }));
    expect(translated.chat.messages).toStrictEqual([{ role: 'user', content: 'q' }]);
  });
});
