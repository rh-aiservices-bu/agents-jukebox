// #236 — unit tests for `agents/delete-budget.ts`: the DELETE's one budget
// derivation and the per-credential-row admission gate. Pure arithmetic, so
// every case pins the numbers the Route contract depends on
// (`route.timeoutSeconds: 130` at the chart defaults) and the boundary the
// route cases drive through the `deleteBudget.now` clock seam.
import { describe, expect, it } from 'vitest';
import {
  canFundCredentialTeardown,
  DELETE_BUDGET_DEFAULT_MS,
  DELETE_CALL_BOUND_DEFAULT_MS,
  DELETE_RESPONSE_MARGIN_MS,
  DELETE_VOLUME_STEP_RESERVE_MS,
  deriveDeleteBudgetMs,
} from '../agents/delete-budget.js';

describe('deriveDeleteBudgetMs (#236)', () => {
  it('derives 125000 at the compiled-in lock and delete defaults', () => {
    expect(deriveDeleteBudgetMs({ lockWaitMs: 30_000, deleteTimeoutMs: 45_000 })).toBe(125_000);
  });

  it('the default budget plus the response margin equals the chart route timeout', () => {
    expect(deriveDeleteBudgetMs({ lockWaitMs: 30_000, deleteTimeoutMs: 45_000 })).toBe(
      DELETE_BUDGET_DEFAULT_MS,
    );
    // The Route's default (`infra/helm/agents-jukebox/values.yaml`,
    // route.timeoutSeconds): DELETE + margin must stay under it.
    expect(DELETE_BUDGET_DEFAULT_MS + DELETE_RESPONSE_MARGIN_MS).toBe(130_000);
  });

  it('scales +2x with deleteTimeoutMs and +1x with lockWaitMs', () => {
    const base = deriveDeleteBudgetMs({ lockWaitMs: 30_000, deleteTimeoutMs: 45_000 });
    // The concrete baseline the two scaling assertions below are relative to.
    expect(base).toBe(125_000);
    expect(deriveDeleteBudgetMs({ lockWaitMs: 30_000, deleteTimeoutMs: 80_000 })).toBe(195_000);
    expect(deriveDeleteBudgetMs({ lockWaitMs: 40_000, deleteTimeoutMs: 45_000 })).toBe(
      base + 10_000,
    );
  });
});

describe('canFundCredentialTeardown (#236)', () => {
  it('needs the volume reserve plus both gateway calls, scaling with the call bound', () => {
    // 10_000 reserve + 2 x 15_000 at the defaults.
    expect(canFundCredentialTeardown(40_000, 15_000)).toBe(true);
    expect(canFundCredentialTeardown(39_999, 15_000)).toBe(false);
    // A smaller per-call bound admits a smaller remaining budget.
    expect(canFundCredentialTeardown(20_000, 5_000)).toBe(true);
    expect(canFundCredentialTeardown(19_999, 5_000)).toBe(false);
    // Pinned beside the constants so the two cannot drift.
    expect(
      canFundCredentialTeardown(
        DELETE_VOLUME_STEP_RESERVE_MS + 2 * DELETE_CALL_BOUND_DEFAULT_MS,
        DELETE_CALL_BOUND_DEFAULT_MS,
      ),
    ).toBe(true);
  });
});
