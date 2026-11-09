/**
 * Presence (#201, M12 12.2) — the OSC 7501 tap parser, the per-agent
 * poll collector and the read-time resolver. app.ts/index.ts import
 * through this barrel; tests import the concrete modules.
 */
export { createPresenceCollector } from './collector.js';
export {
  APP_MAX,
  extractFrames,
  KEY_MAX,
  MSG_MAX_DECODED,
  type PresenceReport,
  REPORT_MAX_BYTES,
  TITLE_MAX_DECODED,
} from './parser.js';
export { resolvePresence } from './resolve.js';
