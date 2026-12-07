/**
 * The chat's Files panel (#379, M27 item 27.2). Uploads go to the agent home's
 * `uploads/` and the agent's products are read from `outputs/`; the bytes
 * travel over the session channel (`lib/sessionApi.ts` uploads through the
 * app's one XHR, downloads through a same-origin anchor, so neither the SPA
 * nor the backend ever holds a whole file).
 *
 * The panel is collapsed by default and every request is behind that toggle,
 * so a conversation that never opens it issues no file work. The effective
 * limits come from `GET /files/list` (the deployment's real values), and a
 * selection over them is refused before any request.
 */
import type { FileListEntry, FileListResponse, SessionFileDir } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardTitle,
  EmptyState,
  EmptyStateBody,
  Flex,
  FlexItem,
  List,
  ListItem,
  MultipleFileUpload,
  MultipleFileUploadMain,
  MultipleFileUploadStatus,
  MultipleFileUploadStatusItem,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { useCallback, useEffect, useState } from 'react';
import {
  downloadFileUrl,
  FILE_TOO_LARGE_MESSAGE,
  listFiles,
  mapSessionError,
  TOO_MANY_FILES_MESSAGE,
  uploadFile,
} from '../lib/sessionApi';

export interface FilesPanelProps {
  agentId: string;
  sessionId: string;
  /** Session ended / stream not live / agent not running. */
  disabled?: boolean;
  /** The conversation's stored `file` event count; a change refetches. */
  refreshKey?: number;
}

const DISABLED_MESSAGE = 'Start the agent to upload or download files.';

