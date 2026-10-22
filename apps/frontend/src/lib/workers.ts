import type { SandboxPhase, SandboxSummary } from './sandboxStore';

// Mirror of the backend's five fixed harnesses — `apps/frontend` has no
// `@agents-jukebox/shared` dependency (package.json), so they are declared here.
// Rehomed from App.tsx by #43 (same mirror rule, new home); order matches the
// backend's HARNESS_NAMES (packages/shared/src/index.ts:11).
export const HARNESSES = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox'] as const;
export type Harness = (typeof HARNESSES)[number];

// Mirror of the launch label key (WORKER_LABEL_KEY — packages/shared). The
// frontend cannot import it (no shared dependency); the value must stay in
// sync with the backend's composeLaunchCreateRequest (launch.ts, composeLaunchCreateRequest).
const WORKER_LABEL_KEY = 'agents-jukebox.io/launch';

// Phases that count as "a worker is running on this repo" (decision
// 2026-10-19 #2: provisioning + starting + ready; stopped/completed/error are
// terminal and never warn — D7a). Positive list, NOT the inverse of
// TERMINAL_UI_PHASES: deleting/unspecified/unknown are neither terminal nor
// running, so they must not warn.
const RUNNING_PHASES: Partial<Record<SandboxPhase, true>> = {
  provisioning: true,
  starting: true,
  ready: true,
};

// Sandbox rows on `repo` with a running worker (#43): exact
// `agents-jukebox.io/launch` label-value match `<harness>-<repo>` for each of
// the five harnesses. No prefix or suffix parsing — suffix matching would
// false-positive (repo `a` matches a worker for `repo-a`), prefix matching is
// equally unanchored. Clone rows are excluded by label ABSENCE (they carry
// only `agents-jukebox.io/clone` = the bare repo name, clone.ts:101, never a
// launch label) — the sweeper's label-absence filter is the precedent
// (repos/sweeper.ts:32). `labels` is optional-chained: the store's rows carry
// the field, but absence must read as absent, and a row without the field
// must never crash the render.
export function workersOnRepo(repo: string, rows: SandboxSummary[]): SandboxSummary[] {
  return rows.filter(
    (row) =>
      RUNNING_PHASES[row.phase] === true &&
      HARNESSES.some((h) => row.labels?.[WORKER_LABEL_KEY] === `${h}-${repo}`),
  );
}
