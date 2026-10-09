---
name: domain-rules
description: Emauria's eight non-negotiable domain rules as a review checklist — neutrality, immutability, traceability, privacy, soft delete, error handling, i18n, API conventions. Preloaded into the implementer, blueprint-implementer and reviewer agents via their autoloadSkills frontmatter; load it when writing or reviewing code outside those agents.
hide: true
---

# Emauria Domain Rules — Review Checklist

These are the non-negotiable domain rules for the Emauria platform. Every code change must comply. Violations break the product's integrity.

> **See also:** `docs/development/domain_rules.md` for the comprehensive human-readable guide with rationale and examples for each rule.

## 1. Neutrality (Spec 01, 06, NFR-11)

In any code that generates, formats, or presents content to users:

- No opinionated language, no superlatives, no recommendations
- Only descriptive, factual summaries
- Attribution patterns: "The authors report...", "The study found..."
- No causal claims beyond what authors state

**Forbidden patterns in user-facing strings:** "best", "worst", "should", "must", "recommend", "superior", "inferior", "groundbreaking", "revolutionary", imperative mood in summaries, unqualified causal claims.

## 2. Immutability (Spec 11, 14)

These entities are immutable: their **snapshot** (what was requested, configured, generated or sent: inputs, configuration, owner and parent ids, content) is written at insert and **never modified**:

- `SearchQuery`, `GenerationRun`, `PipelineRun`, `PDFReport`, `PodcastEpisode`, `AudioFile`, `Notification`

`GenerationRun`, `PipelineRun` and `Notification` rows also carry **execution columns**, written only through named repository functions: status and lifecycle (status, error message, attempt counter, start/complete/claim timestamps, the `updatedAt` liveness stamp), provenance and results recorded by the step that produces them, admin workflow (review, acknowledgement, supersede link, reminder stamp), owner interaction (read, dismissed, playback position) and soft-delete markers. `SearchQuery`, `PDFReport`, `PodcastEpisode` and `AudioFile` have no writer after insert. Writer inventory: `docs/development/data_model.md` *Immutable (No Updates Ever)*.

**Check:** No generic `update<Entity>(patch)` function and no PUT/PATCH route that writes a snapshot column; each write to an immutable row goes through a named function that sets execution columns only (e.g. `completePipelineRun`, `markGenerationRunRead`, `dismissNotification`). No database triggers; a Drizzle `$onUpdate` on `updatedAt` is allowed.

**Versioned entities** (edits create new versions, original preserved):

- `Summary`, `Pipeline` (config)

**Check:** The parent's `version` is incremented and each edit inserts an immutable snapshot into the sibling `*Versions` table (`docs/development/data_model.md` *Versioned (Edits Create New Versions)*); there are no `parentId` or `isBaseline` columns.

## 3. Traceability (Spec 11, 14)

Every generated output must link back to:

- Source articles (which DossierArticles were used)
- Search parameters (which SearchQuery produced the results)
- LLM model ID and generation timestamp
- Voice IDs for TTS-generated content

**Check:** New Drizzle tables carry the audit fields their mutability class requires (`docs/development/data_model.md` *Standard Audit Fields*: mutable entities spread `auditFields` and `softDeleteFields`, append-only rows need only `created_at`). Generation code captures model ID and timestamp.

## 4. Privacy and Data Isolation (Spec 04, 10, 13)

- User uploads are **never shared** between users (even for the same article)
- `DossierArticle` content is private to the dossier
- Global `Article` stores only shared open-access content
- No user data leaks across dossier boundaries

**Check:** Service queries always scope to `userId` and/or `dossierId`. No cross-user data access without explicit authorization check.

## 5. Soft Delete (Spec 11)

- User and admin deletions are soft deletes (`deletedAt`/`deletedBy`), consistently across entities
- Hard delete only via retention cleanup or GDPR erasure (the `DELETE /internal/users/:userId/data` routes, called per purged account by `services/user-service/src/jobs/account-cleanup.ts`; upload's route also has two live-user callers, see backend_patterns *GDPR user-data routes*)
- Retention reapers exist for notifications (`notification-retention-reaper.ts`), uploaded files (`file-cleanup.ts`), user accounts (`account-cleanup.ts`) and pipeline runs (`run-retention-purge.ts`); every other soft-deletable per-user entity has none yet and its rows stay until account erasure (#895)

**Check:** User-facing delete routes set `deletedAt` and never issue a DELETE. Reads filter soft-deleted rows by default (`WHERE deleted_at IS NULL`); a read that deliberately counts them (e.g. cooldown, dedup) says so in a comment. A new hard delete lives in a `src/jobs/` reaper or an internal erasure route.

## 6. Error Handling (Spec 15)

- Never fail silently — all errors logged (Pino) and user-notified
- Never expose internal service names in error messages (no "LLM", "ElevenLabs", "Docling", "Redis", "Drizzle" in user-facing text)
- Stream consumers: a message gets 3 attempts (`StreamConsumer` default `maxRetries = 3`), redelivered through pending-entry recovery, then goes to the DLQ; a `NonRetryableStreamError` goes to the DLQ at once. The entity is then marked failed and the user notified
- Synchronous calls: no fixed retry number. Adapters use their type's primitive (`docs/development/backend_patterns.md` *External Service Adapters → Resilience Primitives*; the LLM adapter loop is the single retry layer, ADR-020); service-to-service calls use `internalFetch` or a dedicated `buildRetryFetch` budget, including `maxRetries: 0` on webhook-ack paths (*Service Clients*, #717)
- Three error tiers: transient (auto-dismiss), action (persistent notification), system-wide (banner)

**Check:** Catch blocks log errors and propagate user-friendly messages. No swallowed exceptions. No internal implementation details in error responses.

## 7. No Hardcoded Strings (ADR-010, NFR-7)

- All user-facing text uses i18n keys (`react-i18next` frontend, `i18next` backend)
- No hardcoded locale-sensitive formatting (dates, numbers)
- `aria-label` values also translated

**Check:** No string literals in JSX/TSX that aren't i18n keys. No `new Date().toLocaleDateString()` without locale parameter.

## 8. API Conventions (Spec 12)

- All endpoints versioned under `/api/v1/`
- Consistent error response shape: `{ error: { code, message, messageKey, correlationId, details? } }`, rendered by `errorHandlerPlugin` (`packages/shared-utils/src/fastify/error-handler.ts`)
- Pagination: offset + total (`offsetPaginationSchema` / `offsetPaginatedResponseSchema`) for list UIs (#481, #482, #495); cursor (`applyCursorPagination`) for infinite feeds and internal batch scans
- Zod schemas from `shared-schemas` for request/response validation

**Check:** New routes follow versioned path pattern. Error responses use standard shape. List UIs use offset pagination with `total`; feeds and batch scans use cursor pagination.
