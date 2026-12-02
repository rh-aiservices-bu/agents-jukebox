// Credential relay barrel (#87): routes, store, profiles and scrub for
// `app.ts`, `index.ts` and tests.

export type { CredentialProfileInput, RegeneratedProfile, RegenerationInput } from './profiles.js';
export {
  AUTH_STYLE_BY_HARNESS,
  credentialProviderName,
  generateCredentialProfile,
  regenerateCredentialProfile,
} from './profiles.js';
export type {
  CredentialRefreshLog,
  ProfileRefreshReport,
  RefreshCredentialProfilesDeps,
} from './refresh.js';
export { refreshCredentialProfiles } from './refresh.js';
export type { CredentialGateway, CredentialRouteDeps } from './routes.js';
export { CREDENTIAL_BODY_MAX_BYTES, registerCredentialRoutes } from './routes.js';
export type { PinoLogMethod } from './scrub.js';
export { createScrubHook, registerSecret, resetSecretsForTests, scrubSecrets } from './scrub.js';
export type { CredentialStore } from './store.js';
export { bindCredentialStore } from './store.js';
export type { CreateCredentialFields, Validated } from './validation.js';
export { parseCreateCredentialBody } from './validation.js';
