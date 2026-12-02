/**
 * The ONE OSC 7501 parser (#201, M12 12.2): pure byte-scan over tap-file
 * chunks, no I/O, no tmux, no DB. Consumes a Buffer, returns every
 * complete OSC 7501 frame it holds plus the byte count consumed — frames
 * not yet terminated stay unconsumed (the incomplete tail is re-read on
 * the next poll: `consumed` covers only complete frames + their
 * terminators). Everything that is not an OSC 7501 frame (OSC 133, OSC 0,
 * plain terminal bytes) is skipped past; unknown OSC numbers are ignored
 * (spec § Syntax).
 *
 * Record grammar (spec): `OSC 7501 ; [?|pairs] ST|BEL`, pairs separated
 * by `:`, each `key=value`. Violation taxonomy (pinned, Decision #20):
 *   - a pair without `=` or with an empty key ⇒ skip the pair, keep the
 *     report (the ONE per-pair exception);
 *   - frame bytes > REPORT_MAX_BYTES, invalid base64 or an over-cap
 *     decoded title/msg, a control char in a decoded value, a bad `kind`
 *     value, a `kind` without `state=blocked`, a `progress` outside
 *     working/blocked, an `app` over 32 chars, a key over 16 chars ⇒
 *     discard the WHOLE report;
 *   - unknown key ⇒ ignore the pair (report kept);
 *   - repeated key ⇒ last wins;
 *   - unknown or missing `state` ⇒ ignore the report;
 *   - `id=` present ⇒ child record: parsed and ignored (root records
 *     only, Decision #1 — V3: omp emits root only);
 *   - `clear` ⇒ `{state: 'clear'}` regardless of the other pairs
 *     (Decision #10).
 *
 * OSC 133 (`A` shell-integration marks) is deliberately NOT parsed —
 * nothing in our stack emits it (S16 :273-277); lifetimes ride
 * process-exit, session-end and `clear` only (Decision #9).
 *
 * The 256-records-per-terminal cap is intentionally NOT enforced:
 * storage is root-record-only (child records are ignored), so the cap is
 * vacuous here — the spec's cap guarded a terminal that stored every
 * child record.
 */

/** Frame payload (between `7501;` and the terminator) harder bound. */
export const REPORT_MAX_BYTES = 4096;
/** Decoded-character caps — SQL mirrors them with `char_length` (Decision #18). */
export const MSG_MAX_DECODED = 2048;
export const TITLE_MAX_DECODED = 192;
export const APP_MAX = 32;
export const KEY_MAX = 16;

const OSC_START = 0x1b; // ESC
const OSC_TERMINATOR_ST = 0x1b; // ESC \ (the \ follows the ESC)
const BEL = 0x07;

export type PresenceStateWord = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';

/** One parsed report; `probe` marks the `7501;?` query form (the
 *  collector answers it in-band; never a store write). */
export interface PresenceReport {
  state: PresenceStateWord;
  kind?: 'permission' | 'question' | 'auth';
  msg?: string;
  progress?: number;
  app?: string;
  probe: boolean;
}

const STATE_WORDS: Record<string, true> = {
  idle: true,
  working: true,
  done: true,
  blocked: true,
  error: true,
  clear: true,
};
const KIND_WORDS: Record<string, true> = { permission: true, question: true, auth: true };

/** C0 controls, DEL, C1 controls — never legal in a decoded title/msg.
 *  Deliberately stricter than the shared C0+DEL `hasControlChar`
 *  (`packages/shared/src/harness-catalog.ts`): a decoded OSC 7501 frame must
 *  not carry C1 (`0x80–0x9F`) either, so this is a different predicate for a
 *  different input, not a duplicate. */
function hasControlChar(s: string): boolean {
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Decodes a base64 pair value strictly: `undefined` on invalid base64,
 *  an over-cap decode, or any control character (the whole report is
 *  then discarded). */
function decodeText(raw: string, maxDecoded: number): string | undefined {
  const buf = Buffer.from(raw, 'base64');
  // Buffer.from is lenient: re-encode and compare to reject malformed
  // input (whitespace-tolerant base64 would otherwise pass silently).
  if (buf.toString('base64').replaceAll('=', '') !== raw.replaceAll('=', '')) {
    return undefined;
  }
  const decoded = buf.toString('utf8');
  if ([...decoded].length > maxDecoded || hasControlChar(decoded)) {
    return undefined;
  }
  return decoded;
}

function parseReport(payload: string): PresenceReport | undefined {
  // Probe form: `7501;?…` — flagged, never stored (the collector replies).
  if (payload.startsWith('?')) {
    return { state: 'clear', probe: true };
  }

  const pairs = payload.split(':');
  let state: string | undefined;
  let kind: string | undefined;
  let msgRaw: string | undefined;
  let titleRaw: string | undefined;
  let progress: number | undefined;
  let app: string | undefined;
  let child = false;

  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    // No `=` or an empty key ⇒ skip the pair, keep the report (the one
    // per-pair exception, Decision #20).
    if (eq <= 0) {
      continue;
    }
    const key = pair.slice(0, eq);
    if (key.length > KEY_MAX) {
      return undefined; // discard the whole report
    }
    const value = pair.slice(eq + 1);
    switch (key) {
      case 'state':
        state = value;
        break;
      case 'kind':
        kind = value;
        break;
      case 'msg':
        msgRaw = value;
        break;
      case 'title':
        titleRaw = value;
        break;
      case 'progress':
        progress = Number(value);
        break;
      case 'app':
        app = value;
        break;
      case 'id':
        child = true;
        break;
      default:
        // Unknown key ⇒ ignore the pair (report kept).
        break;
    }
    // Repeated key ⇒ last wins (plain assignment above already does this).
  }

  if (child) {
    // Child record: parsed and ignored (root only, Decision #1).
    return undefined;
  }

  if (state === undefined || STATE_WORDS[state] !== true) {
    // Missing or unknown state ⇒ ignore the report.
    return undefined;
  }

  // Decision #10 — `clear` short-circuits BEFORE kind/progress/msg/title
  // validation: `state=clear` with ANY other pairs (even invalid ones)
  // still clears. The clear report carries no tier payload.
  if (state === 'clear') {
    return { state: 'clear', probe: false };
  }

  // Validate title FIRST (it has no M12 surface): invalid ⇒ discard.
  if (titleRaw !== undefined) {
    const title = decodeText(titleRaw, TITLE_MAX_DECODED);
    if (title === undefined) {
      return undefined;
    }
    // Validated then dropped — no column, no wire field (Decision #15).
  }

  let decodedMsg: string | undefined;
  if (msgRaw !== undefined) {
    decodedMsg = decodeText(msgRaw, MSG_MAX_DECODED);
    if (decodedMsg === undefined) {
      return undefined;
    }
  }

  // `kind` only with `state=blocked`; value must be a known kind word.
  if (kind !== undefined) {
    if (state !== 'blocked' || KIND_WORDS[kind] !== true) {
      return undefined;
    }
  }

  // `progress` only with working/blocked; integer 0-100.
  if (progress !== undefined) {
    if (
      (state !== 'working' && state !== 'blocked') ||
      !Number.isInteger(progress) ||
      progress < 0 ||
      progress > 100
    ) {
      return undefined;
    }
  }

  if (app !== undefined && [...app].length > APP_MAX) {
    return undefined;
  }

  const report: PresenceReport = { state: state as PresenceStateWord, probe: false };
  if (kind !== undefined) report.kind = kind as PresenceReport['kind'];
  if (decodedMsg !== undefined) report.msg = decodedMsg;
  if (progress !== undefined) report.progress = progress;
  if (app !== undefined) report.app = app;
  return report;
}

