/**
 * New agent (#522): the bundled examples gallery and the existing "from an
 * offering file" path with the same behaviour as the classic modal — a
 * JSON-only summary, the client-side name/first-task bounds, the server's 422
 * rule names, and one idempotency key per exact submission. On success the
 * setup status is shown (ready, or what is missing) and the user goes to the
 * agent.
 */

import { createAgentFromOffering } from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { ProvisionAgentResponse } from '@agents-jukebox/shared';
import { type ChangeEvent, type ReactElement, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useSession } from '../auth/AuthGate';
import { useAgentsContext } from '../data/agents';
import { type ExampleEntry, loadExampleDocument, loadExamples } from './examples';
import {
  DOCUMENT_TOO_LARGE,
  FIRST_TASK_MAX_LENGTH,
  nextIdempotencyKey,
  OFFERING_DOCUMENT_MAX_BYTES,
  type OfferingFormErrors,
  type OfferingSummary,
  type PendingSubmission,
  summarizeOffering,
  validateOfferingForm,
} from './offeringForm';

export interface NewAgentDialogProps {
  onClose: () => void;
  /** Test/driver seam: the created (or replayed) agent. */
  onCreated?: (agent: ProvisionAgentResponse['agent']) => void;
}

type Source = 'examples' | 'file';

const MISSING_COPY: Record<string, string> = {
  connection: 'A connection still needs to be configured.',
  binding: 'A binding still needs to be resolved.',
  provider: 'A provider could not be attached.',
  'shared-provider': 'A shared provider still needs to be attached.',
  'network-opening': 'A network opening still needs approval.',
  hosts: 'Additional hosts still need approval.',
  start: 'The agent has not started yet.',
};

function SummaryRow({ term, children }: { term: string; children: string }): ReactElement {
  return (
    <>
      <dt>{term}</dt>
      <dd>{children}</dd>
    </>
  );
}

