import type { AgentSummary } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import { transitionNotification } from './agentNotifications';

function makeAgent(over: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id: '1',
    name: 'demo',
    description: '',
    ownerSub: 'user-1',
    harness: 'ompbox',
    storageMode: 'private',
    volumeName: 'agent-1',
    sharedVolumeName: null,
    generation: 1,
    createdAt: '2026-10-23T00:00:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
    status: 'off',
    role: 'owner',
    ...over,
  };
}

describe('transitionNotification', () => {
  it('maps to running -> success', () => {
    const agent = makeAgent({ status: 'running' });
    expect(transitionNotification({ agent, from: 'starting', to: 'running' })).toEqual({
      variant: 'success',
      title: 'demo is running',
    });
  });
  it('maps to off -> info', () => {
    const agent = makeAgent({ status: 'off' });
    expect(transitionNotification({ agent, from: 'stopping', to: 'off' })).toEqual({
      variant: 'info',
      title: 'demo stopped',
    });
  });
  it('maps to error -> danger with a description', () => {
    const agent = makeAgent({ status: 'error' });
    expect(transitionNotification({ agent, from: 'starting', to: 'error' })).toEqual({
      variant: 'danger',
      title: 'demo failed',
      description: 'The agent runtime reported an error.',
    });
  });
  it('maps starting and stopping to null', () => {
    const agent = makeAgent();
    expect(transitionNotification({ agent, from: 'off', to: 'starting' })).toBeNull();
    expect(transitionNotification({ agent, from: 'running', to: 'stopping' })).toBeNull();
  });
});

// The hook's wiring (useAgentStatusNotifications mounted in a page, a toast
// appearing on a scripted status change) is covered end-to-end by
// `src/pages/Agents.test.tsx` ("transition toast") — rendering `<App />` so
// the toast queue (`AlertToastGroup`, mounted by `App`) is on screen.
