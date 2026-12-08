// File transfer broker (#379, M27 item 27.2). The HTTP routes never carry bulk
// data themselves: this module multiplexes chunked frames over the agent's
// session channel (S18's dial-out verdict — the gRPC exec stream is not a
// transport for bulk data) and enforces the deployment's limits.
//
// Contract highlights:
// - one transfer at a time per agent (`busy` answers 409); `file_list` is a
//   read and may run beside a transfer;
// - the console never holds a whole file: an upload sends one <=128 KiB frame
//   and awaits the socket flush before reading the next slice; a download
//   queue is bounded by `SESSION_FILE_CHUNK_WINDOW` unacked chunks and every
//   dequeued chunk is acked;
// - capability: a host advertises `features: ['files']` on `hello`; anything
//   else answers `unavailable` (the route maps it to 409 files_unsupported);
// - invariant 9: no code here logs, stores or returns file content; the audit
//   line the upload route writes carries sizes and counts only.
import { randomUUID } from 'node:crypto';

import {
  type FileListEntry,
  type FileTransferCode,
  normalizeAgentRelativePath,
  SESSION_FILE_CHUNK_WINDOW,
  type SessionFileDir,
  type SessionFrame,
} from '@agents-jukebox/shared';

import { type AgentErrorBody, agentError } from '../agents/access.js';
import {
  SESSION_FILES_MAX_BYTES_DEFAULT,
  SESSION_FILES_MAX_PER_REQUEST_DEFAULT,
  SESSION_FILES_RATE_PER_MINUTE_DEFAULT,
} from './files-limits.js';

export {
  SESSION_FILES_MAX_BYTES_DEFAULT,
  SESSION_FILES_MAX_PER_REQUEST_DEFAULT,
  SESSION_FILES_RATE_PER_MINUTE_DEFAULT,
};

/** How long a begin/list/end answer may take before the transfer fails. */
export const FILE_TRANSFER_WAIT_MS = 30_000;

/** #488 — a `ws` write callback can report an error AFTER the frame left the
 *  console (the egress proxy resets the connection on flush). The host's
 *  answer is the truth: a refused send shortens the wait to this grace
 *  instead of discarding the pending state, so an answer that still arrives
 *  settles the route, while a truly dead channel fails within a second. */
export const FILE_SEND_REFUSED_GRACE_MS = 1_000;

export interface FileLimits {
  maxBytes: number;
  maxPerRequest: number;
  ratePerMinute: number;
}

export const FILE_LIMITS_DEFAULT: FileLimits = {
  maxBytes: SESSION_FILES_MAX_BYTES_DEFAULT,
  maxPerRequest: SESSION_FILES_MAX_PER_REQUEST_DEFAULT,
  ratePerMinute: SESSION_FILES_RATE_PER_MINUTE_DEFAULT,
};

export type FileFailureCode = FileTransferCode | 'unavailable' | 'timeout';
export type FileHostResult =
  | { ok: true; bytes: number; entries?: number }
  | { ok: false; code: FileFailureCode };

export interface UploadHandle {
  /** One <= `SESSION_FILE_CHUNK_BYTES` slice; awaits the socket flush. */
  write(chunk: Uint8Array): Promise<void>;
  finish(sha256: string): Promise<FileHostResult>;
  abort(): void;
}
export interface DownloadHandle {
  bytes: number;
  chunks: AsyncIterable<Uint8Array>;
  close(): void;
}
export type StartResult<T> = { ok: true; value: T } | { ok: false; code: FileFailureCode };

/** One `file_list` answer. `truncated` means the host's frame budget cut the
 *  sorted listing (the console surfaces it; the channel survives). */
export interface FileListPage {
  entries: FileListEntry[];
  truncated: boolean;
}

export interface FileTransfers {
  readonly limits: FileLimits;
  supports(agentId: string): boolean;
  setSupported(agentId: string, supported: boolean): void;
  startUpload(
    agentId: string,
    input: { path: string; bytes: number; sessionId: string },
  ): Promise<StartResult<UploadHandle>>;
  startDownload(agentId: string, path: string): Promise<StartResult<DownloadHandle>>;
  /** #381 — export one directory under the home as a tar stream. */
  startExport(agentId: string, dir: string): Promise<StartResult<DownloadHandle>>;
  /** #381 — import a tar body into one directory under the home. The chunks
   *  are written exactly like an upload; `finish` carries the SHA-256 and the
   *  host reports the committed entry count on success. */
  startImport(
    agentId: string,
    dir: string,
    input: { bytes: number },
  ): Promise<StartResult<UploadHandle>>;
  list(agentId: string, dir: SessionFileDir): Promise<StartResult<FileListPage>>;
  /** Channel dispatch: true when the frame belonged to an active transfer. */
  handleFrame(agentId: string, frame: SessionFrame): boolean;
  /** Token-bucket refund predicate for inbound file frames (A12). */
  ownsTransfer(agentId: string, transferId: string): boolean;
  /** Channel lost/replaced, or the process is closing: fail + tell the host. */
  abortAgent(agentId: string): void;
}

