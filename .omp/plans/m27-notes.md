# M27 — notes (lane B)

- Started 2026-12-07 from `dev` `7dcc09c67`. Plan `.omp/plans/m27-plan.md`.
- Audit: specs are the 2026-12-03 comments; decision comments resolve all
  open questions. Code moved (M25/M26/M33 landed); blueprints resolve
  symbols, not line numbers.
- Verified facts (2026-12-07, orchestrator): PyPI `hermes-agent==0.19.0`,
  pure-Python wheel, requires `>=3.11,<3.14`; `[acp]` extra =
  `agent-client-protocol==0.9.0`; console scripts `hermes`, `hermes-acp`;
  reads `OPENAI_BASE_URL`/`OPENAI_API_KEY` and `HERMES_HOME` (default
  `~/.hermes`). Stream 10 base ships `python3` 3.12.
- Numbering: migration 036 claimed for M27; ADR 019 only if admitted.
