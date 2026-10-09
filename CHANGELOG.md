# Changelog — agents-jukebox

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Update `[Unreleased]` before every commit (see `CONTRIBUTING.md`).

## [Unreleased]

### Added

- Founding documentation: architecture overview, ADR-001…ADR-006, overall
  plan (Phases 0–2), spike records S1–S8, project status, CONTRIBUTING
  workflow (dev/main branch model, milestone branches, release tagging),
  agent project profile (`docs/development/agent-profile.md`), spike S9
  (Kata runtime class under OpenShell, optional per-create hardening;
  ADR-001 addendum).
- GitHub repo `rh-aiservices-bu/agents-jukebox` (private); `dev` default
  integration branch; branch protection on `main`/`dev`.
- `.gitignore` for agent reports/plans/worktrees, logs and node artifacts.

### Changed

- Documentation restructured for progressive disclosure: `AGENTS.md`
  reduced to index + invariants + instructions; knowledge moved to
  `docs/architecture/overview.md`; decisions split into
  `docs/architecture/adrs/`; spikes moved from a bullet list to
  `docs/project/spikes/` records; roadmap and status pages added.
- Skills and agents adapted from the emauria project rewritten for this
  repository: `plan-milestone` body restored, `verify`/`domain-rules`/
  `test-ui`/`boundary-reviewer` rewritten, `implement` harness paths fixed;
  emauria-only skills removed (`build-frontend`, `design-schema`,
  `scaffold-endpoint`, `build-adapter`, `translate-files`).
- `CONTRIBUTING.md` spike list link fixed to `docs/project/spikes/`;
  `AGENTS.md` index table merged.