/** Scans `buf` for complete OSC 7501 frames. Returns every parsed report
 *  (in order) and the number of bytes consumed — everything through the
 *  last frame's terminator. A frame whose payload exceeds
 *  REPORT_MAX_BYTES before its terminator arrives is discarded whole
 *  (the scan advances past it once terminated); a buffer that ends
 *  mid-frame keeps the tail unconsumed. */
export function extractFrames(buf: Buffer): { reports: PresenceReport[]; consumed: number } {
  const reports: PresenceReport[] = [];
  let i = 0;
  while (i < buf.length) {
    // Find the next ESC (frame start or noise).
    const start = buf.indexOf(OSC_START, i);
    if (start === -1) {
      i = buf.length; // pure noise to the end
      break;
    }
    // An OSC frame is `ESC ] <number> ; <payload> ST|BEL`.
    // Review r1 — a chunk ending on a lone ESC or on `ESC ]` must KEEP
    // those bytes unconsumed (the frame's prefix continues next poll);
    // consuming them as noise loses the frame forever.
    if (start + 1 >= buf.length) {
      i = start; // trailing ESC — retain for the next poll
      break;
    }
    if (buf[start + 1] !== 0x5d /* ']' */) {
      i = start + 1; // lone ESC — noise
      continue;
    }
    if (start + 2 >= buf.length) {
      i = start; // trailing `ESC ]` — retain for the next poll
      break;
    }
    // Read the OSC number. A run longer than 6 digits can never be 7501
    // (review r1): treating it as noise prevents a binary-noise digit
    // run from pinning `consumed` at 0 forever.
    let numEnd = start + 2;
    let num: number = 0;
    let digits = 0;
    while (numEnd < buf.length && digits <= 6) {
      const byte = buf.at(numEnd);
      if (byte === undefined || byte < 0x30 || byte > 0x39) break;
      num = num * 10 + (byte - 0x30);
      numEnd += 1;
      digits += 1;
    }
    if (digits > 6) {
      i = start + 1; // over-long digit run — noise, skip this ESC
      continue;
    }
    if (numEnd >= buf.length) {
      break; // incomplete frame header (≤6 digits) — tail stays unconsumed
    }
    if (digits === 0 || buf[numEnd] !== 0x3b /* ';' */) {
      i = start + 1; // not an OSC (or malformed) — skip this ESC
      continue;
    }
    // Find the terminator.
    const term = findTerminator(buf, numEnd + 1);
    if (term === undefined) {
      // No terminator yet. Discard when the payload already exceeds the
      // cap (it can only grow); otherwise keep the tail for the next poll.
      if (buf.length - (numEnd + 1) > REPORT_MAX_BYTES) {
        i = buf.length;
      } else {
        i = start;
      }
      break;
    }
    const payload = buf.subarray(numEnd + 1, term.start);
    if (num === 7501) {
      if (payload.length > REPORT_MAX_BYTES) {
        // Oversize frame ⇒ discard the whole report (advance past it).
        i = term.end;
        continue;
      }
      const parsed = parseReport(payload.toString('utf8'));
      if (parsed !== undefined) {
        reports.push(parsed);
      }
    }
    i = term.end; // every OSC (parsed or not) is consumed
  }
  return { reports, consumed: i };
}

interface Terminator {
  start: number; // index of the terminator's first byte
  end: number; // index just past the terminator
}

function findTerminator(buf: Buffer, from: number): Terminator | undefined {
  for (let j = from; j < buf.length; j += 1) {
    if (buf[j] === BEL) {
      return { start: j, end: j + 1 };
    }
    if (buf[j] === OSC_TERMINATOR_ST && j + 1 < buf.length && buf[j + 1] === 0x5c /* '\\' */) {
      return { start: j, end: j + 2 };
    }
  }
  return undefined;
}
