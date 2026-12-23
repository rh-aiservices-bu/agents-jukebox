/**
 * Chat view model (#359, M24) — a pure fold from the shared session event
 * union (`packages/shared/src/sessions.ts`, seven kinds) to render items.
 * No React, no I/O. Consecutive agent (or user) text chunks with the same
 * author merge into one message; `tool` events with the same `callId` and
 * `permission` events with the same `requestId` update one item in place at
 * its original position; `status`/`lifecycle` drive the header and turn
 * flags; `file`/`usage` have no UI in #359. Event shapes are never
 * redeclared here.
 */
import type { PermissionOption, SessionEvent, SessionStatusEvent } from '@agents-jukebox/shared';

export interface ChatMessageItem {
  kind: 'message';
  key: string;
  role: 'user' | 'agent';
  /** `thinking` is the harness reasoning stream, rendered as a collapsed row;
   *  absent means ordinary conversation text. */
  variant?: 'text' | 'thinking';
  /** The event time of the run's first chunk. */
  at?: string;
  authorSub?: string;
  authorName?: string;
  text: string;
  final: boolean;
}

export interface ChatToolItem {
  kind: 'tool';
  key: string;
  callId: string;
  name: string;
  state: 'started' | 'updated' | 'finished';
  summary?: string;
  outcome?: 'ok' | 'failed';
}

export interface ChatPermissionItem {
  kind: 'permission';
  key: string;
  requestId: string;
  state: 'requested' | 'decided' | 'expired';
  description?: string;
  options?: PermissionOption[];
  decision?: PermissionOption;
  /** The deciding user's subject from the decided event. */
  decidedBy?: string;
  /** The deciding user's display name (optional: events stored before
   *  #360's fix carry only the subject, so consumers fall back to
   *  `decidedBy`). */
  decidedByName?: string;
}

/** #376 — the restart boundary: the host started a new harness session where
 *  a load failed or was not declared. A list item, not a message: the history
 *  above it stays exactly as stored. */
export interface ChatBoundaryItem {
  kind: 'boundary';
  key: string;
}

export type ChatItem = ChatMessageItem | ChatToolItem | ChatPermissionItem | ChatBoundaryItem;

export interface ChatView {
  items: ChatItem[];
  agentState: SessionStatusEvent['payload']['state'] | undefined;
  turnRunning: boolean;
  sessionEnded: boolean;
}

// Compile-time exhaustiveness proof: a new shared event kind fails the build
// at this call instead of being silently dropped.
function assertNeverEvent(event: never): never {
  throw new Error(`Unhandled session event: ${String(event)}`);
}

