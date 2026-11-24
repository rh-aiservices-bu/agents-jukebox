// #236 — the DELETE's one time budget (plan § Decisions "#236 approach"):
// a single deadline for the whole `DELETE /api/agents/:id` request, derived
// from the values the Route formula already documents
// (`infra/helm/agents-jukebox/values.yaml`'s route block):
//
//   lock wait (AGENT_LOCK_WAIT_TIMEOUT_MS)
// + 2 x sandbox delete (AGENT_SANDBOX_DELETE_TIMEOUT_MS: admission + wait)
// + the volume step (DELETE_VOLUME_STEP_RESERVE_MS)
// - the response margin (DELETE_RESPONSE_MARGIN_MS)
//
// = 125_000 ms at the compiled-in defaults, i.e. DELETE + the 5 s margin
// stays inside the chart's `route.timeoutSeconds: 130` for ANY credential
// count. The budget is derived, never a knob: raising a lock/delete bound
// raises it automatically. `GATEWAY_RPC_TIMEOUT_MS` is deliberately not in
// the sum — it prices one credential attempt (2 x it per row), so raising
// it shrinks how many rows fit per attempt instead of moving the Route
// contract. Pure arithmetic: no imports, no I/O, no clock.

/** #236 — the volume step's own request bound (`volumes.ts`'s
 *  `request.setTimeout(10_000)`): reserved out of every budget decision. */
export const DELETE_VOLUME_STEP_RESERVE_MS = 10_000;

/** #236 — router + response headroom under `route.timeoutSeconds`. */
export const DELETE_RESPONSE_MARGIN_MS = 5_000;

/** #236 — `30_000 + 2 x 45_000 + 10_000 - 5_000`: the derivation at the
 *  compiled-in `AGENT_LOCK_WAIT_TIMEOUT_MS` / `AGENT_SANDBOX_DELETE_TIMEOUT_MS`
 *  defaults. Used when the route is not wired with a derived budget. */
export const DELETE_BUDGET_DEFAULT_MS = 125_000;

/** #236 — `GATEWAY_RPC_TIMEOUT_MS`'s compiled-in default (`config.ts`): one
 *  gateway delete's per-call deadline, the unit the per-row gate reserves. */
export const DELETE_CALL_BOUND_DEFAULT_MS = 15_000;

export interface DeleteBudgetInput {
  lockWaitMs: number;
  deleteTimeoutMs: number;
}

/** The DELETE's whole-request budget: the fixed legs at their own bounds
 *  plus the volume step, minus the response margin. */
export function deriveDeleteBudgetMs(input: DeleteBudgetInput): number {
  return (
    input.lockWaitMs +
    2 * input.deleteTimeoutMs +
    DELETE_VOLUME_STEP_RESERVE_MS -
    DELETE_RESPONSE_MARGIN_MS
  );
}

/** #236 — the per-credential-row admission gate: start a row's teardown
 *  only when the remaining budget funds its TWO gateway calls (provider,
 *  then profile — each bounded by `callBoundMs`) AND still leaves the
 *  volume step its own reserve. One decision per row, so a row's pair is
 *  admitted or refused together (never a provider without its profile). */
export function canFundCredentialTeardown(remainingMs: number, callBoundMs: number): boolean {
  return remainingMs >= DELETE_VOLUME_STEP_RESERVE_MS + 2 * callBoundMs;
}