interface UploadItem {
  id: string;
  file: File;
  progress: number;
  error?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

function FileSection({
  agentId,
  title,
  dir,
  entries,
  truncated,
}: {
  agentId: string;
  title: string;
  dir: SessionFileDir;
  entries: FileListEntry[];
  truncated?: boolean;
}): React.ReactElement {
  return (
    <section aria-label={title}>
      <Title headingLevel="h4" size="md">
        {title}
      </Title>
      {truncated === true ? (
        <Alert
          variant="info"
          isInline
          title={`Showing the first ${entries.length} file${entries.length === 1 ? '' : 's'} in ${dir}/; the rest do not fit one listing.`}
          className="pf-v6-u-mb-sm"
        />
      ) : null}
      {entries.length === 0 ? (
        <EmptyState headingLevel="h5" titleText={`No files in ${dir}/ yet`}>
          <EmptyStateBody>Files appear here when they arrive.</EmptyStateBody>
        </EmptyState>
      ) : (
        <List aria-label={`${title} files`}>
          {entries.map((entry) => (
            <ListItem key={entry.name}>
              <Button
                variant="link"
                isInline
                component="a"
                href={downloadFileUrl(agentId, `${dir}/${entry.name}`)}
                download={entry.name}
              >
                {entry.name}
              </Button>{' '}
              — {formatBytes(entry.bytes)} · {formatDate(entry.modifiedAt)}
            </ListItem>
          ))}
        </List>
      )}
    </section>
  );
}

export function FilesPanel({
  agentId,
  sessionId,
  disabled,
  refreshKey,
}: FilesPanelProps): React.ReactElement {
  const [expanded, setExpanded] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [uploads, setUploads] = useState<FileListResponse | null>(null);
  const [outputs, setOutputs] = useState<FileListResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [items, setItems] = useState<UploadItem[]>([]);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  // Collapsed = no request; expand, Refresh and a new `file` event refetch.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey and refreshNonce are deliberate refetch triggers — the body never reads them.
  useEffect(() => {
    if (!expanded) {
      return;
    }
    let cancelled = false;
    setListError(null);
    void Promise.allSettled([listFiles(agentId, 'uploads'), listFiles(agentId, 'outputs')]).then(
      ([uploadResult, outputResult]) => {
        if (cancelled) {
          return;
        }
        if (uploadResult.status === 'fulfilled') {
          setUploads(uploadResult.value);
        } else {
          setListError(mapSessionError(uploadResult.reason));
        }
        if (outputResult.status === 'fulfilled') {
          setOutputs(outputResult.value);
        } else {
          setListError(mapSessionError(outputResult.reason));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [expanded, refreshKey, refreshNonce, agentId]);

  const startUploads = useCallback(
    async (files: File[]): Promise<void> => {
      if (files.length === 0) {
        return;
      }
      setPanelError(null);
      const limits = uploads?.limits;
      if (limits !== undefined && files.length > limits.maxPerRequest) {
        setPanelError(TOO_MANY_FILES_MESSAGE);
        return;
      }
      if (limits !== undefined && files.some((file) => file.size > limits.maxFileBytes)) {
        setPanelError(FILE_TOO_LARGE_MESSAGE);
        return;
      }
      const batch: UploadItem[] = files.map((file, index) => ({
        id: `${index}:${file.name}`,
        file,
        progress: 0,
      }));
      setItems(batch);
      setUploading(true);
      try {
        // One transfer at a time per agent: the queue is sequential.
        for (const item of batch) {
          try {
            await uploadFile({
              agentId,
              path: item.file.name,
              sessionId,
              count: files.length,
              file: item.file,
              onProgress: (loaded, total) => {
                const progress = total > 0 ? Math.round((loaded / total) * 100) : 0;
                setItems((current) =>
                  current.map((entry) => (entry.id === item.id ? { ...entry, progress } : entry)),
                );
              },
            });
            setItems((current) =>
              current.map((entry) => (entry.id === item.id ? { ...entry, progress: 100 } : entry)),
            );
          } catch (err) {
            const message = mapSessionError(err);
            setItems((current) =>
              current.map((entry) => (entry.id === item.id ? { ...entry, error: message } : entry)),
            );
            setPanelError(message);
            break;
          }
        }
      } finally {
        setUploading(false);
        setRefreshNonce((nonce) => nonce + 1);
      }
    },
    [agentId, sessionId, uploads],
  );

  return (
    <Card className="pf-v6-u-mt-md">
      <CardTitle>
        <Flex alignItems={{ default: 'alignItemsCenter' }} spaceItems={{ default: 'spaceItemsSm' }}>
          <FlexItem>
            <Title headingLevel="h3" size="md">
              Files
            </Title>
          </FlexItem>
          <FlexItem>
            <Button
              variant="link"
              isInline
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? 'Hide files' : 'Show files'}
            </Button>
          </FlexItem>
          {expanded ? (
            <FlexItem>
              <Button
                variant="secondary"
                size="sm"
                aria-label="Refresh files"
                isDisabled={uploading}
                onClick={() => setRefreshNonce((nonce) => nonce + 1)}
              >
                Refresh
              </Button>
            </FlexItem>
          ) : null}
        </Flex>
      </CardTitle>
      {expanded ? (
        <CardBody>
          {disabled === true ? (
            <Alert variant="info" isInline title={DISABLED_MESSAGE} className="pf-v6-u-mb-md" />
          ) : (
            <MultipleFileUpload
              dropzoneProps={{
                multiple: true,
                maxFiles: uploads?.limits.maxPerRequest,
                maxSize: uploads?.limits.maxFileBytes,
              }}
              onFileDrop={(_event, files) => void startUploads(files)}
            >
              <MultipleFileUploadMain titleText="Drag and drop files here" infoText="or browse" />
              {items.length > 0 ? (
                <MultipleFileUploadStatus
                  statusToggleText={`Updates for ${items.length} file${items.length === 1 ? '' : 's'}`}
                >
                  {items.map((item) => (
                    <MultipleFileUploadStatusItem
                      key={item.id}
                      file={item.file}
                      fileName={item.file.name}
                      fileSize={item.file.size}
                      customFileHandler={() => undefined}
                      progressValue={item.progress}
                      progressAriaLabel={`Upload progress for ${item.file.name}`}
                      progressVariant={
                        item.error !== undefined
                          ? 'danger'
                          : item.progress === 100
                            ? 'success'
                            : undefined
                      }
                      progressHelperText={item.error}
                    />
                  ))}
                </MultipleFileUploadStatus>
              ) : null}
            </MultipleFileUpload>
          )}
          {panelError !== null ? (
            <Alert variant="danger" isInline title={panelError} className="pf-v6-u-mt-md" />
          ) : null}
          {listError !== null ? (
            <Alert variant="warning" isInline title={listError} className="pf-v6-u-mt-md" />
          ) : null}
          {uploads === null && outputs === null && listError === null ? (
            <div role="status" aria-label="Loading files">
              <Spinner size="md" /> Loading files…
            </div>
          ) : (
            <Flex direction={{ default: 'column' }} className="pf-v6-u-mt-md">
              {uploads !== null ? (
                <FlexItem>
                  <FileSection
                    agentId={agentId}
                    title="Uploads"
                    dir="uploads"
                    entries={uploads.entries}
                    truncated={uploads.truncated}
                  />
                </FlexItem>
              ) : null}
              {outputs !== null ? (
                <FlexItem>
                  <FileSection
                    agentId={agentId}
                    title="Outputs"
                    dir="outputs"
                    entries={outputs.entries}
                    truncated={outputs.truncated}
                  />
                </FlexItem>
              ) : null}
            </Flex>
          )}
        </CardBody>
      ) : null}
    </Card>
  );
}
