// #125 (M19-b) — the turn-2 contract, pure and cross-module: translate a
// Responses request, run one simulated chat SSE tool-call turn through the
// translator, take the emitted done item, append its output as codex does,
// and feed the whole input back through the request translator. If the two
// halves ever disagree about `call_id`, the tool name or the argument
// encoding, the second turn stops matching and the model never sees the
// result.

import { describe, expect, it } from 'vitest';

import { translateResponsesRequest } from '../maas-proxy/responses-request.js';
import { ChatToResponsesTranslator } from '../maas-proxy/responses-stream.js';

interface DoneItem {
  type: string;
  call_id?: string;
  name?: string;
  [key: string]: unknown;
}

function translate(body: unknown): {
  chat: Record<string, unknown>;
  customTools: string[];
} {
  const result = translateResponsesRequest(Buffer.from(JSON.stringify(body), 'utf8'));
  return {
    chat: JSON.parse(result.body) as Record<string, unknown>,
    customTools: result.stats.customTools,
  };
}

function chatChunk(payload: unknown): Buffer {
  return Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, 'utf8');
}

/** Done items in emission order. The frames are this repo's own translator
 *  output, so reading the two fields a request item needs is a named,
 *  commented cast over parsed JSON. */
function doneItems(frames: string[]): DoneItem[] {
  const items: DoneItem[] = [];
  for (const frame of frames) {
    const data = JSON.parse((frame.split('\n')[1] ?? '').replace(/^data: /, '')) as {
      type?: string;
      item?: DoneItem;
    };
    if (data.type === 'response.output_item.done' && data.item !== undefined) {
      items.push(data.item);
    }
  }
  return items;
}

function toolTurn(
  toolName: string,
  argumentsJson: string,
  customTools: string[] = [],
): ChatToResponsesTranslator {
  let id = 0;
  const translator = new ChatToResponsesTranslator({
    responseId: 'resp_rt',
    customTools: new Set(customTools),
    idFactory: () => `id${id++}`,
    now: () => 1_700_000_000_000,
  });
  translator.created();
  translator.push(
    chatChunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'call_rt', function: { name: toolName, arguments: argumentsJson } },
            ],
          },
        },
      ],
    }),
  );
  translator.push(chatChunk({ choices: [{ index: 0, finish_reason: 'tool_calls' }] }));
  return translator;
}

describe('Responses turn round trip', () => {
  it('turn 2 carries the function call and its output back as chat messages', () => {
    const turn1 = {
      model: 'gemma',
      stream: true,
      tools: [
        { type: 'function', name: 'exec', description: 'run', parameters: { type: 'object' } },
      ],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list files' }] },
      ],
    };
    const first = translate(turn1);
    expect((first.chat.tools as Array<{ function: { name: string } }>)[0]?.function.name).toBe(
      'exec',
    );

    const finished = toolTurn('exec', '{"cmd":"ls"}').finish();
    const items = doneItems(finished.frames);
    expect(items).toHaveLength(1);
    const call = items[0];
    expect(call).toMatchObject({
      type: 'function_call',
      name: 'exec',
      arguments: '{"cmd":"ls"}',
      call_id: 'call_rt',
    });

    const turn2 = {
      ...turn1,
      input: [
        ...turn1.input,
        call,
        { type: 'function_call_output', call_id: call?.call_id, output: 'file.txt' },
      ],
    };
    expect(translate(turn2).chat.messages).toStrictEqual([
      { role: 'user', content: 'list files' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_rt',
            type: 'function',
            function: { name: 'exec', arguments: '{"cmd":"ls"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_rt', content: 'file.txt' },
    ]);
  });

  it('turn 2 carries a custom call back with the input shim and the tool result', () => {
    const turn1 = {
      model: 'gemma',
      stream: true,
      tools: [{ type: 'custom', name: 'apply_patch', description: 'patch' }],
      input: [{ type: 'message', role: 'user', content: 'fix it' }],
    };
    const first = translate(turn1);
    expect(first.customTools).toStrictEqual(['apply_patch']);

    const finished = toolTurn('apply_patch', '{"input":"*** Begin Patch"}', [
      'apply_patch',
    ]).finish();
    const items = doneItems(finished.frames);
    expect(items[0]).toMatchObject({
      type: 'custom_tool_call',
      name: 'apply_patch',
      input: '*** Begin Patch',
      call_id: 'call_rt',
    });

    const turn2 = {
      ...turn1,
      input: [
        ...turn1.input,
        items[0],
        { type: 'custom_tool_call_output', call_id: items[0]?.call_id, output: 'applied' },
      ],
    };
    expect(translate(turn2).chat.messages).toStrictEqual([
      { role: 'user', content: 'fix it' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_rt',
            type: 'function',
            function: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_rt', content: 'applied' },
    ]);
  });
});
