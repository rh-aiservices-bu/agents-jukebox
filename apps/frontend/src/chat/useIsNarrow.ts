import { useEffect, useState } from 'react';

/** The one breakpoint where the session rail becomes a drawer. Kept in a
 *  hook rather than duplicated CSS because the two layouts render different
 *  controls (a rail vs a trigger), not just different styles. */
export const NARROW_CHAT_QUERY = '(max-width: 60rem)';

export function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia(NARROW_CHAT_QUERY).matches,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const query = window.matchMedia(NARROW_CHAT_QUERY);
    const update = (event: MediaQueryListEvent): void => setNarrow(event.matches);
    setNarrow(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  return narrow;
}
