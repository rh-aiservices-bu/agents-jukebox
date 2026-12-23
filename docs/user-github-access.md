# GitHub access for your agent

Your agent can work on a private repository you own. When it needs GitHub and
does not have it yet, it asks — midway through a `git push`, or when `gh`
answers 401 — and you answer from the console. You do not paste a token into
the agent, and no operator is needed after the one App is installed.

> **Not live-verified.** Track 2 (code + unit evidence) landed the flow; the
> end-to-end rows on a real cluster are OWED by the owner. Treat the
> walkthrough as the designed flow until those rows pass. See
> [ADR-021](architecture/adrs/ADR-021-github-access-on-demand.md) and
> [S26](project/spikes/S26-mid-session-github-access.md).

## Before you start

- The deployment must have the GitHub App configured (ask your operator;
  [deployment.md](architecture/deployment.md#the-deployments-github-app-for-interactive-access-642-m43-438)).
- You need an agent you own (or admin), running a harness image with the
  M43 helpers: ocbox, hmbox, cxbox, ccbox, qcbox or ompbox.
- The repository must be one you can push to.

## Giving access: the card

1. Start a push or a `gh` command in the agent's terminal, as usual.
2. The agent does not hold a usable credential yet, so the helper asks the
   console for access to `owner/repo`. The ask is named after the repository
   and nothing else.
3. The console shows a **GitHub access** request. You get two choices:

### Choice 1 — the App (recommended)

The deployment has one GitHub App. Install it on the account that owns the
repository (yours, or an organization you belong to), choose the repository,
and the installation belongs to you. After that, answering the card is one
click: the agent gets a token narrowed to exactly that repository, it expires
within the hour, and it renews automatically.

- **Public repositories** clone without asking — no credential is involved.
- **Repositories the App installation covers** need one approval per agent,
  once. Later pushes from the same agent ask nothing.
- **Repositories the installation does not cover** cannot be granted: widen
  the installation on GitHub, or use a PAT (below).

If you belong to an organization and the installation has selected-repositories
mode, the request can sit in **waiting for an organization owner** — the org
owner must approve the repository's inclusion or the App installation itself.
The console says so instead of failing; once the owner approves on GitHub, the
request proceeds on its own.

### Choice 2 — a personal access token (PAT)

Where the App does not fit — a repository you cannot install the App on, or an
organization that forbids it — you can paste a fine-grained PAT into the card's
secret field instead:

1. Open GitHub → Settings → Developer settings → Fine-grained tokens →
   [Generate new token](https://github.com/settings/tokens?type=beta).
2. Limit it to **this repository only**.
3. Grant **Contents** and **Pull requests** in write; nothing else.
4. Paste the value into the card. It is relayed into the agent's provider
   slot once and never stored, logged or shown again. Removing it later is
   one click in the agent's settings.

A PAT is **not** narrowed by the console: it can do anything its own scopes
allow on that repository until it expires or you revoke it on GitHub. One PAT
per agent; picking the App later replaces the PAT, and vice versa.

## What works and what does not (App tokens)

- Commits the agent makes as the App appear as authored by the App bot
  (`app[bot]`), with you as **Co-authored-by** (the harness adds the trailer).
  In PAT mode commits are authored by you, with no trailer.
- The token is scoped to the granted repositories only. A different repository
  is refused — including another repository in the same installation.
- The token cannot approve its own pull requests, edit workflow files, read
  repository secrets or administer anything: those permissions are not granted
  to the App.
- The App cannot act as **you** — it is a bot identity. It cannot push with
  your name, cannot bypass branch protection as you, and cannot read your
  personal data beyond what the installation covers.
- Tokens expire within the hour and renew automatically; nothing you paste or
  approve lives longer than that.
- The console never stores a token — of either kind — and never reuses a PAT
  across agents. Your identity is not a reusable credential.
- GitHub's web interface still shows the bot as the actor. If a workflow
  insists on a human author, use the PAT.

## When something fails

| What you see | What it means | What to do |
|---|---|---|
| `app_not_installed` | No installation recorded for you | Install the App from the card's install link, then re-run |
| `not_in_installation` | Repo not covered by your installation | Widen the installation on GitHub, re-run; or use a PAT |
| `needs_grant` | Installation covers the repo; this agent has not been granted it | Approve the grant on the card |
| `waiting_for_org_owner` | Organization owner must approve | Ask the org owner; retry after approval |
| `not_possible` | The bounded wait expired without a decision | Re-run the command and answer faster |
| first `git push` fails, second succeeds | The token landed after this push started | Just re-run — expected with the one-retry fallback |
| `gh … 401` | No access for that repository | Approve in the console, re-run `gh` |

## Removing access

Owner (or admin) can remove a grant at any time from the agent's settings;
the next minted token simply does not include the repository. The live token
dies at GitHub's own expiry (≤ 1 h). Removing the last grant stops the
agent's renewals and deletes its provider slot. For a PAT, also revoke it on
GitHub — the console cannot reach GitHub to revoke it for you.

## For operators

Installing the App, the Secrets, the chart values and the gateway profiles:
[`deployment.md`](architecture/deployment.md#the-deployments-github-app-for-interactive-access-642-m43-438).
