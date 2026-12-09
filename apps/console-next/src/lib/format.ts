/**
 * Small pure formatters (#522). No colour, no storage, no page content:
 * derived display strings only.
 */
import type { AgentStatus } from '@agents-jukebox/shared';

/** Up to two initials from the first two words; `?` for an empty name. */
export function initials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part !== '');
  if (parts.length === 0) return '?';
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

/** FNV-1a (32-bit) over the id, modulo the palette length: a stable avatar
 *  index derived from the id, never stored. */
export function avatarIndex(id: string, paletteSize: number): number {
  if (paletteSize <= 0) return 0;
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % paletteSize;
}

/** `HH:MM` in local time; `''` for an unparsable value. */
export function formatClock(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** Whole minutes until an ISO timestamp; `null` when absent/past/invalid. */
export function minutesUntil(
  iso: string | null | undefined,
  now: Date = new Date(),
): number | null {
  if (iso === null || iso === undefined) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const minutes = Math.ceil((date.getTime() - now.getTime()) / 60_000);
  return minutes > 0 ? minutes : null;
}

const STATUS_LABELS: Record<AgentStatus, string> = {
  off: 'Stopped',
  starting: 'Starting',
  running: 'Running',
  stopping: 'Stopping',
  error: 'Error',
};

export function statusLabel(status: AgentStatus): string {
  return STATUS_LABELS[status];
}

/** A one-line relative stamp for a session or agent card. */
export function formatWhen(iso: string | null | undefined, now: Date = new Date()): string {
  if (iso === null || iso === undefined) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfThen = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((startOfToday - startOfThen) / 86_400_000);
  if (days <= 0) return formatClock(iso);
  if (days === 1) return 'yesterday';
  return date.toLocaleDateString();
}
