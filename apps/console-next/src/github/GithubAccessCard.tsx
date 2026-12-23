/**
 * GitHub access card (#640, M43 43.6): the access request the sandbox's
 * credential helper raised, rendered where the user acts on it — in the
 * conversation pane above the composer, or above the terminal. It names the
 * agent and the repository and offers the two choices: authorize the App
 * (one click when a claimed installation already covers the repository) or
 * a personal access token (#641 — an honest "comes with #641" state,
 * never a dead button and never a fake flow). It is the consumer of the
 * `github` session event stream; the `/api/agents/:id/github-access/requests`
 * route is the durable truth for everything still open (invariant 9: ids +
 * the lowercase `owner/repo` only, never a credential, never chat text).
 * Presentation only — the backend authorizes (invariant 8).
 */
import {
  type GithubCardRequest,
  type GithubCardState,
  type GithubOutcome,
  useGithubAccess,
} from '@agents-jukebox/client-logic/githubAccess';
import type { SessionGithubEvent } from '@agents-jukebox/shared';
import { type ReactElement, useState } from 'react';

export type CardSurface = 'chat' | 'terminal';

export interface GithubAccessCardProps {
  agentId: string;
  agentName: string;
  /** The `github` events from the session stream (chat only). */
  githubEvents?: SessionGithubEvent[];
  surface: CardSurface;
}

/** GitHub's own pages for the App and for a repository. The console opens
 *  the right one; it never completes the step for the user. */
function installPage(installUrl: string | null | undefined): string {
  return installUrl ?? 'https://github.com/apps';
}
function repoPage(fullName: string): string {
  const [owner, repo] = fullName.split('/');
  return `https://github.com/${owner}/${repo}`;
}
function forkPage(fullName: string): string {
  return `${repoPage(fullName)}/fork`;
}
function newInstallationPage(installUrl: string | null | undefined): string {
  // The configure view of an installation: the install page also serves as
  // the one page a signed-in user can reach to change which repositories the
  // App covers (GitHub redirects there from the settings link).
  return installPage(installUrl);
}

function outcomeCopy(outcome: GithubOutcome): string {
  switch (outcome) {
    case 'completed':
      return 'Access granted — the waiting command can go ahead. Re-run it if it already failed.';
    case 'timed_out':
      return 'The command timed out while it waited for your decision. Re-run it to ask again.';
    case 'refused':
      return 'The request was refused. Re-run the command to ask again, or grant it yourself in the settings.';
  }
}

function requestStateCopy(state: GithubCardState | undefined): string {
  switch (state) {
    case 'pending':
    case undefined:
      return 'Waiting for your decision.';
    case 'allowed':
      return 'Access granted.';
    case 'needs_grant':
      return 'The App covers this repository — one click grants it.';
    case 'not_in_installation':
      return 'This repository is not in the App installation.';
    case 'app_not_installed':
      return 'The App is not installed for your GitHub account.';
    case 'waiting_for_org_owner':
      return 'Waiting for an organization owner to authorize.';
    case 'not_possible':
      return 'The console cannot grant this repository.';
  }
}

function chooseLabel(surface: CardSurface): string {
  return surface === 'chat' ? 'GitHub access request' : 'GitHub access request for the terminal';
}

export function GithubAccessCard({
  agentId,
  agentName,
  githubEvents,
  surface,
}: GithubAccessCardProps): ReactElement | null {
  const [patChosen, setPatChosen] = useState(false);
  const state = useGithubAccess(agentId, { githubEvents });
  const {
    installations,
    installError,
    requests,
    listError,
    actionError,
    actionErrorCode,
    busyRequestId,
    lastOutcome,
    dismissRow,
  } = state;

  // Nothing to render: no open requests and no remembered outcome.
  if ((requests === undefined || requests.length === 0) && lastOutcome === undefined) {
    return null;
  }

  return (
    <section className="github-card" aria-label={chooseLabel(surface)}>
      <div className="github-card-title">
        <h4>GitHub access</h4>
        <span className="muted">for {agentName}</span>
        <span className="head-gap" />
        <button type="button" className="btn btn-quiet btn-small" onClick={state.refresh}>
          Refresh
        </button>
      </div>

      {installError === undefined ? null : (
        <div className="error-banner" role="alert">
          {installError}
        </div>
      )}
      {listError === undefined ? null : (
        <div className="error-banner" role="alert">
          {listError}
        </div>
      )}
      {actionError === undefined ? null : (
        <div className="error-banner" role="alert">
          {actionError}
        </div>
      )}

      {lastOutcome !== undefined ? (
        <div className="github-card-outcome" role="status">
          <p>
            <strong>{lastOutcome.repository ?? 'A repository'}:</strong>{' '}
            {outcomeCopy(lastOutcome.outcome)}
          </p>
          <button type="button" className="btn btn-quiet btn-small" onClick={state.dismissOutcome}>
            Dismiss
          </button>
        </div>
      ) : null}

      {(requests ?? []).map((request) => (
        <RequestRow
          key={request.requestId}
          dismissible={request.lastEventState !== 'pending'}
          onDismiss={() => dismissRow(request.requestId)}
          request={request}
          agentName={agentName}
          installations={installations}
          busy={busyRequestId === request.requestId}
          actionErrorCode={actionErrorCode}
          patChosen={patChosen}
          onPatChosen={() => setPatChosen(true)}
          onGrant={() => state.grant(request.requestId, request.repositoryFullName ?? '')}
        />
      ))}
    </section>
  );
}

