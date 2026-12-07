// Content-free logger (#352; invariant 9). The signature has no free-text
// field, so prompt/answer text, tool output or a credential value cannot be
// passed by accident. Ids, types, sizes and codes are the allowed metadata.
export type LogLevel = 'info' | 'warn' | 'error';

export interface LogFields {
  level: LogLevel;
  code: string;
  agentId?: string;
  sessionId?: string;
  eventType?: string;
  hostEventId?: string;
  commandId?: string;
  seq?: number;
  bytes?: number;
  delayMs?: number;
  closeCode?: number;
  /** #379 — ids and sizes only: a path, name or content is never a field. */
  transferId?: string;
  direction?: 'upload' | 'download';
  chunkIndex?: number;
}

export type Logger = (fields: LogFields) => void;

export function createLogger(
  sink: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`);
  },
): Logger {
  return (fields) => {
    sink(JSON.stringify({ ts: new Date().toISOString(), ...fields }));
  };
}

export const silentLogger: Logger = () => {};
