/**
 * Notification drawer (#75) — port of sardeenz
 * `components/NotificationDrawer.tsx` with PF 6.6.1 close-button props,
 * no inline styles, and a plain `Button` remove control (no glyphs).
 */
import {
  Button,
  Dropdown,
  DropdownItem,
  DropdownList,
  EmptyState,
  EmptyStateBody,
  EmptyStateVariant,
  MenuToggle,
  NotificationBadge,
  NotificationDrawerBody,
  NotificationDrawerHeader,
  NotificationDrawerList,
  NotificationDrawerListItem,
  NotificationDrawerListItemBody,
  NotificationDrawerListItemHeader,
  NotificationDrawer as PFNotificationDrawer,
} from '@patternfly/react-core';
import BellIcon from '@patternfly/react-icons/dist/esm/icons/bell-icon';
import EllipsisVIcon from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon';
import TimesIcon from '@patternfly/react-icons/dist/esm/icons/times-icon';
import { useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';

export function NotificationDrawer({ onClose }: { onClose: () => void }) {
  const { notifications, unreadCount, markAsRead, markAllAsRead, removeNotification, clearAll } =
    useNotifications();
  const [isActionsOpen, setIsActionsOpen] = useState(false);

  return (
    <PFNotificationDrawer>
      <NotificationDrawerHeader
        count={unreadCount}
        onClose={onClose}
        closeButtonAriaLabel="Close notification drawer"
      >
        <Dropdown
          isOpen={isActionsOpen}
          onSelect={() => setIsActionsOpen(false)}
          onOpenChange={setIsActionsOpen}
          popperProps={{ position: 'right' }}
          shouldFocusToggleOnSelect
          toggle={(toggleRef) => (
            <MenuToggle
              ref={toggleRef}
              variant="plain"
              aria-label="Notification actions"
              icon={<EllipsisVIcon />}
              isExpanded={isActionsOpen}
              onClick={() => setIsActionsOpen((open) => !open)}
            />
          )}
        >
          <DropdownList>
            <DropdownItem key="markAllRead" onClick={markAllAsRead}>
              Mark all as read
            </DropdownItem>
            <DropdownItem key="clearAll" onClick={clearAll}>
              Clear all
            </DropdownItem>
          </DropdownList>
        </Dropdown>
      </NotificationDrawerHeader>
      <NotificationDrawerBody>
        {notifications.length === 0 ? (
          <EmptyState
            variant={EmptyStateVariant.sm}
            titleText="No notifications"
            headingLevel="h3"
            icon={BellIcon}
          >
            <EmptyStateBody>You have no notifications at this time.</EmptyStateBody>
          </EmptyState>
        ) : (
          <NotificationDrawerList>
            {notifications.map((notification) => (
              <NotificationDrawerListItem
                key={notification.id}
                variant={notification.variant}
                isRead={notification.isRead}
                onClick={() => markAsRead(notification.id)}
              >
                <NotificationDrawerListItemHeader
                  variant={notification.variant}
                  title={notification.title}
                  srTitle="Notification"
                >
                  <Button
                    variant="plain"
                    icon={<TimesIcon />}
                    aria-label={`Remove notification: ${notification.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeNotification(notification.id);
                    }}
                  />
                </NotificationDrawerListItemHeader>
                <NotificationDrawerListItemBody timestamp={notification.timestamp.toLocaleString()}>
                  {notification.description}
                  {notification.actions &&
                    notification.actions.length > 0 &&
                    notification.actions.map((action) => (
                      <Button
                        key={action.label}
                        variant="link"
                        isInline
                        onClick={(e) => {
                          e.stopPropagation();
                          action.onClick();
                        }}
                      >
                        {action.label}
                      </Button>
                    ))}
                </NotificationDrawerListItemBody>
              </NotificationDrawerListItem>
            ))}
          </NotificationDrawerList>
        )}
      </NotificationDrawerBody>
    </PFNotificationDrawer>
  );
}

export function NotificationBadgeButton({
  onClick,
  unreadCount,
  isExpanded,
}: {
  onClick: () => void;
  unreadCount: number;
  isExpanded: boolean;
}) {
  return (
    <NotificationBadge
      variant={unreadCount > 0 ? 'unread' : 'read'}
      count={unreadCount}
      isExpanded={isExpanded}
      onClick={onClick}
      aria-label="Notifications"
    />
  );
}
