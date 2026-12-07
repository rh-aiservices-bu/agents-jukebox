# Reference offering client

`create.mjs` is the worked example of the provisioning operation
(`POST /api/agents/from-offering`): it sends an offering document with a name
and an idempotency key, prints the agent and its setup state, and can read the
setup status of an existing agent. The integration guide is
[`docs/architecture/provisioning-guide.md`](../../docs/architecture/provisioning-guide.md).

Node only, no dependency. Usage:

```bash
# create (the delegated token is read from an environment variable or a file)
AJ_TOKEN=... node scripts/offering-client/create.mjs \
  --file offering.yaml --name lisa-paul \
  --token-env AJ_TOKEN \
  --base-url https://agents-jukebox-aj-dev.apps.cluster.example

# read the setup status of the agent it created (the same token source)
AJ_TOKEN=... node scripts/offering-client/create.mjs --status <agentId> \
  --token-env AJ_TOKEN \
  --base-url https://agents-jukebox-aj-dev.apps.cluster.example
```

The client prints the idempotency key it generated **before** the request:
retry a failed creation with `--key <that key>` so the console records one
agent. It never prints or writes the token, the offering document or the
first task. The document must be at most 256 KiB (the console's default cap);
the client refuses a larger file locally.

Self-check (no cluster, throwaway HTTP server and temp directory):

```bash
node --test scripts/offering-client/create.test.mjs
```

Flags: `--file <path|->`, `--name`, `--first-task`, `--key` (alias
`--idempotency-key`), `--token-file`, `--token-env`, `--base-url`,
`--status <agentId>`, `--help`. Exit codes: `0` success, `1` the request or
the server refused, `2` usage or local file error.
