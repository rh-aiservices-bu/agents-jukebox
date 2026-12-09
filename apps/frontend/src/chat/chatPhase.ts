/**
 * #508 (M37) — the chat tab's agent-readiness phase, derived from the two
 * wire fields the page already polls: the durable `status` and the
 * reconciler's resettable `channelState` (`AgentSummary.channelState`).
 *
 * S23 measured the gap this closes: the agent projects `running` at +13.9 s
 * (first start) / +7.1 s (wake) while the chat channel is not up until
 * +35.2 s / +28.8 s, and the empty chat offered its start control the whole
 * time. `starting` = the sandbox is not up yet; `connecting` = a running
 * agent whose channel is not connected (the reconciler's 20 s grace, a
 * reconnect, a recorded `disconnected`, or no phase at all — `null` is the
 * DB's "an absence just began"); `ready` = the one state where a session
 * streams immediately.
 *
 * `null` means "not a readiness transition": off / stopping / error (the
 * WakeBanner and the status label speak for those) and a running row that is
 * not a chat composition (`none`) or hit the supervision bound
 * (`unavailable`, which projects `error` and the `errorCode` remedy) keep
 * the existing empty state and start control.
 */
import type { AgentChannelState, AgentStatus } from '@agents-jukebox/shared';

export type ChatPhase = 'starting' | 'connecting' | 'ready';

export function chatPhaseOf(
  status: AgentStatus,
  channelState: AgentChannelState | null | undefined,
): ChatPhase | null {
  if (status === 'starting') {
    return 'starting';
  }
  if (status !== 'running') {
    return null;
  }
  if (channelState === 'connected') {
    return 'ready';
  }
  if (
    channelState === undefined ||
    channelState === null ||
    channelState === 'connecting' ||
    channelState === 'disconnected'
  ) {
    return 'connecting';
  }
  return null;
}
