/**
 * The Telegram notifications channel section (#390, M28 28.5) — owner-only
 * by presentation; the backend's `requireOwner` routes are the gate. The
 * section lives on the agent's Configuration tab and hides itself when the
 * channel is off (the routes answer 404).
 *
 * PatternFly 6 components and semantic variants only, so both themes follow
 * the PF tokens. Nothing here ever renders a link code in a URL: the code is
 * typed into the bot's direct chat.
 */
import {
  type TelegramChannelLink,
  type TelegramChannelState,
  type TelegramLinkCode,
  telegramBotLink,
} from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardTitle,
  ClipboardCopy,
  DataList,
  DataListAction,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Flex,
  FlexItem,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Stack,
  StackItem,
} from '@patternfly/react-core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';
import {
  confirmTelegramClaim,
  denyTelegramClaim,
  getTelegramChannel,
  mapTelegramChannelError,
  mintTelegramLinkCode,
  type TelegramChannelView,
  unlinkTelegramChannel,
} from '../lib/channelApi';

const POLL_MS = 3000;

export interface AgentTelegramChannelSectionProps {
  agentId: string;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString();
}

export function AgentTelegramChannelSection({ agentId }: AgentTelegramChannelSectionProps) {
  const { addNotification } = useNotifications();
  const [view, setView] = useState<TelegramChannelView | 'loading'>('loading');
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [code, setCode] = useState<TelegramLinkCode | null>(null);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [pendingUnlink, setPendingUnlink] = useState<TelegramChannelLink | null>(null);
  const mounted = useRef(true);

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await getTelegramChannel(agentId);
      if (!mounted.current) return;
      setView(next);
      setLoadError(undefined);
    } catch (err) {
      if (!mounted.current) return;
      setLoadError(mapTelegramChannelError(err));
    }
  }, [agentId]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const readyState: TelegramChannelState | undefined =
    view !== 'loading' && view.kind === 'ready' ? view.state : undefined;
  // Poll while a code or a pending claim is shown, until a link appears; the
  // interval stops on unmount through the cleanup.
  const polling =
    readyState !== undefined &&
    readyState.links.length === 0 &&
    (code !== null || readyState.pendingClaims.length > 0);

  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [polling, load]);

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setActionError(undefined);
    try {
      await action();
    } catch (err) {
      if (mounted.current) setActionError(mapTelegramChannelError(err));
      await load();
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const mint = (): Promise<void> =>
    run(async () => {
      const minted = await mintTelegramLinkCode(agentId);
      if (!mounted.current) return;
      setCode(minted);
      await load();
    });

  const confirm = (claimId: string): Promise<void> =>
    run(async () => {
      await confirmTelegramClaim(agentId, claimId);
      addNotification({ variant: 'success', title: 'Telegram linked' });
      if (mounted.current) setCode(null);
      await load();
    });

  const deny = (claimId: string): Promise<void> =>
    run(async () => {
      await denyTelegramClaim(agentId, claimId);
      await load();
    });

  const unlink = (): Promise<void> =>
    run(async () => {
      const target = pendingUnlink;
      if (target === null) return;
      await unlinkTelegramChannel(agentId, target.id);
      addNotification({ variant: 'success', title: 'Telegram unlinked' });
      if (mounted.current) setPendingUnlink(null);
      await load();
    });

  if (view === 'loading') {
    return (
      <Card>
        <CardTitle>Telegram notifications</CardTitle>
        <CardBody>
          <Spinner size="md" aria-label="Loading the Telegram channel" />
        </CardBody>
      </Card>
    );
  }
  if (view.kind === 'unavailable') {
    return null;
  }
  const state = view.state;

  return (
    <Card>
      <CardTitle>Telegram notifications</CardTitle>
      <CardBody>
        <Stack hasGutter>
          <StackItem>
            Telegram sends a message when this agent waits for an approval or finishes a turn. It
            never sends conversation content; open the console for that.
          </StackItem>
          {loadError !== undefined && (
            <StackItem>
              <Alert variant="danger" isInline title={loadError} />
            </StackItem>
          )}
          {actionError !== undefined && (
            <StackItem>
              <Alert variant="danger" isInline title={actionError} />
            </StackItem>
          )}
          {state.pendingClaims.length > 0 && (
            <StackItem>
              <DescriptionList isCompact>
                {state.pendingClaims.map((claim) => (
                  <DescriptionListGroup key={claim.id}>
                    <DescriptionListTerm>
                      {claim.telegramUsername === null
                        ? 'Telegram account'
                        : `@${claim.telegramUsername}`}{' '}
                      <Label isCompact>{claim.telegramUserId}</Label>
                    </DescriptionListTerm>
                    <DescriptionListDescription>
                      Claimed {formatTime(claim.createdAt)}; expires {formatTime(claim.expiresAt)}.
                      <Flex
                        spaceItems={{ default: 'spaceItemsSm' }}
                        alignItems={{ default: 'alignItemsCenter' }}
                      >
                        <FlexItem>
                          <Button
                            variant="primary"
                            size="sm"
                            isDisabled={busy}
                            onClick={() => void confirm(claim.id)}
                          >
                            Confirm
                          </Button>
                        </FlexItem>
                        <FlexItem>
                          <Button
                            variant="secondary"
                            size="sm"
                            isDisabled={busy}
                            onClick={() => void deny(claim.id)}
                          >
                            Deny
                          </Button>
                        </FlexItem>
                      </Flex>
                    </DescriptionListDescription>
                  </DescriptionListGroup>
                ))}
              </DescriptionList>
            </StackItem>
          )}
          {state.links.length > 0 && (
            <StackItem>
              <DataList aria-label="Linked Telegram accounts">
                {state.links.map((link) => (
                  <DataListItem key={link.id} aria-labelledby={`telegram-link-${link.id}`}>
                    <DataListItemRow>
                      <DataListItemCells
                        dataListCells={[
                          <DataListCell key="account" id={`telegram-link-${link.id}`}>
                            {link.telegramUsername === null
                              ? 'Telegram account'
                              : `@${link.telegramUsername}`}{' '}
                            <Label isCompact>{link.telegramUserId}</Label>
                          </DataListCell>,
                          <DataListCell key="linked">
                            Linked {formatTime(link.createdAt)}
                          </DataListCell>,
                        ]}
                      />
                      <DataListAction
                        id={`telegram-unlink-action-${link.id}`}
                        aria-label={`Unlink ${link.telegramUserId}`}
                        aria-labelledby={`telegram-link-${link.id} telegram-unlink-action-${link.id}`}
                      >
                        <Button
                          variant="danger"
                          size="sm"
                          isDisabled={busy}
                          onClick={() => setPendingUnlink(link)}
                        >
                          Unlink
                        </Button>
                      </DataListAction>
                    </DataListItemRow>
                  </DataListItem>
                ))}
              </DataList>
            </StackItem>
          )}
          {code !== null && (
            <StackItem>
              <Stack hasGutter>
                <StackItem>
                  {code.botUsername === null
                    ? 'Send this code to the bot in a direct message.'
                    : `Send this code to @${code.botUsername} in a direct message.`}{' '}
                  It expires at {formatTime(code.expiresAt)}.
                </StackItem>
                <StackItem>
                  <ClipboardCopy variant="inline" isReadOnly>
                    {code.code}
                  </ClipboardCopy>
                </StackItem>
                {code.botUsername !== null && (
                  <StackItem>
                    <Button
                      component="a"
                      href={telegramBotLink(code.botUsername)}
                      target="_blank"
                      rel="noopener noreferrer"
                      variant="secondary"
                    >
                      Open Telegram
                    </Button>
                  </StackItem>
                )}
              </Stack>
            </StackItem>
          )}
          <StackItem>
            <Flex spaceItems={{ default: 'spaceItemsSm' }}>
              {state.links.length === 0 && state.pendingClaims.length === 0 && code === null && (
                <FlexItem>
                  <Button variant="primary" isDisabled={busy} onClick={() => void mint()}>
                    Link Telegram
                  </Button>
                </FlexItem>
              )}
              <FlexItem>
                <Button variant="link" isDisabled={busy} onClick={() => void load()}>
                  Refresh
                </Button>
              </FlexItem>
            </Flex>
          </StackItem>
        </Stack>
      </CardBody>
      <Modal
        variant="small"
        isOpen={pendingUnlink !== null}
        onClose={() => setPendingUnlink(null)}
        aria-labelledby="telegram-unlink-title"
      >
        <ModalHeader
          title={
            pendingUnlink?.telegramUsername == null
              ? 'Unlink this Telegram account from this agent?'
              : `Unlink @${pendingUnlink.telegramUsername} from this agent?`
          }
          labelId="telegram-unlink-title"
        />
        <ModalBody>It stops receiving this agent's notifications immediately.</ModalBody>
        <ModalFooter>
          <Button variant="danger" isLoading={busy} onClick={() => void unlink()}>
            Unlink
          </Button>
          <Button variant="link" onClick={() => setPendingUnlink(null)}>
            Cancel
          </Button>
        </ModalFooter>
      </Modal>
    </Card>
  );
}