type PendingStep = {
  resolve: (result: FileHostResult) => void;
  timer: NodeJS.Timeout;
};

interface UploadTransfer {
  kind: 'upload' | 'import';
  transferId: string;
  chunkIndex: number;
  pending: PendingStep | undefined;
}

interface DownloadTransfer {
  kind: 'download' | 'export';
  transferId: string;
  bytes: number;
  nextIndex: number;
  acked: number;
  queue: Uint8Array[];
  wake: Array<() => void>;
  ended: boolean;
  failure: Error | undefined;
  pending: PendingStep | undefined;
  /** Streaming stall backstop (the host aborts on its own idle timer too). */
  timer: NodeJS.Timeout | undefined;
}

type Transfer = UploadTransfer | DownloadTransfer;

interface ListWait {
  agentId: string;
  settle: (result: StartResult<FileListPage>) => void;
  /** #488 — replaced by the shorter refused-send grace while it stays live. */
  timer?: NodeJS.Timeout;
}

/** A protocol/transport failure raised into the upload route. */
export class FileTransferError extends Error {
  readonly code: FileFailureCode;

  constructor(code: FileFailureCode) {
    super(code);
    this.name = 'FileTransferError';
    this.code = code;
  }
}

export function createFileTransfers(deps: {
  send: (agentId: string, frame: SessionFrame) => Promise<boolean>;
  limits: FileLimits;
  waitMs?: number;
  /** #488 — codes only for the diagnosis of a stale frame or a refused send. */
  log?: (fields: { agentId: string; code: string; frameType?: string }, message: string) => void;
}): FileTransfers {
  const supported = new Set<string>();
  const transfers = new Map<string, Transfer>();
  const lists = new Map<string, ListWait>();
  const waitMs = deps.waitMs ?? FILE_TRANSFER_WAIT_MS;

  function abortAgentState(agentId: string): void {
    supported.delete(agentId);
    const transfer = transfers.get(agentId);
    if (transfer !== undefined) {
      failTransfer(agentId, transfer, 'aborted');
    }
    for (const [requestId, wait] of lists) {
      if (wait.agentId === agentId) {
        lists.delete(requestId);
        wait.settle({ ok: false, code: 'unavailable' });
      }
    }
  }

  function waitStep(agentId: string, transfer: Transfer): Promise<FileHostResult> {
    // Executor form (not `Promise.withResolvers` — the backend's ES2022 lib
    // predates it; the `agent-lock.ts` precedent).
    return new Promise<FileHostResult>((resolve) => {
      const timer = setTimeout(() => {
        transfer.pending = undefined;
        failTransfer(agentId, transfer, 'timeout');
        resolve({ ok: false, code: 'timeout' });
      }, waitMs);
      timer.unref?.();
      transfer.pending = { resolve, timer };
    });
  }

  function settleStep(transfer: Transfer, result: FileHostResult): void {
    const pending = transfer.pending;
    if (pending === undefined) {
      return;
    }
    transfer.pending = undefined;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  /** #488 — the send reported failure but the frame may have been flushed:
   *  keep the pending step and shorten its wait to the grace. A reply that
   *  arrives first settles it through the normal path; the grace expires into
   *  `failTransfer`, which settles the same step with `io`. */
  function refusePending(agentId: string, transfer: Transfer): void {
    const pending = transfer.pending;
    if (pending === undefined) {
      return;
    }
    clearTimeout(pending.timer);
    const timer = setTimeout(() => {
      failTransfer(agentId, transfer, 'io');
    }, FILE_SEND_REFUSED_GRACE_MS);
    timer.unref?.();
    transfer.pending = { resolve: pending.resolve, timer };
  }

  /** Drop the transfer, wake a waiting consumer and tell the host to stop. */
  function failTransfer(agentId: string, transfer: Transfer, code: FileFailureCode): void {
    if (transfers.get(agentId) !== transfer) {
      return;
    }
    transfers.delete(agentId);
    settleStep(transfer, { ok: false, code });
    if (transfer.kind === 'download') {
      transfer.failure = new FileTransferError(code);
      clearDownloadTimer(transfer);
      wakeDownload(transfer);
    }
    void deps
      .send(agentId, { type: 'file_abort', transferId: transfer.transferId })
      .catch(() => {});
  }

  function wakeDownload(transfer: DownloadTransfer): void {
    for (const wake of transfer.wake.splice(0)) {
      wake();
    }
  }

  function clearDownloadTimer(transfer: DownloadTransfer): void {
    if (transfer.timer !== undefined) {
      clearTimeout(transfer.timer);
      transfer.timer = undefined;
    }
  }

  function touchDownload(agentId: string, transfer: DownloadTransfer): void {
    clearDownloadTimer(transfer);
    const timer = setTimeout(() => {
      if (transfers.get(agentId) === transfer) {
        failTransfer(agentId, transfer, 'timeout');
      }
    }, waitMs);
    timer.unref?.();
    transfer.timer = timer;
  }

  function ackChunk(agentId: string, transfer: DownloadTransfer): void {
    const chunkIndex = transfer.acked;
    transfer.acked += 1;
    void deps
      .send(agentId, { type: 'file_chunk_ack', transferId: transfer.transferId, chunkIndex })
      .catch(() => {});
  }

  async function take(
    agentId: string,
    transfer: DownloadTransfer,
  ): Promise<IteratorResult<Uint8Array>> {
    for (;;) {
      if (transfer.failure !== undefined) {
        throw transfer.failure;
      }
      const chunk = transfer.queue.shift();
      if (chunk !== undefined) {
        ackChunk(agentId, transfer);
        if (transfer.ended && transfer.queue.length === 0) {
          clearDownloadTimer(transfer);
          transfers.delete(agentId);
        }
        return { done: false, value: chunk };
      }
      if (transfer.ended) {
        clearDownloadTimer(transfer);
        transfers.delete(agentId);
        return { done: true, value: undefined };
      }
      // Executor form (backend ES2022 lib; the `agent-lock.ts` precedent).
      await new Promise<void>((resolve) => {
        transfer.wake.push(resolve);
      });
    }
  }

  function closeDownload(agentId: string, transfer: DownloadTransfer): void {
    if (transfers.get(agentId) === transfer) {
      transfers.delete(agentId);
      clearDownloadTimer(transfer);
      void deps
        .send(agentId, { type: 'file_abort', transferId: transfer.transferId })
        .catch(() => {});
    }
    transfer.failure ??= new FileTransferError('aborted');
    wakeDownload(transfer);
  }

  function uploadHandle(agentId: string, transfer: UploadTransfer): UploadHandle {
    return {
      async write(chunk) {
        if (transfers.get(agentId) !== transfer) {
          throw new FileTransferError('io');
        }
        const frame: SessionFrame = {
          type: 'file_chunk',
          transferId: transfer.transferId,
          chunkIndex: transfer.chunkIndex,
          data: Buffer.from(chunk).toString('base64'),
        };
        transfer.chunkIndex += 1;
        const sent = await deps.send(agentId, frame);
        if (!sent) {
          failTransfer(agentId, transfer, 'io');
          throw new FileTransferError('io');
        }
      },
      async finish(sha256) {
        if (transfers.get(agentId) !== transfer) {
          return { ok: false, code: 'io' };
        }
        const step = waitStep(agentId, transfer);
        const sent = await deps.send(agentId, {
          type: 'file_put_end',
          transferId: transfer.transferId,
          sha256,
        });
        if (!sent) {
          refusePending(agentId, transfer);
        }
        const result = await step;
        if (transfers.get(agentId) === transfer) {
          transfers.delete(agentId);
        }
        if (!result.ok) {
          void deps
            .send(agentId, { type: 'file_abort', transferId: transfer.transferId })
            .catch(() => {});
        }
        return result;
      },
      abort() {
        failTransfer(agentId, transfer, 'aborted');
      },
    };
  }

  async function startOutbound(
    agentId: string,
    spec: {
      kind: 'download' | 'export';
      frame: (transferId: string) => SessionFrame;
    },
  ): Promise<StartResult<DownloadHandle>> {
    if (!supported.has(agentId)) {
      return { ok: false, code: 'unavailable' };
    }
    if (transfers.has(agentId)) {
      return { ok: false, code: 'busy' };
    }
    const transfer: DownloadTransfer = {
      kind: spec.kind,
      transferId: randomUUID(),
      bytes: 0,
      nextIndex: 0,
      acked: 0,
      queue: [],
      wake: [],
      ended: false,
      failure: undefined,
      pending: undefined,
      timer: undefined,
    };
    transfers.set(agentId, transfer);
    // #488 — register the pending step BEFORE the frame leaves the console: a
    // reply can arrive before the send promise resolves, and a refused send
    // must not discard the one answer the host still owes.
    const step = waitStep(agentId, transfer);
    const sent = await deps.send(agentId, spec.frame(transfer.transferId));
    if (!sent) {
      refusePending(agentId, transfer);
    }
    const result = await step;
    if (!result.ok) {
      if (transfers.get(agentId) === transfer) {
        transfers.delete(agentId);
      }
      return { ok: false, code: result.code };
    }
    transfer.bytes = result.bytes;
    touchDownload(agentId, transfer);
    return {
      ok: true,
      value: {
        bytes: transfer.bytes,
        chunks: {
          [Symbol.asyncIterator]: () => ({
            next: () => take(agentId, transfer),
          }),
        },
        close: () => closeDownload(agentId, transfer),
      },
    };
  }

  return {
    limits: deps.limits,
    supports(agentId) {
      return supported.has(agentId);
    },
    setSupported(agentId, isSupported) {
      if (isSupported) {
        supported.add(agentId);
      } else {
        abortAgentState(agentId);
      }
    },
    async startUpload(agentId, input) {
      if (!supported.has(agentId)) {
        return { ok: false, code: 'unavailable' };
      }
      if (transfers.has(agentId)) {
        return { ok: false, code: 'busy' };
      }
      const transfer: UploadTransfer = {
        kind: 'upload',
        transferId: randomUUID(),
        chunkIndex: 0,
        pending: undefined,
      };
      transfers.set(agentId, transfer);
      const step = waitStep(agentId, transfer);
      const sent = await deps.send(agentId, {
        type: 'file_put_begin',
        transferId: transfer.transferId,
        sessionId: input.sessionId,
        path: input.path,
        bytes: input.bytes,
        limits: { maxBytes: deps.limits.maxBytes },
      });
      if (!sent) {
        refusePending(agentId, transfer);
      }
      const result = await step;
      if (!result.ok) {
        if (transfers.get(agentId) === transfer) {
          transfers.delete(agentId);
        }
        return { ok: false, code: result.code };
      }
      return { ok: true, value: uploadHandle(agentId, transfer) };
    },
    async startDownload(agentId, path) {
      return startOutbound(agentId, {
        kind: 'download',
        frame: (transferId) => ({
          type: 'file_get',
          transferId,
          path,
          limits: { maxBytes: deps.limits.maxBytes },
        }),
      });
    },
    async startExport(agentId, dir) {
      return startOutbound(agentId, {
        kind: 'export',
        frame: (transferId) => ({
          type: 'file_export',
          transferId,
          dir,
          limits: { maxBytes: deps.limits.maxBytes },
        }),
      });
    },
    async startImport(agentId, dir, input) {
      if (!supported.has(agentId)) {
        return { ok: false, code: 'unavailable' };
      }
      if (transfers.has(agentId)) {
        return { ok: false, code: 'busy' };
      }
      const transfer: UploadTransfer = {
        kind: 'import',
        transferId: randomUUID(),
        chunkIndex: 0,
        pending: undefined,
      };
      transfers.set(agentId, transfer);
      const step = waitStep(agentId, transfer);
      const sent = await deps.send(agentId, {
        type: 'file_import_begin',
        transferId: transfer.transferId,
        dir,
        bytes: input.bytes,
        limits: { maxBytes: deps.limits.maxBytes },
      });
      if (!sent) {
        refusePending(agentId, transfer);
      }
      const result = await step;
      if (!result.ok) {
        if (transfers.get(agentId) === transfer) {
          transfers.delete(agentId);
        }
        return { ok: false, code: result.code };
      }
      return { ok: true, value: uploadHandle(agentId, transfer) };
    },
    async list(agentId, dir) {
      if (!supported.has(agentId)) {
        return { ok: false, code: 'unavailable' };
      }
      const requestId = randomUUID();
      // Executor form (backend ES2022 lib; the `agent-lock.ts` precedent).
      return await new Promise<StartResult<FileListPage>>((resolve) => {
        const wait: ListWait = {
          agentId,
          settle: () => {},
        };
        wait.settle = (result) => {
          clearTimeout(wait.timer);
          resolve(result);
        };
        wait.timer = setTimeout(() => {
          lists.delete(requestId);
          resolve({ ok: false, code: 'timeout' });
        }, waitMs);
        wait.timer.unref?.();
        // #488 — the waiter is registered BEFORE the frame leaves the console:
        // the host can answer before the send promise resolves, and a refused
        // send (the proxy resets on flush) must not discard that answer.
        lists.set(requestId, wait);
        void deps.send(agentId, { type: 'file_list', requestId, dir }).then((sent) => {
          if (!sent) {
            deps.log?.(
              { agentId, code: 'file_list_send_refused', frameType: 'file_list' },
              'file list send refused',
            );
            clearTimeout(wait.timer);
            wait.timer = setTimeout(() => {
              lists.delete(requestId);
              resolve({ ok: false, code: 'io' });
            }, FILE_SEND_REFUSED_GRACE_MS);
            wait.timer.unref?.();
          }
        });
      });
    },
    handleFrame(agentId, frame) {
      if (frame.type === 'file_list_result') {
        const wait = lists.get(frame.requestId);
        if (wait === undefined || wait.agentId !== agentId) {
          // #488 — a result whose waiter is gone (the route timed out, the
          // channel was replaced, or the send was refused) is stale: consume
          // it. Never a channel close: one late frame must not tear down the
          // chat, the terminals and every file route with it.
          deps.log?.(
            { agentId, code: 'file_frame_stale', frameType: frame.type },
            'file result with no pending request',
          );
          return true;
        }
        lists.delete(frame.requestId);
        if (frame.ok) {
          wait.settle({
            ok: true,
            value: { entries: frame.entries ?? [], truncated: frame.truncated === true },
          });
        } else {
          wait.settle({ ok: false, code: frame.code ?? 'io' });
        }
        return true;
      }
      const transfer = transfers.get(agentId);
      if (transfer === undefined) {
        // #488 — a chunk/result for a transfer this broker no longer owns
        // (aborted, timed out, replaced channel) is stale: consume it.
        deps.log?.(
          { agentId, code: 'file_frame_stale', frameType: frame.type },
          'file frame with no transfer',
        );
        return true;
      }
      if (
        frame.type === 'file_result' ||
        frame.type === 'file_export_begin' ||
        frame.type === 'file_import_result'
      ) {
        if (frame.transferId !== transfer.transferId) {
          return true;
        }
        const matchesKind =
          (frame.type === 'file_result' &&
            (transfer.kind === 'download' ||
              transfer.kind === 'upload' ||
              transfer.kind === 'import')) ||
          (frame.type === 'file_export_begin' && transfer.kind === 'export') ||
          (frame.type === 'file_import_result' && transfer.kind === 'import');
        if (!matchesKind) {
          return true;
        }
        if (transfer.pending === undefined) {
          // A failure after the begin (e.g. archive parsing mid-stream) is
          // terminal; an unsolicited ok is ignored.
          if (!frame.ok) {
            failTransfer(agentId, transfer, frame.code ?? 'io');
          }
          return true;
        }
        if (frame.ok) {
          settleStep(transfer, {
            ok: true,
            bytes: frame.bytes ?? 0,
            ...(frame.type === 'file_import_result' && frame.entries !== undefined
              ? { entries: frame.entries }
              : {}),
          });
        } else {
          settleStep(transfer, { ok: false, code: frame.code ?? 'io' });
        }
        return true;
      }
      if (frame.type !== 'file_chunk' && frame.type !== 'file_end') {
        // A file frame for a transfer this broker does not own (or a
        // console→host frame echoed back): consume, never act.
        return true;
      }
      if (
        (transfer.kind !== 'download' && transfer.kind !== 'export') ||
        frame.transferId !== transfer.transferId
      ) {
        return true;
      }
      if (frame.type === 'file_chunk') {
        const bytes = Buffer.from(frame.data, 'base64');
        if (frame.chunkIndex !== transfer.nextIndex || bytes.length === 0) {
          failTransfer(agentId, transfer, 'io');
          return true;
        }
        if (transfer.queue.length >= SESSION_FILE_CHUNK_WINDOW) {
          failTransfer(agentId, transfer, 'io');
          return true;
        }
        transfer.nextIndex += 1;
        transfer.queue.push(bytes);
        touchDownload(agentId, transfer);
        wakeDownload(transfer);
        return true;
      }
      if (frame.type === 'file_end') {
        transfer.ended = true;
        wakeDownload(transfer);
        if (transfer.queue.length === 0) {
          clearDownloadTimer(transfer);
          transfers.delete(agentId);
        }
        return true;
      }
      return true;
    },
    ownsTransfer(agentId, transferId) {
      return transfers.get(agentId)?.transferId === transferId;
    },
    abortAgent(agentId) {
      abortAgentState(agentId);
    },
  };
}

// --- HTTP vocabulary and route helpers ---------------------------------------

export const INVALID_FILE_PATH: AgentErrorBody = agentError(
  'invalid_file_path',
  'the file path is not allowed',
);
export const FILE_TOO_LARGE: AgentErrorBody = agentError(
  'file_too_large',
  'the file exceeds this deployment’s size limit',
);
export const TOO_MANY_FILES: AgentErrorBody = agentError(
  'too_many_files',
  'too many files in one request',
);
export const FILE_TRANSFER_BUSY: AgentErrorBody = agentError(
  'file_transfer_busy',
  'another file transfer is in progress for this agent',
);
export const FILE_TRANSFER_FAILED: AgentErrorBody = agentError(
  'file_transfer_failed',
  'the file transfer failed',
);
export const IMPORT_ROLLBACK_INCOMPLETE: AgentErrorBody = agentError(
  'import_rollback_incomplete',
  'the import failed and could not be fully rolled back; inspect the agent’s files before retrying',
);
export const FILE_TRANSFER_TIMEOUT: AgentErrorBody = agentError(
  'file_transfer_timeout',
  'the agent did not answer the file transfer',
);
export const FILES_UNSUPPORTED: AgentErrorBody = agentError(
  'files_unsupported',
  'this agent’s image cannot transfer files; recreate the agent',
);
export const FILE_NOT_FOUND: AgentErrorBody = agentError('file_not_found', 'file not found');
export const INVALID_DIR: AgentErrorBody = agentError(
  'invalid_dir',
  'dir must be uploads or outputs',
);
export const FILE_LENGTH_REQUIRED: AgentErrorBody = agentError(
  'file_length_required',
  'Content-Length is required for an upload',
);

/** One host failure → HTTP status + unified body (all three routes). */
export function fileFailureResponse(code: FileFailureCode): {
  status: number;
  body: AgentErrorBody;
} {
  switch (code) {
    case 'busy':
      return { status: 409, body: FILE_TRANSFER_BUSY };
    case 'too_large':
      return { status: 413, body: FILE_TOO_LARGE };
    case 'invalid_path':
      return { status: 400, body: INVALID_FILE_PATH };
    case 'not_found':
    case 'not_regular':
      return { status: 404, body: FILE_NOT_FOUND };
    case 'timeout':
      return { status: 504, body: FILE_TRANSFER_TIMEOUT };
    case 'unavailable':
      return { status: 409, body: FILES_UNSUPPORTED };
    case 'rollback_incomplete':
      return { status: 500, body: IMPORT_ROLLBACK_INCOMPLETE };
    default:
      return { status: 502, body: FILE_TRANSFER_FAILED };
  }
}

/** An upload path is uploads-relative; the whole composed path is validated,
 *  so `..`, an absolute path, an empty segment and the depth/length bounds are
 *  checked on the final home-relative path and `outputs/` cannot be named. */
export function parseUploadPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) {
    return undefined;
  }
  const whole = normalizeAgentRelativePath(`uploads/${raw}`);
  if (whole === undefined) {
    return undefined;
  }
  return whole.slice('uploads/'.length);
}

/** A download path is home-relative. */
export function parseDownloadPath(raw: unknown): string | undefined {
  return normalizeAgentRelativePath(raw);
}

/** The fixed notification the agent receives after an upload. The name is
 *  free text: control characters are dropped and the length capped, and the
 *  content is never included (invariant 9: names live only in session events). */
export function uploadedFileNote(homeRelativePath: string, bytes: number): string {
  const last = homeRelativePath.split('/').at(-1) ?? '';
  let clean = '';
  for (const char of last) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) {
      clean += char;
    }
  }
  const name = clean.slice(0, 120);
  return `The user uploaded "${name}" to ${homeRelativePath} (${bytes} bytes). It is in your home directory.`;
}

/** `Content-Disposition: attachment` with an ASCII fallback and RFC 5987
 *  UTF-8. Generated, never copied from the request; no agent-authored HTML is
 *  ever rendered on the console origin (ADR-012's limitation is not widened). */
export function contentDisposition(name: string): string {
  const ascii = name
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .slice(0, 150);
  const fallback = ascii.length === 0 ? 'download' : ascii;
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
