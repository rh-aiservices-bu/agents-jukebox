// Credential log scrubber (#87, ADR-012 § Design 4): a module-level secret
// registry plus a deep, structure-preserving scrubber, installed as a pino
// `hooks.logMethod` on every logger the backend builds.
//
// The scrubber is the belt; the route's register/release discipline (below,
// in routes.ts) is the braces: no log call in `credentials/` may receive
// the body, the parsed fields or the value.
//
// No import of `logging.ts` (that would be a cycle: logging.ts installs the
// hook from here). `logging.ts` imports `createScrubHook` from this module.
//
// Whole-string replacement is deliberate: partial masking risks leaking
// length/prefix — a string containing a registered value is replaced whole
// with `'[redacted-credential]'`.

// The hook's method type is structural, not an SDK import: pino is a
// transitive dependency (of fastify), not a direct one, and `logging.ts`
// stays the only module that touches logger options.
type LogFn = (msg: unknown, ...args: unknown[]) => void;

// Module-level registry; values are never logged by the registry itself.
const secrets = new Set<string>();

// `registerSecret` ignores empty/short values (< 8 chars) so a mundane
// string cannot censor unrelated logs.
const MIN_SECRET_LENGTH = 8;

/** Registers one credential value for scrubbing; returns an idempotent
 *  unregister function. */
export function registerSecret(value: string): () => void {
  if (value.length < MIN_SECRET_LENGTH) {
    return () => {};
  }
  secrets.add(value);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    secrets.delete(value);
  };
}

const REDACTED_CREDENTIAL = '[redacted-credential]';

function scrubString(input: string): string {
  for (const secret of secrets) {
    if (input.includes(secret)) {
      return REDACTED_CREDENTIAL;
    }
  }
  return input;
}

// Errors are censored by CLONING, not by plain-object projection: pino's
// write checks `_obj instanceof Error` and wraps a real Error under the
// error key — a plain object would render its fields top-level and break
// every consumer reading `err.code`. The clone keeps `name`, `code` and a
// first-line-only stack — a stack carries frames, not values, but only the
// first line is kept so a cause chain cannot smuggle the value through
// later frames' messages.
function scrubError(err: Error): Error {
  const out = new Error(scrubString(err.message));
  out.name = err.name;
  if ('code' in err && typeof err.code !== 'undefined') {
    (out as { code?: unknown }).code = err.code;
  }
  if (err.stack !== undefined) {
    out.stack = err.stack.split('\n')[0] ?? '';
  }
  return out;
}

// Plain-object check: an object whose prototype is Object.prototype (or
// null) — exactly the shape of Fastify log objects and pino args. Class
// instances fail it and pass through untouched (see scrubSecrets).
function isPlainRecord(input: unknown): input is Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return false;
  }
  const proto = Object.getPrototypeOf(input);
  return proto === Object.prototype || proto === null;
}

/** Deep, structure-preserving scrub: walks plain objects (own enumerable
 *  keys), arrays, `Error` instances and strings; class instances and other
 *  primitives pass through. */
export function scrubSecrets(input: unknown): unknown {
  if (typeof input === 'string') {
    return scrubString(input);
  }
  if (input instanceof Error) {
    return scrubError(input);
  }
  if (Array.isArray(input)) {
    return input.map(scrubSecrets);
  }
  if (isPlainRecord(input)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      out[key] = scrubSecrets(input[key]);
    }
    return out;
  }
  // Class instances (an http.IncomingMessage, a Socket, a Buffer) pass
  // through UNCHANGED: deep-copying them is both slow (circular raw
  // request trees) and lossy (getters), and their values reach a pino
  // serializer — not the log line — before anything renders. A credential
  // never lands in one of these (the relay puts it only in parsed string
  // fields).
  return input;
}

export type PinoLogMethod = LogFn;

/** Returns a pino `hooks.logMethod` (pino 10): maps `args` through
 *  `scrubSecrets`, then invokes the original method with `apply` — the
 *  hook contract from pino.d.ts. */
export function createScrubHook(): {
  logMethod: (this: unknown, args: unknown[], method: LogFn, level: number) => void;
} {
  return {
    logMethod(this: unknown, args, method, _level) {
      const scrubbed = args.map(scrubSecrets);
      // The hook contract requires `apply`; the mapped array is exactly the
      // tuple pino's LogFn accepts (message first, merge object rest).
      method.apply(this, scrubbed as Parameters<LogFn>);
    },
  };
}

/** Test-only: clears the registry between tests. No prod caller. */
export function resetSecretsForTests(): void {
  secrets.clear();
}
