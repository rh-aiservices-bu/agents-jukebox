// Terminal bridge protocol constants shared by the two protocol homes:
// apps/backend/src/term/term.ts (server) and
// apps/frontend/src/term/Terminal.tsx (client). Change both sides
// together — see docs/architecture/overview.md § Terminal frame protocol.
// #81 adds the per-agent ticket path builders and the agent-specific
// close codes (4409 joins the pre-existing 4400/4404); #150 adds the live
// revocation close (4403).

/** Malformed/invalid in-band frame (bad JSON, unknown type, oversized
 *  stdin watermark breach). */
export const TERM_CLOSE_INVALID_FRAME = 4400;
/** #150: the principal's authorization was revoked while the socket was
 *  open (a share removed, the agent deleted) — re-decided from a fresh row. */
export const TERM_CLOSE_REVOKED = 4403;
/** The gateway reports the sandbox missing after the handshake. */
export const TERM_CLOSE_NOT_FOUND = 4404;
/** #81: the agent is authorized but not `running` at upgrade time. */
export const TERM_CLOSE_AGENT_NOT_RUNNING = 4409;

/** `POST` route that mints a 30 s single-use ticket bound to this agent id
 *  and the caller's principal snapshot (#81, D2/D3). */
export function agentTermTicketPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/term/ticket`;
}

/** Websocket upgrade target for a per-agent terminal (#81, D4). */
export function agentTermPath(agentId: string): string {
  return `/term/${encodeURIComponent(agentId)}`;
}
