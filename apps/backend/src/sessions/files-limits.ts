// #379 — the compiled file-transfer defaults. A leaf module (no imports) so
// the env loader (`config.ts`) and the transfer broker share ONE home for the
// numbers without a module cycle.
export const SESSION_FILES_MAX_BYTES_DEFAULT = 104_857_600; // 100 MiB
export const SESSION_FILES_MAX_PER_REQUEST_DEFAULT = 20;
export const SESSION_FILES_RATE_PER_MINUTE_DEFAULT = 60;