export function NewAgentDialog({ onClose, onCreated }: NewAgentDialogProps): ReactElement {
  const navigate = useNavigate();
  const { authInfo } = useSession();
  const { refresh } = useAgentsContext();
  const [source, setSource] = useState<Source>('examples');
  const [examples, setExamples] = useState<ExampleEntry[] | undefined>(undefined);
  const [examplesError, setExamplesError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ExampleEntry | null>(null);
  const [document, setDocument] = useState<string | undefined>(undefined);
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState<number | null>(null);
  const [summary, setSummary] = useState<OfferingSummary | undefined>(undefined);
  const [name, setName] = useState('');
  const [firstTask, setFirstTask] = useState('');
  const [errors, setErrors] = useState<OfferingFormErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [rules, setRules] = useState<string[]>([]);
  const [reading, setReading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<ProvisionAgentResponse | null>(null);
  const pendingKey = useRef<PendingSubmission | undefined>(undefined);
  const readSequence = useRef(0);

  useEffect(() => {
    let cancelled = false;
    void loadExamples()
      .then((entries) => {
        if (!cancelled) setExamples(entries);
      })
      .catch(() => {
        if (!cancelled) {
          setExamples([]);
          setExamplesError('The bundled examples could not be loaded.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectExample = async (entry: ExampleEntry): Promise<void> => {
    setSelected(entry);
    setFormError(null);
    setRules([]);
    setName(entry.id);
    setDocument(undefined);
    setSummary(undefined);
    setReading(true);
    try {
      const text = await loadExampleDocument(entry);
      setDocument(text);
      setSummary(summarizeOffering(text));
      setFileName(entry.file);
      setFileSize(new TextEncoder().encode(text).byteLength);
    } catch {
      setFormError('The example could not be loaded.');
    } finally {
      setReading(false);
    }
  };

  const onFileSelected = async (file: File | undefined): Promise<void> => {
    const readId = readSequence.current + 1;
    readSequence.current = readId;
    setSelected(null);
    setDocument(undefined);
    setSummary(undefined);
    setFormError(null);
    setRules([]);
    if (file === undefined) {
      setFileName(null);
      setFileSize(null);
      return;
    }
    setFileName(file.name);
    setFileSize(file.size);
    if (file.size > OFFERING_DOCUMENT_MAX_BYTES) {
      setFormError(DOCUMENT_TOO_LARGE);
      return;
    }
    setReading(true);
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (readSequence.current === readId) {
        setReading(false);
        setFormError('The file could not be read.');
      }
      return;
    }
    if (readSequence.current !== readId) return;
    setDocument(text);
    setSummary(summarizeOffering(text));
    setReading(false);
  };

  const submit = async (): Promise<void> => {
    const nextErrors = validateOfferingForm({ document, name, firstTask });
    setErrors(nextErrors);
    setFormError(null);
    setRules([]);
    if (Object.keys(nextErrors).length > 0 || document === undefined) return;
    const firstTaskValue = firstTask.trim() === '' ? undefined : firstTask;
    const pending = nextIdempotencyKey(pendingKey.current, {
      document,
      name,
      firstTask: firstTaskValue,
    });
    pendingKey.current = pending;
    setSubmitting(true);
    try {
      const response = await createAgentFromOffering({
        offering: { document },
        name,
        taskInputs: {},
        ...(firstTaskValue === undefined ? {} : { firstTask: firstTaskValue }),
        idempotencyKey: pending.key,
      });
      setResult(response);
      onCreated?.(response.agent);
    } catch (err) {
      if (err instanceof ApiError) {
        setFormError(err.message);
        setRules([...err.requirements]);
      } else {
        setFormError('The agent could not be created.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const goToAgent = async (): Promise<void> => {
    if (result === null) return;
    await refresh();
    onClose();
    navigate(`/agents/${encodeURIComponent(result.agent.id)}`);
  };

  const recordStoreUrl = authInfo?.recordStoreUrl;

  return (
    <div className="dialog-backdrop">
      <div className="dialog" role="dialog" aria-modal="true" aria-label="New agent">
        <h2>New agent</h2>
        {result === null ? (
          <>
            <div className="preview-toolbar">
              <button
                type="button"
                className="btn btn-quiet btn-small"
                aria-pressed={source === 'examples'}
                onClick={() => setSource('examples')}
              >
                Examples
              </button>
              <button
                type="button"
                className="btn btn-quiet btn-small"
                aria-pressed={source === 'file'}
                onClick={() => setSource('file')}
              >
                From a file
              </button>
            </div>
            {source === 'examples' ? (
              <div>
                {examples === undefined ? <p className="muted">Loading examples…</p> : null}
                {examplesError === null ? null : <p className="muted">{examplesError}</p>}
                {(examples ?? []).map((entry) => (
                  <button
                    type="button"
                    key={entry.id}
                    className="example-card"
                    aria-pressed={selected?.id === entry.id}
                    onClick={() => void selectExample(entry)}
                  >
                    <strong>{entry.name}</strong>
                    <br />
                    <span className="muted">{entry.summary}</span>
                  </button>
                ))}
                {examples !== undefined && examples.length === 0 ? (
                  <p className="muted">No bundled examples. Use “From a file”.</p>
                ) : null}
              </div>
            ) : (
              <div>
                <label>
                  Offering file (.yaml, .yml or .json)
                  <input
                    type="file"
                    accept=".yaml,.yml,.json,application/json"
                    onChange={(event: ChangeEvent<HTMLInputElement>) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      void onFileSelected(file);
                    }}
                  />
                </label>
                {fileName === null ? null : (
                  <p className="muted">
                    {fileName}
                    {fileSize === null ? '' : ` · ${fileSize} bytes`}
                  </p>
                )}
              </div>
            )}
            {selected === null && fileName === null ? null : (
              <div>
                {summary === undefined ? (
                  <p className="muted">
                    YAML documents are validated by the console; a JSON document also shows a
                    summary here.
                  </p>
                ) : (
                  <dl className="setup-list">
                    {summary.id === undefined ? null : (
                      <SummaryRow term="ID">{summary.id}</SummaryRow>
                    )}
                    {summary.name === undefined ? null : (
                      <SummaryRow term="Name">{summary.name}</SummaryRow>
                    )}
                    {summary.version === undefined ? null : (
                      <SummaryRow term="Version">{summary.version}</SummaryRow>
                    )}
                    {summary.harness === undefined ? null : (
                      <SummaryRow term="Harness">{summary.harness}</SummaryRow>
                    )}
                    {summary.interfaces === undefined ? null : (
                      <SummaryRow term="Interfaces">{summary.interfaces}</SummaryRow>
                    )}
                    {summary.requiredConnections.length === 0 ? null : (
                      <SummaryRow term="Required connections">
                        {summary.requiredConnections.join(', ')}
                      </SummaryRow>
                    )}
                    {summary.allowedHosts.length === 0 ? null : (
                      <SummaryRow term="Allowed hosts">
                        {summary.allowedHosts.join(', ')}
                      </SummaryRow>
                    )}
                  </dl>
                )}
              </div>
            )}
            <label>
              Agent name
              <input
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                aria-invalid={errors.name === undefined ? undefined : true}
              />
            </label>
            {errors.name === undefined ? null : <p className="warn-line">{errors.name}</p>}
            <label>
              First task (optional)
              <textarea
                rows={3}
                value={firstTask}
                maxLength={FIRST_TASK_MAX_LENGTH + 1}
                onChange={(event) => setFirstTask(event.target.value)}
              />
            </label>
            {errors.firstTask === undefined ? null : (
              <p className="warn-line">{errors.firstTask}</p>
            )}
            {errors.document === undefined ? null : <p className="warn-line">{errors.document}</p>}
            {formError === null ? null : (
              <div className="error-banner" role="alert">
                {formError}
                {rules.length === 0 ? null : (
                  <ul className="setup-list">
                    {rules.map((rule) => (
                      <li key={rule}>{rule}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {recordStoreUrl === undefined ? null : (
              <p>
                <a
                  className="btn btn-quiet btn-small"
                  href={recordStoreUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open the Record Store
                </a>
              </p>
            )}
            <div className="dialog-actions">
              <button type="button" className="btn btn-quiet" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={submitting || reading || document === undefined}
                onClick={() => void submit()}
              >
                {submitting ? 'Creating…' : 'Create agent'}
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              <strong>{result.agent.name}</strong> was created.
            </p>
            {result.setup.ready ? (
              <p className="setup-ok">Every required connection is satisfied.</p>
            ) : (
              <div>
                <p>The agent is created; these items still need action:</p>
                <ul className="setup-list">
                  {result.setup.missing.map((item) => (
                    <li key={`${item.kind}:${item.name}`}>
                      {MISSING_COPY[item.kind] ?? 'An item still needs action.'}
                      {item.name === '' ? '' : ` (${item.name})`}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="dialog-actions">
              <a className="btn btn-quiet" href={`/agents/${encodeURIComponent(result.agent.id)}`}>
                Classic console
              </a>
              <button type="button" className="btn btn-primary" onClick={() => void goToAgent()}>
                Go to the agent
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
