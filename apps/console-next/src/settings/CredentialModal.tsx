/**
 * Add/replace credential dialog (#654) — the console-next port of the classic
 * `CredentialModal.tsx`. The parent mounts it conditionally, so state resets on
 * every open. Rotation = delete + create (no in-place update exists). The
 * value lives only in the `value` state and the POST body (invariant 3):
 * never rendered, never pre-filled, cleared on success and on close.
 */
import {
  type CredentialErrors,
  createAgentCredential,
  deleteAgentCredential,
  mapCredentialError,
} from '@agents-jukebox/client-logic/agentApi';
import {
  validateConfigHost,
  validateConnectionCredentialName,
  validateCredentialEnvVar,
  validateCredentialHosts,
  validateCredentialName,
  validateCredentialValue,
} from '@agents-jukebox/client-logic/agentValidation';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentCredential, CreateCredentialRequest } from '@agents-jukebox/shared';
import { type ReactElement, useState } from 'react';

export type CredentialModalMode =
  | {
      kind: 'add';
      /** #369 — the setup page's connection id: the credential name is
       *  prefilled with it and read-only (the documented convention). */
      fixedName?: string;
      /** #455 — the declared user connection this credential satisfies; the
       *  setup computation then matches it by id, not by name. */
      connectionId?: string;
    }
  | { kind: 'replace'; credential: AgentCredential };

// Replace-mode 409 recovery: the name is read-only there, so the user needs a
// way forward rather than a field error they cannot edit.
export const REPLACE_CONFLICT_MESSAGE =
  'This credential already exists again — close and reload the list to see its current state.';

export interface CredentialModalProps {
  agentId: string;
  mode: CredentialModalMode;
  onClose: () => void;
  /** The section closes the dialog + refreshes the list. */
  onSaved: () => void;
}

