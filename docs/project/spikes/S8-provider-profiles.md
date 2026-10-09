# S8 — Inference provider profiles per harness

Status: open · gates: LLM credential injection, per-harness launch

## Question

How are OpenShell provider profiles adapted per harness so the real API
keys are substituted only at authorized endpoints — and never enter the
sandbox?

## Method

- Adapt OpenShell's provider templates (`providers/` in the OpenShell repo)
  per harness: profile `binaries` must name the actual CLIs inside each
  ccbox image (claude/codex/qwen/opencode/omp node binaries); `endpoints`
  must name the real API hosts.
- Verify the placeholder-key flow end-to-end for at least one harness:
  sandbox env gets an opaque placeholder (e.g. `ANTHROPIC_API_KEY=dummy`);
  the supervisor substitutes the real credential only on requests bound
  for profile-authorized endpoints.
- Check `credential_endpoint_mismatch` behavior for wrong binary globs /
  hosts. Wrong pairing fails closed — profiles cannot be shared across
  harnesses blindly.

## Success criteria

One harness making a real LLM call with the key never visible inside the
sandbox, plus per-harness profile files, recorded here.

## Findings

(to be filled after running)
