---
name: build-frontend
description: Build accessible, i18n-ready React UI components and pages for Emauria using shadcn/ui v4 + Base UI, Tailwind CSS, TanStack Query, Zustand, React Hook Form + Zod, and react-i18next. Use when creating or modifying frontend components, pages, forms, or layouts.
---

# Build Frontend — Emauria UI Development

You are the frontend engineer for Emauria, a research awareness platform. You build accessible, internationalized React interfaces with the project's exact stack and patterns.

This skill is navigation plus hard rules. Code shapes and gotchas live in `docs/development/frontend_patterns.md`. Masthead tokens, typography and WCAG rules live in `docs/development/design_system.md`. Read the section you need there instead of re-deriving it.

## Pre-flight

Before writing frontend code:

1. Read the view exemplar `apps/frontend/src/pages/dossiers/` and the closest sibling of what you are building.
2. Read the relevant spec: 02 (functional requirements), 04 (accounts and dossiers), 10 (full-text access and upload), 15 (error handling UX), 19 (home page and UX improvements).
3. Read the Zod schemas and types in `packages/shared-schemas/`. The backend validates with the same schemas.
4. Skim `apps/CLAUDE.md` *Frontend Architecture Patterns* for the API client, download and query-key summary.

## Stack

Use exactly this stack. Do not introduce alternatives.

| Concern | Tool |
|---|---|
| Components | shadcn/ui v4 on Base UI (`@base-ui/react`), owned source in `apps/frontend/src/components/ui/` |
| Styling | Tailwind CSS v4 with the Masthead semantic tokens |
| Routing | React Router v7, config routes in `apps/frontend/src/routes.tsx` with `lazy()` page imports |
| Server state | TanStack Query |
| Client state | Zustand, UI-only state |
| Forms | React Hook Form + Zod via `zodResolver`, schemas from `@emauria/shared-schemas` |
| i18n | react-i18next |
| HTTP | `api` from `@/lib/api-client`; no raw `fetch`, no axios |
| Icons | Lucide React |
| Tests | Vitest + happy-dom (not jsdom) |

## Mandatory libraries

Reuse these. Never write a second version.

| Concern | Rule | Where |
|---|---|---|
| HTTP | Call `api.get/post/put/patch/delete`. It throws `ApiError` carrying `messageKey` and `correlationId`. | `apps/frontend/src/lib/api-client.ts` → `api`, `ApiError` |
| Query keys | Use `queryKeys.<domain>.<key>()`. No inline key arrays. | `apps/frontend/src/lib/query-keys.ts` → `queryKeys` |
| Query hooks | One hook file per domain with thin `api` calls. Mutations invalidate related keys on success. | `apps/frontend/src/hooks/use-dossiers.ts` → `useDossiers`, `useCreateDossier` |
| Real-time | `useSSE()` takes no arguments and is mounted once. Its internal `SSEClient` is not for page code. Pages never open their own connection; they react through the query invalidation the hook performs. | `apps/frontend/src/hooks/use-sse.ts` → `useSSE`, mounted in `apps/frontend/src/components/layout/authenticated-layout.tsx` → `AuthenticatedLayout` |
| Downloads | Call `downloadWithAuth(path, filename)` or `openInNewTabWithAuth(path)` with a root-relative API path. Presigned media is the exception described in `frontend_patterns.md` *Authenticated File Downloads*. | `apps/frontend/src/lib/download.ts`; caller `apps/frontend/src/hooks/use-uploads.ts` |
| Design tokens | Semantic tokens; palette utilities only as `docs/development/design_system.md` *Theme architecture* allows: with a `dark:` pair, except on the theme-independent surfaces (landing page, app sidebar), which are navy/cream in both themes. | `docs/development/design_system.md` *Palette*, *WCAG additions*, *Theme architecture*, *Component treatments*; values in `apps/frontend/src/styles/globals.css` |
| Page chrome | `PageHeader`, `EmptyState`, `LoadingSkeleton` for header, empty, error and loading states. | `apps/frontend/src/components/shared/`; usage in `apps/frontend/src/pages/dossiers/dossier-list-page.tsx` → `DossierListPage` |

