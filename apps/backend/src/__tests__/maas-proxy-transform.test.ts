// #230 (M19-b) — the pure transform's matrix. Each case pins one decision
// of the hoist contract: where entries move, how `system` is represented,
// when the bytes are untouched, and when the proxy must refuse (400, no
// upstream call) instead of guessing.

import { describe, expect, it } from 'vitest';

import {
  type HoistResult,
  hoistInlineSystemEntries,
  MalformedMessagesBodyError,
} from '../maas-proxy/transform.js';

const B = (value: unknown): Buffer =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));

const run = (value: unknown): HoistResult => hoistInlineSystemEntries(B(value));

const parse = (result: HoistResult): Record<string, unknown> =>
  JSON.parse(result.body.toString('utf8')) as Record<string, unknown>;

describe('hoistInlineSystemEntries', () => {
  it('hoists a single inline system entry into a new top-level system', () => {
    const result = run({
      model: 'm',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'system', content: 'be nice' },
      ],
    });

    expect(result.transformed).toBe(true);
    expect(result.hoisted).toBe(1);
    expect(parse(result)).toStrictEqual({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      system: [{ type: 'text', text: 'be nice' }],
    });
  });

  it('keeps an existing top-level system first, then hoisted entries in message order', () => {
    const result = run({
      system: 'existing',
      messages: [
        { role: 'system', content: 'first' },
        { role: 'user', content: 'hi' },
        { role: 'system', content: 'second' },
      ],
    });

    expect(result.hoisted).toBe(2);
    expect(parse(result)).toStrictEqual({
      system: [
        { type: 'text', text: 'existing' },
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('concatenates an existing block-array system without touching its blocks', () => {
    const existing = [
      { type: 'text', text: 'a', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'b', 'x-unknown': { nested: [1, 2] } },
    ];
    const result = run({
      system: existing,
      messages: [{ role: 'system', content: 'c' }],
    });

    const parsed = parse(result);
    expect(parsed.system).toStrictEqual([...existing, { type: 'text', text: 'c' }]);
  });

  it('hoists an array-content entry block by block', () => {
    const blocks = [
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two', cache_control: { type: 'ephemeral' } },
    ];
    const result = run({
      messages: [
        { role: 'system', content: blocks },
        { role: 'user', content: 'hi' },
      ],
    });

    expect(result.hoisted).toBe(1); // entries, not blocks
    expect(parse(result)).toStrictEqual({
      messages: [{ role: 'user', content: 'hi' }],
      system: blocks,
    });
  });

  it('removes every inline system entry, wherever it appears', () => {
    const result = run({
      messages: [
        { role: 'system', content: 'a' },
        { role: 'user', content: 'u1' },
        { role: 'system', content: 'b' },
        { role: 'assistant', content: 'a1' },
        { role: 'system', content: ['c', 'd'] },
      ],
    });

    expect(result.hoisted).toBe(3);
    expect(parse(result)).toStrictEqual({
      messages: [
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
      ],
      system: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, 'c', 'd'],
    });
  });

  it('no-op: no inline entry → the SAME Buffer instance and byte identity', () => {
    // Irregular whitespace and key order: a re-serialisation would show.
    const input = B(
      '{\n  "model" : "m" ,\n  "messages": [ {"role":"user", "content":"hi"} ],\n  "max_tokens": 8\n}',
    );
    const result = hoistInlineSystemEntries(input);

    expect(result.body).toBe(input);
    expect(Buffer.compare(result.body, input)).toBe(0);
    expect(result.transformed).toBe(false);
    expect(result.hoisted).toBe(0);
  });

  it.each([
    ['absent', { model: 'm' }],
    ['null', { model: 'm', messages: null }],
    ['not an array', { model: 'm', messages: { role: 'user' } }],
  ])('no-op: messages %s', (_label, body) => {
    const input = B(body);
    const result = hoistInlineSystemEntries(input);

    expect(result.body).toBe(input);
    expect(result.transformed).toBe(false);
    expect(result.hoisted).toBe(0);
  });

  it('no-op: messages []', () => {
    const input = B({ model: 'm', messages: [] });
    const result = hoistInlineSystemEntries(input);

    expect(result.body).toBe(input);
    expect(result.transformed).toBe(false);
  });

  it('throws MalformedMessagesBodyError for malformed JSON', () => {
    expect(() => hoistInlineSystemEntries(B('{"messages": ['))).toThrow(MalformedMessagesBodyError);
  });

  it.each([
    ['array', '[]'],
    ['null', 'null'],
    ['number', '42'],
    ['string', '"messages"'],
  ])('throws when the top level is not an object (%s)', (_label, body) => {
    expect(() => hoistInlineSystemEntries(B(body))).toThrow(MalformedMessagesBodyError);
  });

  it.each([
    ['absent', { role: 'system' }],
    ['null', { role: 'system', content: null }],
    ['number', { role: 'system', content: 42 }],
    ['object', { role: 'system', content: { type: 'text', text: 'x' } }],
  ])(
    'throws when an inline system entry content is neither string nor array (%s)',
    (_label, entry) => {
      expect(() => run({ messages: [entry] })).toThrow(MalformedMessagesBodyError);
    },
  );

  it.each([
    ['number', 7],
    ['object', { type: 'text', text: 'x' }],
  ])('throws when an existing system has an unsupported type (%s)', (_label, system) => {
    expect(() => run({ system, messages: [{ role: 'system', content: 'x' }] })).toThrow(
      MalformedMessagesBodyError,
    );
  });

  it('hoists empty-string content as an empty text block; empty-array content contributes nothing', () => {
    const mixed = run({
      messages: [
        { role: 'system', content: '' },
        { role: 'system', content: [] },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(mixed.transformed).toBe(true);
    expect(mixed.hoisted).toBe(2);
    expect(parse(mixed)).toStrictEqual({
      messages: [{ role: 'user', content: 'hi' }],
      system: [{ type: 'text', text: '' }],
    });

    // The only hoisted entry had no blocks: never emit `system: []`.
    const emptyOnly = run({
      messages: [
        { role: 'system', content: [] },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(emptyOnly.transformed).toBe(true);
    expect(emptyOnly.hoisted).toBe(1);
    expect(parse(emptyOnly)).toStrictEqual({ messages: [{ role: 'user', content: 'hi' }] });
  });

  it('unknown fields, key order and unicode survive', () => {
    const body = {
      model: 'm',
      system: 's',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'system', content: '\ud800 😀 漢字' },
      ],
      metadata: { user_id: 'u-1', extra: { a: [1, 2] } },
      tools: [{ name: 't', description: 'd' }],
      stream: true,
    };
    const result = run(body);
    const parsed = parse(result);

    expect(parsed.system).toStrictEqual([
      { type: 'text', text: 's' },
      { type: 'text', text: '\ud800 😀 漢字' },
    ]);
    expect(parsed.metadata).toStrictEqual(body.metadata);
    expect(parsed.tools).toStrictEqual(body.tools);
    expect(parsed.stream).toBe(true);
    expect(parsed.model).toBe('m');
    expect(Object.keys(parsed)).toStrictEqual([
      'model',
      'system',
      'messages',
      'metadata',
      'tools',
      'stream',
    ]);
    // The re-serialised bytes round-trip to the same document.
    expect(JSON.parse(result.body.toString('utf8'))).toStrictEqual(parsed);
  });
});
