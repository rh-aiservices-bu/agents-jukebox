import { describe, expect, it } from 'vitest';
import {
  agentTermPath,
  agentTermTicketPath,
  TERM_CLOSE_AGENT_NOT_RUNNING,
  TERM_CLOSE_INVALID_FRAME,
  TERM_CLOSE_NOT_FOUND,
  TERM_CLOSE_REVOKED,
} from '../term.js';

describe('term close codes (#81, #150)', () => {
  it('pins the close codes consumers key on', () => {
    expect(TERM_CLOSE_INVALID_FRAME).toBe(4400);
    expect(TERM_CLOSE_REVOKED).toBe(4403);
    expect(TERM_CLOSE_NOT_FOUND).toBe(4404);
    expect(TERM_CLOSE_AGENT_NOT_RUNNING).toBe(4409);
  });
});

describe('agent term path builders (#81)', () => {
  const ID = 'a0000000-0000-4000-8000-000000000001';

  it('builds the ticket mint path', () => {
    expect(agentTermTicketPath(ID)).toBe(`/api/agents/${ID}/term/ticket`);
  });

  it('builds the websocket upgrade path', () => {
    expect(agentTermPath(ID)).toBe(`/term/${ID}`);
  });

  it('percent-encodes a slash in the input', () => {
    expect(agentTermTicketPath('a/b')).toBe('/api/agents/a%2Fb/term/ticket');
    expect(agentTermPath('a/b')).toBe('/term/a%2Fb');
  });
});
