// #230 (M19-b) — the translating proxy's messages-path transform: hoist every inline
// `role:"system"` entry of an Anthropic Messages body into the top-level
// `system` field, which is the shape vLLM's Anthropic-compatible route
// accepts (#227: the inline entry answers 400 `literal_error` at
// `messages.N.role`; the same content as a top-level `system` answers 200).
//
// Pure by design — no I/O, no logging, no imports. The caller decides what a
// throw means (the proxy answers 400 locally, before any upstream call) and
// owns the bytes: when nothing is hoisted the ORIGINAL Buffer is returned, so
// the no-op path forwards the request exactly as received.

export class MalformedMessagesBodyError extends Error {
  constructor() {
    super('request body is not a transformable Anthropic Messages body');
    this.name = 'MalformedMessagesBodyError';
  }
}

export interface HoistResult {
  /** Exact bytes to forward: the input Buffer itself when transformed === false. */
  body: Buffer;
  /** true = `body` is a re-serialised JSON object; false = `body === input`. */
  transformed: boolean;
  /** Number of inline `role:"system"` MESSAGE ENTRIES removed (not blocks). */
  hoisted: number;
}

/** A non-null, non-array object — the only shape `messages`/an entry can be.
 *  Written locally instead of imported: `credentials/scrub.ts`'s helper owns
 *  the console's secret registry, which this process must not pull in. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Hoists inline `role:"system"` entries into the top-level `system` field.
 *
 * Order is stable and explicit: an existing `system` comes first, the hoisted
 * content follows in message order. A string `system` becomes one
 * `{type:'text',text}` block first (the string form cannot express an
 * existing-first concatenation without merging text boundaries), an array
 * `system` is concatenated block-for-block, and an absent/null `system` is
 * the hoisted blocks only. Nothing else in the body is touched.
 *
 * A body with no `messages` array is not this transform's business (the
 * upstream is the validator): it returns the input unchanged. A body that
 * has inline entries the transform cannot represent exactly throws instead
 * of guessing.
 */
export function hoistInlineSystemEntries(input: Buffer): HoistResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.toString('utf8'));
  } catch {
    throw new MalformedMessagesBodyError();
  }
  if (!isPlainRecord(parsed)) {
    throw new MalformedMessagesBodyError();
  }

  const messages = parsed.messages;
  if (messages === undefined || messages === null || !Array.isArray(messages)) {
    return { body: input, transformed: false, hoisted: 0 };
  }

  const keptMessages: unknown[] = [];
  const hoistedBlocks: unknown[] = [];
  let hoisted = 0;
  for (const entry of messages) {
    if (isPlainRecord(entry) && entry.role === 'system') {
      hoisted += 1;
      if (typeof entry.content === 'string') {
        hoistedBlocks.push({ type: 'text', text: entry.content });
      } else if (Array.isArray(entry.content)) {
        // Every block as-is: no per-block validation, no reordering, no key
        // changes — a block the upstream rejects stays the upstream's call.
        hoistedBlocks.push(...entry.content);
      } else {
        // Absent, null, number, object: refuse to guess (never stringify).
        throw new MalformedMessagesBodyError();
      }
      continue;
    }
    keptMessages.push(entry);
  }

  if (hoisted === 0) {
    return { body: input, transformed: false, hoisted: 0 };
  }

  const existing = parsed.system;
  if (typeof existing === 'string') {
    parsed.system = [{ type: 'text', text: existing }, ...hoistedBlocks];
  } else if (Array.isArray(existing)) {
    parsed.system = [...existing, ...hoistedBlocks];
  } else if (existing === undefined || existing === null) {
    // Never emit `system: []`: an empty top-level field is a shape the
    // upstream may reject where an absent one is accepted.
    if (hoistedBlocks.length > 0) {
      parsed.system = hoistedBlocks;
    }
  } else {
    throw new MalformedMessagesBodyError();
  }

  // Assignment keeps the key's original position (and appends `system` when
  // it did not exist); untouched keys keep their order.
  parsed.messages = keptMessages;

  return {
    body: Buffer.from(JSON.stringify(parsed), 'utf8'),
    transformed: true,
    hoisted,
  };
}
