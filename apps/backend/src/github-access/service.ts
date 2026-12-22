// #638 — the resolution logic behind a GitHub access request. The single
// implementation lives on the store (`snapshotAnswer`); this module keeps the
// names the routes/sweeper import. No side effects, no GitHub call (the App
// key lives with the token service; invariant 3).
import type { GithubAccessOutcome } from './github.js';
import type { GithubAccessStore } from './store.js';

export interface ResolveInput {
  agentId: string;
  repositoryFullName: string;
}

/** What the console can say right now, without calling GitHub. */
export async function resolveAccess(
  store: GithubAccessStore,
  input: ResolveInput,
): Promise<{ outcome: GithubAccessOutcome; installationId?: string }> {
  const answer = await store.snapshotAnswer(input);
  if (answer.installationId === undefined) {
    return { outcome: answer.outcome };
  }
  return { outcome: answer.outcome, installationId: answer.installationId };
}
