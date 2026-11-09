/**
 * Presence (#201/#202, M12 12.2/12.3) — the OSC 7501 tap parser, the
 * per-agent poll collector, the screen-manifest rule packs + evaluator
 * and the read-time resolver. app.ts/index.ts import
 * through this barrel; tests import the concrete modules.
 */
export { createPresenceCollector } from './collector.js';
export {
  aggregateManifestVerdicts,
  evaluatePresence,
  evaluatePresenceDetailed,
  type ManifestState,
  type PresenceEvaluation,
  type PresenceEvidence,
  type PresenceGate,
  type PresencePack,
  type PresenceRule,
  type PresenceVerdict,
} from './evaluate.js';
export {
  compilePresencePack,
  loadPresencePacks,
  PRESENCE_MANIFESTS_DIR,
} from './packs.js';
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
