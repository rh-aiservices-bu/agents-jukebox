// #585 — start-timing fields are the one content-free comparison surface: a
// closed vocabulary, fixed keys, numbers only, no negative phase. These cases
// pin the math and the reconcile classification; the store round-trip is
// DB-gated in agent-runtime-store.integration.test.ts.
import { expect, it } from 'vitest';

import {
  acceptedForIntent,
  reconcileStartIntent,
  startTimingFields,
  wireStartTrigger,
} from '../agents/start-timing.js';

const T0 = new Date('2026-12-09T20:00:00.000Z');
const at = (ms: number): Date => new Date(T0.getTime() + ms);

it('computes every phase delta and keeps the fixed enum keys', () => {
  const fields = startTimingFields({
    agentId: 'agent-1',
    harness: 'ocbox',
    trigger: 'wake',
    outcome: 'channel',
    intentAt: T0,
    acceptedAt: at(400),
    runningAt: at(2_400),
    channelAt: at(3_000),
  });
  expect(fields).toEqual({
    agentId: 'agent-1',
    harness: 'ocbox',
    trigger: 'wake',
    outcome: 'channel',
    intentAt: T0.toISOString(),
    intentToStartMs: 400,
    startToRunningMs: 2_000,
    runningToChannelMs: 600,
    requestToRunningMs: 2_400,
    requestToChannelMs: 3_000,
  });
});

it('omits a phase whose endpoint is missing or out of order', () => {
  const fields = startTimingFields({
    agentId: 'agent-1',
    harness: 'ocbox',
    trigger: 'manual',
    outcome: 'running',
    intentAt: T0,
    acceptedAt: at(-1_000), // a stale accept from an earlier run
  });
  expect(fields).not.toHaveProperty('intentToStartMs');
  expect(fields).not.toHaveProperty('startToRunningMs');
  expect(fields).not.toHaveProperty('requestToRunningMs');
  expect(fields).toMatchObject({ outcome: 'running', trigger: 'manual' });
});

it('omits only the segment whose endpoints are reversed', () => {
  // #603: a recorded running observation that postdates the hello (the same
  // tick) keeps the start -> running split and drops the impossible
  // running -> channel one. Never negative, never clamped.
  const fields = startTimingFields({
    agentId: 'agent-1',
    harness: 'ocbox',
    trigger: 'manual',
    outcome: 'channel',
    intentAt: T0,
    acceptedAt: at(400),
    runningAt: at(3_500),
    channelAt: at(3_000),
  });
  expect(fields).toMatchObject({
    intentToStartMs: 400,
    startToRunningMs: 3_100,
    requestToRunningMs: 3_500,
    requestToChannelMs: 3_000,
  });
  expect(fields).not.toHaveProperty('runningToChannelMs');
});

it('maps the stored trigger to the closed vocabulary', () => {
  expect(wireStartTrigger('manual')).toBe('manual');
  expect(wireStartTrigger('wake')).toBe('wake');
  expect(wireStartTrigger('reconcile')).toBe('reconcile');
  expect(wireStartTrigger(null)).toBe('reconcile');
  expect(wireStartTrigger('click')).toBe('reconcile');
});

it('classifies a NULL intent and a stale intent as reconcile from the claim', () => {
  const claimedAt = at(10_000);
  expect(
    reconcileStartIntent(
      { startIntentAt: null, startIntentTrigger: null, runningSince: null },
      claimedAt,
    ),
  ).toEqual({ trigger: 'reconcile', intentAt: claimedAt });

  // The intent predates the current run: a stale stamp from a previous start.
  const runningSince = at(5_000);
  expect(
    reconcileStartIntent(
      { startIntentAt: T0, startIntentTrigger: 'wake', runningSince },
      claimedAt,
    ),
  ).toEqual({ trigger: 'reconcile', intentAt: claimedAt });
});

it('keeps a fresh intent and its trigger', () => {
  const claimedAt = at(10_000);
  const startIntentAt = at(9_000);
  expect(
    reconcileStartIntent(
      { startIntentAt, startIntentTrigger: 'wake', runningSince: null },
      claimedAt,
    ),
  ).toEqual({ trigger: 'wake', intentAt: startIntentAt });
});

it('drops an accept older than its intent', () => {
  expect(acceptedForIntent(T0, null)).toBeUndefined();
  expect(acceptedForIntent(T0, at(-1))).toBeUndefined();
  const accepted = at(1);
  expect(acceptedForIntent(T0, accepted)).toBe(accepted);
});