export function CredentialModal({
  agentId,
  mode,
  onClose,
  onSaved,
}: CredentialModalProps): ReactElement {
  const isReplace = mode.kind === 'replace';
  const existing = isReplace ? mode.credential : undefined;
  const fixedName = mode.kind === 'add' ? mode.fixedName : undefined;
  // #455 — rotation must keep the link: replace mode re-creates the row from
  // the existing credential's fields, and a dropped connectionId would reopen
  // the setup entry it satisfied.
  const linkedConnectionId = mode.kind === 'add' ? mode.connectionId : existing?.connectionId;
  const nameLocked = isReplace || fixedName !== undefined;
  const [name, setName] = useState(existing?.name ?? fixedName ?? '');
  const [envVar, setEnvVar] = useState(existing?.envVar ?? '');
  const [hosts, setHosts] = useState<string[]>(existing?.hosts ?? []);
  const [hostValue, setHostValue] = useState('');
  // Never pre-filled — empty in both modes (invariant 3).
  const [value, setValue] = useState('');
  const [errors, setErrors] = useState<CredentialErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  // The POST failure after a successful DELETE — the dialog stays open with
  // the fields intact so the user can retry.
  const [recreateFailed, setRecreateFailed] = useState(false);
  // Named separately from `errors.form`: the conflict outlives a field edit
  // (`clearError` wipes `form`), and only a new submit or a close ends it.
  const [recreateConflict, setRecreateConflict] = useState(false);

  const close = (): void => {
    // Cleared on close (invariant 3) — the state dies with the unmount,
    // but the guard keeps the contract explicit.
    setValue('');
    setRecreateConflict(false);
    onClose();
  };

  const addHost = (): void => {
    const err = validateConfigHost(hostValue.trim(), hosts);
    if (err) {
      setErrors((prev) => ({ ...prev, hosts: err }));
      return;
    }
    setHosts((prev) => [...prev, hostValue.trim().toLowerCase()]);
    setHostValue('');
  };

  const removeHost = (host: string): void => {
    setHosts((prev) => prev.filter((h) => h !== host));
  };

  const submit = async (): Promise<void> => {
    const next: CredentialErrors = {
      // #369 r4 — a fixed (setup-page) name is a declared connection id and
      // follows the offering schema's id pattern; user-chosen names keep the
      // regular rules.
      name:
        fixedName !== undefined
          ? validateConnectionCredentialName(name)
          : validateCredentialName(name),
      envVar: validateCredentialEnvVar(envVar),
      hosts: validateCredentialHosts(hosts),
      value: validateCredentialValue(value),
    };
    if (next.name || next.envVar || next.hosts || next.value) {
      setErrors(next);
      return;
    }
    const body: CreateCredentialRequest = {
      name,
      envVar,
      hosts,
      value,
      ...(linkedConnectionId !== undefined ? { connectionId: linkedConnectionId } : {}),
    };
    setIsSubmitting(true);
    setRecreateFailed(false);
    setRecreateConflict(false);
    try {
      if (isReplace && existing) {
        // Rotation = delete + create. The DELETE's 404 is not an error
        // (another admin removed it; re-creating is the intent).
        try {
          await deleteAgentCredential(agentId, existing.id);
        } catch (err) {
          if (!(err instanceof ApiError && err.code === 'credential_not_found')) {
            setErrors(mapCredentialError(err));
            return;
          }
        }
        try {
          await createAgentCredential(agentId, body);
        } catch (err) {
          // The credential was removed but could not be re-created — keep
          // the dialog open, fields intact, so a retry re-runs DELETE→POST
          // (the now-404 DELETE is skipped by the same rule).
          setRecreateFailed(true);
          setValue('');
          // A 409 means the name exists again (the earlier POST landed but its
          // reply was lost, or another admin re-created it). The name field is
          // read-only in replace mode, so a field error would be a dead end.
          if (err instanceof ApiError && err.code === 'credential_name_taken') {
            setRecreateConflict(true);
            setErrors({ form: REPLACE_CONFLICT_MESSAGE });
          } else {
            setErrors(mapCredentialError(err));
          }
          return;
        }
      } else {
        await createAgentCredential(agentId, body);
      }
      // Cleared on success (invariant 3) before the parent unmounts the
      // dialog — the value disappears from the DOM with it.
      setValue('');
      onSaved();
    } catch (err) {
      setErrors(mapCredentialError(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const clearError = (key: keyof CredentialErrors) => {
    setErrors((prev) => ({ ...prev, [key]: undefined, form: undefined }));
  };

  return (
    <div className="dialog-backdrop">
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="credential-dialog-title"
      >
        <h2 id="credential-dialog-title">
          {isReplace ? `Replace credential ${existing?.name ?? ''}` : 'Add credential'}
        </h2>

        {errors.form && !recreateConflict && (
          <div className="error-banner" role="alert">
            {errors.form}
          </div>
        )}
        {recreateFailed && (
          <div className="error-banner" role="alert">
            {recreateConflict
              ? 'The credential already exists again. '
              : 'The credential was removed but could not be re-created — add it again.'}
            {recreateConflict ? REPLACE_CONFLICT_MESSAGE : null}{' '}
            <button type="button" className="btn btn-quiet btn-small" onClick={close}>
              Close and reload
            </button>
          </div>
        )}

        <form
          id="credential-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label htmlFor="credential-name">Name (required)</label>
          <input
            id="credential-name"
            required
            type="text"
            autoComplete="off"
            value={name}
            readOnly={nameLocked}
            aria-invalid={errors.name ? true : undefined}
            aria-describedby="credential-name-helper"
            onChange={(event) => {
              setName(event.target.value);
              clearError('name');
            }}
          />
          <p id="credential-name-helper" className={errors.name ? 'warn-line' : 'muted'}>
            {errors.name ?? 'Lowercase letters, digits, ".", "_" and "-"; up to 63 characters.'}
          </p>

          <label htmlFor="credential-env-var">Environment variable (required)</label>
          <input
            id="credential-env-var"
            required
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={envVar}
            placeholder="MY_MAAS_KEY"
            aria-invalid={errors.envVar ? true : undefined}
            aria-describedby="credential-env-var-helper"
            onChange={(event) => {
              setEnvVar(event.target.value);
              clearError('envVar');
            }}
          />
          <p id="credential-env-var-helper" className={errors.envVar ? 'warn-line' : 'muted'}>
            {errors.envVar ?? 'The name the harness reads the value from.'}
          </p>

          <fieldset className="cred-hosts">
            <legend>Authorized hosts (required)</legend>
            {hosts.length > 0 ? (
              <div className="cred-host-chips">
                {hosts.map((host) => (
                  <span key={host} className="file-chip">
                    {host}
                    <button
                      type="button"
                      className="btn btn-quiet btn-small"
                      aria-label={`Remove ${host}`}
                      onClick={() => removeHost(host)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <input
              id="credential-host-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={hostValue}
              placeholder="api.example.com"
              aria-label="Add an authorized host"
              aria-invalid={errors.hosts ? true : undefined}
              aria-describedby="credential-hosts-helper"
              onChange={(event) => {
                setHostValue(event.target.value);
                setErrors((prev) => ({ ...prev, hosts: undefined, form: undefined }));
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  addHost();
                }
              }}
            />
            <button type="button" className="btn btn-quiet btn-small" onClick={addHost}>
              Add host
            </button>
            <p id="credential-hosts-helper" className={errors.hosts ? 'warn-line' : 'muted'}>
              {errors.hosts ?? 'Exact hostnames the credential may be used against.'}
            </p>
          </fieldset>

          <label htmlFor="credential-value">Value (required)</label>
          <input
            id="credential-value"
            required
            type="password"
            autoComplete="new-password"
            value={value}
            aria-invalid={errors.value ? true : undefined}
            aria-describedby="credential-value-helper"
            onChange={(event) => {
              setValue(event.target.value);
              clearError('value');
            }}
          />
          <p id="credential-value-helper" className={errors.value ? 'warn-line' : 'muted'}>
            {errors.value ??
              'Relayed once to the sandbox, referenced by name afterwards — never stored or shown again.'}
          </p>
        </form>

        <div className="dialog-actions">
          <button type="button" className="btn btn-quiet btn-small" onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            form="credential-form"
            className="btn btn-primary btn-small"
            disabled={isSubmitting}
          >
            {isSubmitting ? 'Saving…' : isReplace ? 'Replace' : 'Add'}
          </button>
        </div>
      </div>
    </div>
  );
}