export function foldSessionEvents(events: readonly SessionEvent[]): ChatView {
  const items: ChatItem[] = [];
  let agentState: ChatView['agentState'];
  let turnRunning = false;
  let sessionEnded = false;
  const seenSeqs = new Set<number>();
  const toolIndexes = new Map<string, number>();
  const permissionIndexes = new Map<string, number>();
  // The messageId of the item at the tail of `items` while that item is a
  // message; consulted only when the next event would merge into it.
  let tailMessageId: string | undefined;

  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (const event of sorted) {
    if (seenSeqs.has(event.seq)) {
      continue;
    }
    seenSeqs.add(event.seq);

    switch (event.type) {
      case 'message': {
        const payload = event.payload;
        const variant = payload.kind === 'thinking' ? 'thinking' : 'text';
        const authorSub = payload.author?.sub;
        const previous = items[items.length - 1];
        const sameMessage =
          previous?.kind === 'message' &&
          previous.role === payload.role &&
          (previous.variant === undefined ? 'text' : previous.variant) === variant &&
          previous.authorSub === authorSub &&
          !previous.final &&
          (tailMessageId === undefined ||
            payload.messageId === undefined ||
            tailMessageId === payload.messageId);
        if (sameMessage && previous !== undefined) {
          // The host splits agent text at the payload bound; append verbatim
          // (no separator) and take the newest final flag.
          previous.text += payload.text;
          previous.final = payload.final;
          if (tailMessageId === undefined) {
            tailMessageId = payload.messageId;
          }
        } else {
          tailMessageId = payload.messageId;
          const item: ChatMessageItem = {
            kind: 'message',
            // `seq` is unique per session (duplicate seqs are dropped above)
            // and stable for the item's lifetime, so a host that reuses a
            // `messageId` across two non-mergeable messages can never
            // collide two React keys.
            key: `message:${event.seq}`,
            role: payload.role,
            variant,
            at: event.at,
            text: payload.text,
            final: payload.final,
          };
          if (authorSub !== undefined) {
            item.authorSub = authorSub;
          }
          if (payload.author?.name !== undefined) {
            item.authorName = payload.author.name;
          }
          items.push(item);
        }
        if (variant === 'text' && payload.role === 'user' && payload.final) {
          turnRunning = true;
        }
        break;
      }
      case 'tool': {
        const payload = event.payload;
        const key = `tool:${payload.callId}`;
        const index = toolIndexes.get(key);
        if (index === undefined) {
          toolIndexes.set(key, items.length);
          const item: ChatToolItem = {
            kind: 'tool',
            key,
            callId: payload.callId,
            name: payload.name,
            state: payload.state,
          };
          if (payload.summary !== undefined) {
            item.summary = payload.summary;
          }
          if (payload.outcome !== undefined) {
            item.outcome = payload.outcome;
          }
          items.push(item);
        } else {
          const existing = items[index];
          if (existing?.kind === 'tool') {
            existing.state = payload.state;
            if (payload.summary !== undefined) {
              existing.summary = payload.summary;
            }
            if (payload.outcome !== undefined) {
              existing.outcome = payload.outcome;
            }
          }
        }
        break;
      }
      case 'permission': {
        const payload = event.payload;
        const key = `permission:${payload.requestId}`;
        const index = permissionIndexes.get(key);
        if (index === undefined) {
          // A late join may see only the decision; create the item anyway.
          permissionIndexes.set(key, items.length);
          const item: ChatPermissionItem = {
            kind: 'permission',
            key,
            requestId: payload.requestId,
            state: payload.state,
          };
          if (payload.description !== undefined) {
            item.description = payload.description;
          }
          if (payload.options !== undefined) {
            item.options = payload.options;
          }
          if (payload.decision !== undefined) {
            item.decision = payload.decision;
          }
          if (payload.decidedBy !== undefined) {
            item.decidedBy = payload.decidedBy;
          }
          if (payload.decidedByName !== undefined) {
            item.decidedByName = payload.decidedByName;
          }
          items.push(item);
        } else {
          const existing = items[index];
          if (existing?.kind === 'permission') {
            existing.state = payload.state;
            if (payload.description !== undefined) {
              existing.description = payload.description;
            }
            if (payload.options !== undefined) {
              existing.options = payload.options;
            }
            if (payload.decision !== undefined) {
              existing.decision = payload.decision;
            }
            if (payload.decidedBy !== undefined) {
              existing.decidedBy = payload.decidedBy;
            }
            if (payload.decidedByName !== undefined) {
              existing.decidedByName = payload.decidedByName;
            }
          }
        }
        break;
      }
      case 'status': {
        agentState = event.payload.state;
        turnRunning = event.payload.state === 'working' || event.payload.state === 'blocked';
        break;
      }
      case 'lifecycle': {
        const payload = event.payload;
        if (payload.state === 'started' && payload.continuesFrom !== undefined) {
          // #376 — the marker sits at its seq, between the events stored
          // before and after the restart; it never touches turnRunning or the
          // session state.
          items.push({ kind: 'boundary', key: `boundary:${event.seq}` });
        } else if (payload.state === 'turn_started') {
          turnRunning = true;
        } else if (payload.state === 'turn_ended') {
          turnRunning = false;
        } else if (event.payload.state === 'ended') {
          sessionEnded = true;
          turnRunning = false;
        }
        break;
      }
      case 'file':
      case 'usage':
        break;
      // #638 — GitHub-access signals are the connect card's live signal, not
      // a chat item; the card reads the requests route for the resolved row.
      case 'github':
        break;
      default:
        assertNeverEvent(event);
    }
  }

  return { items, agentState, turnRunning, sessionEnded };
}

/** #375 — true when an agent-origin event arrived after `afterSeq` (the
 *  accepted user message's seq). Any event kind except a user-role `message`
 *  counts, so the host's `status` (including #450's
 *  `session_not_loaded` error), `lifecycle`, `tool`, `permission`, `usage`
 *  or agent `message` ends the waking state. */
export function hasAgentEventAfter(events: readonly SessionEvent[], afterSeq: number): boolean {
  return events.some(
    (event) => event.seq > afterSeq && !(event.type === 'message' && event.payload.role === 'user'),
  );
}
