// Sandbox-side GitHub access relay (M43 #639; ADR-021 §7; S26 Q1/Q4).
//
// The git credential helper and the gh wrapper are spawned OUTSIDE the host
// (git/gh spawn them), so they cannot share an inherited fd the way the push
// helper does. This module owns the other end of that path: a unix socket in
// a private directory under the agent's home. The helper connects, sends one
// line naming owner/repo, the host relays it over the session channel as
// `github_access_request` and waits for the console's `github_access_reply`,
// then answers one line on the socket.
//
// Wire protocol (helper ↔ host):
//   helper → host:  github-access-request v1 <repository>\n
//   host → helper:  github-access-reply v1 allowed\n
//                   github-access-reply v1 refused <resolution>\n
//
// Rules this module implements:
// - one request at a time; a concurrent helper answers 'refused not_possible'
//   (the pending-cap belongs to the console, #638);
// - the wait is bounded by GITHUB_ACCESS_REQUEST_TIMEOUT_MS (S26 Q1) — the
//   console resolves a pending request at its own bound first, so this is a
//   backstop; on expiry the helper is told 'refused not_possible';
// - `pending` from the console keeps the wait open; any other state is
//   terminal and maps to allowed/refused;
// - invariant 9: the repository and requestId are NEVER logged; logs carry
//   codes and sizes only;
// - the socket directory is 0700, the socket 0600, both root-owned by the
//   image build or private to the agent uid; the socket is removed on close.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';

import type { GithubAccessResolution, SessionFrame } from '@agents-jukebox/shared';

import type { Logger } from './log.js';

/** The helper's wait bound (S26 Q1: the helper blocks up to a bound, the
 *  console's pending-request expiry is the authority). Slightly longer than
 *  the socket backstop the helper script applies. */
export const GITHUB_ACCESS_REQUEST_TIMEOUT_MS = 120_000;
/** One socket line from the helper is bounded; a bigger frame is refused. */
const SOCKET_LINE_MAX_BYTES = 256;
/** The private directory and socket path, relative to the agent home. */
export const GITHUB_ACCESS_SOCKET_DIR = '.jukebox/gh-access';
export const GITHUB_ACCESS_SOCKET_NAME = 'helper.sock';

export interface GithubAccessRelayOptions {
  home: string;
  send: (frame: SessionFrame) => void;
  log: Logger;
  requestTimeoutMs?: number;
}

export type GithubAccessSocketReply =
  | { kind: 'allowed' }
  | { kind: 'refused'; resolution: GithubAccessResolution };

export class GithubAccessRelay {
  private readonly options: GithubAccessRelayOptions;
  private readonly requestTimeoutMs: number;
  private server: Server | undefined;
  private readonly socketPath: string;
  private pending:
    | {
        requestId: string;
        resolve: (reply: GithubAccessSocketReply) => void;
        timer: NodeJS.Timeout;
      }
    | undefined;

  constructor(options: GithubAccessRelayOptions) {
    this.options = options;
    this.requestTimeoutMs = options.requestTimeoutMs ?? GITHUB_ACCESS_REQUEST_TIMEOUT_MS;
    this.socketPath = join(options.home, GITHUB_ACCESS_SOCKET_DIR, GITHUB_ACCESS_SOCKET_NAME);
  }

  /** The socket path the helper connects to (for the tests/logs; never logged). */
  get path(): string {
    return this.socketPath;
  }

  /** Listen on the private socket. Idempotent; never throws — a relay that
   *  cannot listen degrades to 'refused not_possible' at request time. */
  async listen(): Promise<void> {
    if (this.server !== undefined) {
      return;
    }
    const dir = dirname(this.socketPath);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      try {
        if (statSync(this.socketPath).isSocket()) {
          unlinkSync(this.socketPath);
        }
      } catch {
        // Absent — good.
      }
    } catch {
      this.options.log({ level: 'warn', code: 'github_access_socket_dir_failed' });
      return;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    const server = createServer((socket) => this.onSocket(socket));
    server.on('error', () =>
      this.options.log({ level: 'warn', code: 'github_access_socket_error' }),
    );
    server.listen(this.socketPath, () => {
      try {
        chmodSync(this.socketPath, 0o600);
      } catch {
        // Best effort; the 0700 directory is the boundary.
      }
      this.server = server;
      resolve();
    });
    await promise;
  }

  /** Route a console → host frame. Returns true when the frame was consumed. */
  handleFrame(frame: SessionFrame): boolean {
    if (frame.type !== 'github_access_reply') {
      return false;
    }
    const pending = this.pending;
    if (pending === undefined || pending.requestId !== frame.requestId) {
      return true; // Unknown or late reply: consume, never log.
    }
    if (frame.state === 'pending') {
      return true; // Still waiting; the console polls the installation.
    }
    this.settle(
      pending,
      frame.state === 'allowed'
        ? { kind: 'allowed' }
        : { kind: 'refused', resolution: frame.state },
    );
    return true;
  }

  /** Close the socket and fail any pending request. */
  close(): void {
    const pending = this.pending;
    if (pending !== undefined) {
      this.settle(pending, { kind: 'refused', resolution: 'not_possible' });
    }
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      server.close();
    }
    try {
      rmSync(this.socketPath, { force: true });
    } catch {
      // Best effort.
    }
  }

  private onSocket(socket: Socket): void {
    socket.setNoDelay(true);
    socket.setTimeout(this.requestTimeoutMs + 1_000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      if (buffer.length + chunk.length > SOCKET_LINE_MAX_BYTES) {
        this.writeReply(socket, { kind: 'refused', resolution: 'not_possible' });
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) {
        return;
      }
      const line = buffer.subarray(0, newline).toString('utf8').trim();
      void this.handleLine(socket, line);
    });
    socket.on('error', () => undefined);
  }

  private async handleLine(socket: Socket, line: string): Promise<void> {
    const match =
      /^github-access-request v1 ([a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99})$/.exec(
        line,
      );
    const repository = match?.[1];
    if (repository === undefined) {
      this.writeReply(socket, { kind: 'refused', resolution: 'not_possible' });
      return;
    }
    if (this.pending !== undefined || this.server === undefined) {
      this.writeReply(socket, { kind: 'refused', resolution: 'not_possible' });
      return;
    }
    const requestId = randomUUID();
    const { promise, resolve } = Promise.withResolvers<GithubAccessSocketReply>();
    const timer = setTimeout(() => {
      if (this.pending?.requestId === requestId) {
        this.settle(this.pending, { kind: 'refused', resolution: 'not_possible' });
      }
    }, this.requestTimeoutMs);
    timer.unref?.();
    this.pending = { requestId, resolve, timer };
    // Invariant 9: repository and requestId are never logged.
    this.options.send({ type: 'github_access_request', requestId, repository });
    const reply = await promise;
    this.writeReply(socket, reply);
  }

  private settle(
    pending: NonNullable<GithubAccessRelay['pending']>,
    reply: GithubAccessSocketReply,
  ): void {
    clearTimeout(pending.timer);
    if (this.pending?.requestId === pending.requestId) {
      this.pending = undefined;
    }
    pending.resolve(reply);
  }

  private writeReply(socket: Socket, reply: GithubAccessSocketReply): void {
    const line =
      reply.kind === 'allowed'
        ? 'github-access-reply v1 allowed\n'
        : `github-access-reply v1 refused ${reply.resolution}\n`;
    socket.end(line, () => socket.destroy());
  }
}
