/**
 * Admin harness-catalog API (#90) plus the enabled-only read the create
 * modal uses. Wire types and paths come only from `@agents-jukebox/shared`;
 * every call goes through `apiJson`/`apiFetch`, so a mid-session 401 still
 * ends the SPA session (`lib/api.ts`).
 */
import {
  adminHarnessesPath,
  adminHarnessPath,
  type CreateHarnessRequest,
  type Harness,
  type HarnessCatalogEntry,
  harnessesPath,
  type UpdateHarnessRequest,
} from '@agents-jukebox/shared';
import { apiFetch, apiJson, jsonRequest } from './api';

/** The enabled catalog — the create modal's harness list (any session). */
export function listEnabledHarnesses(): Promise<HarnessCatalogEntry[]> {
  return apiJson<HarnessCatalogEntry[]>(harnessesPath());
}

/** Every row, disabled included (admin only; the backend enforces it). */
export function listAllHarnesses(): Promise<HarnessCatalogEntry[]> {
  return apiJson<HarnessCatalogEntry[]>(adminHarnessesPath());
}

export function createHarness(req: CreateHarnessRequest): Promise<HarnessCatalogEntry> {
  return apiJson<HarnessCatalogEntry>(adminHarnessesPath(), jsonRequest('POST', req));
}

export function updateHarness(
  key: Harness,
  req: UpdateHarnessRequest,
): Promise<HarnessCatalogEntry> {
  return apiJson<HarnessCatalogEntry>(adminHarnessPath(key), jsonRequest('PUT', req));
}

export async function deleteHarness(key: Harness): Promise<void> {
  await apiFetch(adminHarnessPath(key), { method: 'DELETE' });
}
