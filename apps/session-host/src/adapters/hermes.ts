// Hermes/ACP adapter (#378). Hermes speaks the same ACP notifications as
// OpenCode, so everything except the Hermes-specific surface is inherited:
// the 250 ms message coalescer, the payload splitter, tool/usage mapping and
// the turn lifecycle. This class overrides only what differs — the key, the
// skill directory, the approval option ids and the `session/load` acceptance
// rule. Duplicating the mapper here would create a second convention.
//
// Approval mapping is by option ID, never by `kind`: Hermes's
// `allow_session` carries kind `allow_always` (the id carries the
// semantics), while its `allow_always` is a permanent harness-side grant the
// console never offers or selects (D5, spike S24).
import { PERMISSION_OPTIONS, type PermissionOption } from '@agents-jukebox/shared';

import type { AcpPermissionReply, AcpPermissionRequest } from './adapter.js';
import { OpenCodeAdapter } from './opencode.js';

/** Hermes's ACP option ids (`acp_adapter/permissions.py:41-77`). Only the
 *  three that map to a Jukebox decision are ever selected. */
const ALLOW_ONCE_ID = 'allow_once';
const ALLOW_SESSION_ID = 'allow_session';
const DENY_ID = 'deny';

export class HermesAdapter extends OpenCodeAdapter {
  override readonly key = 'hmbox';
  override readonly canResume = true;

  override skillDir(home: string): string {
    return `${home}/.hermes/skills`;
  }

  override toPermissionOptions(request: AcpPermissionRequest): PermissionOption[] {
    const ids = new Set(
      (request.options ?? [])
        .map((option) => option.optionId)
        .filter((id): id is string => typeof id === 'string'),
    );
    const offered = new Set<PermissionOption>();
    if (ids.has(ALLOW_ONCE_ID)) offered.add('allow_once');
    if (ids.has(ALLOW_SESSION_ID)) offered.add('allow_session');
    // Synthesized cancel when the harness has no reject path.
    offered.add('deny');
    return PERMISSION_OPTIONS.filter((option) => offered.has(option));
  }

  override fromDecision(
    request: AcpPermissionRequest,
    decision: PermissionOption,
  ): AcpPermissionReply {
    const optionId =
      decision === 'deny'
        ? DENY_ID
        : decision === 'allow_session'
          ? ALLOW_SESSION_ID
          : ALLOW_ONCE_ID;
    const option = (request.options ?? []).find((entry) => entry.optionId === optionId);
    return option === undefined
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: option.optionId } };
  }

  /** A known `session/load` answers `{_meta, configOptions, models, modes}`;
   *  an unknown id answers `{}` (not an error), so `{}` must not count as a
   *  resume (D6). */
  isLoadResultValid(result: unknown): boolean {
    return (
      typeof result === 'object' &&
      result !== null &&
      ['models', 'modes', 'configOptions', '_meta'].some((key) => key in result)
    );
  }
}