function RequestRow({
  request,
  agentName,
  installations,
  busy,
  actionErrorCode,
  patChosen,
  onPatChosen,
  onGrant,
  dismissible,
  onDismiss,
}: {
  request: GithubCardRequest;
  agentName: string;
  installations: ReturnType<typeof useGithubAccess>['installations'];
  busy: boolean;
  actionErrorCode: string | undefined;
  patChosen: boolean;
  onPatChosen: () => void;
  onGrant: () => void;
  dismissible: boolean;
  onDismiss: () => void;
}): ReactElement {
  const fullName = request.repositoryFullName;
  const eventState = request.lastEventState;
  const notCovered = eventState === 'not_in_installation';
  const appMissing = eventState === 'app_not_installed';
  const waitingOrg = eventState === 'waiting_for_org_owner';
  const refused = eventState === 'not_possible';
  const allowed = eventState === 'allowed';
  // `needs_grant` (or a terminal-looking row with no event yet) is the
  // one-click case the card exists for.
  const canOneClick =
    fullName !== undefined && !notCovered && !appMissing && !waitingOrg && !refused;
  const installUrl = installations?.installUrl ?? null;
  const rowName = fullName ?? 'a repository (administrators see ids only)';

  if (allowed) {
    return (
      <div className="github-card-row" role="status">
        <p>
          <strong>{rowName}</strong> — access granted for {agentName}. The waiting command will go
          ahead; if it already failed, re-run it.
        </p>
      </div>
    );
  }

  return (
    <div className="github-card-row">
      <p>
        <strong>{agentName}</strong> is asking for{' '}
        <code className="github-card-repo">{rowName}</code>.
      </p>
      <p className="muted" role="status">
        {requestStateCopy(eventState)}
      </p>

      {notCovered ? (
        <>
          <p>
            Add the repository to the App installation (or install the App on that account) and the
            card will update by itself.
          </p>
          <div className="github-card-actions">
            <a
              className="btn btn-primary btn-small"
              href={newInstallationPage(installUrl)}
              target="_blank"
              rel="noopener noreferrer"
            >
              Add the repository on GitHub
            </a>
            <button type="button" className="btn btn-quiet btn-small" onClick={onPatChosen}>
              Use a personal access token
            </button>
          </div>
        </>
      ) : appMissing ? (
        <>
          <p>
            Install the App on the account that owns the repository; the card will update by itself
            once GitHub confirms.
          </p>
          <div className="github-card-actions">
            <a
              className="btn btn-primary btn-small"
              href={installPage(installUrl)}
              target="_blank"
              rel="noopener noreferrer"
            >
              Authorize the App on GitHub
            </a>
            <button type="button" className="btn btn-quiet btn-small" onClick={onPatChosen}>
              Use a personal access token
            </button>
          </div>
        </>
      ) : waitingOrg ? (
        <>
          <p>
            The repository belongs to an organization where you are not an owner. An organization
            owner has to authorize this; the card flips by itself once they do.
          </p>
          <div className="github-card-actions">
            <a
              className="btn btn-quiet btn-small"
              href={installPage(installUrl)}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open the installation page
            </a>
            <button type="button" className="btn btn-quiet btn-small" onClick={onPatChosen}>
              Use a personal access token
            </button>
          </div>
        </>
      ) : refused ? (
        <>
          <p>
            The console cannot grant {rowName}: the repository either is not visible to your
            installation, or the App has no way to reach it. If you cannot administer the
            repository, fork it or ask an owner, or use a personal access token.
          </p>
          <div className="github-card-actions">
            {fullName === undefined ? null : (
              <>
                <a
                  className="btn btn-quiet btn-small"
                  href={forkPage(fullName)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Fork it on GitHub
                </a>
                <a
                  className="btn btn-quiet btn-small"
                  href={repoPage(fullName)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open the repository
                </a>
              </>
            )}
            <button type="button" className="btn btn-quiet btn-small" onClick={onPatChosen}>
              Use a personal access token
            </button>
          </div>
        </>
      ) : (
        <>
          <p>
            Authorize the App, or use a personal access token. The App already covers this
            repository — one click grants it to this agent.
          </p>
          <div className="github-card-actions">
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={!canOneClick || busy}
              onClick={onGrant}
            >
              {busy ? 'Granting…' : 'Grant access'}
            </button>
            <button type="button" className="btn btn-quiet btn-small" onClick={onPatChosen}>
              Use a personal access token
            </button>
          </div>
        </>
      )}

      {dismissible ? (
        <div className="github-card-row-footer">
          <button type="button" className="btn btn-quiet btn-small" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      ) : null}

      {actionErrorCode === 'ambiguous_installation' ||
      actionErrorCode === 'unresolved_repository' ? (
        <p className="muted">
          The App covers the repository, but the console cannot finish the grant itself. Open the
          installation page and grant it there, or use a personal access token.
        </p>
      ) : null}

      {patChosen ? (
        <div className="github-card-pat" role="note">
          <p>
            A personal access token is #641 — not included in this build. When it lands, the card
            will relay your token once to the agent's provider slot and never store it. Until then,
            use the App path above, or re-run the command with the App covering the repository.
          </p>
        </div>
      ) : null}
    </div>
  );
}
