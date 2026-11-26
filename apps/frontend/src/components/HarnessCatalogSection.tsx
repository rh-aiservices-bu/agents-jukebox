/**
 * Harness catalog section (#90) — the Administration page's content: one
 * card per catalog row (a PF `Gallery`, not a table: ADR-013 keeps
 * `@patternfly/react-table` out of the dependency set, and the catalog is a
 * handful of rows — the `AgentCard`/`pages/Agents.tsx` pattern). Owns its
 * own data so an edit does not reload the page.
 */
import type { HarnessCatalogEntry } from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Flex,
  Gallery,
  GalleryItem,
  Label,
  Spinner,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { listAllHarnesses } from '../lib/adminApi';
import { ApiError } from '../lib/api';
import { HarnessEditModal } from './HarnessEditModal';

function provenanceLine(entry: HarnessCatalogEntry): string {
  if (entry.updatedBy === undefined || entry.updatedBy === null) {
    return 'Platform default — no administrator has edited this row.';
  }
  return `Last edited by ${entry.updatedBy} at ${new Date(entry.updatedAt).toLocaleString()}`;
}

export function HarnessCatalogSection() {
  const [entries, setEntries] = useState<HarnessCatalogEntry[] | undefined>(undefined);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState<HarnessCatalogEntry | undefined>(undefined);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setListError(undefined);
    const load = async (): Promise<void> => {
      try {
        const rows = await listAllHarnesses();
        if (!cancelled) {
          setEntries(rows);
        }
      } catch (err) {
        if (!cancelled) {
          setListError(
            err instanceof ApiError ? err.message : 'Failed to load the harness catalog.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const refresh = (): void => {
    setReloadKey((k) => k + 1);
  };

  if (listError !== undefined) {
    return (
      <Alert
        variant="danger"
        isInline
        isLiveRegion
        title="Could not load the harness catalog"
        actionLinks={
          <Button variant="link" onClick={refresh}>
            Retry
          </Button>
        }
      >
        {listError}
      </Alert>
    );
  }

  if (entries === undefined) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading the harness catalog" />
      </Bullseye>
    );
  }

  if (entries.length === 0) {
    return (
      <EmptyState titleText="No harnesses in the catalog" headingLevel="h3">
        <EmptyStateBody>
          The five harness rows are seeded from the compiled defaults at startup; a missing set
          means the database migration has not run.
        </EmptyStateBody>
        <EmptyStateFooter>
          <EmptyStateActions>
            <Button variant="primary" onClick={refresh}>
              Reload
            </Button>
          </EmptyStateActions>
        </EmptyStateFooter>
      </EmptyState>
    );
  }

  return (
    <>
      <Gallery hasGutter aria-label="Harness catalog">
        {entries.map((entry) => (
          <GalleryItem key={entry.key}>
            <Card isCompact>
              <CardHeader>
                <CardTitle>{entry.displayName ?? entry.key}</CardTitle>
              </CardHeader>
              <CardBody>
                <Flex gap={{ default: 'gapSm' }} flexWrap={{ default: 'wrap' }}>
                  <Label isCompact color={entry.enabled ? 'green' : 'grey'}>
                    {entry.enabled ? 'Enabled' : 'Disabled'}
                  </Label>
                  {entry.displayName !== null && (
                    <Label isCompact variant="outline">
                      {entry.key}
                    </Label>
                  )}
                  <Label isCompact variant="outline">
                    {`${entry.cpu} CPU · ${entry.memory}`}
                  </Label>
                </Flex>
                <Content component={ContentVariants.small}>{entry.image}</Content>
                <Content component={ContentVariants.small}>
                  Volume size: {entry.volumeSize ?? 'platform default'}
                </Content>
                <Content component={ContentVariants.small}>{provenanceLine(entry)}</Content>
              </CardBody>
              <CardFooter>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={`Edit ${entry.key}`}
                  onClick={() => setEditing(entry)}
                >
                  Edit
                </Button>
              </CardFooter>
            </Card>
          </GalleryItem>
        ))}
      </Gallery>
      {editing !== undefined && (
        <HarnessEditModal
          entry={editing}
          onClose={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            refresh();
          }}
        />
      )}
    </>
  );
}
