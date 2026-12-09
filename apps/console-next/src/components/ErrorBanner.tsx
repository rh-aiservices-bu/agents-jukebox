/** A single mapped error line (#522). The caller passes fixed copy from the
 *  shared error mappers; this component never derives text from a value. */
import type { ReactElement } from 'react';

export function ErrorBanner({ message }: { message: string | null }): ReactElement | null {
  if (message === null || message === '') {
    return null;
  }
  return (
    <div className="error-banner" role="alert">
      {message}
    </div>
  );
}
