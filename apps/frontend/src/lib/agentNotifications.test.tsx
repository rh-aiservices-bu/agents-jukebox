import type { AgentSummary } from '@agents-jukebox/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAgent as makeAgentDetail, makePresence, toSummary } from '../test/fixtures';
import {
  PRESENCE_TOAST_RATE_MS,
  presenceNotification,
  presenceToastAllowed,
  transitionNotification,
} from './agentNotifications';

// Reuses `test/fixtures.ts`'s `makeAgent`/`toSummary` (added in this PR) —
// quality review L9.
function makeAgent(over: Partial<AgentSummary> = {}): AgentSummary {
  return toSummary(makeAgentDetail({ id: '1', volumeName: 'agent-1', ...over }));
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

describe('presenceNotification', () => {
  it('maps entering blocked to a warning toast with the msg', () => {
    const agent = makeAgent({ presence: makePresence() });
    expect(presenceNotification({ agent, from: 'working', to: 'blocked' })).toEqual({
      variant: 'warning',
      title: 'demo needs you',
      description: 'waiting for you: Allow /usr/bin/curl?',
    });
  });

  it('maps a blocked without msg to a warning toast without a description', () => {
    const agent = makeAgent({
      presence: makePresence({ msg: undefined, kind: undefined }),
    });
    expect(presenceNotification({ agent, from: 'working', to: 'blocked' })).toEqual({
      variant: 'warning',
      title: 'demo needs you',
    });
  });

  it('maps entering done to a success toast', () => {
    const agent = makeAgent({
      presence: makePresence({ state: 'done', msg: undefined, kind: undefined }),
    });
    expect(presenceNotification({ agent, from: 'working', to: 'done' })).toEqual({
      variant: 'success',
      title: 'demo is done',
    });
  });

  it('maps idle, working and error to null', () => {
    for (const state of ['idle', 'working', 'error'] as const) {
      const agent = makeAgent({
        presence: makePresence({ state, msg: undefined, kind: undefined }),
      });
      expect(presenceNotification({ agent, from: 'idle', to: state })).toBeNull();
    }
  });
});

// The hook's wiring (useAgentStatusNotifications mounted in a page, a toast
// appearing on a scripted status change) is covered end-to-end by
// `src/pages/Agents.test.tsx` ("transition toast") — rendering `<App />` so
// the toast queue (`AlertToastGroup`, mounted by `App`) is on screen. The
// presence rate limit is a pure function with an explicit `now`; its
// window is pinned by unit tests below with fake timers.

describe('presenceToastAllowed rate limit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires immediately once, drops a repeat within 60 s, fires again after', () => {
    const t0 = Date.now();
    expect(presenceToastAllowed('probe-a', 'blocked', t0)).toBe(true);
    expect(presenceToastAllowed('probe-a', 'blocked', t0 + PRESENCE_TOAST_RATE_MS - 1)).toBe(false);
    expect(presenceToastAllowed('probe-a', 'blocked', t0 + PRESENCE_TOAST_RATE_MS)).toBe(true);
  });

  it('keys are per agent per state', () => {
    const t0 = Date.now();
    expect(presenceToastAllowed('probe-b', 'blocked', t0)).toBe(true);
    expect(presenceToastAllowed('probe-b', 'done', t0)).toBe(true);
    expect(presenceToastAllowed('probe-c', 'blocked', t0)).toBe(true);
    expect(presenceToastAllowed('probe-b', 'blocked', t0 + 1_000)).toBe(false);
    expect(presenceToastAllowed('probe-b', 'done', t0 + 1_000)).toBe(false);
  });
});
