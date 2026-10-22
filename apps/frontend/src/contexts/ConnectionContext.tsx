/**
 * Connection context (#75) — port of sardeenz `contexts/ConnectionContext.tsx`
 * with `fetch` instead of axios and a generation guard (pattern:
 * `term/Terminal.tsx`'s socket-generation guard) so a stale async loop never
 * writes state after a newer one (or an unmount) supersedes it. Adds the
 * spec's `initializing` state (sardeenz starts straight at `connecting`).
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export type ConnectionStatus = 'initializing' | 'connecting' | 'connected' | 'failed';

export const HEALTH_PATH = '/api/health';
export const CONNECTION_INITIAL_DELAY_MS = 2_000;
export const CONNECTION_MAX_DELAY_MS = 15_000;
export const CONNECTION_MAX_WAIT_MS = 300_000;

export function backoffDelay(attempt: number, initialMs: number, maxMs: number): number {
  return Math.min(initialMs * 2 ** attempt, maxMs);
}

export interface ConnectionContextValue {
  status: ConnectionStatus;
  isConnected: boolean;
  retryConnection: () => void;
}

export const ConnectionContext = createContext<ConnectionContextValue | undefined>(undefined);

export function useConnection(): ConnectionContextValue {
  const context = useContext(ConnectionContext);
  if (!context) {
    throw new Error('useConnection must be used within a ConnectionProvider');
  }
  return context;
}

export interface ConnectionProviderProps {
  children: ReactNode;
  initialDelayMs?: number;
  maxDelayMs?: number;
  maxWaitMs?: number;
}

export function ConnectionProvider({
  children,
  initialDelayMs = CONNECTION_INITIAL_DELAY_MS,
  maxDelayMs = CONNECTION_MAX_DELAY_MS,
  maxWaitMs = CONNECTION_MAX_WAIT_MS,
}: ConnectionProviderProps) {
  const [status, setStatus] = useState<ConnectionStatus>('initializing');
  const [retryToken, setRetryToken] = useState(0);
  const generationRef = useRef(0);

  useEffect(() => {
    generationRef.current += 1;
    const myGeneration = generationRef.current;
    const isCurrent = (): boolean => myGeneration === generationRef.current;
    const startStatus: ConnectionStatus = retryToken === 0 ? 'initializing' : 'connecting';

    const connect = async (): Promise<void> => {
      if (isCurrent()) {
        setStatus(startStatus);
      }
      const startTime = Date.now();
      let attempt = 0;
      let announcedConnecting = startStatus === 'connecting';
      for (;;) {
        try {
          const res = await fetch(HEALTH_PATH, { credentials: 'same-origin' });
          if (res.ok) {
            if (isCurrent()) {
              setStatus('connected');
            }
            return;
          }
          throw new Error(`health check failed (HTTP ${res.status})`);
        } catch {
          if (!announcedConnecting) {
            announcedConnecting = true;
            if (isCurrent()) {
              setStatus('connecting');
            }
          }
          const delay = backoffDelay(attempt++, initialDelayMs, maxDelayMs);
          if (Date.now() - startTime + delay >= maxWaitMs) {
            if (isCurrent()) {
              setStatus('failed');
            }
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, delay));
          if (!isCurrent()) {
            return;
          }
        }
      }
    };

    void connect();

    return () => {
      generationRef.current += 1;
    };
  }, [retryToken, initialDelayMs, maxDelayMs, maxWaitMs]);

  const retryConnection = useCallback((): void => {
    setRetryToken((t) => t + 1);
  }, []);

  const value: ConnectionContextValue = useMemo(
    () => ({ status, isConnected: status === 'connected', retryConnection }),
    [status, retryConnection],
  );

  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}