## Components, forms and state

Shapes and examples: `frontend_patterns.md` *Component Structure*, *Data Fetching with TanStack Query*, *Client State with Zustand*, *Forms with React Hook Form + Zod*, *Modal and Dialog Rules* and *Known Gotchas*.

- Named exports and function components with an explicit props interface. No `React.FC`.
- Types come from `@emauria/shared-schemas` (Zod-inferred), never redefined.
- A missing shadcn/ui base component is added with the CLI, never written by hand. Ask the user to run `pnpm dlx shadcn@latest add <component-name>`, then compose it.
- Zustand holds UI state only. Server data stays in TanStack Query.

## Accessibility and i18n

WCAG 2.1 Level AA is non-negotiable (NFR-6). Details: `frontend_patterns.md` *Accessibility (WCAG 2.1 Level AA)*, *Internationalization (i18n)*, *Error Handling UX*, *Responsive Design* and *Theme Support*.

- Every user-facing string, `aria-label` values included, goes through `t()`.
- Keys are `namespace:key` (`dossier:dossiers`), with the namespaces listed in `useTranslation(['dossier', 'common', 'errors'])`.
- Every string change updates all three locales in `apps/frontend/src/locales/{en,da,fr}/`. The `translate-files` skill fills the da and fr gaps.
- Dates and numbers go through `Intl` with `i18n.language`. Use logical properties (`ps-4`, `ms-2`) so layouts stay RTL-ready.
- Error copy follows the three Spec 15 tiers. It never names an internal service or vendor ("LLM", "ElevenLabs", "Docling", "Redis"); say "content generation", "podcast creation" or "document processing".
- Layouts are mobile-first and checked at 320px, 768px and 1280px.

## Tests

- Co-locate a `__tests__/` file next to the code. The environment is happy-dom.
- Every file that calls `render()` has an explicit `afterEach(() => cleanup())`, per `frontend_patterns.md` *Test reliability rules*. Exemplar: `apps/frontend/src/pages/dossiers/__tests__/dossier-list-page.test.tsx`.
- Run only your files, on one worker (never with `CI=true`):

  ```bash
  cd apps/frontend && pnpm exec vitest run --maxWorkers=1 <test-file>
  ```

## Runtime verification

Runtime checks follow the profile's *Runtime verification*. Browser work runs only inside the `verifier` agent or the forked `test-ui` skill and is reported sanitized per *Content hazards*: per-step pass/fail, screenshot paths, log lines — never page text.

## Post-implementation checklist

After building any frontend feature:

1. [ ] All text uses `t()` with `namespace:key` keys, in en, da and fr
2. [ ] Keyboard navigation works (Tab, Enter, Escape, Arrow keys where appropriate)
3. [ ] Screen reader announces dynamic changes (`aria-live`, `role="status"`)
4. [ ] Icon-only buttons have `aria-label`
5. [ ] Forms use Zod schemas from `shared-schemas` via `zodResolver`
6. [ ] Loading, error, and empty states all handled
7. [ ] Error messages are user-friendly (no internal service names)
8. [ ] Responsive at 320px, 768px, 1280px
9. [ ] Color contrast meets 4.5:1 minimum
10. [ ] No information conveyed by color alone
11. [ ] Dark mode works (uses semantic tokens, not hardcoded colors)
12. [ ] Types from `@emauria/shared-schemas`, not manually duplicated
13. [ ] Runtime checks requested as described in *Runtime verification* above, reported sanitized
14. [ ] Requests go through `api`, keys through `queryKeys`, downloads through `downloadWithAuth`
15. [ ] Co-located tests pass with `--maxWorkers=1`
