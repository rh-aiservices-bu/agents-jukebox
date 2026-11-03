import { describe, expect, it } from 'vitest';
import {
  agentNetworkRequestDecisionPath,
  agentNetworkRequestsPath,
  NETWORK_REQUEST_REASON_MAX_LENGTH,
} from '../network-requests.js';

describe('pending network-request constants (#111)', () => {
  it('pins the reject reason bound consumers key on', () => {
    expect(NETWORK_REQUEST_REASON_MAX_LENGTH).toBe(500);
  });
});

describe('agent network-request path builders (#111)', () => {
  const ID = 'a0000000-0000-4000-8000-000000000001';
  const CHUNK = 'allow_github_com_80';

  it('builds the pending-requests list path', () => {
    expect(agentNetworkRequestsPath(ID)).toBe(`/api/agents/${ID}/network-requests`);
  });

  it('builds the approve and reject decision paths', () => {
    expect(agentNetworkRequestDecisionPath(ID, CHUNK, 'approve')).toBe(
      `/api/agents/${ID}/network-requests/${CHUNK}/approve`,
    );
    expect(agentNetworkRequestDecisionPath(ID, CHUNK, 'reject')).toBe(
      `/api/agents/${ID}/network-requests/${CHUNK}/reject`,
    );
  });

  it('percent-encodes a slash in the inputs', () => {
    expect(agentNetworkRequestsPath('a/b')).toBe('/api/agents/a%2Fb/network-requests');
    expect(agentNetworkRequestDecisionPath(ID, 'chunk/1', 'approve')).toBe(
      `/api/agents/${ID}/network-requests/chunk%2F1/approve`,
    );
  });
});
