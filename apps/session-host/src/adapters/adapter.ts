// Harness adapter contract (#352). The adapter is the only place that knows a
// harness protocol; everything above it sees the shared session event model.
// Adding a harness (25.x) means implementing this interface, not touching the
// host, journal or channel.
import type { PermissionOption, SessionEventDraft } from '@agents-jukebox/shared';

export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResult {
  stopReason?: string;
  usage?: AcpUsage;
}

export interface AcpToolCall {
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawOutput?: { output?: unknown; error?: unknown };
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall?: AcpToolCall;
  options?: AcpPermissionOption[];
}

export interface AcpPermissionReply {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
}

/** What the host hands the adapter: an ACP notification or a host-correlated
 *  response. The adapter never parses JSON-RPC envelopes itself. */
export type AdapterMessage =
  | { type: 'session_update'; sessionId: string; update: Record<string, unknown> }
  | { type: 'prompt_result'; sessionId: string; result: AcpPromptResult }
  | {
      type: 'permission_request';
      sessionId: string;
      requestId: string;
      request: AcpPermissionRequest;
    }
  | {
      type: 'permission_decided';
      sessionId: string;
      requestId: string;
      decision: PermissionOption;
    };

export interface HarnessAdapter {
  readonly key: string;
  /** True when the harness supports `session/load` (OpenCode does, S19).
   *  #376 — false makes every load (the connect gate and a prompt's hint)
   *  start a new session carrying `continuesFrom`, so the console marks the
   *  restart boundary instead of promising memory. */
  readonly canResume: boolean;
  /** #384 — ACP `authenticate` methodId the host must send once after
   *  `initialize` and before any `session/new`; undefined/empty = no call
   *  (every pre-#384 adapter). Codex needs `codex-api-key` even with its
   *  env var set (live wire record, the M28 wire capture (scratch, not committed)). */
  authenticateMethodId?(): string | undefined;
  toEvents(message: AdapterMessage): SessionEventDraft[];
  /** At most `allow_once`, `allow_session`, `deny`; `allow_always` is dropped. */
  toPermissionOptions(request: AcpPermissionRequest): PermissionOption[];
  fromDecision(request: AcpPermissionRequest, decision: PermissionOption): AcpPermissionReply;
  /** Harness skill directory (#25.5); undefined when the harness has none. */
  skillDir(home: string): string | undefined;
  /** Opt-in (#378): validate a harness `session/load` response. Absent =
   *  every non-throwing response is a load (the OpenCode behaviour). A false
   *  answer falls through to a fresh session carrying `continuesFrom`. */
  isLoadResultValid?(result: unknown): boolean;
  /** #386 — an ACP mode the host must select once per harness session (new,
   *  warm or loaded) before prompts: `session/set_mode {sessionId, modeId}`.
   *  Absent = no call (every pre-#386 adapter is wire-identical). Qwen Code
   *  starts in `auto` (classifier-approved) and needs `default` to ask the
   *  console for shell approvals. */
  initialModeId?(): string | undefined;
  /** Mark the session's turn open so harness chunks are accepted again. The
   *  host calls this before it sends `session/prompt` (#438). */
  beginTurn(sessionId: string): void;
  /** Flush the session's held text as final, close the turn, and drop chunks
   *  that arrive afterwards instead of reopening a run. `toEvents` calls it
   *  for `prompt_result`; the host calls it on prompt failure and harness
   *  exit (#438). */
  endTurn(sessionId: string): SessionEventDraft[];
  /** Drop buffered harness text and pending cadence timers. Called when the
   *  harness exits or the host stops; must not emit events. */
  reset(): void;
}
