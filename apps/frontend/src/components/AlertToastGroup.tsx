/**
 * Alert toast group (#75) — port of sardeenz
 * `components/AlertToastGroup.tsx`, verbatim behavior.
 */
import { Alert, AlertActionCloseButton, AlertGroup, type AlertProps } from '@patternfly/react-core';
import type { NotificationVariant, ToastNotification } from '../contexts/NotificationContext';

function alertVariant(variant?: NotificationVariant): AlertProps['variant'] {
  switch (variant) {
    case 'success':
    case 'danger':
    case 'warning':
    case 'info':
      return variant;
    default:
      return 'custom';
  }
}

export function AlertToastGroup({
  notifications,
  onRemove,
}: {
  notifications: ToastNotification[];
  onRemove: (id: string) => void;
}) {
  return (
    <AlertGroup isToast isLiveRegion>
      {notifications.map((notification) => (
        <Alert
          key={notification.id}
          variant={alertVariant(notification.variant)}
          title={notification.title}
          isExpandable={
            Boolean(notification.description) && (notification.description?.length ?? 0) > 100
          }
          timeout={notification.timeout}
          onTimeout={() => onRemove(notification.id)}
          actionClose={
            <AlertActionCloseButton
              title={`Close ${notification.title}`}
              variantLabel={`${alertVariant(notification.variant)} alert`}
              onClose={() => onRemove(notification.id)}
            />
          }
        >
          {notification.description}
        </Alert>
      ))}
    </AlertGroup>
  );
}
