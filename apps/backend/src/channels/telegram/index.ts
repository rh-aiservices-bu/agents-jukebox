// Telegram notifications channel barrel (#390, M28 28.5; ADR-019). Owns the
// console-side route surface (five owner routes and three service routes),
// its store seam, the link-code crypto and the console env loader.

import type { AgentLookup } from '../../agents/access.js';
import type { TelegramChannelStore } from './store.js';

// #390 — the console retention sweep's bound, usable with the channel off
// (no bot, no routes, no bound store seam needed).
export { purgeExpiredChannelNotifications } from '../../db/stores/telegram-channel-store.js';
export {
  loadTelegramChannelConfig,
  TELEGRAM_NOTIFICATIONS_RETENTION_DAYS_DEFAULT,
  type TelegramChannelConsoleConfig,
} from './config.js';
export { registerTelegramChannelRoutes, type TelegramChannelRouteDeps } from './routes.js';
export { registerTelegramServiceRoutes } from './service-routes.js';
export { bindTelegramChannelStore } from './store.js';

/** What `createApp`'s channel block needs. */
export interface TelegramChannelDeps {
  store: TelegramChannelStore;
  consoleBaseUrl: string;
  authorizeAgentOwner: (agentId: string, userSub: string) => Promise<AgentLookup>;
  botUsername?: string;
}
